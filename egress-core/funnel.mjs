#!/usr/bin/env node
// Funnel measurement — the reusable per-layer drop-rate tool.
//
// Measures the harvest funnel end to end and reports the drop rate at EACH
// layer, so you can see exactly where candidates are lost without writing a
// bespoke test script each time:
//
//   fetch (everything we have, nothing dropped)
//     -> dedupe (ignore names, by config hash)
//     -> scheme allowlist (mihomo-loadable only)
//     -> poison filter (malformed URIs mihomo would 503 on)
//     -> batch-load (mihomo accepts into the provider)
//     -> TCP/exit-IP probe (dead proxies dropped here)
//     -> exit-IP dedupe (duplicate IPs collapsed here)
//     -> quota check (opencode: 200 clean vs 429 burned)
//
// Usage:
//   node egress-core/funnel.mjs --source <configs.txt> [--source ...] \
//        [--limit N] [--slots N] [--broker URL] [--json out.json]
//
// It runs the harvester's ingest + judge over a slice and prints the funnel
// with per-layer counts and drop percentages. Use --json to get a machine-
// readable report for dashboards/tests.

import fs from "node:fs";
import { ingestSources } from "./harvest-ingest.mjs";
import { createListenerManager } from "./listener-manager.mjs";
import { createHarvestJudge } from "./harvest-judge.mjs";

const DEFAULT_BROKER = "http://127.0.0.1:18790";
const DEFAULT_MODEL = "deepseek-v4.1-flash-free";

function log(...a) {
  console.error(`[${new Date().toISOString()}]`, ...a);
}

