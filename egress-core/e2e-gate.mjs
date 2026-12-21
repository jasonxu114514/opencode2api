// End-to-end validation gate for the opencode2api serving engine.
// Starts from the operator's hard requirement: bring the engine up, send a
// real streaming request, and confirm it answers. This module encapsulates
// that check so it can be re-run after every change.
//
// Exported API:
//   runE2EGate(options) -> { ok, httpOk, gotContent, finishReason,
//                            billingSource, chunks, detail, elapsedMs }
//
// CLI: `node egress-core/e2e-gate.mjs` prints a one-line JSON result and
// exits 0 when ok, 1 otherwise.

import { pathToFileURL } from "node:url";

const DEFAULTS = Object.freeze({
  brokerUrl: "http://127.0.0.1:18790",
  model: "deepseek-v4.1-flash-free",
  prompt: "Say E2E-OK and nothing else.",
  maxTokens: 20,
  timeoutMs: 45_000,
});

// One SSE event: lines are collected per event and flushed on the blank line
// that terminates the event. `data` payloads are joined with "\n" per the SSE
// spec; a payload of "[DONE]" terminates the stream.
function createSseParser(onEvent) {
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines = [];
  const flush = () => {
    if (dataLines.length === 0) return;
    const payload = dataLines.join("\n");
    dataLines = [];
    onEvent(payload);
  };
  return {
    feed(chunk) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line === "") {
          flush();
          continue;
        }
        if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
        // Other SSE fields (event:, id:, retry:, comments) are irrelevant here.
      }
    },
    end() {
      flush(); // A final event without a trailing blank line still counts.
    },
  };
}

function isDone(payload) {
  return payload === "[DONE]";
}

/**
 * Send one real streaming chat completion to the broker and classify the
 * answer. Never throws: transport and parse failures are captured into the
 * returned result.
 *
 * @param {object} [options]
 * @param {string} [options.brokerUrl]  Base URL of the broker (no trailing slash).
 * @param {string} [options.model]      Model id to request.
 * @param {string} [options.prompt]     User prompt text.
 * @param {number} [options.maxTokens]  Completion token cap.
 * @param {number} [options.timeoutMs]  Overall deadline for the whole request.
 * @returns {Promise<{ok: boolean, httpOk: boolean, gotContent: boolean,
 *   finishReason: string|null, billingSource: string|null, chunks: number,
 *   detail: string, elapsedMs: number}>}
 */
export async function runE2EGate(options = {}) {
  const { brokerUrl, model, prompt, maxTokens, timeoutMs } = { ...DEFAULTS, ...options };
  const startedAt = Date.now();
  const result = {
    ok: false,
    httpOk: false,
    gotContent: false,
    finishReason: null,
    billingSource: null,
    chunks: 0,
    detail: "",
    elapsedMs: 0,
  };

  const finish = (ok, detail) => {
    result.ok = ok;
    result.detail = detail;
    result.elapsedMs = Date.now() - startedAt;
    return result;
  };

  let response;
  try {
    response = await fetch(`${brokerUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        stream: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return finish(false, `transport error: ${error?.message ?? String(error)}`);
  }

  result.httpOk = response.status === 200;
  if (!result.httpOk) {
    let body = "";
    try {
      body = (await response.text()).slice(0, 500);
    } catch {
      // Body is best-effort; the status code alone already fails the gate.
    }
    return finish(false, `HTTP ${response.status}${body ? `: ${body}` : ""}`);
  }

  // The final usage chunk carries opencode.billing_source; it normally
  // arrives right before [DONE].
  const handleEvent = (payload) => {
    if (isDone(payload)) return;
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      return; // Malformed frame: ignore, the gate's verdicts come from the rest.
    }
    result.chunks += 1;
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      const content = choice?.delta?.content;
      if (typeof content === "string" && content.length > 0) result.gotContent = true;
      if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
        result.finishReason = choice.finish_reason;
      }
    }
    const opencode = chunk?.usage?.opencode;
    if (opencode && typeof opencode.billing_source === "string") {
      result.billingSource = opencode.billing_source;
    }
  };

  const parser = createSseParser(handleEvent);
  try {
    if (!response.body) throw new Error("response has no body");
    for await (const chunk of response.body) {
      parser.feed(chunk);
    }
    parser.end();
  } catch (error) {
    return finish(false, `stream error: ${error?.message ?? String(error)}`);
  }

  const ok =
    result.gotContent && result.finishReason === "stop" && result.billingSource === "free";
  if (ok) return finish(true, "stream completed with stop and free billing");
  const missing = [];
  if (!result.gotContent) missing.push("no content chunk");
  if (result.finishReason !== "stop") {
    missing.push(`finishReason=${result.finishReason ?? "null"}`);
  }
  if (result.billingSource !== "free") {
    missing.push(`billingSource=${result.billingSource ?? "null"}`);
  }
  return finish(false, `gate checks failed: ${missing.join(", ")}`);
}

// CLI entry point: node egress-core/e2e-gate.mjs
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runE2EGate();
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}