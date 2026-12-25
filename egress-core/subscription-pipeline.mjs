#!/usr/bin/env node
// Subscription pipeline — fetch subscription links into proxy configs, then run
// the harvester on them. This is the "rich source" path: subscriptions are
// curated and fresh (~48% alive, ~9 configs each) versus the static harvest
// (~1% live).
//
// Steps:
//   1. fetch-subscriptions.mjs: links file -> fetched-configs.txt (deduped URIs)
//   2. harvester.mjs: fetched-configs.txt -> screen -> clean exits -> broker pool
//
// Usage:
//   node egress-core/subscription-pipeline.mjs \
//     --links /home/gfardad/projects/great-proxy/harvest/discovered-20261217/subscriptions.txt \
//     [--link-limit 2000] [--fetch-concurrency 48] \
//     [--slots 256] [--broker http://127.0.0.1:18790] \
//     [--merge-pool /home/gfardad/.local/state/native-free/clean-exit.json] \
//     [--continuous]

import { spawn } from "node:child_process";
import fs from "node:fs";

function log(...a) {
  console.error(`[${new Date().toISOString()}]`, ...a);
}

function parseArgs(argv) {
  const args = {
    links: "",
    linkLimit: 2000,
    fetchConcurrency: 48,
    fetchTimeout: 8000,
    slots: 256,
    broker: "http://127.0.0.1:18790",
    mergePool: "",
    continuous: false,
    out: "/tmp/subscription-pipeline-pool.json",
    fetched: "/tmp/subscription-fetched.txt",
    stateFile: "/tmp/subscription-pipeline-state.json",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--links") args.links = argv[++i];
    else if (a === "--link-limit") args.linkLimit = Number(argv[++i]);
    else if (a === "--fetch-concurrency") args.fetchConcurrency = Number(argv[++i]);
    else if (a === "--fetch-timeout") args.fetchTimeout = Number(argv[++i]);
    else if (a === "--slots") args.slots = Number(argv[++i]);
    else if (a === "--broker") args.broker = argv[++i];
    else if (a === "--merge-pool") args.mergePool = argv[++i];
    else if (a === "--continuous") args.continuous = true;
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--fetched") args.fetched = argv[++i];
    else if (a === "--state-file") args.stateFile = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  if (!args.links) throw new Error("--links is required");
  return args;
}

function run(cmd, argv) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, argv, { stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const node = process.execPath;
  const here = new URL(".", import.meta.url).pathname;

  // Step 1: fetch subscription links -> configs.
  log(`step 1/2: fetching subscriptions (limit ${args.linkLimit}, concurrency ${args.fetchConcurrency})`);
  await run(node, [
    here + "fetch-subscriptions.mjs",
    "--links", args.links,
    "--out", args.fetched,
    "--limit", String(args.linkLimit),
    "--concurrency", String(args.fetchConcurrency),
    "--timeout", String(args.fetchTimeout),
  ]);
  const fetchedCount = fs.existsSync(args.fetched)
    ? fs.readFileSync(args.fetched, "utf8").split("\n").filter((l) => l.trim()).length
    : 0;
  log(`step 1/2 done: ${fetchedCount} configs fetched`);
  if (fetchedCount === 0) {
    log("no configs fetched; nothing to harvest");
    return;
  }

  // Step 2: harvest (screen) the fetched configs.
  log(`step 2/2: harvesting ${fetchedCount} configs (${args.slots} slots)`);
  const harvestArgs = [
    here + "harvester.mjs",
    "--source", args.fetched,
    "--slots", String(args.slots),
    "--max-workers", String(args.slots),
    "--batch-load-cap", String(Math.max(args.slots, 4000)),
    "--broker", args.broker,
    "--out", args.out,
    "--state-file", args.stateFile,
  ];
  if (args.mergePool) harvestArgs.push("--merge-pool", args.mergePool);
  if (args.continuous) harvestArgs.push("--continuous");
  else harvestArgs.push("--once");
  await run(node, harvestArgs);
  log("step 2/2 done: harvest complete");
}

main().catch((e) => {
  log("fatal:", String(e?.stack || e));
  process.exit(1);
});
