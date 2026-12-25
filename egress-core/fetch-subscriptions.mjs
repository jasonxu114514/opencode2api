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
//        [--retries 2] [--recovery-concurrency 6] [--recovery-timeout 12000]

import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { configHash } from "./harvest-ingest.mjs";

const execFileP = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_CONCURRENCY = 10;
const DEFAULT_IFACE = "";
const DEFAULT_RETRIES = 0;
// A burst that trips a per-host throttle/stream limit fails every in-flight
// fetch at once and the whole slice looks dead. A gentle second pass at lower
// concurrency recovers those links; if pass 1 aborted wholesale we first back
// off so the throttle can reset (higher concurrency would make throttling worse).
const DEFAULT_RECOVERY_CONCURRENCY = 12;
const DEFAULT_RECOVERY_TIMEOUT_MS = 8000;
const DEFAULT_RECOVERY_BACKOFF_MS = 15000;
const DEFAULT_RECOVERY_MAX_MS = 120000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Transport errors (curl exit / fetch throw), empty status, 429 and 5xx are
// transient and worth retrying; HTTP 4xx (except 429) means the link is gone.
export function isTransientStatus(status) {
  if (typeof status === "string") return status.startsWith("err:");
  return !status || status === 429 || status >= 500;
}

async function fetchWithRetry(url, args, timeoutMs, retries) {
  let res;
  const markEnv = args.mark
    ? { ...process.env, LD_PRELOAD: args.markShim, OMP_SO_MARK: String(args.mark) }
    : undefined;
  for (let attempt = 0; attempt <= retries; attempt++) {
    res = args.iface || args.proxy || args.mark
      ? await fetchLinkViaCurl(url, timeoutMs, args.iface, args.proxy, markEnv)
      : await fetchLink(url, timeoutMs);
    if (res.uris.length > 0) return res;
    if (attempt === retries || !isTransientStatus(res.status)) return res;
    await sleep(250 * 2 ** attempt + Math.floor(Math.random() * 150));
  }
  return res;
}

