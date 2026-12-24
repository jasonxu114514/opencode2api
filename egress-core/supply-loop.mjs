#!/usr/bin/env node
// Unified supply loop orchestrator (design §5.1, 2026-12-23).
//
// Two independent rhythms so fetching never blocks screening:
//
//   PRODUCER (this loop):
//     1. DISCOVER  scrape.mjs --if-needed --emit-links -> links.txt (top-up)
//     2. FETCH     fetch-subscriptions.mjs on the next link slice -> snapshot
//     3. APPEND    fresh configs -> supply.txt (strictly append-only)
//     4. sleep cycle-interval, repeat
//
//   CONSUMER (spawned ONCE, not awaited per cycle):
//     harvester.mjs --stream-source supply.txt --batch-size N
//     tails the supply by byte offset, screens in batches, merges clean exits
//     into the broker pool, idles when the supply has no fresh rows.
//     The loop monitors the child and restarts it on crash.
//
// State dir (persistent — NOT /tmp, which is wiped on reboot):
//   links.txt, supply.txt, snapshot.txt, links-slice.txt, loop.json,
//   vpn-proxies-seed.txt, appended.hashes.bin, harvester.log, harvest-pool.json,
//   harvester-state.json (+ .hashes.bin), discovery-out/
//
// Usage:
//   node egress-core/supply-loop.mjs [--state-dir DIR] [--once] [--no-harvester]
//
// Builtins only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { digestOf, createHashLog } from "./hash-log.mjs";
import { isSupportedConfigLine } from "./harvest-ingest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LINKS_SEED =
  "/home/gfardad/projects/great-proxy/harvest/discovered-20261217/subscriptions.txt";
const DEFAULT_MANUAL_SUPPLY = "/tmp/vpn-proxies.txt";
const DEFAULT_MERGE_POOL = "/home/gfardad/.local/state/native-free/clean-exit.json";

