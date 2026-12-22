#!/usr/bin/env node
// RAM benchmark for concurrent per-candidate mihomo instances (Q7 sizing).
//
// Spins up N candidate mihomos (real netns + veth + Throne-forced egress via
// candidate-mihomo.mjs), measures aggregate + per-instance RSS, then tears
// everything down. Runs a ramp of sizes to find the practical ceiling.
//
// Requires: sudo -n (netns/nft), throne-tun up, mihomo binary.
// Usage: node egress-core/bench-candidate-ram.mjs [--sizes 1,8,16,32,64]
//        [--uri <proxy-uri>] [--state-dir <dir>] [--json <path>]

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createCandidateManager } from "./candidate-mihomo.mjs";

const HERE = new URL(".", import.meta.url);

function parseArgs(argv) {
  const args = {
    sizes: [1, 8, 16, 32, 64],
    uri: null,
    stateDir: fileURLToPath(new URL("../.bench-candidates", HERE)),
    json: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--sizes") args.sizes = argv[++i].split(",").map(Number);
    else if (a === "--uri") args.uri = argv[++i];
    else if (a === "--state-dir") args.stateDir = argv[++i];
    else if (a === "--json") args.json = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  return args;
}

// A real, eligible proxy URI is required for startCandidate (classifyConfig must
// pass). Use the first hy2 node from the broker provider if none given.
function defaultUri() {
  const providerPath =
    "/home/gfardad/.local/state/native-free/mihomo-broker/egress-provider.yaml";
  try {
    const text = fs.readFileSync(providerPath, "utf8");
    const line = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#"));
    if (line) return line.trim();
  } catch {
    // fall through
  }
  return null;
}

function memAvailableKb() {
  const m = fs.readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+)\s+kB/m);
  return m ? Number(m[1]) : null;
}

// Sum RSS (kB) of all mihomo processes whose cmdline references the bench dir.
function benchMihomoRssKb(stateDir) {
  let total = 0;
  let count = 0;
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let cmd = "";
    try {
      cmd = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      continue;
    }
    if (cmd.includes("mihomo") && cmd.includes(stateDir)) {
      try {
        const stat = fs.readFileSync(`/proc/${name}/status`, "utf8");
        const rss = stat.match(/^VmRSS:\s+(\d+)\s+kB/m);
        if (rss) {
          total += Number(rss[1]);
          count += 1;
        }
      } catch {
        // ignore
      }
    }
  }
  return { totalKb: total, count };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSize(manager, size, baseIdx, uri, stateDir) {
  const before = memAvailableKb();
  const started = [];
  const failed = [];
  const t0 = Date.now();
  for (let i = 0; i < size; i++) {
    const idx = baseIdx + i;
    try {
      const rec = await manager.warmStart(idx, uri, "router", {
        dir: `${stateDir}/cand-${String(idx).padStart(3, "0")}`,
        readyTimeoutMs: 20000,
        probeTimeoutMs: 20000,
      });
      started.push(rec);
    } catch (err) {
      failed.push({ idx, error: String(err?.message || err) });
      // stop early if the first few fail hard (env problem, not RAM)
      if (failed.length >= 3 && started.length === 0) break;
    }
  }
  const startMs = Date.now() - t0;

  // Let mihomo settle, then measure.
  await sleep(1500);
  const rss = benchMihomoRssKb(stateDir);
  const after = memAvailableKb();

  return {
    size,
    requested: size,
    started: started.length,
    failed: failed.length,
    failedSample: failed.slice(0, 3),
    startMs,
    benchMihomoCount: rss.count,
    benchMihomoRssKb: rss.totalKb,
    benchMihomoRssMb: +(rss.totalKb / 1024).toFixed(1),
    perInstanceMb: started.length ? +((rss.totalKb / 1024) / started.length).toFixed(1) : null,
    memAvailableBeforeKb: before,
    memAvailableAfterKb: after,
    memDeltaKb: before != null && after != null ? before - after : null,
    startedRecords: started.map((r) => ({ idx: r.idx, exitIp: r.exitIp, protocol: r.protocol })),
  };
}

async function cleanup(manager, stateDir, baseIdx, maxIdx) {
  for (let idx = baseIdx; idx < baseIdx + maxIdx; idx++) {
    try {
      await manager.warmStop(idx);
    } catch {
      // best effort
    }
  }
  // reap any leftover bench mihomo + netns via sudo
  try {
    execFileSync("sudo", ["-n", "pkill", "-f", stateDir], { stdio: "ignore" });
  } catch {
    // ignore
  }
  try {
    const list = execFileSync("sudo", ["-n", "ip", "netns", "list"], { encoding: "utf8" });
    for (const line of list.split(/\r?\n/)) {
      const m = line.match(/^(o2cand-\d+)/);
      if (m) {
        try {
          execFileSync("sudo", ["-n", "ip", "netns", "del", m[1]], { stdio: "ignore" });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uri = args.uri || defaultUri();
  if (!uri) {
    console.error("error: no proxy URI. Pass --uri <proxy-uri> or ensure the broker provider exists.");
    process.exit(2);
  }
  fs.mkdirSync(args.stateDir, { recursive: true });
  const manager = createCandidateManager({ stateDir: args.stateDir });

  const results = [];
  let baseIdx = 0;
  for (const size of args.sizes) {
    console.error(`\n=== bench size ${size} (idx ${baseIdx}..${baseIdx + size - 1}) ===`);
    const r = await runSize(manager, size, baseIdx, uri, args.stateDir);
    results.push(r);
    console.error(
      `size=${r.size} started=${r.started}/${r.requested} failed=${r.failed} ` +
      `rss=${r.benchMihomoRssMb}MB per=${r.perInstanceMb}MB delta=${r.memDeltaKb != null ? (r.memDeltaKb / 1024).toFixed(0) + "MB" : "?"} ` +
      `startMs=${r.startMs}`
    );
    if (r.failedSample.length) console.error("failed sample:", JSON.stringify(r.failedSample));
    // tear down before next size so sizes are independent
    await cleanup(manager, args.stateDir, baseIdx, size);
    await sleep(1000);
    baseIdx += size + 100; // avoid idx/port reuse across sizes
  }

  // final teardown of everything
  await cleanup(manager, args.stateDir, 0, baseIdx);

  const summary = {
    uri: uri.slice(0, 40) + "...",
    stateDir: args.stateDir,
    memAvailableKb: memAvailableKb(),
    results,
  };
  const json = JSON.stringify(summary, null, 2);
  if (args.json) fs.writeFileSync(args.json, json + "\n");
  console.log(json);
}

main().catch((err) => {
  console.error("fatal:", err);
  process.exit(1);
});
