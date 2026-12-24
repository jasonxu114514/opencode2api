import test from "node:test";
import assert from "node:assert/strict";
import { ContinuousPipeline } from "../../egress-core/pipeline.mjs";
import { CleanExitAdmission } from "./admission.mjs";
import { OpenCodeRouterServer } from "./server.mjs";

function makeUris(prefix, start, count) {
  return Array.from(
    { length: count },
    (_, i) => `vless://${prefix}-${start + i}@example.test:443#n${start + i}`
  );
}

function ipForUri(uri) {
  const n = Number.parseInt(/-(\d+)@/.exec(uri)[1], 10);
  return `198.51.${Math.floor(n / 200) % 255}.${(n % 200) + 1}`;
}

function makeTestStack() {
  let seq = 1;
  let activateSeq = 0;
  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 10, lowWater: 5 },
      live: { target: 6, lowWater: 3, concurrency: 3 },
      hot: { target: 4, lowWater: 4, concurrency: 3 },
    },
    tickIntervalMs: 20,
    fetchConfigs: async ({ needed }) => {
      const uris = makeUris("srv", seq, Math.max(6, needed));
      seq += Math.max(6, needed);
      return { uris };
    },
    probeCandidate: async (uri, { id }) => ({
      live: true,
      id,
      exitIp: ipForUri(uri),
      endpoint: `10.200.2.2:${18100 + seq}`,
    }),
    activateExit: async (liveEntry) => {
      activateSeq += 1;
      return {
        id: `hot-${activateSeq}`,
        exitIp: liveEntry.exitIp,
        endpoint: liveEntry.endpoint,
        proxyUrl: `http://${liveEntry.endpoint}`,
      };
    },
  });
  const admission = new CleanExitAdmission({
    pipeline,
    target: 3,
    lowWater: 3,
    concurrency: 3,
    tickIntervalMs: 20,
    flowOptions: { defaultRps: 10, defaultBurst: 10 },
    validateExit: async () => ({ outcome: "ok", status: 200 }),
  });
  return { pipeline, admission };
}

