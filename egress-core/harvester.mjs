#!/usr/bin/env node
// Harvester orchestrator — ties ingest → listener-manager → judge → auto-scale.
//
// Continuous producer (HARVESTER-DESIGN.md §3.8/§3.9). Each tick:
//   1. Read pool state (clean count) + burn rate (from a metrics source).
//   2. Ask the auto-scale controller for the target worker count.
//   3. Run up to `target` judge workers concurrently, each claiming a listener
//      slot, screening a candidate (exit-IP + quota), and keeping/releasing the
//      slot by verdict.
//   4. Record clean verdicts into the ready pool (DB/file) and burned/unknown
//      into the exit-IP refusal memory.
//
// Builtins only for the pool file; Postgres (§4) is a later swap-in. This is the
// runnable integration of the pieces built so far.
//
// Usage:
//   node egress-core/harvester.mjs --source <provider.yaml> [--source ...]
//        [--controller URL] [--secret S] [--slots N] [--port-base P]
//        [--broker URL] [--model M] [--out pool.json] [--interval ms]
//        [--max-workers N] [--once] [--limit N]

import fs from "node:fs";
import { createListenerManager } from "./listener-manager.mjs";
import { createHarvestJudge } from "./harvest-judge.mjs";
import { ingestSources, nodeNameFor, normalizeConfigLine, isSupportedConfigLine } from "./harvest-ingest.mjs";
import { digestOf, createHashLog } from "./hash-log.mjs";
import { createSupplyTail } from "./supply-tail.mjs";
import { createAutoScaler } from "./auto-scale.mjs";

const DEFAULT_PROVIDER = "/home/gfardad/.local/state/native-free/mihomo-broker/egress-provider.yaml";
const DEFAULT_BROKER = "http://127.0.0.1:18790";
const DEFAULT_MODEL = "deepseek-v4.1-flash-free";
const DEFAULT_OUT = "/tmp/harvest-pool.json";
const DEFAULT_INTERVAL_MS = 5000;

function nowIso() {
  return new Date().toISOString();
}
function log(...a) {
  console.error(`[${nowIso()}]`, ...a);
}

// Load a list of candidate URIs into the mihomo provider, using BATCH-SPLITTING
// to survive malformed configs. mihomo rejects the ENTIRE provider refresh with
// a 503 if ANY single URI is unparseable (one bad config kills the whole batch),
// and harvested subscriptions always contain some. Instead of chasing every
// poison class with regex filters, we bisect: write the batch, refresh, and if
// it 503s, split in half and recurse — dropping only the lines that fail.
// `lines` are provider file lines (URI with #name fragment).
// Returns { accepted: string[] (lines mihomo loaded), dropped: number }.
// The provider file is left holding exactly the accepted lines PLUS any
// `extraLines` (pinned clean nodes that must stay loaded for serving).
async function loadProviderBatched(lm, providerName, lines, extraLines = []) {
  const accepted = [];
  let dropped = 0;
  let failSample = "";
  const writeAll = (batch) => {
    lm.writeProvider([...extraLines, ...batch].join("\n") + "\n");
  };
  async function tryLoad(batch) {
    if (batch.length === 0) return;
    writeAll(batch);
    const r = await lm._ctrl("PUT", `/providers/proxies/${providerName}`);
    if (r.ok) {
      for (const l of batch) accepted.push(l);
      return;
    }
    if (!failSample) failSample = `HTTP ${r.status} ${String(r.text || "").trim().slice(0, 160)}`;
    if (batch.length === 1) {
      dropped++; // single poison line: drop it
      return;
    }
    const mid = Math.floor(batch.length / 2);
    await tryLoad(batch.slice(0, mid));
    await tryLoad(batch.slice(mid));
  }
  await tryLoad(lines);
  if (dropped > 0) log(`provider batch-load dropped ${dropped}/${lines.length}: ${failSample}`);
  // Leave the provider file holding the accepted set (+ pinned lines) so binds
  // resolve, and REFRESH mihomo so its loaded set matches the file.
  writeAll(accepted);
  await lm._ctrl("PUT", `/providers/proxies/${providerName}`);
  // The provider now holds a new node set: refresh the loaded-node cache once
  // (one ?include=all GET) so every subsequent claim takes the fast path.
  if (typeof lm.refreshLoadedCache === "function") await lm.refreshLoadedCache();
  return { accepted, dropped };
}

function parseArgs(argv) {
  const args = {
    sources: [],
    controller: "http://127.0.0.1:18893",
    secret: "",
    harvestDir: "/tmp/egress-harvester",
    harvestController: "http://127.0.0.1:19930",
    harvestSecret: "egressharvest1234567890ab",
    slots: 64,
    portBase: 52000,
    broker: DEFAULT_BROKER,
    model: DEFAULT_MODEL,
    out: DEFAULT_OUT,
    interval: DEFAULT_INTERVAL_MS,
    maxWorkers: 64,
    once: false,
    continuous: false,
    limit: 0,
    skip: 0,
    stateFile: "",
    mergePool: "",
    low: 1000,
    high: 3000,
    headroom: 2,
    streamSource: "",
    batchSize: 10000,
    screenedLog: "",
    screenedMax: 2000000,
    idleMs: 5000,
    maxPins: 0,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") args.sources.push(argv[++i]);
    // (no --source -> sources stays empty; main() falls back to DEFAULT_PROVIDER)
    else if (a === "--controller") args.controller = argv[++i];
    else if (a === "--secret") args.secret = argv[++i];
    else if (a === "--slots") args.slots = Number(argv[++i]);
    else if (a === "--port-base") args.portBase = Number(argv[++i]);
    else if (a === "--broker") args.broker = argv[++i];
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--merge-pool") args.mergePool = argv[++i];
    else if (a === "--interval") args.interval = Number(argv[++i]);
    else if (a === "--max-workers") args.maxWorkers = Number(argv[++i]);
    else if (a === "--once") args.once = true;
    else if (a === "--continuous") args.continuous = true;
    else if (a === "--state-file") args.stateFile = argv[++i];
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--skip") args.skip = Number(argv[++i]);
    else if (a === "--low") args.low = Number(argv[++i]);
    else if (a === "--high") args.high = Number(argv[++i]);
    else if (a === "--headroom") args.headroom = Number(argv[++i]);
    else if (a === "--harvest-dir") args.harvestDir = argv[++i];
    else if (a === "--harvest-controller") args.harvestController = argv[++i];
    else if (a === "--harvest-secret") args.harvestSecret = argv[++i];
    else if (a === "--batch-load-cap") args.batchLoadCap = Number(argv[++i]);
    else if (a === "--stream-source") args.streamSource = argv[++i];
    else if (a === "--batch-size") args.batchSize = Number(argv[++i]);
    else if (a === "--screened-log") args.screenedLog = argv[++i];
    else if (a === "--screened-max") args.screenedMax = Number(argv[++i]);
    else if (a === "--idle-ms") args.idleMs = Number(argv[++i]);
    else if (a === "--max-pins") args.maxPins = Number(argv[++i]);
    else throw new Error("unknown arg " + a);
  }
  return args;
}

