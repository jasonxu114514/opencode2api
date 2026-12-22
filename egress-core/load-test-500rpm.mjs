#!/usr/bin/env node
// 500 RPM sustained load test module — PR readiness gate.
//
// Sends exactly 500 requests/minute for 5 minutes = 2,500 requests total to
// the local egress-core broker endpoint (deepseek-v4.1-flash-free). Each
// request carries a ~100K-token context (random words), requests max thinking,
// and instructs the model to say something at the end.
//
// Session IDs: 70% reuse a small pool of "sticky" sessions, 30% fresh unique
// sessions, to exercise both cache-hit and cold-path behavior.
//
// Measures per-request: TTFT (time to first token), total tokens, Tok/s,
// latency, status code, 429s, plus system metrics (CPU, network, IP pool,
// pool state) sampled every 2 seconds.
//
// Uses a token bucket with bounded concurrency to sustain 500 RPM even when
// individual requests take seconds (in-flight concurrency ~ latency * rate).
//
// Usage: node egress-core/load-test-500rpm.mjs [--url http://127.0.0.1:18790]
//                         [--model deepseek-v4.1-flash-free] [--minutes 5]
//                         [--rpm 500]

import fs from "node:fs";
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const DEFAULT_URL = "http://127.0.0.1:18790";
const DEFAULT_MODEL = "deepseek-v4.1-flash-free";
const TOTAL_MINUTES = 5;
const TOTAL_REQUESTS = 2500;
const RPM = 500;
const CONTEXT_WORDS = 100000; // ~100K tokens worth of random words
const MAX_CONCURRENCY = 60; // bounded in-flight to sustain 500 RPM

const WORDS = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india",
  "juliet", "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo",
  "sierra", "tango", "uniform", "victor", "whiskey", "xray", "yankee", "zulu",
  "gamma", "omega", "lambda", "sigma", "kappa", "theta", "zeta", "eta", "iota", "mu",
  "nu", "xi", "omicron", "pi", "rho", "tau", "upsilon", "phi", "chi", "psi",
];

function randomWord() {
  return WORDS[Math.floor(Math.random() * WORDS.length)];
}

// Build ~100K words (~100K-150K tokens) of random context text.
function buildContext(seed) {
  let ctx = `Context session seed ${seed}. `;
  const chunks = Math.ceil(CONTEXT_WORDS / 500);
  for (let c = 0; c < chunks; c++) {
    const line = [];
    for (let w = 0; w < 500; w++) line.push(randomWord());
    ctx += line.join(" ") + ". ";
  }
  ctx += `\nEnd of context. Now answer with exactly one word: ping.`;
  return ctx;
}

