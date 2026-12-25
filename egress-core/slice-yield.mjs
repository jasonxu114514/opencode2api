#!/usr/bin/env node
// Attribute harvester funnel verdicts (clean / burned / screened) to the
// supply byte ranges produced by supply-loop appends, and aggregate per link
// slice (sliceStart) + per source (telegram / discovery / hot-lane).
//
// Inputs (in --state-dir):
//   appends.jsonl    one row per append: ts, linkCursor/sliceStart, fromByte, toByte, fresh
//   harvester.log    lines "[ts] funnel: screened=.. dead=.. dupIp=.. claimErr=.. quota=.. distinctExitIps=.. clean=.. burned=.. offset=.."
// Output: --out (default <state-dir>/slice-yield.json)
//
// Builtins only. Usage:
//   node egress-core/slice-yield.mjs [--state-dir DIR] [--link-slice 4000] [--out FILE]

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

function parseArgs(argv) {
  const home = process.env.HOME || "";
  const args = {
    stateDir: path.join(home, ".local", "state", "egress-supply-loop"),
    linkSlice: 4000,
    out: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--state-dir") args.stateDir = argv[++i];
    else if (a === "--link-slice") args.linkSlice = Number(argv[++i]);
    else if (a === "--out") args.out = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  if (!args.out) args.out = path.join(args.stateDir, "slice-yield.json");
  return args;
}

const FUNNEL_RE =
  /^\[(.+?)\] funnel: screened=(\d+) dead=(\d+) dupIp=(\d+) claimErr=(\d+) quota=(\d+) distinctExitIps=(\d+) clean=(\d+) burned=(\d+) offset=(\d+)/;

async function loadFunnels(logPath) {
  const funnels = [];
  if (!fs.existsSync(logPath)) return funnels;
  const rl = readline.createInterface({
    input: fs.createReadStream(logPath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.includes("funnel:")) continue;
    const m = FUNNEL_RE.exec(line);
    if (!m) continue;
    funnels.push({
      ts: m[1],
      screened: Number(m[2]),
      dead: Number(m[3]),
      dup: Number(m[4]),
      claim: Number(m[5]),
      quota: Number(m[6]),
      exits: Number(m[7]),
      clean: Number(m[8]),
      burned: Number(m[9]),
      offset: Number(m[10]),
    });
  }
  return funnels;
}

function delta(last, base) {
  return {
    screened: last.screened - base.screened,
    dead: last.dead - base.dead,
    dup: last.dup - base.dup,
    claim: last.claim - base.claim,
    quota: last.quota - base.quota,
    exits: last.exits - base.exits,
    clean: last.clean - base.clean,
    burned: last.burned - base.burned,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const appendsPath = path.join(args.stateDir, "appends.jsonl");
  const logPath = path.join(args.stateDir, "harvester.log");
  const rows = fs
    .readFileSync(appendsPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean)
    .filter((r) => typeof r.fromByte === "number" && typeof r.toByte === "number" && r.toByte > r.fromByte);
  rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));

  const funnels = await loadFunnels(logPath);
  // index offset-sorted for binary search
  const offs = funnels.map((f) => f.offset);

  function lowerBound(x) {
    let lo = 0;
    let hi = offs.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offs[mid] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  const buckets = new Map(); // key -> stats
  function add(key, sliceStart, fresh, d) {
    let b = buckets.get(key);
    if (!b) {
      b = { key, sliceStart: sliceStart ?? null, fresh: 0, screened: 0, dead: 0, dup: 0, claim: 0, quota: 0, exits: 0, clean: 0, burned: 0 };
      buckets.set(key, b);
    }
    b.fresh += fresh || 0;
    for (const k of ["screened", "dead", "dup", "claim", "quota", "exits", "clean", "burned"]) b[k] += d[k] || 0;
  }

  for (const r of rows) {
    const lo = r.fromByte;
    const hi = r.toByte;
    // funnels with lo < offset <= hi
    const i0 = lowerBound(lo);
    const i1 = lowerBound(hi);
    if (i1 <= i0) continue;
    const last = funnels[i1 - 1];
    const prev = i0 > 0 ? funnels[i0 - 1] : null;
    let base;
    if (prev && prev.screened <= last.screened && prev.clean <= last.clean && prev.burned <= last.burned) {
      base = prev;
    } else {
      base = { screened: 0, dead: 0, dup: 0, claim: 0, quota: 0, exits: 0, clean: 0, burned: 0 };
    }
    const d = delta(last, base);

    let key;
    let sliceStart = null;
    if (typeof r.sliceStart === "number") {
      sliceStart = r.sliceStart;
      key = `s:${sliceStart}`;
    } else if (typeof r.linkCursor === "number") {
      // Derive start only when the ending cursor aligns with a full linkSlice
      // (rows from before sliceStart was logged); skip wrap/short slices.
      if (r.linkCursor >= args.linkSlice && r.linkCursor % args.linkSlice === 0) {
        sliceStart = r.linkCursor - args.linkSlice;
        key = `s:${sliceStart}`;
      } else {
        key = `cursor:${r.linkCursor}`;
      }
    } else {
      key = `src:${String(r.linkCursor)}`;
    }
    add(key, sliceStart, r.fresh, d);
  }

  const slices = [];
  const sources = {};
  for (const b of buckets.values()) {
    const out = { ...b, cleanPer1k: b.screened > 0 ? +((b.clean / b.screened) * 1000).toFixed(3) : 0 };
    if (b.sliceStart !== null) slices.push(out);
    else sources[b.key] = out;
  }
  slices.sort((a, b) => b.cleanPer1k - a.cleanPer1k || b.clean - a.clean);
  const report = {
    generatedAt: new Date().toISOString(),
    linkSlice: args.linkSlice,
    slices,
    sources,
  };
  fs.writeFileSync(args.out, JSON.stringify(report, null, 2) + "\n");
  const top = slices
    .filter((s) => s.screened >= 500)
    .slice(0, 10)
    .map((s) => `${s.sliceStart}:${s.clean}c/${s.screened}s=${s.cleanPer1k}/1k`)
    .join(" ");
  const srcSummary = Object.entries(sources)
    .map(([k, v]) => `${k}:${v.clean}c/${v.screened}s`)
    .join(" ");
  console.error(`slice-yield: ${slices.length} slices, ${Object.keys(sources).length} sources -> ${args.out} | top: ${top}${srcSummary ? " | " + srcSummary : ""}`);
  process.exit(0);
}

main().catch((e) => {
  console.error("slice-yield fatal:", String(e?.stack || e));
  process.exit(1);
});