test("OpenCodeRouterServer handles failover, sticky KV-cache sessions, OpenAI SSE, Gemini generateContent/SSE, and client 4xx passthrough", async () => {
  const { admission } = makeTestStack();
  const seenCalls = [];
  let firstServeCall = true;

  const mockFetch = async (url, init) => {
    if (String(url).endsWith("/models")) {
      return new Response(
        JSON.stringify({ object: "list", data: [{ id: "deepseek-v4.1-flash-free" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    const body = JSON.parse(init.body);
    seenCalls.push({
      proxy: init.headers["X-Native-Proxy"],
      session: init.headers["x-opencode-session"],
      stream: body.stream,
      reasoningEffort: body.reasoning_effort,
      msgCount: body.messages.length,
    });

    if (firstServeCall) {
      firstServeCall = false;
      return new Response(
        JSON.stringify({ error: { message: "Free usage limit reached" } }),
        { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "3600" } }
      );
    }

    if (body.messages[body.messages.length - 1]?.content === "TRIGGER_400") {
      return new Response(
        JSON.stringify({ error: { message: "context_length_exceeded" } }),
        { status: 400, headers: { "Content-Type": "application/json" } }
      );
    }

    if (body.stream) {
      const encoder = new TextEncoder();
      const sse = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"c1","object":"chat.completion.chunk","model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{"reasoning_content":"plan","content":""},"finish_reason":null}]}\n\n'
            )
          );
          controller.enqueue(
            encoder.encode(
              'data: {"id":"c1","object":"chat.completion.chunk","model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":"stop"}],"usage":{"prompt_tokens":8,"completion_tokens":3,"total_tokens":11}}\n\n'
            )
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    return new Response(
      JSON.stringify({
        id: "cmpl-1",
        object: "chat.completion",
        model: "deepseek-v4.1-flash-free",
        choices: [
          {
            index: 0,
            message: { role: "assistant", reasoning_content: "thought", content: "ok" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  };

  const router = new OpenCodeRouterServer({
    admission,
    providerUrl: "http://127.0.0.1:18795/v1/chat/completions",
    fetchImpl: mockFetch,
    maxAttempts: 4,
  });

  admission.start();
  const baseUrl = await router.listen(0, "127.0.0.1");
  try {
    await admission.waitUntil((s) => s.stages.clean.full, { timeoutMs: 3000 });

    // 1. OpenAI turn 1: 1st exit returns 429 -> transparent failover -> caller gets 200 + session pinned
    const t1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-session-id": "conv-sticky-1" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(t1.status, 200);
    const ip1 = t1.headers.get("x-egress-ip");
    const ses1 = t1.headers.get("x-session-id");
    assert.ok(ip1);
    assert.match(ses1, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);

    // 2. OpenAI turn 2 (same session): must hit the EXACT same exit IP and ses_ ID (sticky KV-cache hit!)
    const t2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-session-id": "conv-sticky-1" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        stream: true,
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "ok" },
          { role: "user", content: "follow up" },
        ],
      }),
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.headers.get("x-egress-ip"), ip1);
    assert.equal(t2.headers.get("x-session-id"), ses1);
    assert.equal(t2.headers.get("x-session-sticky"), "hit");
    const sseText = await t2.text();
    assert.match(sseText, /"content":"hello"/);
    assert.match(sseText, /\[DONE\]/);

    // 3. Gemini generateContent with thinkingConfig -> preserves thought part & usageMetadata
    const gemRes = await fetch(
      `${baseUrl}/v1beta/models/deepseek-v4.1-flash-free:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "solve" }] }],
          generationConfig: { thinkingConfig: { thinkingBudget: 12000 } },
        }),
      }
    );
    assert.equal(gemRes.status, 200);
    const gemJson = await gemRes.json();
    assert.deepEqual(gemJson.candidates[0].content.parts, [
      { text: "thought", thought: true },
      { text: "ok" },
    ]);
    assert.equal(gemJson.usageMetadata.totalTokenCount, 7);
    assert.equal(seenCalls[seenCalls.length - 1].reasoningEffort, "max");

    // 4. Gemini streamGenerateContent -> streams Gemini SSE frames with thought + text + usageMetadata
    const gemStream = await fetch(
      `${baseUrl}/v1beta/models/deepseek-v4.1-flash-free:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "stream please" }] }],
        }),
      }
    );
    assert.equal(gemStream.status, 200);
    const gemSseText = await gemStream.text();
    assert.match(gemSseText, /"thought":true/);
    assert.match(gemSseText, /"text":"hello"/);
    assert.match(gemSseText, /"totalTokenCount":11/);

    // 5. Genuine client 400 (context_length_exceeded) -> passed through verbatim, exit NOT burned!
    const bad400 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-session-id": "conv-sticky-1" },
      body: JSON.stringify({
        model: "deepseek-v4.1-flash-free",
        messages: [{ role: "user", content: "TRIGGER_400" }],
      }),
    });
    assert.equal(bad400.status, 400);
    const badJson = await bad400.json();
    assert.match(badJson.error.message, /context_length_exceeded/);

    const status = await (await fetch(`${baseUrl}/status`)).json();
    assert.equal(status.router.client4xxPassthrough, 1);
    assert.equal(status.router.affinity.stickyHits >= 2, true);
    assert.equal(status.router.lastUpstreamErrors.length, 1);
    assert.equal(status.router.lastUpstreamErrors[0].status, 429);
    assert.equal(status.router.lastUpstreamErrors[0].outcome, "exhausted");
    assert.match(status.router.lastUpstreamErrors[0].error, /Free usage limit reached/);
  } finally {
    await router.close();
    await admission.stop({ stopPipeline: true });
  }
});