// Fetch a link via curl (used when --iface or --proxy is given: bind the source
// address to the Throne tunnel's IP, or dial via a local proxy such as Throne's
// mixed port 127.0.0.1:2080 — with `-x` curl hands the hostname to the proxy so
// it does not depend on the host's (flaky) DNS or routing). curl also gives a
// hard wall-clock timeout.
async function fetchLinkViaCurl(url, timeoutMs, iface, proxy = "", markEnv = undefined) {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const argv = [
    "-s", "-m", String(secs), "-L",
    "-H", "user-agent: Mozilla/5.0 (subscription-fetcher)",
    ...(proxy ? ["-x", proxy] : iface ? ["--interface", iface] : []),
    "-w", "\n__HTTP__%{http_code}",
    url,
  ];
  try {
    const { stdout } = await execFileP("curl", argv, {
      timeout: timeoutMs + 2000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
      ...(markEnv ? { env: markEnv } : {}),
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
    proxy: "",
    mark: 0,
    markShim: "",
    retries: DEFAULT_RETRIES,
    recoveryConcurrency: DEFAULT_RECOVERY_CONCURRENCY,
    recoveryTimeout: DEFAULT_RECOVERY_TIMEOUT_MS,
    recoveryBackoffMs: DEFAULT_RECOVERY_BACKOFF_MS,
    recoveryMaxMs: DEFAULT_RECOVERY_MAX_MS,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--links") args.links = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--limit") args.limit = Number(argv[++i]);
    else if (a === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (a === "--timeout") args.timeout = Number(argv[++i]);
    else if (a === "--iface") args.iface = argv[++i];
    else if (a === "--proxy") args.proxy = argv[++i];
    else if (a === "--mark") args.mark = Number(argv[++i]);
    else if (a === "--mark-shim") args.markShim = argv[++i];
    else if (a === "--retries") args.retries = Number(argv[++i]);
    else if (a === "--recovery-concurrency") args.recoveryConcurrency = Number(argv[++i]);
    else if (a === "--recovery-timeout") args.recoveryTimeout = Number(argv[++i]);
    else if (a === "--recovery-backoff-ms") args.recoveryBackoffMs = Number(argv[++i]);
    else if (a === "--recovery-max-ms") args.recoveryMaxMs = Number(argv[++i]);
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
  log(
    `fetching ${batch.length} subscription links (concurrency ${args.concurrency}, timeout ${args.timeout}ms, ` +
    `retries ${args.retries}, recovery c=${args.recoveryConcurrency} t=${args.recoveryTimeout}ms)`
  );

  const results = new Array(batch.length);
  async function runPass(indices, concurrency, timeoutMs, retries, abortOnZero = false, maxMs = 0) {
    let i = 0;
    let completed = 0;
    let aliveCount = 0;
    let transientCount = 0;
    let aborted = false;
    const abortReasons = new Map();
    const passStart = Date.now();
    const workers = Array.from({ length: Math.min(concurrency, indices.length) }, async () => {
      for (; ;) {
        if (aborted) return;
        if (maxMs > 0 && Date.now() - passStart >= maxMs) {
          aborted = true;
          return;
        }
        const pos = i++;
        if (pos >= indices.length) return;
        const idx = indices[pos];
        const res = await fetchWithRetry(batch[idx], args, timeoutMs, retries);
        results[idx] = res;
        completed++;
        if (res.uris.length > 0) aliveCount++;
        else {
          const key = typeof res.status === "string" ? "err" : `http${res.status}`;
          abortReasons.set(key, (abortReasons.get(key) || 0) + 1);
          if (isTransientStatus(res.status)) transientCount++;
        }
        // Zero alive results after a couple of waves -> stop, regardless of
        // the failure kind. The earlier transient>=50% guard never fired when
        // non-transient failures dominated (http404/http403/http200-empty, the
        // normal answer of dead subscription links), so the recovery pass
        // ground through thousands of links at 2 attempts x timeout each
        // (observed: 9.5 min silent stall on 5,000 links at c=12).
        if (abortOnZero && !aborted && completed >= Math.max(2 * concurrency, 24) && aliveCount === 0) {
          aborted = true;
        }
      }
    });
    await Promise.all(workers);
    return { aborted, completed, abortReasons };
  }

  const pass1 = await runPass(batch.map((_, i) => i), args.concurrency, args.timeout, args.retries, true);
  if (pass1.aborted) {
    const hist = [...pass1.abortReasons].map(([k, v]) => `${k}=${v}`).join(" ");
    log(`pass 1 aborted early after ${pass1.completed}/${batch.length} links (0 alive, transient failures) [${hist}]`);
  }

  const retryIdx = [];
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (!r || (r.uris.length === 0 && isTransientStatus(r.status))) retryIdx.push(i);
  }
  if (retryIdx.length > 0 && args.recoveryConcurrency > 0 && args.recoveryTimeout > 0) {
    if (pass1.aborted && args.recoveryBackoffMs > 0) {
      log(`backing off ${args.recoveryBackoffMs}ms before recovery pass`);
      await sleep(args.recoveryBackoffMs);
    }
    log(`recovery pass: ${retryIdx.length} unfetched/transient-failed links at concurrency ${args.recoveryConcurrency}`);
    const pass2 = await runPass(retryIdx, args.recoveryConcurrency, args.recoveryTimeout, 1, true, args.recoveryMaxMs);
    if (pass2.aborted) log(`recovery pass aborted early after ${pass2.completed}/${retryIdx.length} links`);
  }

  const seen = new Set();
  const outUris = [];
  let alive = 0;
  let dead = 0;
  const statusHist = new Map();
  for (const r of results) {
    if (!r) {
      dead++;
      statusHist.set("aborted", (statusHist.get("aborted") || 0) + 1);
      continue;
    }
    if (r.uris.length > 0) {
      alive++;
      for (const u of r.uris) {
        const h = configHash(u);
        if (!h || seen.has(h)) continue;
        seen.add(h);
        outUris.push(u);
      }
    } else {
      dead++;
      const key = typeof r.status === "string" ? "err" : `http${r.status}`;
      statusHist.set(key, (statusHist.get(key) || 0) + 1);
    }
  }

  fs.writeFileSync(args.out, outUris.length ? outUris.join("\n") + "\n" : "");
  const hist = [...statusHist].map(([k, v]) => `${k}=${v}`).join(" ");
  log(
    `done: ${alive} alive / ${dead} dead links, ${outUris.length} unique configs written to ${args.out}` +
    (hist ? ` [${hist}]` : "")
  );
}

// Only run as a CLI when invoked directly, so the module is importable (for
// tests and the subscription-pipeline) without requiring --links.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  // Explicit exit: an aborted pass can leave undici keep-alive sockets open,
  // which keeps the event loop alive forever after main() has logged done.
  // Node v26.15.1 bug: process.exit() itself HANGS while a TLS fetch is
  // pending (verified: prints "Exited the environment" then never returns;
  // even a pre-scheduled SIGKILL timer never fires). SIGKILL terminates
  // immediately; supply-loop treats SIGKILL after a "done:" line as success.
  main()
    .then(() => {
      process.kill(process.pid, "SIGKILL");
    })
    .catch((e) => {
      log("fatal:", String(e?.stack || e));
      process.kill(process.pid, "SIGKILL");
    });
}
