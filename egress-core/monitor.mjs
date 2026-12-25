#!/usr/bin/env node
// 5-second egress debugger.
// Every tick samples all pools (clean-exit pool, judgment warm pools, slots,
// broker, processes, system) and writes:
//   - stdout: a human-readable OVERVIEW block + the full JSON record
//   - --out: the full JSON record (one JSON line per tick, <= 1,000,000 chars)
//
// Usage:
//   node egress-core/monitor.mjs [--interval 5000] [--out /tmp/egress-monitor.jsonl]
//     [--cleanPool path] [--cli path] [--brokerUrl url] [--judgmentStatus path] [--once]

import { readFileSync, appendFileSync, readdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { getJudgmentStatus } from "./judgment.mjs";

const DEFAULT_OUT = "/tmp/egress-monitor.jsonl";
const DEFAULT_CLEAN_POOL = "/home/gfardad/.local/state/native-free/clean-exit.json";
const DEFAULT_BROKER_URL = "http://127.0.0.1:18790";
const DEFAULT_JUDGMENT_STATUS = path.join(
  process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"),
  "egress-core",
  "judgment-status.json"
);
const MAX_LINE = 1000000;

function parseArgs(argv) {
  const args = {
    interval: 5000,
    out: DEFAULT_OUT,
    cleanPool: DEFAULT_CLEAN_POOL,
    cli: fileURLToPath(new URL("./cli.mjs", import.meta.url)),
    brokerUrl: DEFAULT_BROKER_URL,
    judgmentStatus: DEFAULT_JUDGMENT_STATUS,
    once: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--once") args.once = true;
    else if (a === "--interval") args.interval = Number(argv[++i]);
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--cleanPool") args.cleanPool = argv[++i];
    else if (a === "--cli") args.cli = argv[++i];
    else if (a === "--brokerUrl") args.brokerUrl = argv[++i];
    else if (a === "--judgmentStatus") args.judgmentStatus = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  return args;
}

function collectCleanExit(path) {
  const now = Date.now();
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const entries = Object.values(data.nodes ?? {}).map((n) => {
      const verifiedAt = Date.parse(n.verifiedAt ?? "");
      const ttlMs = typeof n.ttlMs === "number" ? n.ttlMs : 0;
      return {
        ip: n.ip ?? null,
        model: n.model ?? null,
        node: n.node ?? null,
        status: n.status ?? null,
        verifiedAt: n.verifiedAt ?? null,
        ttlMs,
        remainingMs: Number.isNaN(verifiedAt) ? null : Math.max(0, verifiedAt + ttlMs - now),
      };
    });
    const clean = entries.filter((e) => e.status === "clean").length;
    return {
      ok: true,
      total: entries.length,
      clean,
      dead: entries.length - clean,
      updatedAt: data.updatedAt ?? null,
      entries,
    };
  } catch (e) {
    return { ok: false, error: String(e), total: null, clean: null, dead: null, entries: [] };
  }
}

function collectSlots(cliPath) {
  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let settled = false;
    const done = (obj) => {
      if (!settled) {
        settled = true;
        resolve(obj);
      }
    };
    let p;
    try {
      p = spawn(process.execPath, [cliPath, "status", "--json"]);
    } catch (e) {
      done({ ok: false, error: String(e), total: null, running: null, empty: null, other: null, slots: [] });
      return;
    }
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => done({ ok: false, error: String(e), total: null, running: null, empty: null, other: null, slots: [] }));
    p.on("close", () => {
      try {
        const data = JSON.parse(out);
        const slots = Object.values(data.slots ?? {});
        const running = slots.filter((s) => s.status === "running").length;
        const empty = slots.filter((s) => s.status === "empty").length;
        done({
          ok: true,
          total: slots.length,
          running,
          empty,
          other: slots.length - running - empty,
          slots: slots.map((s) => ({
            id: s.id,
            status: s.status,
            exitIp: s.exitIp ?? null,
            latencyMs: s.latencyMs ?? null,
            lastError: s.lastError ?? null,
          })),
        });
      } catch (e) {
        done({ ok: false, error: String(e), stderr: err.slice(0, 500), total: null, running: null, empty: null, other: null, slots: [] });
      }
    });
    setTimeout(() => done({ ok: false, error: "timeout", total: null, running: null, empty: null, other: null, slots: [] }), 4000);
  });
}

