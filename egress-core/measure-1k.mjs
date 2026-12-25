#!/usr/bin/env node
// 1K live-IP measurement — screens N candidates through listener slots and
// reports the live-IP funnel:
//   - dead        : exit-IP probe failed (proxy unreachable) -> "dead"
//   - duplicate-ip: same exit IP as an already-seen live IP (collapsed)
//   - live+works  : exit-IP reachable AND upstream returned 200 (quota OK)
//   - live+burned : exit-IP reachable BUT upstream returned 429 (quota exhausted)
//   - live+other  : exit-IP reachable, upstream error (not 200/429)
//
// "Live IPs" = the ones that are NOT dead (exit-IP reachable), regardless of
// whether they have quota. This script counts how many of those actually work.
//
// Usage:
//   sudo node egress-core/measure-1k.mjs --limit 1000 --slots 64 \
//        --broker http://127.0.0.1:18790 [--out report.json]

import fs from "node:fs";
import { createListenerManager } from "./listener-manager.mjs";
import { createHarvestJudge } from "./harvest-judge.mjs";
import { ingestSources } from "./harvest-ingest.mjs";

const DEFAULT_PROVIDER = "/home/gfardad/.local/state/native-free/mihomo-broker/egress-provider.yaml";
const DEFAULT_BROKER = "http://127.0.0.1:18790";
const DEFAULT_MODEL = "deepseek-v4.1-flash-free";

function nowIso() { return new Date().toISOString(); }
function log(...a) { console.error(`[${nowIso()}]`, ...a); }

