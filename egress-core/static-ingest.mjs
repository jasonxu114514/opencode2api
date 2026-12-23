#!/usr/bin/env node
// Feed configs from a large static harvest file (e.g. great-proxy
// discovered-20261217/configs.txt, ~1.96M lines) into the streaming supply.
//
// Filters through the same allowlist/poison check the harvester uses, dedupes
// against the already-screened hash log and within the run, and appends the
// fresh lines to the append-only supply file (already-screened configs are
// skipped so the supply stays clean).
//
// Usage:
//   node egress-core/static-ingest.mjs \
//     --source configs.txt [--source shard-1.configs.txt ...] \
//     --supply /home/.../.local/state/egress-supply-loop/supply.txt \
//     --screened-log /home/.../.local/state/egress-supply-loop/screened-hashes.bin \
//     [--limit 300000] [--chunk 2000]

import fs from "node:fs";
import readline from "node:readline";
import os from "node:os";
import path from "node:path";
import { digestOf, createHashLog } from "./hash-log.mjs";
import { normalizeConfigLine, isSupportedConfigLine } from "./harvest-ingest.mjs";

function parseArgs(argv) {
  const args = { sources: [], supply: "", screenedLog: "", limit: 0, chunk: 2000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") args.sources.push(argv[++i]);
    else if (a === "--supply") args.supply = argv[++i];
    else if (a === "--screened-log") args.screenedLog = argv[++i];
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--chunk") args.chunk = Number(argv[++i]);
    else throw new Error("unknown arg " + a);
  }
  if (args.sources.length === 0) throw new Error("--source is required");
  if (!args.supply) throw new Error("--supply is required");
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // Load the screened log READ-ONLY (the harvester owns/rewrites it; we only
  // consult it for dedupe).
  const screened = args.screenedLog && fs.existsSync(args.screenedLog)
    ? createHashLog({ path: args.screenedLog, maxEntries: 0 })
    : null;
  // Self-dedupe for this run (fresh temp hash log, removed at the end).
  const dedupePath = path.join(os.tmpdir(), `static-ingest-dedupe-${process.pid}.bin`);
  try { fs.rmSync(dedupePath, { force: true }); } catch { /* ignore */ }
  const dedupe = createHashLog({ path: dedupePath, maxEntries: 0 });

  let total = 0, unsupported = 0, alreadyScreened = 0, dup = 0, appended = 0;
  let buf = [];
  const flush = () => {
    if (buf.length === 0) return;
    fs.appendFileSync(args.supply, buf.join("\n") + "\n");
    buf = [];
  };

  for (const source of args.sources) {
    if (!fs.existsSync(source)) {
      console.error(`skip missing source: ${source}`);
      continue;
    }
    const rl = readline.createInterface({
      input: fs.createReadStream(source, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    for await (const raw of rl) {
      total++;
      if (args.limit > 0 && appended >= args.limit) break;
      const line = normalizeConfigLine(raw);
      if (!line) continue;
      if (!isSupportedConfigLine(line)) {
        unsupported++;
        continue;
      }
      const d = digestOf(line);
      if (d === null) continue;
      if (screened && screened.has(d)) {
        alreadyScreened++;
        continue;
      }
      if (dedupe.has(d)) {
        dup++;
        continue;
      }
      dedupe.add(d);
      buf.push(line);
      appended++;
      if (buf.length >= args.chunk) flush();
    }
    rl.close();
    if (args.limit > 0 && appended >= args.limit) break;
  }
  flush();
  try { fs.rmSync(dedupePath, { force: true }); } catch { /* ignore */ }
  console.error(
    JSON.stringify({ total, unsupported, alreadyScreened, dup, appended, supply: args.supply })
  );
}

main().catch((e) => {
  console.error("fatal:", String(e?.stack || e));
  process.exit(1);
});