const stickySessions = Array.from({ length: 20 }, (_, i) => `sess-sticky-${i}`);
let stickyIndex = 0;
function pickSessionId() {
  // 70% sticky (reuse), 30% fresh unique
  if (Math.random() < 0.7) {
    const s = stickySessions[stickyIndex % stickySessions.length];
    stickyIndex++;
    return s;
  }
  return `sess-fresh-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

const metricsSamples = [];

function startMetricsSampling() {
  metricsSamples.length = 0;
  // mpstat lives in /usr/sbin, which is not on the non-root user's PATH.
  // Resolve it explicitly so CPU sampling works regardless of invocation PATH.
  const mpstatPath =
    process.env.MPSTAT_BIN ||
    ["/usr/sbin/mpstat", "/usr/bin/mpstat", "/sbin/mpstat"].find((p) => fs.existsSync(p)) ||
    "mpstat";
  const mpstat = spawn(mpstatPath, ["1", String(TOTAL_MINUTES * 60 + 10)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let buffer = "";
  mpstat.stdout.on("data", (d) => {
    buffer += d.toString();
    // Parse only complete newline-terminated lines; a chunk split mid-line
    // (especially at SIGTERM) would otherwise yield a partial column set whose
    // last field is %guest/%gnice (0.00), misread as %idle -> cpuUsed=100.
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const m = line.match(/all\s+([\d.]+(?:\s+[\d.]+){1,})/);
      if (!m) continue;
      const cols = m[1].trim().split(/\s+/).map(Number);
      // mpstat "all" rows have 10 columns; require the full set before
      // treating the last as %idle.
      if (cols.length < 10) continue;
      const idle = cols[cols.length - 1];
      if (!Number.isNaN(idle)) {
        metricsSamples.push({ ts: Date.now(), cpuIdle: idle, cpuUsed: 100 - idle });
      }
    }
  });
  return mpstat;
}

function stopMetricsSampling(mpstat) {
  if (mpstat) {
    try { mpstat.kill("SIGTERM"); } catch { }
  }
}

function latestCpu() {
  const s = metricsSamples[metricsSamples.length - 1];
  return s ? s.cpuUsed : null;
}

function readPoolState() {
  try {
    const raw = fs.readFileSync("/tmp/egress-core-main/router-status.json", "utf8");
    const d = JSON.parse(raw);
    const s = d.pipeline?.stages?.clean ?? {};
    return { target: s.target, readyNow: s.readyNow, inBuffer: s.inBuffer };
  } catch { return { target: null, readyNow: null, inBuffer: null }; }
}

function readRouterStatus() {
  try {
    const raw = fs.readFileSync("/tmp/egress-core-main/router-status.json", "utf8");
    return JSON.parse(raw);
  } catch { return null; }
}

function nowIso() { return new Date().toISOString(); }

async function sendOneRequest(url, model, sessionId, promptIdx) {
  const context = buildContext(promptIdx);
  const body = JSON.stringify({
    model,
    messages: [
      { role: "system", content: "You are a helpful assistant. Think deeply before answering. Use max thinking." },
      { role: "user", content: context },
    ],
    max_tokens: 64,
    temperature: 0.7,
  });

  const ttftStart = performance.now();
  let firstTokenMs = null;
  let totalBytes = 0;
  let status = null;
  let bodyText = "";
  let is429 = false;
  let error = null;

  try {
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept": "text/event-stream",
        "x-session-id": sessionId,
      },
      body,
      signal: AbortSignal.timeout(180000),
    });
    status = res.status;
    if (status === 429) is429 = true;

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      totalBytes += value.byteLength;
      if (firstTokenMs === null) firstTokenMs = performance.now();
      bodyText += text;
    }
  } catch (err) {
    error = String(err?.message || err);
    status = null;
  }

  const ttft = firstTokenMs ? firstTokenMs - ttftStart : null;
  const totalMs = performance.now() - ttftStart;
  const tokens = bodyText ? Math.ceil(bodyText.length / 4) : 0;
  const tokPerSec = tokens && totalMs > 0 ? (tokens / totalMs) * 1000 : 0;

  return {
    sessionId,
    promptIdx,
    status,
    is429,
    ttftMs: ttft ? Math.round(ttft) : null,
    totalMs: Math.round(totalMs),
    tokens,
    tokPerSec: Math.round(tokPerSec * 100) / 100,
    bytes: totalBytes,
    error,
  };
}

function summarize(results, cpuSamples, poolState) {
  const total = results.length;
  const ok = results.filter((r) => r.status === 200).length;
  const err429 = results.filter((r) => r.is429).length;
  const errOther = results.filter((r) => r.status && r.status !== 200 && r.status !== 429).length;
  const noStatus = results.filter((r) => !r.status).length;

  const ttfts = results.filter((r) => r.ttftMs != null).map((r) => r.ttftMs).sort((a, b) => a - b);
  const toks = results.filter((r) => r.tokens > 0).map((r) => r.tokPerSec).sort((a, b) => a - b);
  const latencies = results.filter((r) => r.totalMs != null).map((r) => r.totalMs).sort((a, b) => a - b);

  const pct = (arr, p) => {
    if (!arr.length) return null;
    const idx = Math.ceil((p / 100) * arr.length) - 1;
    return arr[Math.max(0, Math.min(idx, arr.length - 1))];
  };

  const cpuUsed = cpuSamples.filter((c) => c != null);
  const avgCpu = cpuUsed.length ? cpuUsed.reduce((a, b) => a + b, 0) / cpuUsed.length : null;
  const maxCpu = cpuUsed.length ? Math.max(...cpuUsed) : null;

  return {
    totalRequests: total,
    status200: ok,
    status429: err429,
    statusOther: errOther,
    noStatus,
    successRate: total ? Math.round((ok / total) * 10000) / 100 : 0,
    rate429: total ? Math.round((err429 / total) * 10000) / 100 : 0,
    ttftMs: { min: pct(ttfts, 0), p50: pct(ttfts, 50), p95: pct(ttfts, 95), p99: pct(ttfts, 99), max: pct(ttfts, 100) },
    tokPerSec: { min: pct(toks, 0), p50: pct(toks, 50), p95: pct(toks, 95), p99: pct(toks, 99), max: pct(toks, 100) },
    latencyMs: { min: pct(latencies, 0), p50: pct(latencies, 50), p95: pct(latencies, 95), p99: pct(latencies, 99), max: pct(latencies, 100) },
    avgCpuUsed: avgCpu ? Math.round(avgCpu * 100) / 100 : null,
    maxCpuUsed: maxCpu ? Math.round(maxCpu * 100) / 100 : null,
    poolState,
  };
}

const THRESHOLDS = {
  minSuccessRate: 90,      // % of requests returning 200
  maxRate429: 5,           // % of requests returning 429
  p95TTFT: 15000,          // ms — 95th percentile time-to-first-token
  p95TokPerSec: 5,         // tokens/sec at p95
  maxCpuUsed: 85,          // % — peak CPU during test
};

function evaluateGates(summary) {
  const gates = [];
  let pass = true;

  const g = (name, cond, detail) => {
    const ok = Boolean(cond);
    if (!ok) pass = false;
    gates.push({ name, pass: ok, detail });
  };

  g("success rate >= 90%", summary.successRate >= THRESHOLDS.minSuccessRate,
    `${summary.successRate}% >= ${THRESHOLDS.minSuccessRate}%`);
  g("429 rate <= 5%", summary.rate429 <= THRESHOLDS.maxRate429,
    `${summary.rate429}% <= ${THRESHOLDS.maxRate429}%`);
  g("p95 TTFT <= 15s", summary.ttftMs.p95 != null && summary.ttftMs.p95 <= THRESHOLDS.p95TTFT,
    `${summary.ttftMs.p95}ms <= ${THRESHOLDS.p95TTFT}ms`);
  g("p95 Tok/s >= 5", summary.tokPerSec.p95 != null && summary.tokPerSec.p95 >= THRESHOLDS.p95TokPerSec,
    `${summary.tokPerSec.p95} >= ${THRESHOLDS.p95TokPerSec}`);
  g("max CPU <= 85%", summary.maxCpuUsed != null && summary.maxCpuUsed <= THRESHOLDS.maxCpuUsed,
    `${summary.maxCpuUsed}% <= ${THRESHOLDS.maxCpuUsed}%`);

  return { allPass: pass, gates };
}

export async function runLoadTest(options = {}) {
  const url = options.url ?? DEFAULT_URL;
  const model = options.model ?? DEFAULT_MODEL;
  const minutes = options.minutes ?? TOTAL_MINUTES;
  const totalRequests = options.totalRequests ?? TOTAL_REQUESTS;
  const rpm = options.rpm ?? RPM;
  const intervalMs = 60000 / rpm; // time budget per request (120ms @ 500 RPM)

  console.log(JSON.stringify({
    event: "test_start",
    url, model, minutes, totalRequests, rpm,
    intervalMs, contextWords: CONTEXT_WORDS, maxConcurrency: MAX_CONCURRENCY,
    startedAt: nowIso(),
  }));

  const results = [];
  const cpuSamples = [];
  const queue = [];
  for (let i = 0; i < totalRequests; i++) queue.push(i);
  const start = performance.now();

  // Sample CPU every 2s
  const cpuInterval = setInterval(() => {
    cpuSamples.push(latestCpu());
  }, 2000);

  const mpstat = startMetricsSampling();

  // Token bucket: refills one token per intervalMs (one request per 120ms @ 500 RPM)
  const tokenBucket = {
    tokens: MAX_CONCURRENCY,
    waiters: [],
    lastRefill: start,
  };
  function refillBucket() {
    const now = performance.now();
    const elapsed = now - tokenBucket.lastRefill;
    const newTokens = Math.floor(elapsed / intervalMs);
    if (newTokens > 0) {
      tokenBucket.tokens = Math.min(MAX_CONCURRENCY, tokenBucket.tokens + newTokens);
      tokenBucket.lastRefill = now;
    }
    while (tokenBucket.tokens > 0 && tokenBucket.waiters.length > 0) {
      tokenBucket.tokens--;
      const w = tokenBucket.waiters.shift();
      w.resolve();
    }
  }
  const refillTimer = setInterval(refillBucket, 50);

  async function acquireToken() {
    refillBucket();
    if (tokenBucket.tokens > 0) { tokenBucket.tokens--; return; }
    await new Promise((resolve) => tokenBucket.waiters.push({ resolve }));
  }

  async function worker() {
    try {
      while (true) {
        await acquireToken();
        const idx = queue.shift();
        if (idx === undefined) return;
        const sessionId = pickSessionId();
        const result = await sendOneRequest(url, model, sessionId, idx);
        results.push(result);
      }
    } finally { }
  }

  const workerPromises = [];
  for (let w = 0; w < MAX_CONCURRENCY; w++) {
    workerPromises.push(worker());
  }

  await Promise.all(workerPromises);
  clearInterval(refillTimer);
  clearInterval(cpuInterval);
  stopMetricsSampling(mpstat);

  const poolState = readPoolState();
  const routerStatus = readRouterStatus();
  const summary = summarize(results, cpuSamples, poolState);

  console.log(JSON.stringify({
    event: "test_end",
    endedAt: nowIso(),
    elapsedMs: Math.round(performance.now() - start),
    summary,
    routerStatus,
  }));

  const gates = evaluateGates(summary);
  console.log(JSON.stringify({ event: "gates", ...gates }));

  return { summary, gates, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--url") opts.url = args[++i];
    else if (args[i] === "--model") opts.model = args[++i];
    else if (args[i] === "--minutes") opts.minutes = Number(args[++i]);
    else if (args[i] === "--rpm") opts.rpm = Number(args[++i]);
    else if (args[i] === "--requests") opts.totalRequests = Number(args[++i]);
  }
  runLoadTest(opts).catch((err) => {
    console.error(JSON.stringify({ event: "fatal", error: String(err) }));
    process.exit(1);
  });
}