function parseArgs(argv) {
  const args = {
    sources: [],
    limit: 2000,
    skip: 0,
    slots: 64,
    portBase: 56800,
    broker: DEFAULT_BROKER,
    model: DEFAULT_MODEL,
    harvestController: "http://127.0.0.1:19930",
    harvestSecret: "egressharvest1234567890ab",
    harvestDir: "/tmp/egress-funnel",
    json: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") args.sources.push(argv[++i]);
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--skip") args.skip = Number(argv[++i]);
    else if (a === "--slots") args.slots = Number(argv[++i]);
    else if (a === "--port-base") args.portBase = Number(argv[++i]);
    else if (a === "--broker") args.broker = argv[++i];
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--harvest-controller") args.harvestController = argv[++i];
    else if (a === "--harvest-secret") args.harvestSecret = argv[++i];
    else if (a === "--harvest-dir") args.harvestDir = argv[++i];
    else if (a === "--json") args.json = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  if (args.sources.length === 0) throw new Error("--source is required");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // LAYER 1: fetch (everything) + LAYER 2-4: ingest dedupe/allowlist/poison.
  // ingestSource reports total (raw lines), duplicates, unsupported (dropped by
  // allowlist + poison filter), and the surviving candidates.
  const ing = ingestSources(args.sources, { limit: args.limit || undefined, skip: args.skip || 0 });
  const fetched = ing.total;
  const dedupedDrop = ing.duplicates;
  const filterDrop = ing.unsupported;
  const loadable = ing.candidates.length;

  log(`fetch=${fetched} dedupeDrop=${dedupedDrop} filterDrop=${filterDrop} loadable=${loadable}`);

  // LAYER 5: batch-load into mihomo (provider accepts/rejects).
  const harvestDir = args.harvestDir;
  fs.mkdirSync(harvestDir, { recursive: true });
  const harvestConfig = `${harvestDir}/mihomo.yaml`;
  const lm = createListenerManager({
    controller: args.harvestController,
    secret: args.harvestSecret,
    slots: args.slots,
    portBase: args.portBase,
    providerPath: "egress-provider.yaml",
    configPath: harvestConfig,
    mihomoDir: harvestDir,
  });
  lm.writeProvider("");
  fs.writeFileSync(harvestConfig, lm.renderSlotPoolConfig({ providerPath: "egress-provider.yaml" }));
  try {
    await lm.resize(args.slots);
  } catch {
    const { spawn } = await import("node:child_process");
    const useSudo = typeof process.getuid === "function" && process.getuid() !== 0;
    const p = spawn(useSudo ? "sudo" : "/usr/bin/mihomo", useSudo ? ["-n", "/usr/bin/mihomo", "-d", harvestDir, "-f", harvestConfig] : ["-d", harvestDir, "-f", harvestConfig], { stdio: "ignore", detached: true });
    p.unref();
    for (let i = 0; i < 60; i++) {
      try { const r = await fetch(`${args.harvestController}/version`, { headers: { authorization: `Bearer ${args.harvestSecret}` } }); if (r.ok) break; } catch { }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  await lm.ensureReady({ waitProviderMs: 8000 });

  const candidateLines = ing.candidates.map((c) => lm.uriWithFragment(c.uri, c.name));
  // Batch-load with bisection (same as harvester) to count accepted/rejected.
  // A thrown ctrl error (mihomo crash / unreachable) is treated as a reject so
  // the funnel still completes instead of aborting.
  let acceptedCount = 0;
  async function tryLoad(batch) {
    if (batch.length === 0) return;
    lm.writeProvider(batch.join("\n") + "\n");
    let r;
    try {
      r = await lm._ctrl("PUT", `/providers/proxies/egress`);
    } catch {
      r = { ok: false, status: 0, text: "ctrl error (mihomo unreachable)" };
    }
    if (r.ok) {
      acceptedCount += batch.length;
      return;
    }
    if (batch.length === 1) return;
    const mid = Math.floor(batch.length / 2);
    await tryLoad(batch.slice(0, mid));
    await tryLoad(batch.slice(mid));
  }
  await tryLoad(candidateLines);
  try {
    lm.writeProvider(candidateLines.slice(0, acceptedCount).join("\n") + "\n");
    await lm._ctrl("PUT", `/providers/proxies/egress`);
  } catch { /* mihomo may be down; screening will reveal it */ }
  const batchLoadDrop = candidateLines.length - acceptedCount;

  // LAYER 6-8: exit-IP probe (dead), exit-IP dedupe (duplicate), quota check.
  const seenExitIps = new Map();
  const judge = createHarvestJudge({
    listenerManager: lm,
    model: args.model,
    brokerUrl: args.broker,
    seenExitIps,
  });

  const funnel = {
    fetched,
    dedupedDrop,
    filterDrop,
    loadable,
    batchLoadDrop,
    batchLoadAccepted: acceptedCount,
    dead: 0,
    duplicateIp: 0,
    claimError: 0,
    quotaReached: 0,
    clean: 0,
    burned: 0,
    unknown: 0,
  };
  const distinctExitIps = new Set();

  // Screen the accepted candidates with bounded concurrency.
  const toScreen = ing.candidates.slice(0, acceptedCount);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(args.slots, toScreen.length) }, async () => {
    while (cursor < toScreen.length) {
      const cand = toScreen[cursor++];
      let v;
      try {
        v = await judge.judge(cand);
      } catch (e) {
        funnel.claimError++;
        continue;
      }
      if (v.verdict === "duplicate-ip") funnel.duplicateIp++;
      else if (v.stage === "claim") funnel.claimError++;
      else if (v.stage === "exit-ip") funnel.dead++;
      else {
        funnel.quotaReached++;
        if (v.exitIp) distinctExitIps.add(v.exitIp);
        if (v.verdict === "clean") funnel.clean++;
        else if (v.verdict === "burned") funnel.burned++;
        else funnel.unknown++;
      }
    }
  });
  await Promise.all(workers);
  funnel.distinctExitIps = distinctExitIps.size;

  // Report.
  const pct = (n, d) => (d > 0 ? ((n / d) * 100).toFixed(1) + "%" : "0%");
  const lines = [];
  lines.push("=== HARVEST FUNNEL (per-layer drop rate) ===");
  lines.push(`fetch (everything):            ${funnel.fetched}`);
  lines.push(`  - dedupe (ignore names):     -${funnel.dedupedDrop}  (${pct(funnel.dedupedDrop, funnel.fetched)})`);
  lines.push(`  - scheme/poison filter:      -${funnel.filterDrop}  (${pct(funnel.filterDrop, funnel.fetched)})`);
  lines.push(`= loadable candidates:         ${funnel.loadable}`);
  lines.push(`  - batch-load rejected:       -${funnel.batchLoadDrop}  (${pct(funnel.batchLoadDrop, funnel.loadable)})`);
  lines.push(`= accepted into mihomo:        ${funnel.batchLoadAccepted}`);
  lines.push(`  - dead (exit-IP probe):      -${funnel.dead}  (${pct(funnel.dead, funnel.batchLoadAccepted)} of accepted)`);
  lines.push(`  - duplicate exit IP:         -${funnel.duplicateIp}  (${pct(funnel.duplicateIp, funnel.batchLoadAccepted)} of accepted)`);
  lines.push(`  - claim errors:              ${funnel.claimError}`);
  lines.push(`= reached quota check:         ${funnel.quotaReached}  (${pct(funnel.quotaReached, funnel.batchLoadAccepted)} of accepted)`);
  lines.push(`    distinct exit IPs:         ${funnel.distinctExitIps}`);
  lines.push(`    clean (200):               ${funnel.clean}  (${pct(funnel.clean, funnel.quotaReached)} of quota)`);
  lines.push(`    burned (429):              ${funnel.burned}  (${pct(funnel.burned, funnel.quotaReached)} of quota)`);
  lines.push(`    unknown:                   ${funnel.unknown}`);

  const report = lines.join("\n");
  console.log(report);

  if (args.json) {
    fs.writeFileSync(args.json, JSON.stringify({ ...funnel, generatedAt: new Date().toISOString() }, null, 2) + "\n");
    log(`json report written: ${args.json}`);
  }

  // Cleanup harvester mihomo.
  try { await lm.stop?.(); } catch { /* no stop(); caller kills the process */ }
}

main().catch((e) => {
  log("fatal:", String(e?.stack || e));
  process.exit(1);
});
