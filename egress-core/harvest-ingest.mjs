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
// mihomo URL-DECODES the # fragment when it names a proxy (e.g.
// "%F0%9F%87%AB%F0%9F%87%AEFI_12%7C3.7MB%2Fs" -> "🇫🇮FI_12|3.7MB/s"), so the
// bind name must be the DECODED fragment or it never matches. Fragments that
// decode to non-ASCII (emoji) or contain whitespace are rejected in favour of a
// stable hash-derived name, so mihomo selector matching stays reliable.
export function nodeNameFor(uri, index) {
  if (typeof uri !== "string") return `cand-${index}`;
  // Always use a hash-derived unique name: fragment/ps display names collide
  // constantly in free subscription lists (many configs named "美国", "US", …)
  // and mihomo dedupes same-named proxies — which makes some nodes unbindable.
  const h = configHash(uri);
  return h ? `cand-${h.slice(0, 16)}` : `cand-${index}`;
}

// Schemes mihomo CAN load from a file provider (allowlist). Everything else —
// ss:// (Shadowsocks 2022, silently dropped), ssr://, tuic://, and non-proxy
// lines like https://, anytls://, wireguard:// that appear in fetched
// subscription output — is skipped at ingest so it can never reach the provider.
// socks5:// and http:// verified accepted by the file provider (throwaway
// mihomo test: `cand-socks5a`, `cand-httpa` listed) — enables feeding public
// SOCKS5/HTTP proxy lists as a separate exit-IP population.
const MIHOMO_SCHEMES = new Set(["vless", "vmess", "trojan", "hysteria2", "hy2", "socks5", "http"]);

// A config is "mihomo-poisonous" if it makes mihomo reject the ENTIRE provider
// refresh with HTTP 503 (one bad URI kills the whole batch; mihomo Meta has no
// skip-invalid option). Harvested subscriptions contain several poison classes:
//   1. hysteria2/hy2 with obfs declared but no obfs-password.
//   2. HTML-encoded ampersands (&amp;) — mihomo splits params on "&", so
//      "&amp;obfs-password=x" parses as param "amp;obfs-password" -> password
//      seen MISSING. (Handled by decoding before the check AND normalizing the
//      stored URI.)
//   3. Placeholder/example endpoints (example.com, hy2-secret@, peer.example)
//      that are not real servers and fail to parse/dial.
//   4. Invalid TLS fingerprint values (fp= must be a known browser id or hex).
function decodeHtmlEntities(s) {
  return s
    .replace(/&amp;/gi, "&")
    .replace(/&#38;/g, "&")
    .replace(/&#x26;/gi, "&");
}

const VALID_FINGERPRINTS = /^(chrome|firefox|safari|edge|ios|android|random|\$random|qr|[0-9a-f]{64})$/i;

// Structural check: a loadable proxy URI must have a scheme, an @-optional
// userinfo, a host (IPv4, bracketed IPv6, or hostname), and a numeric port
// 1-65535. Harvested subscriptions contain truncated/garbage lines (e.g.
// "trojan://ZU)0ryc#", "...:4…") that make mihomo reject the whole provider
// ("cannot parse 'port' as int"). Drop anything that does not parse.
const HOST_PORT_RE = /:\/\/(?:[^@\/\s]*@)?(\[[0-9a-fA-F:]+\]|[^:\/?\s#]+):(\d+)(?=[\/?#]|$)/;

function hasValidHostPort(decoded) {
  const m = decoded.match(HOST_PORT_RE);
  if (!m) return false;
  const port = Number(m[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

// vmess URIs are base64-encoded JSON (vmess://<base64>), NOT host:port form —
// the add/port live inside the decoded JSON. The host:port regex would wrongly
// reject every standard vmess URI, so special-case them: decode the base64 and
// validate that `add` (host) and `port` are present.
function isValidVmessBase64(decoded) {
  const m = decoded.match(/^vmess:\/\/([A-Za-z0-9+/=_-]+)$/i);
  if (!m) return false;
  try {
    let b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const json = JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
    return Boolean(json.add) && json.port !== undefined && json.port !== null && json.port !== "";
  } catch {
    return false;
  }
}

function isMihomoPoisonous(line) {
  const decoded = decodeHtmlEntities(line);
  // 0a. vmess base64 form: validate via decoded JSON, not the host:port regex.
  if (/^vmess:\/\//i.test(decoded)) {
    if (isValidVmessBase64(decoded)) return false;
    // Not valid base64 vmess — fall through to the host:port check (some vmess
    // URIs use host:port form); if that also fails, it is poison.
  }
  // 0. Structural: must have a valid host:port or mihomo 503s the whole batch.
  if (!hasValidHostPort(decoded)) return true;
  // 3. Placeholder/example endpoints are never real servers.
  if (/example\.com|hy2-secret@|peer\.example/i.test(decoded)) return true;
  const m = decoded.match(/^(hysteria2|hy2):\/\//i);
  if (m) {
    // 1. obfs declared but no obfs-password -> 503 "missing obfs password".
    if (/obfs=/i.test(decoded) && !/obfs-password=/i.test(decoded)) return true;
  }
  // 4. Invalid TLS fingerprint (vless/vmess/trojan fp= param).
  const fp = decoded.match(/[?&]fp=([^&]*)/);
  if (fp && !VALID_FINGERPRINTS.test(fp[1])) return true;
  return false;
}

// Parse a source file into { uri, name } candidates, deduped by config hash.
// `limit` caps how many candidates are collected (early-stop), so a huge source
// (e.g. a 1.9M-line harvest) does not have to be fully materialized.
//
// Streaming-usable helpers (exported for the harvester's tail mode, which does
// not go through ingestSource): a line is loadable iff its scheme is in the
// mihomo allowlist and it is not a known provider-poison class.
export function normalizeConfigLine(line) {
  return decodeHtmlEntities(String(line ?? "").trim());
}

export function isSupportedConfigLine(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  const schemeMatch = trimmed.match(/^([a-z0-9]+):\/\//i);
  if (!schemeMatch || !MIHOMO_SCHEMES.has(schemeMatch[1].toLowerCase())) return false;
  return !isMihomoPoisonous(trimmed);
}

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
    // Allowlist: keep only mihomo-loadable proxy schemes; skip everything else
    // (ss/ssr/tuic and non-proxy lines like https://, anytls://, wireguard://).
    if (!schemeMatch || !MIHOMO_SCHEMES.has(schemeMatch[1].toLowerCase())) {
      unsupported++;
      continue;
    }
    // Drop configs that make mihomo reject the whole provider refresh (503),
    // e.g. hysteria2 with obfs declared but no obfs-password.
    if (isMihomoPoisonous(line)) {
      unsupported++;
      continue;
    }
    // Normalize HTML-encoded ampersands from subscription feeds: mihomo splits
    // query params on "&", so a stored "&amp;obfs-password=x" is parsed as param
    // "amp;obfs-password" and the password is seen as MISSING (503). Decode so
    // the written URI has real "&" separators.
    const uri = decodeHtmlEntities(line);
    const h = configHash(uri);
    if (!h) continue;
    if (seen.has(h)) {
      duplicates++;
      continue;
    }
    seen.add(h);
    out.push({ uri, name: nodeNameFor(uri, index), hash: h });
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
