import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LivePoolAdmission,
  readLiveCleanEntries,
  DEFAULT_CLEAN_POOL_PATH,
} from "./live-pool-admission.mjs";
import { OpenCodeRouterServer } from "./server.mjs";

const MODEL = "deepseek-v4.1-flash-free";
const NOW = Date.parse("2026-12-24T20:00:00Z");

function poolNode(ip, node, proxy, overrides = {}) {
  return {
    ip,
    node,
    status: "clean",
    verifiedAt: new Date(NOW - 60_000).toISOString(),
    ttlMs: 6 * 60 * 60 * 1000,
    model: MODEL,
    proxy,
    ...overrides,
  };
}

function writePoolFile(dir, nodes) {
  const file = path.join(dir, "clean-exit.json");
  fs.writeFileSync(file, JSON.stringify({ version: 2, updatedAt: new Date(NOW).toISOString(), nodes }));
  return file;
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "live-pool-adm-"));
}

function sseResponse(text = "hello") {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("readLiveCleanEntries keeps only live clean entries with proxies, matching model, deduped by IP", () => {
  const dir = tempDir();
  const file = writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "a", "socks5h://127.0.0.1:57001"),
    "2.2.2.2|m": poolNode("2.2.2.2", "b", "socks5h://127.0.0.1:57002"),
    "2.2.2.2|m2": poolNode("2.2.2.2", "b2", "socks5h://127.0.0.1:57003"), // dup IP
    "3.3.3.3|m": poolNode("3.3.3.3", "c", ""), // no proxy
    "4.4.4.4|m": poolNode("4.4.4.4", "d", "socks5h://127.0.0.1:57004", { status: "unknown" }),
    "5.5.5.5|m": poolNode("5.5.5.5", "e", "socks5h://127.0.0.1:57005", { verifiedAt: new Date(NOW - 7 * 3600_000).toISOString() }),
    "6.6.6.6|other": poolNode("6.6.6.6", "f", "socks5h://127.0.0.1:57006", { model: "muse-ember-1.1-free" }),
  });
  const { entries, error } = readLiveCleanEntries(file, MODEL, NOW);
  assert.equal(error, null);
  assert.deepEqual(
    entries.map((e) => [e.id, e.exitIp, e.proxyUrl, e.slot]),
    [
      ["a", "1.1.1.1", "socks5h://127.0.0.1:57001", 57001],
      ["b", "2.2.2.2", "socks5h://127.0.0.1:57002", 57002],
    ]
  );
  assert.ok(entries[0].expiresAt > NOW);
});

test("readLiveCleanEntries reports missing / malformed pool without throwing", () => {
  const dir = tempDir();
  assert.deepEqual(readLiveCleanEntries(path.join(dir, "nope.json"), MODEL, NOW), {
    entries: [],
    error: "read_failed",
  });
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{not json");
  assert.deepEqual(readLiveCleanEntries(bad, MODEL, NOW), { entries: [], error: "parse_failed" });
});

test("sync mirrors every live clean exit into the serving pool and tracks add/remove/rebind", () => {
  const dir = tempDir();
  const file = writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "node-a", "socks5h://127.0.0.1:57001"),
    "2.2.2.2|m": poolNode("2.2.2.2", "node-b", "socks5h://127.0.0.1:57002"),
  });
  let nowMs = NOW;
  const admission = new LivePoolAdmission({
    cleanPoolPath: file,
    model: MODEL,
    syncIntervalMs: 0,
    bufferSize: 8,
    now: () => nowMs,
  });
  assert.deepEqual(
    admission.servingPool.list(nowMs).map((e) => [e.id, e.proxyUrl]),
    [
      ["node-a", "socks5h://127.0.0.1:57001"],
      ["node-b", "socks5h://127.0.0.1:57002"],
    ]
  );

  // node-b disappears (pin released), node-a is re-pinned on a new slot, node-c arrives.
  writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "node-a", "socks5h://127.0.0.1:57009"),
    "3.3.3.3|m": poolNode("3.3.3.3", "node-c", "socks5h://127.0.0.1:57003"),
  });
  nowMs += 1000;
  const result = admission.sync(nowMs, { force: true });
  assert.equal(result.rebound, 1);
  assert.equal(result.added, 2); // node-a re-added on its new slot + node-c
  assert.equal(result.removed, 2); // node-b gone + node-a rebound
  assert.deepEqual(
    admission.servingPool.list(nowMs).map((e) => [e.id, e.proxyUrl]).sort(),
    [
      ["node-a", "socks5h://127.0.0.1:57009"],
      ["node-c", "socks5h://127.0.0.1:57003"],
    ]
  );
  assert.equal(admission.status(nowMs).stages.configs.available, 2);
  assert.equal(admission.status(nowMs).stages.clean.inBuffer, 2);
});

