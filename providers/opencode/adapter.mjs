export const OPENCODE_MODEL = "deepseek-v4.1-flash-free";
export const DEFAULT_PROVIDER_URL = "http://127.0.0.1:18795/v1/chat/completions";
export const DEFAULT_EXHAUSTED_RETRY_THRESHOLD_MS = 300000;

const EXHAUSTED_BODY_PATTERN =
  /quota|usage.?limit|free.?usage|exhausted|limit.?reached|daily.?limit|credit/i;
const RATE_LIMIT_BODY_PATTERN =
  /rate.?limit|too.?many.?requests|\b(rpm|rps)\b/i;

export function parseRetryAfterHeader(raw, nowMs = Date.now()) {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  const numeric = Number(text);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return numeric * 1000;
  }
  const dateMs = Date.parse(text);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export function extractErrorMessage(bodyText) {
  if (typeof bodyText !== "string" || !bodyText.trim()) return "";
  try {
    const parsed = JSON.parse(bodyText);
    const message =
      typeof parsed?.error === "string"
        ? parsed.error
        : parsed?.error?.message ?? parsed?.message ?? bodyText;
    return String(message).slice(0, 1000);
  } catch {
    return bodyText.slice(0, 1000);
  }
}

export function classifyProviderThrottle({
  status,
  retryAfterMs = null,
  bodyText = "",
  exhaustedThresholdMs = DEFAULT_EXHAUSTED_RETRY_THRESHOLD_MS,
} = {}) {
  if (status !== 429) return null;
  const text = String(bodyText || "");
  if (EXHAUSTED_BODY_PATTERN.test(text)) return "exhausted";
  if (RATE_LIMIT_BODY_PATTERN.test(text)) return "rate-limited";
  if (
    typeof retryAfterMs === "number" &&
    Number.isFinite(retryAfterMs) &&
    retryAfterMs >= exhaustedThresholdMs
  ) {
    return "exhausted";
  }
  return "rate-limited";
}

export function buildChatRequest({
  model = OPENCODE_MODEL,
  prompt = "Reply with exactly one word: ok",
  requestBody = null,
  apiKey = "",
} = {}) {
  const headers = {
    "Content-Type": "application/json",
  };
  if (typeof apiKey === "string" && apiKey.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  const body =
    requestBody ?? {
      model,
      messages: [{ role: "user", content: prompt }],
      stream: false,
    };
  return {
    method: "POST",
    headers,
    body,
  };
}

export function createProviderDispatcher(options = {}) {
  const {
    providerUrl = options.brokerUrl ?? DEFAULT_PROVIDER_URL,
    model = OPENCODE_MODEL,
    prompt = "Reply with exactly one word: ok",
    requestBody = null,
    apiKey = process.env.NATIVE_FREE_API_KEY || "",
    fetchImpl = globalThis.fetch,
    requestTimeoutMs = 90000,
    exhaustedThresholdMs = DEFAULT_EXHAUSTED_RETRY_THRESHOLD_MS,
    now = () => Date.now(),
  } = options;

  if (typeof providerUrl !== "string" || !providerUrl.trim()) {
    throw new TypeError("providerUrl is required");
  }
  if (typeof fetchImpl !== "function") {
    throw new TypeError("fetchImpl must be a function");
  }
  if (
    typeof requestTimeoutMs !== "number" ||
    !Number.isFinite(requestTimeoutMs) ||
    requestTimeoutMs <= 0
  ) {
    throw new RangeError("requestTimeoutMs must be positive");
  }

  const template = buildChatRequest({ model, prompt, requestBody, apiKey });
  const serializedBody = JSON.stringify(template.body);

  return async function dispatch(exit) {
    let response;
    try {
      response = await fetchImpl(providerUrl, {
        method: template.method,
        headers: {
          ...template.headers,
          "X-Native-Proxy": exit.proxyUrl,
        },
        body: serializedBody,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (err) {
      return {
        outcome: "error",
        status: 0,
        error: String(err?.message || err),
      };
    }

    const rawRetryAfter =
      response.headers && typeof response.headers.get === "function"
        ? response.headers.get("retry-after")
        : null;
    const retryAfterMs = parseRetryAfterHeader(rawRetryAfter, now());

    let errorText = null;
    try {
      if (typeof response.text === "function") {
        const text = await response.text();
        if (response.status === 429 && text) {
          errorText = extractErrorMessage(text);
        }
      } else if (response.body && typeof response.arrayBuffer === "function") {
        await response.arrayBuffer();
      }
    } catch {}

    if (response.status >= 200 && response.status < 300) {
      return { outcome: "ok", status: response.status };
    }

    if (response.status === 429) {
      const outcome = classifyProviderThrottle({
        status: response.status,
        retryAfterMs,
        bodyText: errorText || "",
        exhaustedThresholdMs,
      });
      const result = { outcome, status: response.status };
      if (retryAfterMs !== null) result.retryAfterMs = retryAfterMs;
      if (errorText) result.error = errorText;
      return result;
    }

    const result = { outcome: "error", status: response.status };
    if (retryAfterMs !== null) result.retryAfterMs = retryAfterMs;
    if (errorText) result.error = errorText;
    return result;
  };
}
