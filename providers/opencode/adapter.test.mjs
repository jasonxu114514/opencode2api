import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PROVIDER_URL,
  OPENCODE_MODEL,
  buildChatRequest,
  classifyProviderThrottle,
  createProviderDispatcher,
  extractErrorMessage,
  parseRetryAfterHeader,
} from "./adapter.mjs";

test("classifyProviderThrottle separates quota exhaustion from short rate limits and anchors rpm/rps", () => {
  assert.equal(classifyProviderThrottle({ status: 200 }), null);
  assert.equal(
    classifyProviderThrottle({
      status: 429,
      retryAfterMs: 5000,
      bodyText: "Free usage limit reached",
    }),
    "exhausted"
  );
  assert.equal(
    classifyProviderThrottle({
      status: 429,
      retryAfterMs: 2000,
      bodyText: "Too many requests (RPM exceeded)",
    }),
    "rate-limited"
  );
  // Anchored rpm/rps must not misclassify unrelated words like "corps" when retryAfter is long.
  assert.equal(
    classifyProviderThrottle({
      status: 429,
      retryAfterMs: 600_000,
      bodyText: "corps limit pending",
    }),
    "exhausted"
  );
  assert.equal(
    classifyProviderThrottle({ status: 429, retryAfterMs: 10_000, bodyText: "" }),
    "rate-limited"
  );
  assert.equal(
    classifyProviderThrottle({ status: 429, retryAfterMs: 3600_000, bodyText: "" }),
    "exhausted"
  );
});

test("buildChatRequest creates OpenAI chat body and optional Bearer auth", () => {
  const plain = buildChatRequest();
  assert.equal(plain.method, "POST");
  assert.deepEqual(plain.headers, { "Content-Type": "application/json" });
  assert.equal(plain.body.model, OPENCODE_MODEL);
  assert.equal(plain.body.stream, false);

  const authed = buildChatRequest({ model: "custom-model", prompt: "hi", apiKey: "secret-key" });
  assert.equal(authed.headers.Authorization, "Bearer secret-key");
  assert.equal(authed.body.model, "custom-model");
  assert.equal(authed.body.messages[0].content, "hi");
});

test("createProviderDispatcher sends X-Native-Proxy and maps 200/429/5xx to generic outcomes", async () => {
  assert.equal(DEFAULT_PROVIDER_URL, "http://127.0.0.1:18795/v1/chat/completions");
  const seen = [];
  const responses = [
    new Response(JSON.stringify({ choices: [] }), { status: 200 }),
    new Response(JSON.stringify({ error: { message: "Free usage limit reached" } }), {
      status: 429,
      headers: { "retry-after": "5" },
    }),
    new Response(JSON.stringify({ error: "rate limit" }), {
      status: 429,
      headers: { "retry-after": "3" },
    }),
    new Response("bad gateway", { status: 502 }),
  ];
  const dispatch = createProviderDispatcher({
    providerUrl: "http://127.0.0.1:18795/v1/chat/completions",
    apiKey: "tok-123",
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return responses.shift();
    },
  });

  const ok = await dispatch({ proxyUrl: "http://10.200.1.2:18000" });
  assert.deepEqual(ok, { outcome: "ok", status: 200 });

  const exhausted = await dispatch({ proxyUrl: "http://10.200.1.2:18001" });
  assert.equal(exhausted.outcome, "exhausted");
  assert.equal(exhausted.status, 429);
  assert.equal(exhausted.retryAfterMs, 5000);
  assert.match(exhausted.error, /Free usage limit reached/);

  const limited = await dispatch({ proxyUrl: "http://10.200.1.2:18002" });
  assert.equal(limited.outcome, "rate-limited");
  assert.equal(limited.retryAfterMs, 3000);

  const err = await dispatch({ proxyUrl: "http://10.200.1.2:18003" });
  assert.equal(err.outcome, "error");
  assert.equal(err.status, 502);

  assert.equal(seen.length, 4);
  assert.equal(seen[0].headers["X-Native-Proxy"], "http://10.200.1.2:18000");
  assert.equal(seen[0].headers.Authorization, "Bearer tok-123");
  assert.equal(parseRetryAfterHeader("7"), 7000);
  assert.equal(extractErrorMessage('{"error":{"message":"boom"}}'), "boom");
});