test("quota exhaustion removes the exit, persists the burn, and re-admits it after expiry", () => {
  const dir = tempDir();
  const file = writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "node-a", "socks5h://127.0.0.1:57001"),
    "2.2.2.2|m": poolNode("2.2.2.2", "node-b", "socks5h://127.0.0.1:57002"),
  });
  const stateFile = path.join(dir, "router-state.json");
  let nowMs = NOW;
  const admission = new LivePoolAdmission({
    cleanPoolPath: file,
    model: MODEL,
    syncIntervalMs: 0,
    bufferSize: 8,
    stateFile,
    now: () => nowMs,
  });

  const first = admission.acquire(nowMs);
  assert.equal(first.ok, true);
  assert.equal(first.exit.id, "node-a");
  const reported = admission.report(first.exit.id, { outcome: "exhausted", retryAfterMs: 600_000 }, nowMs);
  assert.equal(reported.removed, true);
  assert.equal(admission.servingPool.get("node-a", nowMs), null);
  assert.ok(admission.burned.has("node-a"));
  assert.equal(admission.burned.get("node-a").untilMs, nowMs + 600_000);

  // Persisted state survives a restart and keeps the burned exit out of the pool.
  const reloaded = new LivePoolAdmission({
    cleanPoolPath: file,
    model: MODEL,
    syncIntervalMs: 0,
    bufferSize: 8,
    stateFile,
    now: () => nowMs,
  });
  assert.deepEqual(reloaded.servingPool.list(nowMs).map((e) => e.id), ["node-b"]);
  assert.equal(reloaded.acquire(nowMs).exit.id, "node-b");

  // After the burn window the next sync re-admits node-a.
  nowMs += 600_001;
  reloaded.sync(nowMs, { force: true });
  assert.ok(reloaded.servingPool.list(nowMs).some((e) => e.id === "node-a"));
  assert.equal(reloaded.burned.has("node-a"), false);
});

test("rate-limited exits cool down in place and recover without a burn", () => {
  const dir = tempDir();
  const file = writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "node-a", "socks5h://127.0.0.1:57001"),
  });
  let nowMs = NOW;
  const admission = new LivePoolAdmission({
    cleanPoolPath: file,
    model: MODEL,
    syncIntervalMs: 0,
    bufferSize: 8,
    rateLimitCooldownMs: 60_000,
    now: () => nowMs,
  });
  const got = admission.acquire(nowMs);
  admission.report(got.exit.id, { outcome: "rate-limited", status: 429, retryAfterMs: 30_000 }, nowMs);
  assert.equal(admission.burned.size, 0);
  assert.equal(admission.acquire(nowMs + 1000).ok, false);
  nowMs += 30_001;
  const again = admission.acquire(nowMs);
  assert.equal(again.ok, true);
  assert.equal(again.exit.id, "node-a");
});

test("router serves via the live pool: exhausted exit fails over to the next clean exit and streams SSE", async () => {
  const dir = tempDir();
  const file = writePoolFile(dir, {
    "1.1.1.1|m": poolNode("1.1.1.1", "node-a", "socks5h://127.0.0.1:57001"),
    "2.2.2.2|m": poolNode("2.2.2.2", "node-b", "socks5h://127.0.0.1:57002"),
  });
  const admission = new LivePoolAdmission({
    cleanPoolPath: file,
    model: MODEL,
    syncIntervalMs: 0,
    bufferSize: 8,
    now: () => NOW,
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const headers = init.headers || {};
    calls.push({ url, proxy: headers["X-Native-Proxy"], session: headers["x-opencode-session"] });
    if (headers["X-Native-Proxy"] === "socks5h://127.0.0.1:57001") {
      return new Response(
        JSON.stringify({ error: { message: "Free usage limit reached", type: "FreeUsageLimitError" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "3600" } }
      );
    }
    return sseResponse("ROUTED OK");
  };
  const router = new OpenCodeRouterServer({
    admission,
    providerUrl: "http://127.0.0.1:18790/v1/chat/completions",
    model: MODEL,
    apiKey: "sk-test",
    maxAttempts: 4,
    acquireTimeoutMs: 1000,
    strictSessionIsolation: false,
    fetchImpl,
    now: () => NOW,
  });
  const address = await router.listen(0, "127.0.0.1");
  try {
    // Unauthorized request is rejected before touching the pool.
    const unauth = await fetch(`${address}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(unauth.status, 401);

    const res = await fetch(`${address}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/event-stream/);
    assert.equal(res.headers.get("x-egress-ip"), "2.2.2.2");
    const body = await res.text();
    assert.match(body, /ROUTED OK/);
    assert.match(body, /\[DONE\]/);
    assert.deepEqual(calls.map((c) => c.proxy), [
      "socks5h://127.0.0.1:57001",
      "socks5h://127.0.0.1:57002",
    ]);
    assert.equal(calls[0].url, "http://127.0.0.1:18790/v1/chat/completions");

    // node-a was burned on the 429; the next request starts directly on node-b.
    const res2 = await fetch(`${address}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer sk-test" },
      body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "second" }] }),
    });
    assert.equal(res2.status, 200);
    assert.equal(calls[2].proxy, "socks5h://127.0.0.1:57002");
    assert.equal(admission.burned.has("node-a"), true);

    // /healthz reports the ready clean exits and 503 once none remain.
    const health = await fetch(`${address}/healthz`).then((r) => r.json());
    assert.equal(health.cleanExits, 1);
    admission.report("node-b", { outcome: "exhausted", retryAfterMs: 3600_000 }, NOW);
    const health2 = await fetch(`${address}/healthz`);
    assert.equal(health2.status, 503);
  } finally {
    await router.close();
    admission.stop();
  }
});

test("Launcher config path: DEFAULT_CLEAN_POOL_PATH is a file path string", () => {
  assert.equal(typeof DEFAULT_CLEAN_POOL_PATH, "string");
  assert.ok(DEFAULT_CLEAN_POOL_PATH.includes("clean-exit.json"));
});
