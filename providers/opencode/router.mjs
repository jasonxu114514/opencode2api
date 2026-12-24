#!/usr/bin/env node
// Live-pool OpenAI/Gemini-compatible router launcher.
//
// Runs OpenCodeRouterServer on top of the egress harvester's live clean-exit
// pool (LivePoolAdmission reads clean-exit.json written by egress-core/harvester)
// and forwards requests to the native-free provider broker with X-Native-Proxy
// set to the selected exit's listener-slot proxy URL. No legacy five-stage
// pipeline, slot namespaces, or managed broker are needed.
//
// Usage:
//   node providers/opencode/router.mjs --config FILE [--listen HOST:PORT]
//
// Config (JSON):
//   listen                 "127.0.0.1:8795"
//   clean_pool_file        harvester merged pool (with per-exit `proxy` slots)
//   provider_url           native-free broker chat-completions URL
//   model                  default model (deepseek-v4.1-flash-free)
//   api_key                local client bearer key ("" disables local auth)
//   upstream_api_key       optional Authorization for provider_url
//   max_attempts           exit failover attempts per request (1..12, default 12)
//   acquire_timeout_ms     wait for a ready exit (default 15000)
//   request_timeout_ms     upstream request timeout (default 240000)
//   poll_interval_ms       clean-pool resync interval (default 1000)
//   buffer_size            serving-pool size (default 64)
//   quota_cooldown_ms      exhausted default cooldown when no Retry-After (1h)
//   rate_limit_cooldown_ms rate-limit default cooldown when no Retry-After (60s)
//   state_file             optional persisted burn state JSON
//   status_file            optional periodic router+pipeline status JSON
//   status_interval_ms     status file interval (default 5000)

import fs from "node:fs";
import path from "node:path";
import { LivePoolAdmission, DEFAULT_CLEAN_POOL_PATH } from "./live-pool-admission.mjs";
import { OpenCodeRouterServer } from "./server.mjs";
import { OPENCODE_MODEL } from "./adapter.mjs";

const DEFAULT_PROVIDER_URL = "http://127.0.0.1:18790/v1/chat/completions";

const USAGE = `Usage: node providers/opencode/router.mjs --config FILE [--listen HOST:PORT]

Options:
  --config FILE          JSON router config (required)
  --listen HOST:PORT     override config.listen
  --help                 show this help
`;

function parseArgs(argv) {
  const out = { config: null, listen: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--config") {
      const value = argv[++i];
      if (!value) throw new Error("--config requires a file");
      out.config = value;
    } else if (arg.startsWith("--config=")) {
      out.config = arg.slice("--config=".length);
    } else if (arg === "--listen") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error("--listen requires HOST:PORT");
      out.listen = value;
    } else if (arg.startsWith("--listen=")) {
      out.listen = arg.slice("--listen=".length);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return out;
}

function parseListen(spec) {
  const text = String(spec || "127.0.0.1:8795").trim();
  const idx = text.lastIndexOf(":");
  if (idx <= 0) throw new Error(`invalid listen address: ${text}`);
  const host = text.slice(0, idx);
  const port = Number(text.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid listen address: ${text}`);
  }
  return { host, port };
}

function atomicWriteJson(filePath, value) {
  if (!filePath) return;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {}
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!parsed.config) throw new Error("--config FILE is required");

  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(parsed.config, "utf8"));
  } catch (err) {
    throw new Error(`cannot read config ${parsed.config}: ${err?.message || err}`);
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
    throw new Error("config must be a JSON object");
  }

  const { host, port } = parseListen(parsed.listen || cfg.listen || "127.0.0.1:8795");
  const cleanPoolPath = cfg.clean_pool_file || cfg.cleanPoolFile || DEFAULT_CLEAN_POOL_PATH;
  const providerUrl = String(
    cfg.provider_url || cfg.providerUrl || DEFAULT_PROVIDER_URL
  ).trim();
  const model = String(cfg.model || OPENCODE_MODEL).trim() || OPENCODE_MODEL;
  const apiKey = String(cfg.api_key || cfg.apiKey || "").trim();
  const upstreamApiKey = String(cfg.upstream_api_key || cfg.upstreamApiKey || "").trim();
  const pollIntervalMs = Number(cfg.poll_interval_ms ?? cfg.pollIntervalMs ?? 1000);
  const statusFile = cfg.status_file || cfg.statusFile || null;
  const statusIntervalMs = Math.max(
    500,
    Number(cfg.status_interval_ms ?? cfg.statusIntervalMs ?? 5000) || 5000
  );

  const admission = new LivePoolAdmission({
    cleanPoolPath,
    model,
    bufferSize: cfg.buffer_size ?? cfg.bufferSize ?? 64,
    syncIntervalMs: pollIntervalMs,
    disqualifyCooldownMs: cfg.quota_cooldown_ms ?? cfg.quotaCooldownMs ?? 3600000,
    rateLimitCooldownMs: cfg.rate_limit_cooldown_ms ?? cfg.rateLimitCooldownMs ?? 60000,
    stateFile: cfg.state_file || cfg.stateFile || null,
    onLog: (event) => console.log(JSON.stringify({ time: new Date().toISOString(), ...event })),
  });

  const router = new OpenCodeRouterServer({
    admission,
    providerUrl,
    model,
    apiKey,
    upstreamApiKey,
    maxAttempts: cfg.max_attempts ?? cfg.maxAttempts ?? 12,
    acquireTimeoutMs: cfg.acquire_timeout_ms ?? cfg.acquireTimeoutMs ?? 15000,
    requestTimeoutMs: cfg.request_timeout_ms ?? cfg.requestTimeoutMs ?? 240000,
    sessionTtlMs: cfg.session_ttl_ms ?? cfg.sessionTtlMs ?? 30 * 60 * 1000,
    strictSessionIsolation: cfg.strict_session_isolation ?? cfg.strictSessionIsolation ?? false,
  });

  admission.start();
  const address = await router.listen(port, host);
  const snap = admission.status();
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      event: "router_listening",
      address,
      providerUrl,
      model,
      cleanPoolPath,
      cleanReady: snap.stages.clean.inBuffer,
      cleanEntries: snap.stages.configs.available,
      auth: apiKey ? "bearer" : "none",
    })
  );

  let statusTimer = null;
  if (statusFile) {
    const writeStatus = () => {
      atomicWriteJson(statusFile, {
        updatedAt: new Date().toISOString(),
        address,
        providerUrl,
        model,
        router: router.getMetrics(),
        pipeline: admission.status(),
      });
    };
    writeStatus();
    statusTimer = setInterval(writeStatus, statusIntervalMs);
    if (typeof statusTimer.unref === "function") statusTimer.unref();
  }

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(
      JSON.stringify({ time: new Date().toISOString(), event: "router_stopping", signal })
    );
    clearInterval(statusTimer);
    admission.stop();
    try {
      await router.close();
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      event: "router_failed",
      error: String(err?.message || err),
    })
  );
  process.exit(1);
});
