#!/usr/bin/env node
// Harvest ingest + dedupe (Q3: exact config hash).
//
// Reads candidate proxy URIs from one or more source files (the existing
// egress-provider.yaml today; GitHub subscription feeds later), canonicalizes
// each URI, hashes it (sha256 of the canonical form), and drops any config
// whose hash was already seen — regardless of node name. Emits a deduped,
// named candidate list for the harvester to judge through listener slots.
//
// Node naming: mihomo identifies proxies by the fragment (#name) or, when
// absent, a deterministic name derived from the URI. The harvester's provider
// file must use the SAME names so PUT /proxies/g<i> {name} resolves.
//
// Builtins only. Usage:
//   node egress-core/harvest-ingest.mjs --source <file> [--source <file>...]
//        [--limit N] [--json <path>]

import fs from "node:fs";
import crypto from "node:crypto";

const DEFAULT_SOURCE = "/home/gfardad/.local/state/native-free/mihomo-broker/egress-provider.yaml";

// Canonicalize a URI for hashing: strip the fragment (node name) and any
// trailing whitespace, keep scheme+authority+query. Two configs that differ
// only by fragment are the SAME config (same server/creds) → same hash.
export function canonicalUri(uri) {
  if (typeof uri !== "string") return null;
  const trimmed = uri.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  const sep = trimmed.indexOf("://");
  if (sep <= 0) return null;
  // Drop fragment (#...) — it is only the display name.
  const hashIdx = trimmed.indexOf("#");
  const base = (hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx)).trim();
  if (!base) return null;
  return base;
}

export function configHash(uri) {
  const canon = canonicalUri(uri);
  if (!canon) return null;
  return crypto.createHash("sha256").update(canon).digest("hex");
}

// Extract the display node name from a URI fragment, or derive a stable name.
// Fragments that are not safe ASCII identifiers (emoji, spaces, control chars —
// common in harvested subscription configs like "#🔒") are rejected in favour of
// a stable hash-derived name, so mihomo selector matching stays reliable.
export function nodeNameFor(uri, index) {
  if (typeof uri !== "string") return `cand-${index}`;
  const hashIdx = uri.indexOf("#");
  if (hashIdx !== -1) {
    const frag = uri.slice(hashIdx + 1).trim();
    if (frag && /^[\x21-\x7E]+$/.test(frag) && !/\s/.test(frag)) return frag;
  }
  // Derive a stable name from the hash so re-ingest is idempotent.
  const h = configHash(uri);
  return h ? `cand-${h.slice(0, 16)}` : `cand-${index}`;
}

// mihomo cannot load ss:// (Shadowsocks 2022) URIs from a file provider — it
// silently drops them, so they can never be screened. Skip them at ingest and
// count them separately so the live/quota ratios reflect only loadable configs.
const UNSUPPORTED_SCHEMES = new Set(["ss"]);

// Parse a source file into { uri, name } candidates, deduped by config hash.
// `limit` caps how many candidates are collected (early-stop), so a huge source
// (e.g. a 1.9M-line harvest) does not have to be fully materialized.
export function ingestSource(filePath, { seenHashes, limit } = {}) {
  const seen = seenHashes ?? new Set();
  const out = [];
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (e) {
    return { candidates: out, error: String(e), duplicates: 0, total: 0, unsupported: 0 };
  }
  const lines = text.split(/\r?\n/);
  let duplicates = 0;
  let total = 0;
  let unsupported = 0;
  let index = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    total++;
    const schemeMatch = line.match(/^([a-z0-9]+):\/\//i);
    if (schemeMatch && UNSUPPORTED_SCHEMES.has(schemeMatch[1].toLowerCase())) {
      unsupported++;
      continue;
    }
    const h = configHash(line);
    if (!h) continue;
    if (seen.has(h)) {
      duplicates++;
      continue;
    }
    seen.add(h);
    out.push({ uri: line, name: nodeNameFor(line, index), hash: h });
    index++;
    if (limit && out.length >= limit) break;
  }
  return { candidates: out, duplicates, total, unsupported };
}

// Ingest multiple sources, deduped across all of them by config hash.
export function ingestSources(filePaths, options = {}) {
  const seen = new Set();
  const all = [];
  let duplicates = 0;
  let total = 0;
  let unsupported = 0;
  // Cap: enough candidates to satisfy skip + limit across all sources.
  const need = (options.skip || 0) + (options.limit || 0);
  for (const p of filePaths) {
    const perSourceLimit = need > 0 ? need - all.length : undefined;
    const r = ingestSource(p, { seenHashes: seen, limit: perSourceLimit });
    duplicates += r.duplicates;
    total += r.total;
    unsupported += r.unsupported ?? 0;
    // Append without spread (a huge candidate array would overflow the stack).
    for (const c of r.candidates) all.push(c);
    if (need > 0 && all.length >= need) break;
  }
  // Apply skip offset: advance past the first `skip` candidates so a run can
  // scan a fresh slice of the pool instead of re-screening the same head.
  const sliced = options.skip ? all.slice(options.skip) : all;
  if (options.limit) sliced.length = Math.min(sliced.length, options.limit);
  return { candidates: sliced, duplicates, total, unsupported, skip: options.skip ?? 0 };
}

function parseArgs(argv) {
  const args = { sources: [], limit: 0, json: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--source") args.sources.push(argv[++i]);
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--json") args.json = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  if (args.sources.length === 0) args.sources.push(DEFAULT_SOURCE);
  return args;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = parseArgs(process.argv.slice(2));
  const r = ingestSources(args.sources, { limit: args.limit || undefined });
  const summary = {
    sources: args.sources,
    total: r.total,
    duplicates: r.duplicates,
    unique: r.candidates.length,
    sample: r.candidates.slice(0, 3).map((c) => ({ name: c.name, hash: c.hash.slice(0, 12) })),
  };
  if (args.json) {
    fs.writeFileSync(args.json, JSON.stringify({ ...summary, candidates: r.candidates }, null, 2) + "\n");
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(JSON.stringify(summary, null, 2));
  }
}