async function collectBroker(url) {
  try {
    const res = await fetch(url.replace(/\/$/, "") + "/v1/models", {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return { ok: true, reachable: true, status: res.status, models: [] };
    const data = await res.json();
    const models = (data.data ?? []).map((m) => m.id);
    return { ok: true, reachable: true, status: res.status, models };
  } catch (e) {
    return { ok: true, reachable: false, models: [], error: String(e) };
  }
}

function collectJudgment(statusPath) {
  try {
    const s = getJudgmentStatus();
    if (s) return { ...s, source: "in-process" };
  } catch {
    // in-process accessor unavailable; try the status file below
  }
  if (statusPath) {
    try {
      const data = JSON.parse(readFileSync(statusPath, "utf8"));
      return { ...data, source: "file" };
    } catch (e) {
      return { source: "file", error: String(e) };
    }
  }
  return null;
}

function collectProcesses() {
  const mihomo = [];
  const nativeFree = [];
  try {
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      let cmd = "";
      try {
        cmd = readFileSync(`/proc/${name}/cmdline`, "utf8").replace(/\0/g, " ").trim();
      } catch {
        continue;
      }
      if (!cmd) continue;
      if (cmd.includes("mihomo")) mihomo.push({ pid: Number(name), cmd: cmd.slice(0, 200) });
      else if (cmd.includes("native-free")) nativeFree.push({ pid: Number(name), cmd: cmd.slice(0, 200) });
    }
    return { ok: true, mihomo, nativeFree, mihomoCount: mihomo.length, nativeFreeCount: nativeFree.length };
  } catch (e) {
    return { ok: false, error: String(e), mihomo, nativeFree, mihomoCount: null, nativeFreeCount: null };
  }
}

function collectSystem() {
  try {
    const load = readFileSync("/proc/loadavg", "utf8").trim().split(/\s+/).slice(0, 3).map(Number);
    let memAvailableKb = null;
    try {
      const m = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)\s+kB/m);
      if (m) memAvailableKb = Number(m[1]);
    } catch {
      // ignore
    }
    return { ok: true, load1: load[0] ?? null, load5: load[1] ?? null, load15: load[2] ?? null, memAvailableKb };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function timed(fn) {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ...value, ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: String(e), ms: Date.now() - t0 };
  }
}

async function sample(args) {
  const t0 = Date.now();
  const [cleanExit, slots, broker, judgment, processes, system] = await Promise.all([
    timed(async () => collectCleanExit(args.cleanPool)),
    timed(async () => collectSlots(args.cli)),
    timed(async () => collectBroker(args.brokerUrl)),
    timed(async () => collectJudgment(args.judgmentStatus)),
    timed(async () => collectProcesses()),
    timed(async () => collectSystem()),
  ]);

  let cleanExitAgeMs = null;
  try {
    cleanExitAgeMs = Math.max(0, Date.now() - statMtime(args.cleanPool));
  } catch {
    // file missing/unreadable; cleanExit.error already carries it
  }

  const errors = [];
  for (const [name, c] of Object.entries({ cleanExit, slots, broker, judgment, processes, system })) {
    if (c == null) continue;
    if (c.ok === false || c.error) errors.push({ collector: name, error: c.error ?? "unknown" });
  }

  const overview = {
    cleanCount: cleanExit.clean ?? null,
    cleanTotal: cleanExit.total ?? null,
    deadCount: cleanExit.dead ?? null,
    cleanExitAgeMs,
    judgmentPools: judgment?.pools ?? null,
    judgmentTotal: judgment?.total ?? null,
    slotRunning: slots.running ?? null,
    slotTotal: slots.total ?? null,
    brokerReachable: broker.reachable ?? null,
    brokerModels: broker.models?.length ?? null,
    mihomoProcs: processes.mihomoCount ?? null,
    brokerProcs: processes.nativeFreeCount ?? null,
    load1: system.load1 ?? null,
    memAvailableKb: system.memAvailableKb ?? null,
  };

  return {
    t: new Date().toISOString(),
    ok: errors.length === 0,
    collectMs: Date.now() - t0,
    errors,
    overview,
    cleanExit: { ...cleanExit, ageMs: cleanExitAgeMs },
    judgment,
    slots,
    broker,
    processes,
    system,
  };
}

