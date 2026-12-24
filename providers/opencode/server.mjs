import http from "node:http";
import {
  classifyProviderThrottle,
  DEFAULT_PROVIDER_URL,
  OPENCODE_MODEL,
  parseRetryAfterHeader,
} from "./adapter.mjs";
import { deriveConversationKey, SessionAffinityManager } from "./affinity.mjs";
import { SessionTable, isValidOpenCodeSessionId, generateOpenCodeSessionId } from "./session-table.mjs";
import {
  geminiToOpenAIRequest,
  openAIChunkToGemini,
  openAIResponseToGemini,
} from "./gemini.mjs";

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MODEL_LIMITS = {
  "deepseek-v4.1-flash-free": { input: 200000, output: 32000, effort: ["low", "high", "max"], vision: true },
  "subq-savant-1.4-free": { input: 4194304, output: 4194304, effort: ["low", "high", "max"], vision: true },
  "muse-ember-1.1-free": { input: 1048576, output: 270000, effort: ["minimal", "low", "medium", "high", "xhigh", "max"], vision: true },
  "nemotron-3.5-super-vl-free": { input: 1048576, output: 131072, effort: ["none", "minimal", "low", "medium", "high", "xhigh"], vision: true },
  "hy4-flash-free": { input: 983040, output: 65536, effort: ["none", "high"], vision: true },
  "mimo-v2.6-flash-free": { input: 200000, output: 32000, effort: ["low", "high", "max"], vision: true },
  "iceman-free": { input: 262144, output: 131072, effort: ["low", "high", "max"], vision: false },
  "big-pickle": { input: 160000, output: 32000, effort: ["low", "high", "max"], vision: false },
};
const GEMINI_ACTION_RE = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
const GEMINI_MODEL_RE = /^\/v1beta\/models\/([^/:]+)$/;

function normalizeModelName(raw, fallback) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return fallback;
  return trimmed.replace(/^(?:deepseek|opencode)\//i, "");
}

function readBody(req, maxBytes = MAX_REQUEST_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error("request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res, status, obj, extraHeaders = {}) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

async function pipeOpenAISSE(upstreamBody, res) {
  if (!upstreamBody || typeof upstreamBody.getReader !== "function") {
    if (!res.writableEnded) res.end();
    return;
  }
  const reader = upstreamBody.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => {});
  };
  res.once("close", onClose);
  try {
    while (!res.destroyed && !res.writableEnded) {
      const { value, done } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      if (value && value.byteLength > 0) {
        if (!res.write(Buffer.from(value))) {
          await new Promise((resolve) => {
            if (res.destroyed) resolve();
            else {
              res.once("drain", resolve);
              res.once("close", resolve);
            }
          });
        }
      }
    }
  } finally {
    res.off("close", onClose);
    try {
      reader.releaseLock();
    } catch {}
    if (!res.writableEnded) res.end();
  }
}

async function pipeOpenAISSEAsGemini(upstreamBody, res, modelName, options = {}) {
  if (!upstreamBody || typeof upstreamBody.getReader !== "function") {
    if (!res.writableEnded) res.end();
    return;
  }
  const reader = upstreamBody.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => {});
  };
  res.once("close", onClose);
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!res.destroyed && !res.writableEnded) {
      const { value, done } = await reader.read();
      if (done || res.destroyed || res.writableEnded) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr);
          const gemChunk = openAIChunkToGemini(parsed, modelName, options);
          if (gemChunk && !res.destroyed && !res.writableEnded) {
            const frame = `data: ${JSON.stringify(gemChunk)}\n\n`;
            if (!res.write(frame)) {
              await new Promise((resolve) => {
                if (res.destroyed) resolve();
                else {
                  res.once("drain", resolve);
                  res.once("close", resolve);
                }
              });
            }
          }
        } catch {}
      }
    }
  } finally {
    res.off("close", onClose);
    try {
      reader.releaseLock();
    } catch {}
    if (!res.writableEnded) res.end();
  }
}