// Minimal file-backed pool (Postgres swap-in later, §4). Shape mirrors
// clean-exit.json: { version, updatedAt, nodes: { "<ip>|<model>": entry } }.
function loadPool(path) {
  try {
    const d = JSON.parse(fs.readFileSync(path, "utf8"));
    if (d && typeof d === "object" && d.nodes) return d;
  } catch {
    // fall through
  }
  return { version: 1, updatedAt: nowIso(), nodes: {} };
}

function savePool(path, pool) {
  pool.updatedAt = nowIso();
  const tmp = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(pool, null, 2) + "\n");
  fs.renameSync(tmp, path);
}

// Persistent cursor + burned-IP state so a continuous run resumes where it
// left off AND does not re-judge exit IPs whose free quota is already
// exhausted. Re-judging a burned IP sends a real inference that wastes that
// IP's remaining quota and time. Shape: { cursor, burned: {ip: expireMs}, updatedAt }.
function loadState(path) {
  try {
    const d = JSON.parse(fs.readFileSync(path, "utf8"));
    if (d && typeof d === "object" && Number.isFinite(d.cursor)) {
      if (!d.burned || typeof d.burned !== "object") d.burned = {};
      return d;
    }
  } catch {
    // fall through
  }
  return { cursor: 0, burned: {}, updatedAt: nowIso() };
}

function saveState(path, state) {
  state.updatedAt = nowIso();
  const tmp = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state) + "\n");
  fs.renameSync(tmp, path);
}

// Merge freshly-cleaned exits from the local pool into the broker's live
// clean-exit.json (v2). The broker reloads on mtime change, so this makes new
// clean exits available to serving without a restart. Idempotent: re-merging
// the same exit IP just refreshes verifiedAt.
function mergeCleanInto(targetPath, localPool) {
  let target;
  try {
    target = JSON.parse(fs.readFileSync(targetPath, "utf8"));
    if (!target || typeof target !== "object" || !target.nodes) target = { version: 2, nodes: {} };
  } catch {
    target = { version: 2, nodes: {} };
  }
  let merged = 0;
  for (const [key, entry] of Object.entries(localPool.nodes || {})) {
    if (entry.status !== "clean") continue;
    target.nodes[key] = { ...entry };
    merged++;
  }
  target.version = 2;
  target.updatedAt = nowIso();
  const tmp = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(target, null, 2) + "\n");
  fs.renameSync(tmp, targetPath);
  return merged;
}