function nowIso() {
  return new Date().toISOString();
}
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function log(...a) {
  console.error(`[${nowIso()}]`, ...a);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cheap DNS liveness probe (dig exit/output). Returns true on status NOERROR.
function dnsProbe(server, host, timeoutSec = 2, port = null) {
  try {
    const argv = ["+time=" + timeoutSec, "+tries=1", "@" + server, ...(port ? ["-p", String(port)] : []), host, "A"];
    const r = spawnSync("dig", argv, {
      timeout: (timeoutSec + 1) * 1000,
      encoding: "utf8",
    });
    return /status: NOERROR/.test(r.stdout || "");
  } catch {
    return false;
  }
}

function parseArgs(argv) {
  const home = process.env.HOME || os.homedir();
  const args = {
    stateDir: path.join(home, ".local", "state", "egress-supply-loop"),
    linksSeed: DEFAULT_LINKS_SEED,
    manualSupply: DEFAULT_MANUAL_SUPPLY,
    cycleInterval: 10 * 60 * 1000,
    discoveryInterval: 6 * 60 * 60 * 1000,
    discoveryMaxRepos: 50,
    discoveryMaxSubs: 300,
    discoveryConcurrency: 8,
    discoverySeeds: "",
    discoverySearchPages: 2,
    discoverySearchRepos: 250,
    telegramChannels: "",
    telegramInterval: 5 * 60 * 1000,
    telegramConcurrency: 8,
    hotInterval: 5 * 60 * 1000,
    hotSlices: 6,
    sliceYieldInterval: 10 * 60 * 1000,
    sliceRecheckMs: 90 * 60 * 1000,
    proxyListsInterval: 10 * 60 * 1000,
    freshChurnCooldownMs: 10 * 60 * 1000,
    discoveryConfigIngest: false,
    linkSlice: 2000,
    fetchConcurrency: 10,
    fetchTimeout: 6000,
    fetchRetries: 0,
    fetchRecoveryConcurrency: 12,
    fetchRecoveryTimeout: 8000,
    fetchRecoveryBackoffMs: 15000,
    fetchRecoveryMaxMs: 120000,
    fetchFailBackoffMs: 60000,
    dnsCheckInterval: 60000,
    fetchIface: "",
    // Throne's local mixed proxy: works even when host DNS/TUN routing is
    // broken (curl -x hands the hostname to the proxy). Defaulting it keeps
    // the working fetch fallback across restarts that don't pass the flag.
    fetchProxy: "http://127.0.0.1:2080",
    // SO_MARK 0x2024 direct path: curl via LD_PRELOAD shim bypasses Throne's
    // nft redirect (main -> eth0 direct). Primary fetch path.
    fetchMark: 0x2024,
    fetchMarkShim: "/home/gfardad/.local/state/egress-supply-loop/so-mark.so",
    slots: 64,
    portBase: 57000,
    maxPins: 0,
    harvestController: "http://127.0.0.1:19931",
    batchSize: 10000,
    batchLoadCap: 4000,
    maxWorkers: 64,
    broker: "http://127.0.0.1:18790",
    mergePool: DEFAULT_MERGE_POOL,
    model: "deepseek-v4.1-flash-free",
    idleMs: 5000,
    noHarvester: false,
    skipDiscovery: false,
    once: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--state-dir") args.stateDir = argv[++i];
    else if (a === "--links-seed") args.linksSeed = argv[++i];
    else if (a === "--manual-supply") args.manualSupply = argv[++i];
    else if (a === "--cycle-interval") args.cycleInterval = Number(argv[++i]);
    else if (a === "--discovery-interval") args.discoveryInterval = Number(argv[++i]);
    else if (a === "--discovery-max-repos") args.discoveryMaxRepos = Number(argv[++i]);
    else if (a === "--discovery-max-subs") args.discoveryMaxSubs = Number(argv[++i]);
    else if (a === "--discovery-concurrency") args.discoveryConcurrency = Number(argv[++i]);
    else if (a === "--discovery-seeds") args.discoverySeeds = argv[++i];
    else if (a === "--discovery-search-pages") args.discoverySearchPages = Number(argv[++i]);
    else if (a === "--discovery-search-repos") args.discoverySearchRepos = Number(argv[++i]);
    else if (a === "--telegram-channels") args.telegramChannels = argv[++i];
    else if (a === "--telegram-interval") args.telegramInterval = Number(argv[++i]);
    else if (a === "--telegram-concurrency") args.telegramConcurrency = Number(argv[++i]);
    else if (a === "--hot-interval") args.hotInterval = Number(argv[++i]);
    else if (a === "--hot-slices") args.hotSlices = Number(argv[++i]);
    else if (a === "--slice-yield-interval") args.sliceYieldInterval = Number(argv[++i]);
    else if (a === "--slice-recheck-ms") args.sliceRecheckMs = Number(argv[++i]);
    else if (a === "--proxy-lists-interval") args.proxyListsInterval = Number(argv[++i]);
    else if (a === "--fresh-churn-cooldown-ms") args.freshChurnCooldownMs = Number(argv[++i]);
    else if (a === "--discovery-config-ingest") args.discoveryConfigIngest = true;
    else if (a === "--link-slice") args.linkSlice = Number(argv[++i]);
    else if (a === "--fetch-concurrency") args.fetchConcurrency = Number(argv[++i]);
    else if (a === "--fetch-timeout") args.fetchTimeout = Number(argv[++i]);
    else if (a === "--fetch-retries") args.fetchRetries = Number(argv[++i]);
    else if (a === "--fetch-recovery-concurrency") args.fetchRecoveryConcurrency = Number(argv[++i]);
    else if (a === "--fetch-recovery-timeout") args.fetchRecoveryTimeout = Number(argv[++i]);
    else if (a === "--fetch-recovery-backoff-ms") args.fetchRecoveryBackoffMs = Number(argv[++i]);
    else if (a === "--fetch-recovery-max-ms") args.fetchRecoveryMaxMs = Number(argv[++i]);
    else if (a === "--fetch-fail-backoff-ms") args.fetchFailBackoffMs = Number(argv[++i]);
    else if (a === "--dns-check-interval") args.dnsCheckInterval = Number(argv[++i]);
    else if (a === "--fetch-iface") args.fetchIface = argv[++i];
    else if (a === "--fetch-proxy") args.fetchProxy = argv[++i];
    else if (a === "--fetch-mark") args.fetchMark = Number(argv[++i]);
    else if (a === "--fetch-mark-shim") args.fetchMarkShim = argv[++i];
    else if (a === "--slots") args.slots = Number(argv[++i]);
    else if (a === "--port-base") args.portBase = Number(argv[++i]);
    else if (a === "--harvest-controller") args.harvestController = argv[++i];
    else if (a === "--batch-size") args.batchSize = Number(argv[++i]);
    else if (a === "--batch-load-cap") args.batchLoadCap = Number(argv[++i]);
    else if (a === "--max-workers") args.maxWorkers = Number(argv[++i]);
    else if (a === "--max-pins") args.maxPins = Number(argv[++i]);
    else if (a === "--broker") args.broker = argv[++i];
    else if (a === "--merge-pool") args.mergePool = argv[++i];
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--idle-ms") args.idleMs = Number(argv[++i]);
    else if (a === "--no-harvester") args.noHarvester = true;
    else if (a === "--skip-discovery") args.skipDiscovery = true;
    else if (a === "--once") args.once = true;
    else throw new Error("unknown arg " + a);
  }
  return args;
}

function readLines(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// Append only the lines whose config hash is not already in `appendSet`.
// Returns the number of lines appended.
function appendFresh(supplyPath, lines, appendSet) {
  const fresh = [];
  for (const line of lines) {
    // Keep non-loadable lines (ss/socks4/https/wireguard/poison) out of the
    // supply entirely: the harvester's allowlist would skip them anyway.
    if (!isSupportedConfigLine(line)) continue;
    const d = digestOf(line);
    if (d === null) continue;
    if (appendSet.has(d)) continue;
    appendSet.add(d);
    fresh.push(line);
  }
  if (fresh.length === 0) return 0;
  fs.appendFileSync(supplyPath, fresh.join("\n") + "\n");
  appendSet.persist();
  return fresh.length;
}

function runNode(script, argv, { stdio = "inherit" } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...argv], { stdio });
    // Drain pipes so children can never block on a full pipe; capture tails of
    // BOTH streams: scrape prints its success summary to stdout ("free-egress:
    // N providers, ...") while warnings/fatal go to stderr; fetch-subscriptions
    // prints "done: ..." to stderr.
    let tail = ""; // stderr
    let outTail = ""; // stdout
    if (Array.isArray(stdio)) {
      if (child.stdout) {
        child.stdout.on("data", (d) => {
          outTail = (outTail + d.toString()).slice(-4000);
        });
      }
      if (child.stderr) {
        child.stderr.on("data", (d) => {
          tail = (tail + d.toString()).slice(-4000);
        });
      }
    }
    child.on("close", (code, signal) => {
      // scrape / fetch-subscriptions terminate via SIGKILL after logging their
      // summary (Node v26.15.1: process.exit() hangs while a TLS fetch is
      // pending), so accept SIGKILL ONLY when the real success summary is
      // present AND there is no fatal error. Never treat "free-egress: fatal:"
      // or stderr warnings as success.
      const fatal = /\bfatal:/i.test(tail) || /\bfatal:/i.test(outTail);
      const summaryOk =
        signal === "SIGKILL" &&
        !fatal &&
        (/^free-egress: \d+ providers, /m.test(outTail) ||
          /"skipped":\s*true/.test(outTail) ||
          /\bdone: \d+ alive \/ \d+ dead links\b/.test(tail));
      const ok = !fatal && (code === 0 || summaryOk);
      const base = path.basename(script);
      const lastLines = (s, n = 2) => s.trim().split(/\r?\n/).filter((l) => l.trim()).slice(-n).join(" | ");
      if (!ok) {
        if (tail) log(`  child(${base}) stderr tail: ${tail.slice(-600)}`);
        if (outTail) log(`  child(${base}) stdout tail: ${outTail.slice(-300)}`);
      } else {
        const summarySrc = outTail.trim() ? outTail : tail;
        if (summarySrc.trim()) log(`  ${base}: ${lastLines(summarySrc)}`);
      }
      resolve(ok ? 0 : (code ?? 1));
    });
    child.on("error", () => resolve(1));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const stateDir = args.stateDir;
  fs.mkdirSync(stateDir, { recursive: true });

  const loopPidPath = path.join(stateDir, "loop.pid");
  const harvesterPidPath = path.join(stateDir, "harvester.pid");

  // --- singleton guard: one loop per state dir ------------------------------
  // Two loops on the same state dir would spawn two harvesters racing on the
  // same supply/hash-log/state files and the same mihomo controller ports.
  if (fs.existsSync(loopPidPath)) {
    const oldPid = Number(fs.readFileSync(loopPidPath, "utf8").trim());
    if (oldPid && oldPid !== process.pid && isAlive(oldPid)) {
      log(`refusing to start: another supply-loop (pid ${oldPid}) holds ${stateDir}`);
      process.exit(1);
    }
  }
  fs.writeFileSync(loopPidPath, `${process.pid}\n`);

  const linksPath = path.join(stateDir, "links.txt");
  const supplyPath = path.join(stateDir, "supply.txt");
  const snapshotPath = path.join(stateDir, "snapshot.txt");
  const slicePath = path.join(stateDir, "links-slice.txt");
  const loopJsonPath = path.join(stateDir, "loop.json");
  const appendedLogPath = path.join(stateDir, "appended.hashes.bin");
  const manualSeedPath = path.join(stateDir, "vpn-proxies-seed.txt");
  const harvesterLogPath = path.join(stateDir, "harvester.log");
  const harvesterOut = path.join(stateDir, "harvest-pool.json");
  const harvesterState = path.join(stateDir, "harvester-state.json");
  const discoveryOut = path.join(stateDir, "discovery-out");

  // --- init: links.txt (seed + growing list) --------------------------------
  if (!fs.existsSync(linksPath)) {
    const seedLinks = readLines(args.linksSeed);
    fs.writeFileSync(linksPath, seedLinks.length ? seedLinks.join("\n") + "\n" : "");
    log(`links.txt seeded with ${seedLinks.length} links from ${args.linksSeed}`);
  } else {
    // Top up links.txt from the seed list (dedupe).
    const existing = new Set(readLines(linksPath));
    const seedLinks = readLines(args.linksSeed).filter((l) => !existing.has(l));
    if (seedLinks.length > 0) {
      fs.appendFileSync(linksPath, seedLinks.join("\n") + "\n");
      log(`links.txt topped up with ${seedLinks.length} seed links`);
    }
  }

  // --- init: supply.txt (append-only) + manual seed (once) ------------------
  if (!fs.existsSync(supplyPath)) fs.writeFileSync(supplyPath, "");
  const loop = loadJson(loopJsonPath, {
    linkCursor: 0,
    lastDiscovery: 0,
    cycles: 0,
    manualSeedLines: 0,
    appendedTotal: 0,
  });
  const appendSet = createHashLog({ path: appendedLogPath, maxEntries: 5_000_000 });

  // Copy the manual supply to a persistent path (so a reboot doesn't silently
  // drop it) and append it to supply.txt ONCE (tracked by manualSeedLines).
  let manualLines = [];
  if (fs.existsSync(args.manualSupply)) {
    if (!fs.existsSync(manualSeedPath)) fs.copyFileSync(args.manualSupply, manualSeedPath);
    manualLines = readLines(manualSeedPath);
  } else if (fs.existsSync(manualSeedPath)) {
    manualLines = readLines(manualSeedPath);
  } else {
    log(`WARN: manual supply ${args.manualSupply} and persistent seed ${manualSeedPath} both missing`);
  }
  if (manualLines.length > loop.manualSeedLines) {
    const todo = manualLines.slice(loop.manualSeedLines);
    const n = appendFresh(supplyPath, todo, appendSet);
    loop.manualSeedLines = manualLines.length;
    log(`manual supply: appended ${n} fresh of ${todo.length} new seed lines to supply.txt`);
  }

  // --- consumer: spawn harvester ONCE as a long-running stream child --------
  let harvesterChild = null;
  let shuttingDown = false;

  // A SIGKILLed/crashed loop leaves its detached harvester child alive on the
  // same supply/state/ports. Terminate the recorded PID before spawning a new
  // one so two harvesters never race on the same files.
  const stopStrayHarvester = async () => {
    if (!fs.existsSync(harvesterPidPath)) return;
    const pid = Number(fs.readFileSync(harvesterPidPath, "utf8").trim());
    if (isAlive(pid)) {
      log(`terminating stray harvester pid ${pid} from a previous loop`);
      try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
      for (let i = 0; i < 30 && isAlive(pid); i++) await sleep(100);
      if (isAlive(pid)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      }
    }
    try { fs.rmSync(harvesterPidPath, { force: true }); } catch { /* ignore */ }
  };

  const startHarvester = () => {
    const harvesterArgs = [
      "--stream-source", supplyPath,
      "--batch-size", String(args.batchSize),
      "--batch-load-cap", String(args.batchLoadCap),
      "--max-workers", String(args.maxWorkers),
      "--slots", String(args.slots),
      "--port-base", String(args.portBase),
      ...(args.maxPins > 0 ? ["--max-pins", String(args.maxPins)] : []),
      "--harvest-controller", args.harvestController,
      "--harvest-dir", path.join(stateDir, "harvester"),
      "--out", harvesterOut,
      "--state-file", harvesterState,
      "--screened-log", path.join(stateDir, "screened-hashes.bin"),
      "--merge-pool", args.mergePool,
      "--broker", args.broker,
      "--model", args.model,
      "--idle-ms", String(args.idleMs),
    ];
    const logFd = fs.openSync(harvesterLogPath, "a");
    const child = spawn(process.execPath, [path.join(HERE, "harvester.mjs"), ...harvesterArgs], {
      stdio: ["ignore", logFd, logFd],
      detached: true,
    });
    child._logFd = logFd;
    fs.writeFileSync(harvesterPidPath, `${child.pid}\n`);
    child.on("exit", (code, signal) => {
      log(`harvester child exited (code=${code} signal=${signal})`);
      harvesterChild = null;
      try {
        if (Number(fs.readFileSync(harvesterPidPath, "utf8").trim()) === child.pid) {
          fs.rmSync(harvesterPidPath, { force: true });
        }
      } catch { /* ignore */ }
      if (!shuttingDown && !args.once) {
        log("restarting harvester child in 2s...");
        setTimeout(() => {
          if (!shuttingDown) harvesterChild = startHarvester();
        }, 2000);
      }
    });
    return child;
  };
  if (!args.noHarvester && !args.once) {
    await stopStrayHarvester();
    harvesterChild = startHarvester();
    log(`spawned harvester (pid ${harvesterChild.pid}) streaming ${supplyPath}`);
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    saveJsonAtomic(loopJsonPath, loop);
    const childPid = harvesterChild && harvesterChild.pid;
    if (childPid) {
      try { process.kill(childPid, "SIGTERM"); } catch { /* gone */ }
      // Give the harvester a moment to persist pool + hash log before exiting.
      for (let i = 0; i < 25 && isAlive(childPid); i++) await sleep(100);
      if (isAlive(childPid)) {
        try { process.kill(childPid, "SIGKILL"); } catch { /* gone */ }
      }
    }
    try { fs.rmSync(harvesterPidPath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(loopPidPath, { force: true }); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // DNS watchdog: public resolvers get blocked/throttled intermittently and
  // systemd-resolved has died of EMFILE before. Every dnsCheckInterval check
  // the local stub and a public resolver; if BOTH fail, restart
  // systemd-resolved (this process is root via sudo) and log the outcome.
  let dnsWatchBusy = false;
  let dnsWasDown = false;
  const dnsTimer = setInterval(async () => {
    if (dnsWatchBusy || shuttingDown) return;
    dnsWatchBusy = true;
    try {
      const localOk = dnsProbe("127.0.0.53", "example.com");
      // The DNS-over-TCP forwarder (127.0.0.1:5053) is the real upstream now.
      // Only restart resolved if the stub is dead AND the forwarder works —
      // when the forwarder itself fails the upstream path is down and a
      // resolved restart cannot help.
      const fwdOk = localOk || dnsProbe("127.0.0.1", "example.com", 2, "5053");
      if (!localOk && fwdOk) {
        if (!dnsWasDown) log("dns-watchdog: local stub dead but DNS forwarder answers — restarting systemd-resolved");
        dnsWasDown = true;
        try {
          spawnSync("systemctl", ["restart", "systemd-resolved"], { timeout: 15000 });
        } catch { /* ignore */ }
        const after = dnsProbe("127.0.0.53", "example.com");
        log(`dns-watchdog: after systemd-resolved restart localOk=${after}`);
      } else if (!localOk && !fwdOk) {
        if (!dnsWasDown) log("dns-watchdog: local stub AND DNS forwarder dead — restarting dns-tcp-fwd (if systemd unit) and not resolved");
        dnsWasDown = true;
        try { spawnSync("systemctl", ["start", "dns-tcp-fwd"], { timeout: 10000 }); } catch { /* ignore */ }
      } else if (dnsWasDown) {
        dnsWasDown = false;
        log("dns-watchdog: DNS healthy again");
      }
    } finally {
      dnsWatchBusy = false;
    }
  }, args.dnsCheckInterval);
  if (dnsTimer.unref) dnsTimer.unref();

  // Rank 4000-link walk slices by observed fresh yield (appends.jsonl records
  // one row per walk slice with its ending linkCursor). The hot-lane re-fetches
  // the top slices every --hot-interval instead of waiting for a full walk
  // (walks take ~25-30 min; big aggregators update more often than that).
  function computeHotSliceStarts(usableLen) {
    const maxStarts = Math.max(1, args.hotSlices);
    // Preferred: clean-yield ranking from slice-yield.json (funnel counters
    // attributed to appends byte ranges). With burned-IP saturation, fresh
    // volume alone picks dead/burned-heavy slices; clean-per-1k is the KPI.
    try {
      const syPath = path.join(stateDir, "slice-yield.json");
      if (fs.existsSync(syPath)) {
        const sy = JSON.parse(fs.readFileSync(syPath, "utf8"));
        const ranked = (Array.isArray(sy.slices) ? sy.slices : [])
          .filter((s) => s && typeof s.sliceStart === "number" && s.sliceStart < usableLen && s.screened >= 500 && s.clean >= 1)
          .map((s) => ({ s, score: (s.clean + 0.5) / (s.screened + 2000) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, maxStarts)
          .map((x) => x.s.sliceStart);
        if (ranked.length > 0) return ranked;
      }
    } catch { /* fall through to fresh ranking */ }
    // Fallback: rank 4000-link walk slices by observed fresh yield
    // (appends.jsonl records one row per walk slice with its ending linkCursor).
    const byBin = new Map();
    try {
      const rows = fs.readFileSync(path.join(stateDir, "appends.jsonl"), "utf8").split(/\r?\n/).filter(Boolean);
      for (const raw of rows) {
        let r;
        try { r = JSON.parse(raw); } catch { continue; }
        if (typeof r.linkCursor !== "number" || !(r.fresh > 0)) continue;
        if (r.linkCursor < args.linkSlice) continue; // skip wrap rows
        const bin = Math.floor((r.linkCursor - args.linkSlice) / args.linkSlice);
        byBin.set(bin, (byBin.get(bin) || 0) + r.fresh);
      }
    } catch { return []; }
    return [...byBin.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxStarts)
      .map(([bin]) => bin * args.linkSlice)
      .filter((s) => s < usableLen);
  }

  // Zero-clean slices (screened >= 3000, clean == 0, burned >= 3) are skipped
  // by the walk with a cooldown: a skipped slice produces no appends, so its
  // slice-yield stats would stay frozen forever — after --slice-recheck-ms
  // (default 90 min) it is re-probed once (loop.sliceRecheckAt) so upstream
  // revival can't be excluded permanently.
  function badSliceStarts() {
    const bad = new Map();
    try {
      const syPath = path.join(stateDir, "slice-yield.json");
      if (!fs.existsSync(syPath)) return bad;
      const sy = JSON.parse(fs.readFileSync(syPath, "utf8"));
      for (const s of (sy.slices || [])) {
        if (s && typeof s.sliceStart === "number" && s.screened >= 3000 && s.clean === 0 && s.burned >= 3) bad.set(s.sliceStart, s);
      }
    } catch { /* ignore */ }
    return bad;
  }

  // Fresh-churn ranking: slices that produced the most fresh configs in the
  // last 2h (refetch cadence lane; e.g. slice 28000 generated 25-99k fresh per
  // refetch). Alternated with the clean-yield ranking in the hot lane.
  // Slices whose latest fresh append is within --fresh-churn-cooldown-ms
  // (default 10 min) are excluded so the lane rotates to the NEXT churn slice
  // instead of re-fetching a slice that just returned its fresh.
  function computeFreshHotStarts(usableLen) {
    const maxStarts = Math.max(1, args.hotSlices);
    const byStart = new Map();
    const lastTs = new Map();
    const since = Date.now() - 2 * 60 * 60 * 1000;
    const cooldownMs = args.freshChurnCooldownMs;
    try {
      const rows = fs.readFileSync(path.join(stateDir, "appends.jsonl"), "utf8").split(/\r?\n/).filter(Boolean);
      for (const raw of rows) {
        let r;
        try { r = JSON.parse(raw); } catch { continue; }
        if (!r || typeof r.sliceStart !== "number") continue;
        const t = Date.parse(r.ts);
        if (!(t >= since)) continue;
        // Record last-fetch time for EVERY fetch of this slice, including
        // zero-fresh results — otherwise a churn refetch that returns 0 fresh
        // never starts its cooldown and stays top by 2h fresh sum, getting
        // re-picked on the next hot-fresh turn.
        lastTs.set(r.sliceStart, Math.max(lastTs.get(r.sliceStart) || 0, t));
        if (r.fresh > 0) byStart.set(r.sliceStart, (byStart.get(r.sliceStart) || 0) + r.fresh);
      }
    } catch { return []; }
    const now = Date.now();
    return [...byStart.entries()]
      .filter(([s]) => now - (lastTs.get(s) || 0) >= cooldownMs)
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxStarts)
      .map(([s]) => s)
      .filter((s) => s < usableLen);
  }

  // --- producer loop ---------------------------------------------------------
  for (; ;) {
    // 1. DISCOVER: top up links.txt from GitHub (on the slower interval).
    const now = Date.now();
    if (!args.skipDiscovery && now - (loop.lastDiscovery || 0) >= args.discoveryInterval) {
      log("discovery: running scrape.mjs --if-needed --emit-links ...");
      const usableLinkCount = () =>
        readLines(linksPath).filter((l) => !/\.ovpn(\?|$)/i.test(l)).length;
      const linksBeforeDiscovery = usableLinkCount();
      const seedsCandidates = [
        args.discoverySeeds,
        path.join(args.stateDir, "discovery-seeds.txt"),
        path.join(HERE, "discovery", "seeds.txt"),
      ].filter(Boolean);
      const seedsPath = seedsCandidates.find((p) => fs.existsSync(p)) || "";
      const queriesPerRun = Math.max(1, Math.ceil(args.discoverySearchRepos / 100));
      const searchRotation = (loop.discoveryRuns || 0) * queriesPerRun;
      const doScrape = async (iface, tag, proxy = "") => {
        const code = await runNode(
          path.join(HERE, "discovery", "scrape.mjs"),
          [
            "--out", discoveryOut, "--if-needed",
            "--min-interval-ms", String(args.discoveryInterval),
            "--max-repos", String(args.discoveryMaxRepos),
            "--max-subs", String(args.discoveryMaxSubs),
            "--search-pages", String(args.discoverySearchPages),
            "--search-repos", String(args.discoverySearchRepos),
            "--search-rotation", String(searchRotation),
            "--concurrency", String(args.discoveryConcurrency),
            "--timeout-ms", "8000",
            "--emit-links", linksPath,
            "--emit-configs", path.join(discoveryOut, "configs.txt"),
            ...(seedsPath ? ["--seeds", seedsPath] : []),
            ...(iface ? ["--iface", iface] : []),
            ...(proxy ? ["--proxy", proxy] : []),
          ],
          { stdio: ["ignore", "pipe", "pipe"] }
        ).catch(() => 1);
        let providers = 0;
        try {
          const rep = JSON.parse(fs.readFileSync(path.join(discoveryOut, "report.json"), "utf8"));
          providers = Array.isArray(rep.providers) ? rep.providers.length : 0;
        } catch { /* ignore */ }
        log(`discovery${tag}: scrape exit=${code} providers=${providers}`);
        return { code, providers };
      };
      // Direct first; fall back to the local proxy (resolves hostnames on the
      // proxy side) and finally to the tunnel interface.
      let d = await doScrape("", "");
      if ((d.providers === 0 || d.code !== 0) && args.fetchProxy) {
        log(`discovery: direct path failed (exit=${d.code} providers=${d.providers}) — retrying via proxy ${args.fetchProxy}`);
        d = await doScrape("", "(proxy)", args.fetchProxy);
      }
      if ((d.providers === 0 || d.code !== 0) && args.fetchIface) {
        log(`discovery: direct path failed — retrying via ${args.fetchIface}`);
        d = await doScrape(args.fetchIface, "(fallback)");
      }
      if (d.code !== 0) {
        // Real failure (fatal error / usage error): keep the rotation slot and
        // do not consume the full discovery interval — retry in 2 minutes.
        log(`discovery: FAILED (exit=${d.code} providers=${d.providers}) — retrying in 2 min, rotation range kept`);
        loop.lastDiscovery = Date.now() - args.discoveryInterval + 120000;
        saveJsonAtomic(loopJsonPath, loop);
      } else {
        const linksAfterDiscovery = usableLinkCount();
        if (linksAfterDiscovery > linksBeforeDiscovery) {
          // New links land at the END of links.txt; jump the fetch cursor to the
          // first new link so fresh sources are fetched immediately instead of
          // after another full pass over the (dedupe-exhausted) older list.
          loop.linkCursor = linksBeforeDiscovery;
          log(`discovery: +${linksAfterDiscovery - linksBeforeDiscovery} new links — fetch cursor -> ${linksBeforeDiscovery}`);
        }
        // Ingest materialized configs only when explicitly enabled: measured
        // 13,785 fresh discovery configs → 0 clean / 13.8k screened (0/1k),
        // so by default skip this and keep screening capacity for productive
        // sources; remove the staged file either way.
        const discCfgPath = path.join(discoveryOut, "configs.txt");
        try {
          if (fs.existsSync(discCfgPath)) {
            if (args.discoveryConfigIngest) {
              const discLines = readLines(discCfgPath);
              const before = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : 0;
              const discFresh = appendFresh(supplyPath, discLines, appendSet);
              const after = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : before;
              if (discFresh > 0) {
                loop.appendedTotal = (loop.appendedTotal || 0) + discFresh;
                try {
                  fs.appendFileSync(
                    path.join(stateDir, "appends.jsonl"),
                    JSON.stringify({ ts: nowIso(), linkCursor: "discovery", fromByte: before, toByte: after, fetched: discLines.length, fresh: discFresh }) + "\n"
                  );
                } catch { /* ignore */ }
              }
              log(`discovery: ${discFresh} fresh of ${discLines.length} materialized configs appended (total ${loop.appendedTotal})`);
            } else {
              log("discovery: materialized config ingest skipped (0 clean/13.8k; --discovery-config-ingest to enable)");
            }
            try { fs.rmSync(discCfgPath, { force: true }); } catch { /* ignore */ }
          }
        } catch (e) {
          log("discovery: config ingest failed: " + String(e?.message || e));
        }
        loop.lastDiscovery = Date.now();
        loop.discoveryRuns = (loop.discoveryRuns || 0) + 1;
        saveJsonAtomic(loopJsonPath, loop);
      }
    }

    // 1b. TELEGRAM: mine public channel preview pages (via local proxy) for
    // fresh configs — independent of GitHub link updates.
    const nowTg = Date.now();
    const tgChannels = args.telegramChannels || path.join(stateDir, "telegram-channels.txt");
    if (args.telegramInterval > 0 && nowTg - (loop.lastTelegram || 0) >= args.telegramInterval && fs.existsSync(tgChannels)) {
      const tgOut = path.join(stateDir, "telegram-configs.txt");
      const tgCode = await runNode(
        path.join(HERE, "telegram-mine.mjs"),
        [
          "--channels", tgChannels,
          "--out", tgOut,
          "--proxy", args.fetchProxy || "http://127.0.0.1:2080",
          "--concurrency", String(args.telegramConcurrency),
          "--timeout-ms", "8000",
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      ).catch(() => 1);
      let tgLines = [];
      try { tgLines = readLines(tgOut); } catch { /* ignore */ }
      const before = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : 0;
      const tgFresh = appendFresh(supplyPath, tgLines, appendSet);
      const after = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : before;
      if (tgFresh > 0) {
        loop.appendedTotal = (loop.appendedTotal || 0) + tgFresh;
        try {
          fs.appendFileSync(
            path.join(stateDir, "appends.jsonl"),
            JSON.stringify({ ts: nowIso(), linkCursor: "telegram", fromByte: before, toByte: after, fetched: tgLines.length, fresh: tgFresh }) + "\n"
          );
        } catch { /* ignore */ }
      }
      log(`telegram: exit=${tgCode} ${tgFresh} fresh of ${tgLines.length} configs (total ${loop.appendedTotal})`);
      try { fs.rmSync(tgOut, { force: true }); } catch { /* ignore */ }
      loop.lastTelegram = Date.now();
      saveJsonAtomic(loopJsonPath, loop);
    }

    // 1b2. PROXY LISTS: public SOCKS5/HTTP proxy lists — a separate exit-IP
    // population. Pilot verdict: TheSpeedX+monosans (2,400) → 218 exits, 9 clean
    // (3.75 clean/1k) KEEP; proxifly all (10k) → 169 exits, 0 clean EXCLUDED.
    const nowPl = Date.now();
    if (args.proxyListsInterval > 0 && nowPl - (loop.lastProxyLists || 0) >= args.proxyListsInterval) {
      const plOut = path.join(stateDir, "proxylist-configs.txt");
      const plCode = await runNode(
        path.join(HERE, "proxy-lists.mjs"),
        [
          "--out", plOut,
          "--mark", String(args.fetchMark || 0x2024),
          "--mark-shim", args.fetchMarkShim || "",
          "--timeout-ms", "12000",
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      ).catch(() => 1);
      let plLines = [];
      try { plLines = readLines(plOut); } catch { /* ignore */ }
      const before = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : 0;
      const plFresh = appendFresh(supplyPath, plLines, appendSet);
      const after = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : before;
      if (plFresh > 0) {
        loop.appendedTotal = (loop.appendedTotal || 0) + plFresh;
        try {
          fs.appendFileSync(
            path.join(stateDir, "appends.jsonl"),
            JSON.stringify({ ts: nowIso(), linkCursor: "proxylists", fromByte: before, toByte: after, fetched: plLines.length, fresh: plFresh }) + "\n"
          );
        } catch { /* ignore */ }
      }
      log(`proxylists: exit=${plCode} ${plFresh} fresh of ${plLines.length} proxies (total ${loop.appendedTotal})`);
      try { fs.rmSync(plOut, { force: true }); } catch { /* ignore */ }
      loop.lastProxyLists = Date.now();
      saveJsonAtomic(loopJsonPath, loop);
    }

    // 1c. SLICE-YIELD: attribute clean/burned verdicts to supply byte ranges
    // (appends.jsonl × harvester.log funnel offsets) so the hot-lane ranks
    // slices by clean yield instead of fresh volume.
    const nowSy = Date.now();
    if (args.sliceYieldInterval > 0 && nowSy - (loop.lastSliceYield || 0) >= args.sliceYieldInterval) {
      const syCode = await runNode(
        path.join(HERE, "slice-yield.mjs"),
        ["--state-dir", stateDir, "--link-slice", String(args.linkSlice)],
        { stdio: ["ignore", "pipe", "pipe"] }
      ).catch(() => 1);
      loop.lastSliceYield = Date.now();
      saveJsonAtomic(loopJsonPath, loop);
      log(`slice-yield: exit=${syCode}`);
    }

    // 2. FETCH: take the next slice of links and fetch their configs.
    const links = readLines(linksPath);
    // Skip OpenVPN *.ovpn config files: they are not proxy-subscription URIs
    // and only waste fetch slices (11.5k of the discovered link list).
    const usableLinks = links.filter((l) => !/\.ovpn(\?|$)/i.test(l));
    let fetched = 0;
    let pendingCursor = null;
    let fetchOk = false;
    let isHot = false;
    let hotTag = "hot";
    let sliceStart = 0;
    if (usableLinks.length > 0) {
      const nLinks = usableLinks.length;
      sliceStart = ((loop.linkCursor % nLinks) + nLinks) % nLinks;
      if (args.hotInterval > 0 && Date.now() - (loop.lastHot || 0) >= args.hotInterval) {
        let hotStarts = [];
        if ((loop.hotMode || 0) % 2 === 1) {
          hotStarts = computeFreshHotStarts(nLinks);
          if (hotStarts.length > 0) hotTag = "hot-fresh";
        }
        if (hotStarts.length === 0) hotStarts = computeHotSliceStarts(nLinks);
        if (hotStarts.length > 0) {
          const hotIdx = (loop.hotIdx || 0) % hotStarts.length;
          sliceStart = hotStarts[hotIdx];
          loop.hotIdx = hotIdx + 1;
          loop.lastHot = Date.now();
          loop.hotMode = (loop.hotMode || 0) + 1;
          isHot = true;
        }
      }
      if (!isHot) {
        const bad = badSliceStarts();
        if (bad.size > 0) {
          if (!loop.sliceRecheckAt) loop.sliceRecheckAt = {};
          const nSlices = Math.max(1, Math.ceil(nLinks / args.linkSlice));
          const nowSel = Date.now();
          let cand = sliceStart;
          let skipped = 0;
          let found = false;
          for (let i = 0; i < nSlices; i++) {
            if (!bad.has(cand)) { found = true; break; }
            const last = loop.sliceRecheckAt[cand] || 0;
            if (last > 0 && nowSel - last >= args.sliceRecheckMs) {
              log(`fetch: re-probing zero-clean slice ${cand} after ${Math.round((nowSel - last) / 60000)}m cooldown`);
              found = true;
              break;
            }
            if (!last) loop.sliceRecheckAt[cand] = nowSel;
            skipped++;
            cand = (cand + args.linkSlice) % nLinks;
          }
          if (!found) {
            // Every slice is marked zero-clean and none is due: re-probe the one
            // with the oldest marker so the walk always makes progress.
            let oldest = sliceStart;
            let oldestAt = Infinity;
            for (const [s] of bad) {
              const at = loop.sliceRecheckAt[s] || 0;
              if (at < oldestAt) { oldestAt = at; oldest = s; }
            }
            cand = oldest;
            log(`fetch: all slices zero-clean — re-probing oldest slice ${cand}`);
          } else if (skipped > 0) {
            log(`fetch: skipped ${skipped} zero-clean slice(s) (cooldown ${Math.round(args.sliceRecheckMs / 60000)}m)`);
          }
          sliceStart = cand;
          if (bad.has(sliceStart)) loop.sliceRecheckAt[sliceStart] = nowSel;
        }
      }
      const slice = usableLinks.slice(sliceStart, sliceStart + args.linkSlice);
      const nextCursor = isHot ? null : (sliceStart + slice.length) % nLinks;
      // Do NOT persist nextCursor yet: a restart/SIGTERM mid-fetch would skip
      // this slice forever. It is committed in the APPEND block below, after
      // the fetch completes (including the fetched===0 skip path). Hot-lane
      // slices never advance the walk cursor (pendingCursor stays null).
      pendingCursor = nextCursor;
      fs.writeFileSync(slicePath, slice.join("\n") + "\n");
      log(`fetch${isHot ? ` [${hotTag}]` : ""}: ${slice.length} links from cursor ${sliceStart} -> ${nextCursor ?? "hot"} of ${nLinks} (non-ovpn)`);
      const doFetch = async (iface, concurrency, timeout, tag, proxy = "", useMark = false) => {
        const code = await runNode(
          path.join(HERE, "fetch-subscriptions.mjs"),
          [
            "--links", slicePath,
            "--out", snapshotPath,
            "--limit", String(slice.length),
            "--concurrency", String(concurrency),
            "--timeout", String(timeout),
            "--retries", String(args.fetchRetries),
            "--recovery-concurrency", String(args.fetchRecoveryConcurrency),
            "--recovery-timeout", String(args.fetchRecoveryTimeout),
            "--recovery-backoff-ms", String(args.fetchRecoveryBackoffMs),
            "--recovery-max-ms", String(args.fetchRecoveryMaxMs),
            ...(iface ? ["--iface", iface] : []),
            ...(proxy ? ["--proxy", proxy] : []),
            ...(useMark && args.fetchMark ? ["--mark", String(args.fetchMark), "--mark-shim", args.fetchMarkShim] : []),
          ],
          { stdio: ["ignore", "pipe", "pipe"] }
        ).catch(() => 1);
        const ok = code === 0;
        const n = ok ? readLines(snapshotPath).length : 0;
        fetchOk = ok;
        log(`fetch${tag}: exit=${code} fetched=${n}`);
        return n;
      };
      // Primary path: SO_MARK 0x2024 (via LD_PRELOAD shim in curl) bypasses
      // Throne's nft redirect and goes main->eth0 direct.
      fetched = await doFetch("", args.fetchConcurrency, args.fetchTimeout, "", "", true);
      if (fetched === 0 && args.fetchProxy) {
        // Direct path returned nothing (broken host DNS/routing): retry the
        // SAME slice through a local proxy (e.g. Throne mixed port 2080). With
        // curl -x the proxy resolves the target hostname, so it does not depend
        // on the host resolver at all. Low concurrency (TUN/proxy stream limit).
        log(`fetch: direct path returned 0 — retrying slice via proxy ${args.fetchProxy} (c<=10)`);
        fetched = await doFetch("", Math.min(args.fetchConcurrency, 10), 8000, "(proxy)", args.fetchProxy);
      }
      if (fetched === 0 && args.fetchIface) {
        // Direct path returned nothing: retry the SAME slice through the
        // Throne tunnel (low concurrency: TUN trips a stream limit at high c).
        log(`fetch: direct path returned 0 — retrying slice via ${args.fetchIface} (c<=8)`);
        fetched = await doFetch(args.fetchIface, Math.min(args.fetchConcurrency, 8), 8000, "(fallback)");
      }
      if (!fetchOk) {
        // Fetch process failed or was killed (e.g. SIGTERM shutdown): do not
        // commit the cursor, so this slice is retried next cycle instead of
        // being skipped permanently.
        pendingCursor = null;
        log(`fetch: attempt failed (non-zero exit) — slice will be retried, backing off ${args.fetchFailBackoffMs}ms`);
        await sleep(args.fetchFailBackoffMs);
      } else if (fetched === 0) {
        log(`fetch: both paths returned 0 — slice skipped (cursor advanced), backing off ${args.fetchFailBackoffMs}ms`);
        await sleep(args.fetchFailBackoffMs);
      }
    } else {
      log("fetch: links.txt is empty; skipping fetch");
    }

    // 3. APPEND: add fresh configs to supply.txt (deduped by digest).
    const supplyBefore = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : 0;
    const snapshotLines = fetched > 0 ? readLines(snapshotPath) : [];
    const appended = appendFresh(supplyPath, snapshotLines, appendSet);
    const supplyAfter = fs.existsSync(supplyPath) ? fs.statSync(supplyPath).size : supplyBefore;
    if (pendingCursor !== null) loop.linkCursor = pendingCursor;
    loop.appendedTotal = (loop.appendedTotal || 0) + appended;
    loop.cycles = (loop.cycles || 0) + 1;
    saveJsonAtomic(loopJsonPath, loop);
    log(`append: ${appended} fresh of ${snapshotLines.length} fetched -> ${supplyPath} (total ${loop.appendedTotal})`);
    // Per-append log: lets yield (clean per 1k) be attributed to supply byte
    // ranges / link slices (U3).
    try {
      fs.appendFileSync(
        path.join(stateDir, "appends.jsonl"),
        JSON.stringify({
          ts: nowIso(),
          linkCursor: isHot ? `hot:${sliceStart}` : loop.linkCursor,
          sliceStart,
          fromByte: supplyBefore,
          toByte: supplyAfter,
          fetched: snapshotLines.length,
          fresh: appended,
        }) + "\n"
      );
    } catch { /* ignore */ }

    if (args.once) break;
    await sleep(args.cycleInterval);
  }
  // --once exits here; release the loop lock.
  try { fs.rmSync(loopPidPath, { force: true }); } catch { /* ignore */ }
}

main().catch((e) => {
  log("fatal:", String(e?.stack || e));
  process.exit(1);
});