function statMtime(path) {
  return statSync(path).mtimeMs;
}

function formatOverview(rec) {
  const o = rec.overview;
  const lines = [];
  lines.push(`=== EGRESS OVERVIEW ${rec.t} (seq ${rec.seq}) ===`);
  lines.push(
    `clean-exit : ${o.cleanCount ?? "?"}/${o.cleanTotal ?? "?"} clean, ${o.deadCount ?? "?"} dead` +
    (o.cleanExitAgeMs != null ? ` (file age ${Math.round(o.cleanExitAgeMs / 1000)}s)` : "")
  );
  lines.push(
    rec.judgment && rec.judgment.pools
      ? `judgment   : ${o.judgmentTotal ?? "?"} total (liveness=${rec.judgment.pools.liveness}, quota=${rec.judgment.pools.quota}, router=${rec.judgment.pools.router})`
      : "judgment   : unavailable"
  );
  lines.push(`slots      : ${o.slotRunning ?? "?"}/${o.slotTotal ?? "?"} running`);
  lines.push(
    `broker     : ${o.brokerReachable === true ? `UP (${o.brokerModels} models)` : o.brokerReachable === false ? "DOWN" : "unknown"}`
  );
  lines.push(`processes  : mihomo=${o.mihomoProcs ?? "?"} native-free=${o.brokerProcs ?? "?"}`);
  lines.push(`system     : load1=${o.load1 ?? "?"} memAvailKB=${o.memAvailableKb ?? "?"}`);
  lines.push(`errors     : ${rec.errors.length ? rec.errors.map((e) => `${e.collector}: ${e.error}`).join("; ") : "none"}`);
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let seq = 0;
  let running = false;

  const writeRecord = (rec) => {
    let line;
    try {
      line = JSON.stringify(rec);
    } catch (e) {
      line = JSON.stringify({ t: new Date().toISOString(), ok: false, error: "serialize: " + e });
    }
    if (line.length > MAX_LINE) {
      const trimmed = {
        t: rec.t,
        seq: rec.seq,
        ok: false,
        error: "record too large",
        size: line.length,
        overview: rec.overview,
        errors: rec.errors,
      };
      line = JSON.stringify(trimmed);
      process.stderr.write(`record trimmed: ${line.length} chars\n`);
    }
    process.stdout.write(formatOverview(rec) + "\n");
    process.stdout.write("DETAIL " + line + "\n");
    try {
      appendFileSync(args.out, line + "\n");
    } catch (e) {
      process.stderr.write(`log append failed: ${e}\n`);
    }
  };

  const tick = async () => {
    if (running) {
      process.stderr.write("tick skipped: previous sample still running\n");
      return;
    }
    running = true;
    try {
      seq += 1;
      const rec = await sample(args);
      rec.seq = seq;
      writeRecord(rec);
    } catch (e) {
      writeRecord({ t: new Date().toISOString(), seq, ok: false, errors: [{ collector: "sample", error: String(e) }], overview: {} });
    } finally {
      running = false;
    }
  };

  if (args.once) {
    await tick();
    return;
  }
  await tick();
  setInterval(tick, args.interval);
}

main();
