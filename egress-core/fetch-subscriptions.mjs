#!/usr/bin/env node
// Subscription-link fetcher — turns subscription URLs into proxy config URIs.
//
// A subscription feed is an HTTP(S) URL that returns a list of proxy configs in
// one of several shapes:
//   - plain text: one proxy URI per line (vless://, vmess://, trojan://, ...)
//   - base64 blob: a single base64 string that decodes to the URI list
//   - clash yaml: a `proxies:` list of {name, type, server, port, ...} objects
//
// This fetcher pulls a batch of links, normalizes each response into canonical
// proxy URIs, dedupes by config hash, and writes them to an output file the
// harvester can ingest with --source.
//
// Sampled yield: ~30% of links are alive and return ~9 configs each (vs the
// static harvest's ~1% live rate) — subscriptions are curated and fresher.
//
// Usage:
//   node egress-core/fetch-subscriptions.mjs --links subscriptions.txt \
//        --out fetched-configs.txt [--limit 500] [--concurrency 32] [--timeout 8000]

import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { configHash } from "./harvest-ingest.mjs";

const execFileP = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 32;
const DEFAULT_IFACE = "";

// Fetch a link via curl (used when --iface is given: bind the source address to
// the Throne tunnel's IP so ISP-blocked hosts like raw.githubusercontent.com are
// reachable). curl also gives a hard wall-clock timeout.
async function fetchLinkViaCurl(url, timeoutMs, iface) {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const argv = [
    "-s", "-m", String(secs), "-L",
    "-H", "user-agent: Mozilla/5.0 (subscription-fetcher)",
    "--interface", iface,
    "-w", "\n__HTTP__%{http_code}",
    url,
  ];
  try {
    const { stdout } = await execFileP("curl", argv, {
      timeout: timeoutMs + 2000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    });
    const idx = stdout.lastIndexOf("\n__HTTP__");
    const body = idx >= 0 ? stdout.slice(0, idx) : stdout;
    const status = idx >= 0 ? Number(stdout.slice(idx + 9)) : 0;
    if (!status || status >= 400) return { url, uris: [], status };
    return { url, uris: normalizeSubscriptionBody(body), status };
  } catch (e) {
    return { url, uris: [], status: "err:" + String(e?.message || e).slice(0, 40) };
  }
}


function log(...a) {
  console.error(`[${new Date().toISOString()}]`, ...a);
}

function parseArgs(argv) {
  const args = {
    links: "",
    out: "/tmp/fetched-configs.txt",
    limit: 0,
    concurrency: DEFAULT_CONCURRENCY,
    timeout: DEFAULT_TIMEOUT_MS,
    iface: DEFAULT_IFACE,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--links") args.links = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (a === "--timeout") args.timeout = Number(argv[++i]);
    else if (a === "--iface") args.iface = argv[++i];
    else throw new Error("unknown arg " + a);
  }
  if (!args.links) throw new Error("--links is required");
  return args;
}