export class OpenCodeRouterServer {
  constructor(options = {}) {
    const {
      admission,
      affinity = null,
      providerUrl = DEFAULT_PROVIDER_URL,
      model = OPENCODE_MODEL,
      apiKey = "",
      upstreamApiKey = "",
      maxAttempts = 5,
      acquireTimeoutMs = 15000,
      requestTimeoutMs = 240000,
      sessionTtlMs = 30 * 60 * 1000,
      fetchImpl = globalThis.fetch,
      now = () => Date.now(),
      onUpstreamError = null,
      strictSessionIsolation = true,
      strictWaitMs = null,
      sessionTable = null,
    } = options;

    if (
      !admission ||
      typeof admission.acquire !== "function" ||
      typeof admission.report !== "function" ||
      typeof admission.status !== "function"
    ) {
      throw new TypeError("admission with acquire/report/status is required");
    }
    if (typeof fetchImpl !== "function") {
      throw new TypeError("fetchImpl must be a function");
    }

    this.admission = admission;
    this.affinity =
      affinity || new SessionAffinityManager({ ttlMs: sessionTtlMs, now: () => this.nowMs() });
    this.sessionTable =
      sessionTable ||
      new SessionTable({ ttlMs: sessionTtlMs, now: () => this.nowMs() });
    this.providerUrl = providerUrl;
    this.modelsUrl = providerUrl.replace(/\/chat\/completions(?:\?.*)?$/, "/models");
    this.model = model;
    this.apiKey = String(apiKey || "").trim();
    this.upstreamApiKey = String(upstreamApiKey || "").trim();
    this.maxAttempts = Math.max(1, Math.min(12, Number(maxAttempts) || 5));
    this.acquireTimeoutMs = Math.max(500, Number(acquireTimeoutMs) || 15000);
    this.requestTimeoutMs = Math.max(1000, Number(requestTimeoutMs) || 120000);
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.onUpstreamError = typeof onUpstreamError === "function" ? onUpstreamError : null;
    this.strictSessionIsolation = Boolean(strictSessionIsolation);
    this.strictWaitMs =
      strictWaitMs !== null
        ? Math.max(0, Number(strictWaitMs) || 0)
        : Math.min(3000, Math.floor(this.acquireTimeoutMs / 3));
    this.activePerExit = new Map();
    this.lastUpstreamErrors = [];

    this.metrics = {
      requestsTotal: 0,
      requestsOk: 0,
      requestsFailed: 0,
      requestsInFlight: 0,
      requestsOpenAI: 0,
      requestsGemini: 0,
      requestsStreaming: 0,
      retriesTotal: 0,
      upstream429: 0,
      upstream5xx: 0,
      upstreamNetworkErrors: 0,
      client4xxPassthrough: 0,
      latenciesMs: [],
      completedTimestamps: [],
    };

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        try {
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { message: "internal error", type: "internal_error" } }));
          }
        } catch { }
      });
    });
    this.address = null;
  }

  nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  recordCompletion(ok, latencyMs) {
    const ts = this.nowMs();
    if (ok) this.metrics.requestsOk += 1;
    else this.metrics.requestsFailed += 1;
    this.metrics.latenciesMs.push(latencyMs);
    if (this.metrics.latenciesMs.length > 500) {
      this.metrics.latenciesMs.splice(0, this.metrics.latenciesMs.length - 500);
    }
    this.metrics.completedTimestamps.push(ts);
    const cutoff = ts - 60_000;
    while (this.metrics.completedTimestamps.length > 0 && this.metrics.completedTimestamps[0] < cutoff) {
      this.metrics.completedTimestamps.shift();
    }
  }

  getMetrics() {
    const ts = this.nowMs();
    const cutoff = ts - 60_000;
    while (this.metrics.completedTimestamps.length > 0 && this.metrics.completedTimestamps[0] < cutoff) {
      this.metrics.completedTimestamps.shift();
    }
    const sorted = [...this.metrics.latenciesMs].sort((a, b) => a - b);
    const avgMs =
      sorted.length > 0
        ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length)
        : 0;
    const p95Ms =
      sorted.length > 0 ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : 0;
    return {
      requestsTotal: this.metrics.requestsTotal,
      requestsOk: this.metrics.requestsOk,
      requestsFailed: this.metrics.requestsFailed,
      requestsInFlight: this.metrics.requestsInFlight,
      requestsOpenAI: this.metrics.requestsOpenAI,
      requestsGemini: this.metrics.requestsGemini,
      requestsStreaming: this.metrics.requestsStreaming,
      retriesTotal: this.metrics.retriesTotal,
      upstream429: this.metrics.upstream429,
      upstream5xx: this.metrics.upstream5xx,
      upstreamNetworkErrors: this.metrics.upstreamNetworkErrors,
      client4xxPassthrough: this.metrics.client4xxPassthrough,
      avgLatencyMs: avgMs,
      p95LatencyMs: p95Ms,
      rpmLast60s: this.metrics.completedTimestamps.length,
      affinity: this.affinity.getStats(),
      lastUpstreamErrors: [...this.lastUpstreamErrors],
    };
  }

  recordUpstreamError(entry) {
    const rec = { ts: new Date(this.nowMs()).toISOString(), ...entry };
    this.lastUpstreamErrors.push(rec);
    if (this.lastUpstreamErrors.length > 10) {
      this.lastUpstreamErrors.splice(0, this.lastUpstreamErrors.length - 10);
    }
    if (this.onUpstreamError) {
      try {
        this.onUpstreamError(rec);
      } catch {}
    }
  }

  checkAuth(req, parsedUrl) {
    if (!this.apiKey) return true;
    const auth = String(req.headers.authorization || "").trim();
    if (auth === `Bearer ${this.apiKey}`) return true;
    const xKey = String(req.headers["x-api-key"] || req.headers["x-goog-api-key"] || "").trim();
    if (xKey === this.apiKey) return true;
    const qKey = parsedUrl?.searchParams?.get("key") || "";
    return qKey === this.apiKey;
  }

  async acquireStickyExit(conversationKey, excludeIds, explicitSessionHeader, preferredExitId = null) {
    const startMs = this.nowMs();
    const strictDeadline = this.strictSessionIsolation ? startMs + this.strictWaitMs : startMs;
    const deadline = startMs + this.acquireTimeoutMs;
    while (this.nowMs() <= deadline) {
      const strictOnly = this.strictSessionIsolation && this.nowMs() < strictDeadline;

      // Try the bound exit first (session-to-exit-IP binding)
      if (preferredExitId && !excludeIds.has(preferredExitId)) {
        const pool = this.admission.servingPool;
        if (pool && pool.isReady?.(preferredExitId, this.nowMs())) {
          const exit = pool.get(preferredExitId, this.nowMs());
          if (exit) {
            // Find the OpenCode-valid session ID bound to this exit
            let sessionId = null;
            if (this.sessionTable) {
              for (const [routerId, entry] of this.sessionTable.sessions.entries()) {
                if (entry.valid && entry.exitId === preferredExitId && entry.exitIp === exit.exitIp) {
                  sessionId = routerId;
                  break;
                }
              }
            }
            return { exit, sessionId, sticky: true };
          }
        }
      }

      const selected = this.affinity.selectExit(
        this.admission,
        conversationKey,
        excludeIds,
        explicitSessionHeader,
        this.nowMs(),
        this.activePerExit,
        { strictOnly }
      );
      if (selected && selected.exit) {
        return selected;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    return null;
  }

  async dispatchWithFailover({
    req,
    res,
    openaiBody,
    protocol = "openai",
    stream = false,
    conversationKey,
    geminiOptions = {},
  }) {
    const started = this.nowMs();
    this.metrics.requestsTotal += 1;
    this.metrics.requestsInFlight += 1;
    if (protocol === "gemini") this.metrics.requestsGemini += 1;
    else this.metrics.requestsOpenAI += 1;
    if (stream) this.metrics.requestsStreaming += 1;

    let finishedOk = false;
    const explicitSession = String(req.headers["x-opencode-session"] || "").trim();
    const serializedBody = JSON.stringify(openaiBody);

    // Session-to-exit-IP binding: check if this client session is already bound
    // to a specific exit IP.
    const boundSession = this.sessionTable.get(explicitSession, this.nowMs());
    let boundExitId = null;
    let boundExitIp = null;
    if (boundSession) {
      boundExitId = boundSession.exitId;
      boundExitIp = boundSession.exitIp;
    }
    const modelName = openaiBody.model || this.model;
    const clientAbort = new AbortController();
    const onReqClose = () => {
      if (!res.writableEnded) clientAbort.abort();
    };
    res.once("close", onReqClose);

    try {
      const triedIds = new Set();
      let lastStatus = 503;
      let lastErrorBody = JSON.stringify({
        error: { message: "no verified clean exits available", type: "service_unavailable" },
      });

      for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
        if (clientAbort.signal.aborted) break;
        if (attempt > 1) this.metrics.retriesTotal += 1;
        const selected = await this.acquireStickyExit(conversationKey, triedIds, explicitSession, boundExitId);
        if (!selected) {
          lastStatus = 503;
          lastErrorBody = JSON.stringify({
            error: { message: "no verified clean exits available", type: "service_unavailable" },
          });
          break;
        }
        const { exit, sessionId, sticky } = selected;
        triedIds.add(exit.id);
        this.activePerExit.set(exit.id, (this.activePerExit.get(exit.id) || 0) + 1);
        if (typeof this.admission.markInFlight === "function") {
          this.admission.markInFlight(exit.id);
        }
        const releaseActive = () => {
          const cur = this.activePerExit.get(exit.id) || 0;
          if (cur <= 1) this.activePerExit.delete(exit.id);
          else this.activePerExit.set(exit.id, cur - 1);
          if (typeof this.admission.releaseInFlight === "function") {
            this.admission.releaseInFlight(exit.id);
          }
        };

        const headers = {
          "Content-Type": "application/json",
          "X-Native-Proxy": exit.proxyUrl,
          "x-opencode-session": sessionId,
        };
        if (this.upstreamApiKey) {
          headers.Authorization = `Bearer ${this.upstreamApiKey}`;
        }

        let upstreamRes;
        try {
          upstreamRes = await this.fetchImpl(this.providerUrl, {
            method: "POST",
            headers,
            body: serializedBody,
            signal: AbortSignal.any([
              AbortSignal.timeout(this.requestTimeoutMs),
              clientAbort.signal,
            ]),
          });
        } catch (err) {
          releaseActive();
          if (clientAbort.signal.aborted) {
            this.admission.report(exit.id, { outcome: "ok" }, this.nowMs());
            break;
          }
          this.metrics.upstreamNetworkErrors += 1;
          const errMsg = String(err?.cause?.code || err?.message || err);
          this.recordUpstreamError({
            status: 0,
            outcome: "network",
            exitIp: exit.exitIp || "",
            attempt,
            model: modelName,
            stream,
            bodyBytes: serializedBody.length,
            error: errMsg.slice(0, 160),
          });
          if (!/ECONNREFUSED/i.test(errMsg)) {
            this.affinity.unpinExit(exit.id);
            this.admission.report(exit.id, { outcome: "error", error: errMsg }, this.nowMs());
          } else {
            this.admission.report(exit.id, { outcome: "ok" }, this.nowMs());
          }
          lastStatus = 502;
          lastErrorBody = JSON.stringify({
            error: { message: "upstream transport error", type: "upstream_error" },
          });
          continue;
        }

        if (upstreamRes.status >= 200 && upstreamRes.status < 300) {
          const respHeaders = {
            "X-Egress-IP": exit.exitIp || "",
            "X-Session-ID": sessionId,
            "X-Session-Sticky": sticky ? "hit" : "miss",
          };

          try {
            if (stream) {
              res.writeHead(200, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
                ...respHeaders,
              });
              if (protocol === "gemini") {
                await pipeOpenAISSEAsGemini(upstreamRes.body, res, modelName, geminiOptions);
              } else {
                await pipeOpenAISSE(upstreamRes.body, res);
              }
              this.admission.report(exit.id, { outcome: "ok", status: 200 }, this.nowMs());
              // Bind this client session to the serving exit IP
              if (this.sessionTable) {
                const newSessionId = this.sessionTable.bind(
                  explicitSession,
                  exit.id,
                  exit.exitIp || null,
                  this.nowMs()
                );
                if (newSessionId !== explicitSession) {
                  // Tell the client to rotate to the OpenCode-valid session ID
                  respHeaders["x-opencode-session"] = newSessionId;
                }
              }
              finishedOk = true;
              return;
            }

            if (protocol === "gemini") {
              const text = await upstreamRes.text();
              this.admission.report(exit.id, { outcome: "ok", status: upstreamRes.status }, this.nowMs());
              let parsed = {};
              try {
                parsed = JSON.parse(text);
              } catch {}
              writeJson(res, 200, openAIResponseToGemini(parsed, modelName, geminiOptions), respHeaders);
              finishedOk = true;
              return;
            }

            const contentType = upstreamRes.headers.get("content-type") || "application/json";
            const bodyBuf = Buffer.from(await upstreamRes.arrayBuffer());
            this.admission.report(exit.id, { outcome: "ok", status: upstreamRes.status }, this.nowMs());
            res.writeHead(upstreamRes.status, {
              "Content-Type": contentType,
              "Content-Length": bodyBuf.length,
              ...respHeaders,
            });
            res.end(bodyBuf);
            finishedOk = true;
            return;
          } finally {
            releaseActive();
          }
        }

        const errText = await upstreamRes.text().catch(() => "");
        releaseActive();
        if (upstreamRes.status === 429) {
          this.metrics.upstream429 += 1;
          this.affinity.unpinExit(exit.id);
          const retryAfterMs = parseRetryAfterHeader(
            upstreamRes.headers.get("retry-after"),
            this.nowMs()
          );
          const outcome = classifyProviderThrottle({
            status: 429,
            retryAfterMs,
            bodyText: errText,
          });
          this.recordUpstreamError({
            status: 429,
            outcome,
            exitIp: exit.exitIp || "",
            attempt,
            model: modelName,
            stream,
            bodyBytes: serializedBody.length,
            retryAfterMs,
            error: errText.replace(/\s+/g, " ").slice(0, 200),
          });
          this.admission.report(exit.id, { outcome, status: 429, retryAfterMs }, this.nowMs());
          // Rotate only THIS session away from the burned exit IP (per-session rotation).
          // Other sessions sharing this IP are NOT rotated -- they haven't hit 429.
          let newSessionId = null;
          if (this.sessionTable) {
            newSessionId = this.sessionTable.rotateSession(sessionId, this.nowMs());
          }
          lastStatus = 429;
          lastErrorBody = JSON.stringify({
            error: { message: "upstream rate limited", type: "upstream_rate_limited" },
            rotateSessionId: newSessionId,
            exitIp: exit.exitIp || null,
          });
          continue;
        }

        if (upstreamRes.status >= 500) {
          this.metrics.upstream5xx += 1;
          this.affinity.unpinExit(exit.id);
          this.recordUpstreamError({
            status: upstreamRes.status,
            outcome: "5xx",
            exitIp: exit.exitIp || "",
            attempt,
            model: modelName,
            stream,
            bodyBytes: serializedBody.length,
            error: errText.replace(/\s+/g, " ").slice(0, 200),
          });
          this.admission.report(exit.id, { outcome: "error", status: upstreamRes.status }, this.nowMs());
          lastStatus = upstreamRes.status;
          lastErrorBody = errText || JSON.stringify({ error: { message: "upstream error" } });
          continue;
        }

        // Genuine client 4xx (400/401/403/404/413/422, e.g. context length or schema mismatch):
        // do NOT punish or unpin the exit — pass straight through to the client.
        releaseActive();
        this.metrics.client4xxPassthrough += 1;
        this.admission.report(exit.id, { outcome: "ok", status: upstreamRes.status }, this.nowMs());
        res.writeHead(upstreamRes.status, {
          "Content-Type": upstreamRes.headers.get("content-type") || "application/json",
          "Content-Length": Buffer.byteLength(errText),
        });
        res.end(errText);
        return;
      }

      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(lastStatus, {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(lastErrorBody),
        });
        res.end(lastErrorBody);
      }
    } finally {
      res.off("close", onReqClose);
      this.metrics.requestsInFlight -= 1;
      this.recordCompletion(finishedOk, Math.max(0, this.nowMs() - started));
    }
  }

  async handleOpenAIChat(req, res) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, {
        error: { message: err.message || "invalid request body", type: "invalid_request_error" },
      });
      return;
    }
    let parsedBody;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, {
        error: { message: "request body must be valid JSON", type: "invalid_request_error" },
      });
      return;
    }
    if (!parsedBody || !Array.isArray(parsedBody.messages) || parsedBody.messages.length === 0) {
      writeJson(res, 400, {
        error: { message: "messages must be a non-empty array", type: "invalid_request_error" },
      });
      return;
    }
    parsedBody.model = normalizeModelName(parsedBody.model, this.model);
    const conversationKey = deriveConversationKey(req.headers, parsedBody);
    await this.dispatchWithFailover({
      req,
      res,
      openaiBody: parsedBody,
      protocol: "openai",
      stream: Boolean(parsedBody.stream),
      conversationKey,
    });
  }

  async handleGeminiAction(req, res, modelName, action) {
    let rawBody;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      writeJson(res, err.statusCode || 400, {
        error: { code: err.statusCode || 400, message: err.message || "invalid request body", status: "INVALID_ARGUMENT" },
      });
      return;
    }
    let parsedGemini;
    try {
      parsedGemini = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, {
        error: { code: 400, message: "request body must be valid JSON", status: "INVALID_ARGUMENT" },
      });
      return;
    }
    const stream = action === "streamGenerateContent";
    const normalizedModel = normalizeModelName(modelName, this.model);
    let openaiBody;
    try {
      openaiBody = geminiToOpenAIRequest(normalizedModel, parsedGemini, stream);
    } catch (err) {
      writeJson(res, err.statusCode || 400, {
        error: { code: err.statusCode || 400, message: err.message, status: "INVALID_ARGUMENT" },
      });
      return;
    }
    const thinkingCfg =
      parsedGemini?.generationConfig?.thinkingConfig ||
      parsedGemini?.generation_config?.thinking_config ||
      {};
    const includeThoughts = thinkingCfg.includeThoughts !== false;
    const conversationKey = deriveConversationKey(req.headers, parsedGemini);
    await this.dispatchWithFailover({
      req,
      res,
      openaiBody,
      protocol: "gemini",
      stream,
      conversationKey,
      geminiOptions: { includeThoughts },
    });
  }

  async handleRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
    const urlPath = parsedUrl.pathname;

    if (req.method === "GET" && urlPath === "/healthz") {
      const snap = this.admission.status();
      const ready = snap.stages.clean.inBuffer > 0;
      writeJson(res, ready ? 200 : 503, {
        ok: ready,
        cleanExits: snap.stages.clean.inBuffer,
        hotExits: snap.stages.hot.inBuffer,
        liveStandby: snap.stages.live.standby,
        configsAvailable: snap.stages.configs.available,
        activeSessions: this.affinity.getStats().activeSessions,
      });
      return;
    }

    if (req.method === "GET" && (urlPath === "/status" || urlPath === "/metrics")) {
      writeJson(res, 200, {
        router: this.getMetrics(),
        pipeline: this.admission.status(),
      });
      return;
    }

    if (!this.checkAuth(req, parsedUrl)) {
      writeJson(res, 401, {
        error: { message: "unauthorized", type: "authentication_error" },
      });
      return;
    }

    if (req.method === "GET" && urlPath === "/v1/models") {
      try {
        const upstream = await this.fetchImpl(this.modelsUrl, {
          signal: AbortSignal.timeout(5000),
        });
        if (upstream.ok) {
          const text = await upstream.text();
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(text),
          });
          res.end(text);
          return;
        }
      } catch {}
      writeJson(res, 200, {
        object: "list",
        data: [{ id: this.model, object: "model", created: 0, owned_by: "opencode" }],
      });
      return;
    }

    if (req.method === "GET" && urlPath === "/v1beta/models") {
      try {
        const upstream = await this.fetchImpl(this.modelsUrl, {
          signal: AbortSignal.timeout(5000),
        });
        if (upstream.ok) {
          const parsed = await upstream.json();
          const rows = Array.isArray(parsed?.data) ? parsed.data : [];
          if (rows.length > 0) {
            writeJson(res, 200, {
              models: rows.map((row) => {
                const lim = MODEL_LIMITS[row.id] || { input: 200000, output: 32000 };
                return {
                  name: `models/${row.id}`,
                  displayName: row.id,
                  inputTokenLimit: lim.input,
                  outputTokenLimit: lim.output,
                  supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
                };
              }),
            });
            return;
          }
        }
      } catch {}
      const lim = MODEL_LIMITS[this.model] || { input: 200000, output: 32000 };
      writeJson(res, 200, {
        models: [
          {
            name: `models/${this.model}`,
            displayName: this.model,
            inputTokenLimit: lim.input,
            outputTokenLimit: lim.output,
            supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
          },
        ],
      });
      return;
    }

    if (req.method === "GET" && GEMINI_MODEL_RE.test(urlPath)) {
      const m = GEMINI_MODEL_RE.exec(urlPath);
      const modelId = decodeURIComponent(m[1]);
      const lim = MODEL_LIMITS[modelId] || { input: 200000, output: 32000 };
      writeJson(res, 200, {
        name: `models/${modelId}`,
        displayName: modelId,
        inputTokenLimit: lim.input,
        outputTokenLimit: lim.output,
        supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
      });
      return;
    }

    if (req.method === "POST" && urlPath === "/v1/chat/completions") {
      await this.handleOpenAIChat(req, res);
      return;
    }

    if (req.method === "POST" && GEMINI_ACTION_RE.test(urlPath)) {
      const m = GEMINI_ACTION_RE.exec(urlPath);
      const modelId = decodeURIComponent(m[1]);
      const action = m[2];
      await this.handleGeminiAction(req, res, modelId, action);
      return;
    }

    writeJson(res, 404, {
      error: { message: `not found: ${req.method} ${urlPath}`, type: "not_found_error" },
    });
  }

  listen(port = 8795, host = "127.0.0.1") {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        this.server.off("error", reject);
        const addr = this.server.address();
        this.address =
          typeof addr === "object" && addr ? `http://${addr.address}:${addr.port}` : null;
        resolve(this.address);
      });
    });
  }

  close() {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