function countClean(pool) {
  const now = Date.now();
  let n = 0;
  for (const e of Object.values(pool.nodes)) {
    if (e.status !== "clean") continue;
    const at = Date.parse(e.verifiedAt);
    if (Number.isNaN(at)) continue;
    if (at + (e.ttlMs ?? 0) > now) n++;
  }
  return n;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // 1. Ingest + dedupe candidates. Continuous mode ingests the FULL loadable
  // pool (ss excluded) and advances a persisted cursor across it; one-shot mode
  // uses --limit/--skip for a single slice. With no --source, fall back to the
  // broker's egress provider.
  // Stream mode (--stream-source): the supply is a growing append-only file the
  // harvester tails by byte offset, batch by batch (design §5.2). No whole-file
  // ingest: candidates are pulled from the tail per batch.
  let ing;
  if (args.streamSource) {
    ing = { candidates: [], total: 0, duplicates: 0, unsupported: 0 };
    log(`streaming supply: ${args.streamSource} (batch-size ${args.batchSize}, offset resume)`);
  } else {
    const sources = args.sources.length > 0 ? args.sources : [DEFAULT_PROVIDER];
    log(`ingesting sources: ${sources.join(", ")}`);
    ing = args.continuous
      ? ingestSources(sources, {})
      : ingestSources(sources, { limit: args.limit || undefined, skip: args.skip || 0 });
    log(`ingest: total=${ing.total} duplicates=${ing.duplicates} unsupported(ss)=${ing.unsupported} unique=${ing.candidates.length}`);
    if (ing.candidates.length === 0) {
      log("no candidates; nothing to harvest");
      return;
    }
  }

  // 2. Dedicated harvester mihomo (slot pool). The harvester runs its OWN
  // mihomo with N listener slots — NOT the broker's mihomo (which has no
  // pre-provisioned g0..gN groups). Bootstrap: render config, start mihomo,
  // then attach the listener manager.
  const harvestDir = args.harvestDir ?? "/tmp/egress-harvester";
  fs.mkdirSync(harvestDir, { recursive: true });
  const harvestConfig = `${harvestDir}/mihomo.yaml`;
  const harvestCtrl = args.harvestController ?? "http://127.0.0.1:19930";
  const harvestSecret = args.harvestSecret ?? "egressharvest1234567890ab";
  // mihomo restricts the proxy-provider path to its home dir (-d) / SAFE_PATHS.
  // Write ONLY this run's candidates into a small dedicated provider (NOT the
  // 15k-proxy broker provider): per-claim provider reloads stay fast (<50ms),
  // which is what lets many workers run concurrently without timeout aborts.
  // Each URI carries its #name fragment so mihomo loads it under the exact name
  // bindSlotNode selects against.
  const harvestProviderRel = "egress-provider.yaml";
  const harvestProviderAbs = `${harvestDir}/${harvestProviderRel}`;
  const lm = createListenerManager({
    controller: harvestCtrl,
    secret: harvestSecret,
    slots: args.slots,
    portBase: args.portBase,
    providerPath: harvestProviderRel,
    configPath: harvestConfig,
    mihomoDir: harvestDir,
  });
  // Start mihomo with an EMPTY provider, then batch-load candidates with
  // bisecting (see loadProviderBatched). Writing all candidates up front would
  // let ONE malformed URI 503 the entire initial provider load and stall startup.
  lm.writeProvider("");
  // Provision the slot-pool config and (re)start the dedicated mihomo.
  fs.writeFileSync(harvestConfig, lm.renderSlotPoolConfig({ providerPath: harvestProviderRel }));
  log(`starting dedicated harvester mihomo (${args.slots} slots, ctrl ${harvestCtrl})...`);
  try {
    await lm.resize(args.slots); // writes config + restarts mihomo + inits slots
  } catch (e) {
    // resize restarts; if mihomo was not running, start it directly.
    log(`resize/bootstrap note: ${String(e?.message || e)} — attempting direct start`);
    const { spawn } = await import("node:child_process");
    const useSudo = typeof process.getuid === "function" && process.getuid() !== 0;
    const p = spawn(useSudo ? "sudo" : "/usr/bin/mihomo", useSudo ? ["-n", "/usr/bin/mihomo", "-d", harvestDir, "-f", harvestConfig] : ["-d", harvestDir, "-f", harvestConfig], { stdio: "ignore", detached: true });
    p.unref();
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${harvestCtrl}/version`, { headers: { authorization: `Bearer ${harvestSecret}` } }); if (r.ok) break; } catch { }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const ready = await lm.ensureReady({ waitProviderMs: 8000 });
  log(`listener manager ready: ${JSON.stringify(ready)}`);

  // Batch-load candidates into the provider, bisecting around malformed configs
  // (mihomo 503s the whole batch on any single unparseable URI).
  //
  // WAVES: bisecting is O(log n) refreshes per poison line, but loading hundreds
  // of thousands of lines at once is too slow (each refresh is a full provider
  // parse). So we screen in WAVES of --batch-load-cap. CRITICAL: the candidate
  // list is truncated to the wave mihomo actually loaded — keeping unloaded
  // candidates makes every worker bind fail with ENOENT. When a wave is fully
  // screened, advanceWave() loads the NEXT slice (this is what was missing: the
  // old code wrapped the cursor to 0 and re-screened the same wave forever,
  // never touching the rest of the supply).
  const MAX_BATCH_LOAD = args.batchLoadCap || 4000;
  // Full candidate list (continuous: all; one-shot: the --limit/--skip slice).
  const allCandidates = ing.candidates;
  let waveOffset = 0; // index into allCandidates where the current wave starts
  let cursor = 0; // index into ing.candidates (the current wave's accepted slice)

  // Load persisted state FIRST (continuous/stream) so a restart resumes the
  // right wave + cursor + offset + burned map. One-shot starts fresh.
  const persistState = args.continuous || args.streamSource;
  const state = persistState && args.stateFile ? loadState(args.stateFile) : { cursor: 0, waveOffset: 0, burned: {} };
  waveOffset = Number.isFinite(state.waveOffset) ? state.waveOffset : 0;
  // Streaming supply (design §5.2): tail the growing supply by byte offset +
  // durable screened-hash log so a config is never re-screened.
  const hashLogPath = args.screenedLog ||
    (args.stateFile ? `${args.stateFile.replace(/\.json$/, "")}.hashes.bin` : `${args.harvestDir}/screened-hashes.bin`);
  const hashLog = args.streamSource ? createHashLog({ path: hashLogPath, maxEntries: args.screenedMax }) : null;
  const tail = args.streamSource
    ? createSupplyTail({ path: args.streamSource, offset: Number.isFinite(state.offset) ? state.offset : 0 })
    : null;
  // Committed offset: only advances after a batch's screening + hash-add
  // completes. The tail's read offset moves as soon as lines are read, so
  // persisting it directly would, on a crash/SIGTERM mid-batch, skip the
  // in-flight batch forever (offset past it, hashes never written). Keeping
  // the committed offset at the batch boundary makes an interrupted batch be
  // re-read on restart.
  let committedOffset = tail ? tail.offset : 0;

  // Pool + seen/burned state (needed before the first wave so burned IPs are
  // seeded into the seen set and the judge collapses them without a probe).
  const pool = loadPool(args.out);
  const seenExitIps = new Map();
  for (const e of Object.values(pool.nodes)) {
    if (!e.ip) continue;
    const exp = Date.parse(e.verifiedAt || "") + (e.ttlMs ?? 0);
    seenExitIps.set(e.ip, Number.isFinite(exp) ? exp : Date.now() + 6 * 60 * 60 * 1000);
  }
  const burnedIps = new Map();
  const nowMs = Date.now();
  for (const [ip, exp] of Object.entries(state.burned || {})) {
    if (Number.isFinite(exp) && exp > nowMs) burnedIps.set(ip, exp);
  }
  for (const ip of burnedIps.keys()) seenExitIps.set(ip, burnedIps.get(ip));

  // Load one wave into the provider and set ing.candidates to the accepted slice.
  async function loadWave() {
    const waveSlice = allCandidates.slice(waveOffset, waveOffset + MAX_BATCH_LOAD);
    if (waveSlice.length === 0) return false;
    const candidateLines = waveSlice.map((c) => lm.uriWithFragment(c.uri, c.name));
    const { accepted, dropped } = await loadProviderBatched(lm, "egress", candidateLines);
    log(`provider batch-load (wave @${waveOffset}): ${accepted.length}/${candidateLines.length} accepted (${dropped} malformed dropped)`);
    const acceptedSet = new Set(accepted);
    ing.candidates = waveSlice.filter((c) => acceptedSet.has(lm.uriWithFragment(c.uri, c.name)));
    cursor = 0;
    return ing.candidates.length > 0;
  }

  // Advance to the next wave. Returns false when the whole supply is exhausted.
  function advanceWave() {
    waveOffset += MAX_BATCH_LOAD;
    return waveOffset < allCandidates.length;
  }

  if (!args.streamSource) {
    const haveWave = await loadWave();
    if (!haveWave) {
      log("no loadable candidates in first wave; nothing to harvest");
      return;
    }
    // Restore the persisted cursor within the (re)loaded wave.
    cursor = Math.min(Number.isFinite(state.cursor) ? state.cursor : 0, ing.candidates.length);
    log(`screening wave of ${ing.candidates.length} loadable candidates (wave @${waveOffset}, cursor ${cursor}, supply ${allCandidates.length})`);
  }

  const judge = createHarvestJudge({
    listenerManager: lm,
    model: args.model,
    brokerUrl: args.broker,
    seenExitIps,
    // Stream mode: a clean verdict keeps its listener slot bound so the
    // broker can dial it directly via the pool entry's `proxy` URL.
    keepCleanSlots: Boolean(args.streamSource),
  });

  // Auto-scale controller.
  const scaler = createAutoScaler({
    low: args.low,
    high: args.high,
    headroom: args.headroom,
    maxWorkers: Math.min(args.maxWorkers, args.slots),
  });
  let cleanThisRun = 0;

  // Funnel counters: screened -> dead(exit-ip) -> duplicate-ip -> quota -> clean/burned.
  // Every layer is counted so the drop rate per layer is measurable (the old code
  // silently skipped duplicate-ip, hiding that layer from the funnel).
  const funnel = { screened: 0, dead: 0, duplicateIp: 0, claimError: 0, quotaReached: 0, clean: 0, burned: 0 };
  const distinctExitIps = new Set();
  // nodeName -> { slot, key } for clean verdicts whose slot stays bound (serving).
  const pinnedSlots = new Map();
  // nodeName -> provider line, kept loaded in mihomo while the node is pinned
  // (otherwise the next batch reload would drop it and its slot stops routing).
  const pinnedLines = new Map();
  // Burn-plus-unknown-requeue queue, keyed by digest string -> { uri, exitIp,
  // readyAt, tries? }. Two sources: burned (429) configs whose exit-IP refuse
  // window (retryAfter or 1h) has not elapsed (re-tested once it does), and
  // quota-unknown configs (exit IP resolved, quota probe errored e.g. upstream
  // request failed) retried after a short delay while the proxy is still alive.
  const QUOTA_UNKNOWN_RETRY_MS = 90_000;
  const QUOTA_UNKNOWN_MAX_TRIES = 2;
  const burnQueue = new Map();
  if (Array.isArray(state.burnQueue)) {
    for (const e of state.burnQueue) {
      if (e && e.digest && e.uri) {
        burnQueue.set(String(e.digest), {
          uri: e.uri,
          exitIp: e.exitIp,
          readyAt: e.readyAt,
          ...(e.tries ? { tries: e.tries } : {}),
        });
      }
    }
  }
  // Serving pins share the listener pool with screening. With an explicit
  // --max-pins the caller sizes the split; otherwise hold as many clean pins
  // as fit after reserving `max-workers` slots for screening (falling back to
  // the legacy small-pool split only when that yields fewer than 48 pins).
  // The old hard cap of 48 kept the clean pool tiny no matter how many slots
  // or clean exits were available.
  const autoPins = Math.max(1, args.slots - Math.min(args.maxWorkers, args.slots - 1));
  const maxPins = args.maxPins > 0
    ? args.maxPins
    : (autoPins >= 48 ? autoPins : Math.max(1, Math.min(48, Math.floor(args.slots / 4))));

  // Remove a clean pool entry from the local pool AND the merged broker pool
  // (used on pin eviction / TTL expiry so the broker stops dialing a slot that
  // has been released or rebound).
  function removePoolEntryEverywhere(key) {
    if (pool.nodes[key]) delete pool.nodes[key];
    if (args.mergePool) {
      try {
        const d = JSON.parse(fs.readFileSync(args.mergePool, "utf8"));
        if (d && d.nodes && d.nodes[key]) {
          delete d.nodes[key];
          const tmp = `${args.mergePool}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
          fs.renameSync(tmp, args.mergePool);
        }
      } catch { /* ignore */ }
    }
  }

  // Stream startup prune: clean entries carrying a direct slot `proxy` from a
  // previous harvester run are stale (mihomo restarts, slot bindings are gone).
  // Drop them from the local pool and the merged pool so the broker never dials
  // a rebound/empty slot.
  if (args.streamSource) {
    const portMin = args.portBase;
    const portMax = args.portBase + args.slots;
    const savedPinKeys = new Set(
      (Array.isArray(state.pins) ? state.pins : [])
        .filter((p) => p && p.name && p.uri && p.key)
        .map((p) => p.key),
    );
    const isStaleProxy = (e, key) => {
      if (savedPinKeys.has(key)) return false; // restored by restorePins()
      if (e.status !== "clean" || typeof e.proxy !== "string") return false;
      const m = e.proxy.match(/^socks5h:\/\/127\.0\.0\.1:(\d+)$/);
      if (!m) return false;
      const p = Number(m[1]);
      return p >= portMin && p < portMax;
    };
    for (const [key, e] of Object.entries(pool.nodes)) {
      if (isStaleProxy(e, key)) delete pool.nodes[key];
    }
    if (args.mergePool) {
      try {
        const d = JSON.parse(fs.readFileSync(args.mergePool, "utf8"));
        let changed = false;
        for (const [key, e] of Object.entries(d?.nodes || {})) {
          if (isStaleProxy(e, key)) {
            delete d.nodes[key];
            changed = true;
          }
        }
        if (changed) {
          const tmp = `${args.mergePool}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n");
          fs.renameSync(tmp, args.mergePool);
        }
      } catch { /* ignore */ }
    }
  }

  // Restore pinned clean slots saved by the previous run (state.pins): reload
  // their config lines into the provider, claim a slot each, and keep only
  // those that still answer through their slot. Dead pins are released and
  // dropped from the local + merged pools; survivors get the new slot proxy.
  async function restorePins() {
    const saved = (Array.isArray(state.pins) ? state.pins : []).filter((p) => p && p.name && p.uri && p.key);
    if (saved.length === 0) return;
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const run = promisify(execFile);
    try {
      await loadProviderBatched(lm, "egress", saved.map((p) => p.uri));
    } catch { /* still try claiming; claim will fail if unloaded */ }
    const outcomes = await Promise.all(
      saved.map(async (p) => {
        let slot = null;
        try {
          slot = await lm.claim({ nodeName: p.name, nodeNames: [p.name], urisByName: { [p.name]: p.uri } });
          let ok = false;
          try {
            const { stdout } = await run(
              "curl",
              ["-s", "-m", "5", "-x", `socks5h://127.0.0.1:${slot.port}`, "https://api64.ipify.org"],
              { timeout: 7000, encoding: "utf8" },
            );
            const out = String(stdout).trim();
            ok = /^\d{1,3}(\.\d{1,3}){3}$/.test(out) || (out.includes(":") && /^[0-9a-fA-F:]+$/.test(out));
          } catch { ok = false; }
          if (ok && pool.nodes[p.key]) return { p, slot, ok: true };
        } catch { /* bind failed */ }
        if (slot) { try { await lm.release(slot); } catch { /* ignore */ } }
        return { p, slot: null, ok: false };
      })
    );
    let alive = 0;
    for (const { p, slot, ok } of outcomes) {
      if (ok) {
        alive++;
        pinnedSlots.set(p.name, { slot: slot.index, key: p.key, ip: p.ip });
        pinnedLines.set(p.name, p.uri);
        pool.nodes[p.key].proxy = `socks5h://127.0.0.1:${slot.port}`;
        pool.nodes[p.key].verifiedAt = nowIso();
      } else {
        removePoolEntryEverywhere(p.key);
      }
    }
    log(`restored ${alive}/${saved.length} pinned clean exits after restart`);
    if (args.mergePool && alive > 0) mergeCleanInto(args.mergePool, pool);
  }
  await restorePins();

  function recordVerdict(v) {
    funnel.screened++;
    if (v.verdict === "duplicate-ip") {
      funnel.duplicateIp++;
      return;
    }
    if (v.stage === "claim") {
      funnel.claimError++;
      return;
    }
    if (v.stage === "exit-ip") {
      funnel.dead++; // dead proxy (exit-IP probe failed)
      return;
    }
    // Reached the quota stage.
    funnel.quotaReached++;
    if (v.exitIp) distinctExitIps.add(v.exitIp);
    if (v.verdict === "clean" && v.exitIp) {
      const key = `${v.exitIp}|${args.model}`;
      pool.nodes[key] = {
        ip: v.exitIp,
        node: v.name,
        status: "clean",
        verifiedAt: nowIso(),
        ttlMs: 6 * 60 * 60 * 1000,
        model: args.model,
        // Direct-dial URL for the broker (parallel multi-proxy mode): the
        // listener slot bound to this clean node.
        ...(v.slotPort != null ? { proxy: `socks5h://127.0.0.1:${v.slotPort}` } : {}),
      };
      if (v.slotPort != null && v.slot != null) {
        if (pinnedSlots.size >= maxPins) {
          // Evict the oldest pin: release its slot + drop its pool entry so
          // screening keeps free slots and the broker stops dialing it.
          const oldest = pinnedSlots.entries().next().value;
          if (oldest) {
            const [oldName, oldInfo] = oldest;
            pinnedSlots.delete(oldName);
            pinnedLines.delete(oldName);
            try { lm.release(oldInfo.slot); } catch { /* ignore */ }
            removePoolEntryEverywhere(oldInfo.key);
            log(`evicted pin ${oldName} (slot ${oldInfo.slot}) — pin cap ${maxPins} reached`);
          }
        }
        pinnedSlots.set(v.name, { slot: v.slot, key, ip: v.exitIp });
      }
      cleanThisRun++;
      funnel.clean++;
      // A previously burned IP that is now clean leaves the burned set.
      burnedIps.delete(v.exitIp);
    } else if (v.verdict === "burned" && v.exitIp) {
      const refuseMs = v.retryAfter ? Number(v.retryAfter) * 1000 : 60 * 60 * 1000;
      burnedIps.set(v.exitIp, Date.now() + refuseMs);
      funnel.burned++;
    }
  }

  // Release pinned serving slots whose clean pool entry is expired/gone, so a
  // long-running harvester never leaks its listener pool.
  function releaseExpiredPins() {
    if (pinnedSlots.size === 0) return;
    const now = Date.now();
    for (const [name, info] of pinnedSlots) {
      const entry = pool.nodes[info.key];
      const at = entry ? Date.parse(entry.verifiedAt || "") : NaN;
      const fresh = entry && entry.status === "clean" && Number.isFinite(at) && at + (entry.ttlMs ?? 0) > now;
      if (!fresh) {
        pinnedSlots.delete(name);
        pinnedLines.delete(name);
        try { lm.release(info.slot); } catch { /* ignore */ }
        removePoolEntryEverywhere(info.key);
        log(`released pinned slot ${info.slot} for expired clean node ${name}`);
      }
    }
  }

  // Screen UP TO n candidates this tick (not the whole pool). Bounding the
  // batch is what lets clean IPs persist + merge into the broker promptly
  // instead of sitting unsaved until a full-pool pass completes.
  async function runWorkers(n) {
    const limit = Math.min(cursor + n, ing.candidates.length);
    const workers = Array.from({ length: Math.min(n, limit - cursor) }, async () => {
      while (cursor < limit) {
        const cand = ing.candidates[cursor++];
        try {
          const v = await judge.judge(cand);
          recordVerdict(v);
          if (v.verdict !== "duplicate-ip") {
            const err = v.error ? ` err=${String(v.error).slice(0, 120)}` : "";
            log(`verdict ${v.verdict} ${v.name} exit=${v.exitIp ?? "?"} stage=${v.stage}${err}`);
          }
        } catch (e) {
          funnel.claimError++;
          log(`judge error ${cand.name}: ${String(e?.message || e)}`);
        }
      }
    });
    await Promise.all(workers);
  }

  function logFunnel() {
    log(
      `funnel: screened=${funnel.screened} dead=${funnel.dead} dupIp=${funnel.duplicateIp} ` +
      `claimErr=${funnel.claimError} quota=${funnel.quotaReached} distinctExitIps=${distinctExitIps.size} ` +
      `clean=${funnel.clean} burned=${funnel.burned}` +
      (tail ? ` offset=${committedOffset}` : "")
    );
  }

  // Snapshot still-valid burned IPs (drop expired) for state persistence.
  function burnedSnapshot() {
    const now = Date.now();
    const burned = {};
    for (const [ip, exp] of burnedIps) if (exp > now) burned[ip] = exp;
    return burned;
  }

  // Persist the cursor + wave + burned state and flush the pool + broker merge.
  function persist() {
    savePool(args.out, pool);
    if (persistState && args.stateFile) {
      const next = { cursor, waveOffset, burned: burnedSnapshot() };
      if (tail) next.offset = committedOffset;
      if (burnQueue.size > 0) {
        next.burnQueue = [...burnQueue.entries()].map(([digest, e]) => ({
          digest, uri: e.uri, exitIp: e.exitIp, readyAt: e.readyAt,
          ...(e.tries ? { tries: e.tries } : {}),
        }));
      }
      if (pinnedSlots.size > 0) {
        next.pins = [...pinnedSlots.entries()]
          .map(([name, info]) => ({ name, uri: pinnedLines.get(name), ip: info.ip, key: info.key }))
          .filter((p) => p.uri);
      }
      saveState(args.stateFile, next);
    }
    if (args.mergePool) {
      const m = mergeCleanInto(args.mergePool, pool);
      if (m > 0) log(`merged ${m} clean exits into broker pool ${args.mergePool}`);
    }
  }

  // Control loop. One tick screens up to `target` candidates, persists the
  // cursor, and merges clean exits into the broker pool.
  const tick = async () => {
    const clean = countClean(pool);
    // burnRate/demand are 0 in this standalone harness (no broker traffic yet);
    // a real deployment feeds these from broker metrics.
    const decision = scaler.tick({ clean, burnRatePerHour: 0, demand: clean < args.low ? 1 : 0 });
    log(`tick: clean=${clean} target=${decision.target} cursor=${cursor}/${ing.candidates.length} (${decision.reason})`);
    // Continuous mode keeps hunting for clean IPs even when the pool looks full:
    // clean exits burn within minutes (egress-scoped quota), so "idle" would
    // stall production. Only the legacy one-shot path scales to zero.
    const idle = decision.target === 0 && !args.continuous;
    if (idle) {
      log("idle: scaling to zero");
      persist();
      return;
    }
    await runWorkers(args.continuous ? Math.min(Math.max(decision.target, args.maxWorkers), args.slots) : decision.target);
    persist();
    logFunnel();
    log(`saved pool: clean=${countClean(pool)} total=${Object.keys(pool.nodes).length} cleanThisRun=${cleanThisRun}`);
    // Continuous mode: when the current WAVE is fully screened, advance to the
    // NEXT wave (load the next slice of the supply into the provider). This is
    // the fix for the wave-cap trap: the old code wrapped the cursor to 0 and
    // re-screened the same wave forever, never touching the rest of the supply.
    // When the whole supply is exhausted, wrap back to wave 0 (fresh proxies
    // rotate in over time; a wrapped pass can surface recovered quota).
    if (args.continuous && cursor >= ing.candidates.length) {
      const finishedClean = cleanThisRun;
      cleanThisRun = 0;
      if (advanceWave()) {
        log(`wave exhausted (${finishedClean} clean) — advancing to next wave`);
        let ok = await loadWave();
        if (!ok) {
          // This wave had no loadable candidates; try the next one.
          while (!ok && advanceWave()) ok = await loadWave();
          if (!ok) {
            log(`supply exhausted at wave @${waveOffset} — wrapping to wave 0`);
            waveOffset = 0;
            await loadWave();
          }
        }
      } else {
        log(`supply exhausted — wrapping to wave 0`);
        waveOffset = 0;
        await loadWave();
      }
      // Reset the seen set so a fresh pass can re-test IPs whose quota recovered.
      judge.resetSeen();
      if (args.stateFile) saveState(args.stateFile, { cursor, waveOffset, burned: burnedSnapshot() });
    }
  };

  if (args.streamSource) {
    // STREAMING BATCH MODE (design §5.2). Never wraps, never resetSeen: pull up
    // to --batch-size fresh lines from the tail, dedupe by the screened-hash
    // log, load the batch into the mihomo provider (bisecting around malformed
    // configs), screen with the existing judge workers, persist + merge. When
    // the supply has no fresh lines, try the retry queue, then idle (sleep) —
    // the producer keeps appending and we pick it up on the next poll.
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    log(`hash-log: ${hashLogPath} (${hashLog.size} screened)`);
    const maxWorkers = Math.max(1, Math.min(args.maxWorkers, args.slots));
    const retryPath = `${args.harvestDir}/retry.txt`;
    const attempts = new Map(); // digest -> undefined-transient attempt count
    const MAX_RETRIES = 3;
    let stopping = false;

    // Persist pool+offset BEFORE the hash log: a crash between them can only
    // lose a hash (→ re-screen) and never a clean verdict (→ never re-screen,
    // exit lost permanently). Signal-safe: flush then exit.
    const onSignal = () => {
      if (stopping) return;
      stopping = true;
      log("stream: signal received — persisting pool/offset + hash log, exiting");
      try {
        persist();
        hashLog.persist();
      } finally {
        process.exit(0);
      }
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);

    // Load + screen one batch. Only configs with a DEFINITIVE attempt are
    // hash-added (never re-screened): accepted AND judged past the claim stage
    // (exit-ip / quota verdict, dead/burned/clean/dup-ip all count). Configs
    // whose load failed (transient mihomo 503 or malformed) or whose claim
    // failed are re-queued (bounded attempts) so a transient blip cannot
    // silently discard a whole batch forever.
    async function screenFresh(batch, opts = {}) {
      const candidateLines = batch.map((c) => lm.uriWithFragment(c.uri, c.name));
      const { accepted, dropped } = await loadProviderBatched(lm, "egress", candidateLines, [...pinnedLines.values()]);
      log(`stream provider batch-load: ${accepted.length}/${candidateLines.length} accepted (${dropped} malformed dropped)`);
      // A provider reload can reset select groups; re-assert pinned serving
      // bindings so clean slots keep routing to their pinned node.
      for (const [name, info] of pinnedSlots) {
        try {
          await lm._ctrl("PUT", `/proxies/${lm.groupName(info.slot)}`, { name });
        } catch { /* ignore */ }
      }
      const acceptedSet = new Set(accepted);
      const acceptedBatch = batch.filter((c) => acceptedSet.has(lm.uriWithFragment(c.uri, c.name)));
      const verdicts = new Map();
      let idx = 0;
      let lastFlush = Date.now();
      let confirmed = 0;
      let requeued = 0;
      const workers = Array.from(
        // Pinned clean slots are held by the serving pool, so keep the
        // candidate worker count within the FREE slot count; otherwise the
        // excess workers sit in claim() waiting >4 s and fail with
        // "no free slot" (observed ~3% claimErr at 1536 workers / 41 pins).
        { length: Math.max(1, Math.min(maxWorkers - pinnedSlots.size, acceptedBatch.length)) },
        async () => {
          while (idx < acceptedBatch.length) {
            const cand = acceptedBatch[idx++];
            let v;
            try {
              v = await judge.judge({ uri: cand.uri, name: cand.name, probeTimeoutMs: opts.probeTimeoutMs });
            } catch (e) {
              v = { verdict: "unknown", stage: "claim", name: cand.name, error: String(e?.message || e) };
            }
            recordVerdict(v);
            verdicts.set(cand, v);
            // Pin the provider line for clean nodes: it must stay loaded in
            // mihomo for the pinned slot to keep serving after batch reloads.
            if (v.verdict === "clean" && v.slotPort != null) {
              pinnedLines.set(cand.name, lm.uriWithFragment(cand.uri, cand.name));
            }
            if (v.verdict !== "duplicate-ip") {
              const err = v.error ? ` err=${String(v.error).slice(0, 100)}` : "";
              log(`verdict ${v.verdict} ${cand.name} exit=${v.exitIp ?? "?"} stage=${v.stage}${err}`);
            }
            // Definitive = the judge actually ran the exit-ip/quota path.
            if (v.stage !== "claim") {
              hashLog.add(cand.digest);
              attempts.delete(cand.digest);
              confirmed++;
            }
            // Burned (429): schedule for re-test once the refuse window
            // elapses (quota may recover). Quota-unknown (live exit, probe
            // errored): retry after a short delay while the proxy is alive.
            // Clean: remove any burn schedule.
            if (v.verdict === "burned" && v.exitIp) {
              const refuseMs = v.retryAfter ? Number(v.retryAfter) * 1000 : 60 * 60 * 1000;
              burnQueue.set(String(cand.digest), {
                uri: cand.uri,
                exitIp: v.exitIp,
                readyAt: Date.now() + (Number.isFinite(refuseMs) && refuseMs > 0 ? refuseMs : 60 * 60 * 1000),
              });
            } else if (v.verdict === "unknown" && v.stage === "quota" && v.exitIp) {
              const prev = burnQueue.get(String(cand.digest));
              const tries = Math.max(prev?.tries || 0, cand.tries || 0) + 1;
              if (tries <= QUOTA_UNKNOWN_MAX_TRIES) {
                burnQueue.set(String(cand.digest), {
                  uri: cand.uri,
                  exitIp: v.exitIp,
                  readyAt: Date.now() + QUOTA_UNKNOWN_RETRY_MS,
                  tries,
                });
              }
            } else if (v.verdict === "clean") {
              burnQueue.delete(String(cand.digest));
            }
            // Mid-batch flush every ~5s: clean exits reach the broker pool as
            // soon as they're found (mergeCleanInto) and state/hashes are
            // checkpointed. committedOffset stays at the batch boundary, so a
            // crash re-reads the batch and hash-skips confirmed configs.
            if (Date.now() - lastFlush >= 5000) {
              lastFlush = Date.now();
              persist();
              hashLog.persist();
            }
          }
        }
      );
      await Promise.all(workers);

      // Unaccepted (load-failed) or claim-failed configs: bounded retry queue.
      const requeueLines = [];
      for (const c of batch) {
        const line = lm.uriWithFragment(c.uri, c.name);
        const v = acceptedSet.has(line) ? verdicts.get(c) : null;
        if (v && v.stage !== "claim") continue; // already confirmed + hashed
        const n = (attempts.get(c.digest) || 0) + 1;
        if (n >= MAX_RETRIES) {
          log(`retry-limit (${n}) for ${c.name} — marking screened`);
          hashLog.add(c.digest);
          attempts.delete(c.digest);
        } else {
          attempts.set(c.digest, n);
          requeueLines.push(c.uri);
          requeued++;
        }
      }
      if (requeueLines.length > 0) {
        fs.mkdirSync(args.harvestDir, { recursive: true });
        fs.appendFileSync(retryPath, requeueLines.join("\n") + "\n");
      }
      return { confirmed, requeued };
    }

    // A pinned clean slot can die (free proxies are short-lived). Probe each
    // pinned slot through its listener (ipify, no opencode quota spent) and
    // release dead pins + drop their pool entries so the broker stops dialing
    // them. Called between batches/idle every ~30s. One 5s timeout must NOT
    // evict a scarce clean exit (slow-but-live probes measured ~4.9s): on a
    // failed probe retry once with a 12s timeout before releasing.
    let lastPinHealth = 0;
    async function pinSlotAlive(port, timeoutSec) {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const run = promisify(execFile);
      try {
        const { stdout } = await run(
          "curl",
          ["-s", "-m", String(timeoutSec), "-x", `socks5h://127.0.0.1:${port}`, "https://api64.ipify.org"],
          { timeout: timeoutSec * 1000 + 2000, encoding: "utf8" }
        );
        const out = String(stdout).trim();
        return /^\d{1,3}(\.\d{1,3}){3}$/.test(out) || (out.includes(":") && /^[0-9a-fA-F:]+$/.test(out));
      } catch {
        return false;
      }
    }
    async function checkPinnedHealth() {
      if (pinnedSlots.size === 0) return;
      const results = await Promise.all(
        [...pinnedSlots].map(async ([name, info]) => ({
          name,
          info,
          ok: await pinSlotAlive(args.portBase + info.slot, 5),
        }))
      );
      // Second chance with a longer timeout, in PARALLEL (a sequential retry
      // loop over failing pins took 13.5 s per pin and stalled the loop).
      await Promise.all(
        results
          .filter((r) => !r.ok)
          .map(async (r) => {
            await new Promise((res) => setTimeout(res, 1500));
            r.ok = await pinSlotAlive(args.portBase + r.info.slot, 12);
          })
      );
      for (const r of results) {
        if (r.ok) continue;
        pinnedSlots.delete(r.name);
        pinnedLines.delete(r.name);
        try { lm.release(r.info.slot); } catch { /* ignore */ }
        removePoolEntryEverywhere(r.info.key);
        // A released exit must be re-detectable if its proxy revives.
        if (r.info.ip) seenExitIps.delete(r.info.ip);
        log(`pin health: released dead pin ${r.name} (slot ${r.info.slot}) after 2 failed probes`);
      }
    }

    // DNS-outage guard. If DNS breaks mid-run (systemd-resolved outage, public
    // UDP-53 blocked), mihomo cannot resolve api64.ipify.org / candidate
    // hostnames and every probe fails → a whole batch would be hash-added as
    // "dead" permanently (hash-log has no unmark). After a batch with >=500
    // fresh configs and 0 cleans, verify DNS BEFORE reading/hash-adding the next
    // batch; while DNS is dead, pause the read loop.
    let dnsSuspect = false;
    let dnsPauseLogged = false;
    const dnsAlive = async (server) => {
      const { execFile } = await import("node:child_process");
      const { promisify } = await import("node:util");
      const run = promisify(execFile);
      try {
        const { stdout } = await run("dig", ["+time=2", "+tries=1", `@${server}`, "api64.ipify.org", "A"], { timeout: 3500, encoding: "utf8" });
        return /status: NOERROR/.test(stdout || "");
      } catch { return false; }
    };
    const dnsHealthy = async () => (await dnsAlive("127.0.0.53")) || (await dnsAlive("1.1.1.1"));

    for (; ;) {
      if (stopping) break; // signal handler exits; safety
      if (pinnedSlots.size > 0 && Date.now() - lastPinHealth >= 30_000) {
        await checkPinnedHealth();
        // Stamp AFTER the check completes: the check itself can take longer
        // than the interval when pins are slow to fail, and stamping before
        // it would re-enter the check on every loop iteration and starve
        // screening.
        lastPinHealth = Date.now();
      }
      if (dnsSuspect) {
        while (!stopping && !(await dnsHealthy())) {
          if (!dnsPauseLogged) {
            log("dns-guard: DNS unhealthy after a 0-clean batch — pausing screening (no batches read / hash-added)");
            dnsPauseLogged = true;
          }
          await sleep(15_000);
        }
        if (stopping) break;
        if (dnsPauseLogged) log("dns-guard: DNS healthy again — resuming screening");
        dnsPauseLogged = false;
        dnsSuspect = false;
      }
      // Retry queue + due burn-queue entries run AHEAD of fresh batches so
      // transient claim/load failures and quota-unknown/burned exits are
      // re-tested while fresh supply keeps flowing (previously both blocks sat
      // after the `continue`s below and only ran at supply EOF — a 1,930-entry
      // burnQueue starved for as long as the supply tail was non-empty).
      let retryLines = [];
      try {
        if (fs.existsSync(retryPath)) {
          retryLines = fs
            .readFileSync(retryPath, "utf8")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          fs.writeFileSync(retryPath, "");
        }
      } catch {
        retryLines = [];
      }
      const retryBatch = [];
      for (const line of retryLines) {
        const d = digestOf(line);
        if (d === null || hashLog.has(d)) continue;
        retryBatch.push({ uri: line, name: nodeNameFor(line, retryBatch.length), digest: d });
        if (retryBatch.length >= args.batchSize) break;
      }
      if (retryBatch.length > 0) {
        log(`retry batch: ${retryBatch.length} queued configs (offset ${tail.offset})`);
        const r = await screenFresh(retryBatch);
        log(`retry batch result: confirmed=${r.confirmed} requeued=${r.requeued}`);
        persist();
        hashLog.persist();
        logFunnel();
        continue;
      }

      // Recheck queue: previously-dead configs re-tested after a delay (a
      // dead proxy at first screening is not permanently dead — free proxies
      // flap). Lines are NOT skipped by hashLog, so a survivor re-enters as a
      // fresh clean exit. supply-loop / an operator drops lines into
      // <harvestDir>/recheck.txt.
      let recheckLines = [];
      try {
        const recheckPath = `${args.harvestDir}/recheck.txt`;
        if (fs.existsSync(recheckPath)) {
          recheckLines = fs
            .readFileSync(recheckPath, "utf8")
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
          fs.rmSync(recheckPath, { force: true });
          log(`recheck: read ${recheckLines.length} lines from ${recheckPath}`);
        }
      } catch (e) {
        recheckLines = [];
        log(`recheck: read error: ${String(e?.message || e)}`);
      }
      const recheckBatch = [];
      for (const line of recheckLines) {
        const norm = normalizeConfigLine(line);
        if (!norm) continue;
        const d = digestOf(norm);
        if (d === null) continue;
        recheckBatch.push({ uri: norm, name: nodeNameFor(norm, recheckBatch.length), digest: d });
        if (recheckBatch.length >= args.batchSize) break;
      }
      if (recheckBatch.length > 0) {
        log(`recheck batch: ${recheckBatch.length} dead configs re-tested`);
        // Longer 6s probe: slower live exits shouldn't be re-killed by 4s timeout.
        const r = await screenFresh(recheckBatch, { probeTimeoutMs: 6000 });
        log(`recheck batch result: confirmed=${r.confirmed} requeued=${r.requeued}`);
        persist();
        hashLog.persist();
        logFunnel();
        continue;
      }

      // Due burn-queue entries: exit IPs whose 429 refuse window elapsed are
      // re-testable (quota recovers). Re-test them WITHOUT the hash-log skip —
      // a recycled clean source that needs no new supply.
      const nowMs = Date.now();
      const dueBatch = [];
      for (const [digest, e] of burnQueue) {
        if (!(e.readyAt <= nowMs)) continue;
        burnQueue.delete(digest);
        dueBatch.push({ uri: e.uri, name: nodeNameFor(e.uri, dueBatch.length), digest: BigInt(digest), tries: e.tries || 0 });
        if (dueBatch.length >= args.batchSize) break;
      }
      if (dueBatch.length > 0) {
        log(`burn-requeue batch: ${dueBatch.length} due exit(s) ready for re-test`);
        // Small batch: use the longer 6s exit-ip probe so slow-but-live exits
        // (measured ~4.9s) aren't falsely declared dead by the 4s bulk timeout.
        const r = await screenFresh(dueBatch, { probeTimeoutMs: 6000 });
        log(`burn-requeue batch result: confirmed=${r.confirmed} requeued=${r.requeued}`);
        persist();
        hashLog.persist();
        logFunnel();
        continue;
      }

      const lines = tail.readNew({ limit: args.batchSize });
      const fresh = [];
      let skippedUnsupported = 0;
      for (const raw of lines) {
        const line = normalizeConfigLine(raw);
        if (!line) continue;
        const d = digestOf(line);
        if (d === null) continue;
        if (hashLog.has(d)) continue;
        // Stream mode bypasses ingestSource, so apply the same allowlist +
        // poison filter here: unsupported schemes (ss/socks4/https/wireguard…)
        // and known mihomo-poison lines can never load, so mark them screened
        // (never re-read) and keep them out of the provider.
        if (!isSupportedConfigLine(line)) {
          hashLog.add(d);
          skippedUnsupported++;
          continue;
        }
        fresh.push({ uri: line, name: nodeNameFor(line, fresh.length), digest: d });
      }
      if (skippedUnsupported > 0) {
        log(`stream: skipped ${skippedUnsupported} unsupported/poison line(s) (marked screened)`);
      }
      if (fresh.length > 0) {
        log(`stream batch: ${fresh.length} fresh of ${lines.length} read (offset ${tail.offset})`);
        const cleanBefore = funnel.clean;
        const r = await screenFresh(fresh);
        const cleanDelta = funnel.clean - cleanBefore;
        log(`stream batch result: confirmed=${r.confirmed} requeued=${r.requeued}`);
        if (fresh.length >= 500 && cleanDelta === 0) dnsSuspect = true;
        // Batch complete: commit the read offset, then persist pool/state and
        // the hash log. Order matters: pool+state first (never lose a clean
        // verdict), hashes second (a crash in between costs a re-screen at
        // worst, never a lost clean exit).
        committedOffset = tail.offset;
        releaseExpiredPins();
        persist();
        hashLog.persist();
        logFunnel();
        continue;
      }
      if (lines.length > 0) {
        // Duplicate-only batch: all already screened; commit + persist.
        committedOffset = tail.offset;
        releaseExpiredPins();
        persist();
        continue;
      }

      persist();
      hashLog.persist();
      await sleep(args.idleMs);
    }
  }

  if (args.once) {
    await tick();
    return;
  }
  // Continuous mode runs ticks back-to-back with NO idle gap so it keeps
  // hunting for clean IPs at full throughput. (An earlier version slept
  // args.interval between ticks, which halved the screening rate.)
  if (args.continuous) {
    for (; ;) {
      await tick();
    }
  }
  await tick();
  setInterval(tick, args.interval);
}

main().catch((e) => {
  log("fatal:", String(e?.stack || e));
  process.exit(1);
});