// Decode a base64 string (with or without whitespace) to UTF-8, or null.
function tryBase64Decode(s) {
  const cleaned = s.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/=_-]+$/.test(cleaned)) return null;
  try {
    const b64 = cleaned.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
    const decoded = Buffer.from(b64 + pad, "base64").toString("utf8");
    // Sanity: a proxy list has URI schemes.
    return /:\/\//.test(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

// Extract proxy URIs from a clash-style yaml `proxies:` block. This is a
// best-effort normalizer: it pulls server/port/type/name and emits a vless/vmess
// placeholder URI only when enough info is present; full fidelity reconstruction
// of every clash proxy field is out of scope (the harvester screens whatever it
// can load). Returns [] when the block cannot be normalized.
function extractClashProxies(text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  let inProxies = false;
  let cur = null;
  const flush = () => {
    if (!cur) return;
    // Only emit when we have a server and port; type maps to a scheme.
    if (cur.server && cur.port) {
      const scheme = cur.type === "vless" ? "vless" : cur.type === "vmess" ? "vmess" : cur.type === "trojan" ? "trojan" : cur.type === "hysteria2" ? "hysteria2" : null;
      if (scheme) {
        const name = encodeURIComponent(cur.name || `${cur.type}-${cur.server}`);
        out.push(`${scheme}://${cur.server}:${cur.port}#${name}`);
      }
    }
    cur = null;
  };
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    if (/^proxies\s*:/.test(line)) {
      inProxies = true;
      continue;
    }
    if (!inProxies) continue;
    if (/^\S/.test(line) && !/^\s/.test(raw)) {
      // Left-level key after proxies block ended.
      flush();
      inProxies = false;
      continue;
    }
    const m = line.match(/^\s*-\s*\{?(.*)$/);
    const itemLine = m ? m[1] : line.replace(/^\s*-\s*/, "");
    const field = (k) => {
      const fm = itemLine.match(new RegExp(`\\b${k}\\s*:\\s*("?[^",}]+"?|[^,}]+)`));
      return fm ? fm[1].replace(/^"|"$/g, "").trim() : null;
    };
    if (/^\s*-\s/.test(line) || (cur === null && /^\s*\{/.test(line))) {
      flush();
      cur = { type: field("type"), server: field("server"), port: field("port"), name: field("name") };
      // Inline single-line object: parse all fields at once.
      const t = field("type"), s = field("server"), p = field("port"), n = field("name");
      if (t || s || p) cur = { type: t, server: s, port: p, name: n };
    } else if (cur) {
      const t = field("type"), s = field("server"), p = field("port"), n = field("name");
      if (t) cur.type = t;
      if (s) cur.server = s;
      if (p) cur.port = p;
      if (n) cur.name = n;
    }
  }
  flush();
  return out;
}

// Normalize a subscription response body into an array of proxy URIs.
export function normalizeSubscriptionBody(body) {
  if (!body || typeof body !== "string") return [];
  const text = body.trim();
  if (!text) return [];

  // 1. Plain text URI list: lines that look like scheme://...
  const uriLines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && /^[a-z0-9]+:\/\//i.test(l));
  if (uriLines.length > 0) return uriLines;

  // 2. Base64 blob (single token, decodes to URIs).
  const decoded = tryBase64Decode(text);
  if (decoded) {
    const inner = decoded
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && /^[a-z0-9]+:\/\//i.test(l));
    if (inner.length > 0) return inner;
  }

  // 3. Clash yaml proxies block.
  if (/proxies\s*:/.test(text)) {
    const proxies = extractClashProxies(text);
    if (proxies.length > 0) return proxies;
  }

  return [];
}

// Fetch one link, normalize, return { url, uris, status }.
async function fetchLink(url, timeoutMs) {
  const controller = new AbortController();
  let timer;
  try {
    // Hard wall-clock timeout: Promise.race guarantees we return at timeoutMs
    // even if the underlying fetch's DNS lookup / socket stalls in a way the
    // AbortController does not interrupt (a dead subscription parallel slice
    // once took 17 minutes for 500 dead links because aborts did not fire).
    const attempt = (async () => {
      const res = await fetch(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: { "user-agent": "Mozilla/5.0 (subscription-fetcher)" },
      });
      if (!res.ok) return { url, uris: [], status: res.status };
      const body = await res.text();
      return { url, uris: normalizeSubscriptionBody(body), status: res.status };
    })();
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
        reject(new Error("timeout"));
      }, timeoutMs);
    });
    return await Promise.race([attempt, timeout]);
  } catch (e) {
    return { url, uris: [], status: "err:" + String(e?.message || e).slice(0, 40) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const links = fs
    .readFileSync(args.links, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && /^https?:\/\//i.test(l));
  const batch = args.limit ? links.slice(0, args.limit) : links;
  log(`fetching ${batch.length} subscription links (concurrency ${args.concurrency}, timeout ${args.timeout}ms)`);

  const seen = new Set();
  const outUris = [];
  let alive = 0;
  let dead = 0;
  let cursor = 0;

  const workers = Array.from({ length: Math.min(args.concurrency, batch.length) }, async () => {
    while (cursor < batch.length) {
      const url = batch[cursor++];
      const { uris, status } = args.iface
        ? await fetchLinkViaCurl(url, args.timeout, args.iface)
        : await fetchLink(url, args.timeout);
      if (uris.length > 0) {
        alive++;
        for (const u of uris) {
          const h = configHash(u);
          if (!h || seen.has(h)) continue;
          seen.add(h);
          outUris.push(u);
        }
      } else {
        dead++;
      }
    }
  });
  await Promise.all(workers);

  fs.writeFileSync(args.out, outUris.length ? outUris.join("\n") + "\n" : "");
  log(`done: ${alive} alive / ${dead} dead links, ${outUris.length} unique configs written to ${args.out}`);
}

// Only run as a CLI when invoked directly, so the module is importable (for
// tests and the subscription-pipeline) without requiring --links.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    log("fatal:", String(e?.stack || e));
    process.exit(1);
  });
}