function parseArgs(argv) {
  const args = {
    sources: [DEFAULT_PROVIDER],
    limit: 1000,
    slots: 64,
    portBase: 56800,
    broker: DEFAULT_BROKER,
    model: DEFAULT_MODEL,
    harvestController: "http://127.0.0.1:19930",
    harvestSecret: "egressharvest1234567890ab",
    harvestDir: "/tmp/egress-measure-1k",
    out: "/tmp/measure-1k-report.json",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") args.sources.push(argv[++i]);
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--slots") args.slots = Number(argv[++i]);
    else if (a === "--port-base") args.portBase = Number(argv[++i]);
    else if (a === "--broker") args.broker = argv[++i];
    else if (a === "--model") args.model = argv[++i];
    else if (a === "--harvest-controller") args.harvestController = argv[++i];
    else if (a === "--harvest-secret") args.harvestSecret = argv[++i];
    else if (a === "--harvest-dir") args.harvestDir = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  // 1. Ingest candidates.
  log(`ingesting ${args.sources.length} source(s), limit=${args.limit}`);
  const ing = ingestSources(args.sources, { limit: args.limit || undefined });
  log(`ingest: total=${ing.total} duplicates=${ing.duplicates} unique=${ing.candidates.length}`);
  if (ing.candidates.length === 0) { log("no candidates"); return; }

  // 2. Dedicated harvester mihomo (slot pool).
  const harvestDir = args.harvestDir;
  fs.mkdirSync(harvestDir, { recursive: true });
  const harvestConfig = `${harvestDir}/mihomo.yaml`;
  const harvestCtrl = args.harvestController;
  const harvestSecret = args.harvestSecret;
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
  fs.writeFileSync(
    harvestProviderAbs,
    ing.candidates.map((c) => lm.uriWithFragment(c.uri, c.name)).join("\n") + "\n",
  );
  fs.writeFileSync(harvestConfig, lm.renderSlotPoolConfig({ providerPath: harvestProviderRel }));
  log(`starting dedicated mihomo (${args.slots} slots, ctrl ${harvestCtrl})...`);
  try {
    await lm.resize(args.slots);
  } catch (e) {
    log(`resize/bootstrap note: ${String(e?.message || e)} — direct start`);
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

  const seenExitIps = new Set();
  const judge = createHarvestJudge({ listenerManager: lm, model: args.model, brokerUrl: args.broker, seenExitIps });

  // 3. Funnel counters.
  const funnel = {
    candidates: ing.candidates.length,
    dead: 0,               // exit-IP probe failed
    duplicateIp: 0,        // same exit IP already seen
    claimError: 0,         // claim/bind failed
    liveWorks: 0,          // exit-IP OK + upstream 200
    liveBurned: 0,         // exit-IP OK + upstream 429
    liveOther: 0,          // exit-IP OK + other upstream error
  };
  const liveIps = [];      // distinct live exit IPs (works or burned)
  const worksIps = [];     // distinct exit IPs that returned 200
  const burnedIps = [];    // distinct exit IPs that returned 429

  let cursor = 0;
  const started = Date.now();
  const workers = Array.from({ length: Math.min(args.slots, ing.candidates.length) }, async () => {
    while (cursor < ing.candidates.length) {
      const cand = ing.candidates[cursor++];
      let v;
      try {
        v = await judge.judge(cand);
      } catch (e) {
        funnel.claimError++;
        continue;
      }
      if (v.stage === "exit-ip" && v.verdict === "unknown") { funnel.dead++; continue; }
      if (v.verdict === "duplicate-ip") { funnel.duplicateIp++; continue; }
      if (v.stage === "claim") { funnel.claimError++; continue; }
      // Reached quota stage with a real exit IP -> this IP is LIVE.
      if (v.exitIp) {
        liveIps.push(v.exitIp);
        if (v.verdict === "clean") { funnel.liveWorks++; if (!worksIps.includes(v.exitIp)) worksIps.push(v.exitIp); }
        else if (v.verdict === "burned") { funnel.liveBurned++; if (!burnedIps.includes(v.exitIp)) burnedIps.push(v.exitIp); }
        else { funnel.liveOther++; }
      }
    }
  });
  await Promise.all(workers);
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);

  const distinctLive = [...new Set(liveIps)];
  const report = {
    generatedAt: nowIso(),
    elapsedSeconds: Number(elapsed),
    model: args.model,
    broker: args.broker,
    funnel,
    distinctLiveIps: distinctLive.length,
    distinctWorksIps: worksIps.length,
    distinctBurnedIps: burnedIps.length,
    worksIpList: worksIps,
    burnedIpList: burnedIps.slice(0, 50),
    summary: {
      candidates: funnel.candidates,
      dead: funnel.dead,
      live: distinctLive.length,
      livePct: funnel.candidates ? ((distinctLive.length / funnel.candidates) * 100).toFixed(2) + "%" : "0%",
      worksAmongLive: funnel.liveWorks,
      worksPctOfLive: distinctLive.length ? ((funnel.liveWorks / distinctLive.length) * 100).toFixed(2) + "%" : "0%",
      worksPctOfCandidates: funnel.candidates ? ((funnel.liveWorks / funnel.candidates) * 100).toFixed(2) + "%" : "0%",
    },
  };
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");

  log("=== 1K LIVE-IP MEASUREMENT ===");
  log(`candidates screened: ${funnel.candidates} in ${elapsed}s`);
  log(`dead (unreachable):        ${funnel.dead}`);
  log(`duplicate exit IPs:        ${funnel.duplicateIp}`);
  log(`claim errors:              ${funnel.claimError}`);
  log(`LIVE exit IPs (distinct):  ${distinctLive.length}  (${report.summary.livePct} of candidates)`);
  log(`  -> works (200):          ${funnel.liveWorks}  (${report.summary.worksPctOfLive} of live, ${report.summary.worksPctOfCandidates} of candidates)`);
  log(`  -> burned (429):         ${funnel.liveBurned}`);
  log(`  -> other:                ${funnel.liveOther}`);
  log(`report written: ${args.out}`);

  // Note: the dedicated harvester mihomo is stopped externally after the run
  // (listener-manager exposes no stop(); the caller kills the process group).
}

main().catch((e) => { log("fatal:", String(e?.stack || e)); process.exit(1); });
