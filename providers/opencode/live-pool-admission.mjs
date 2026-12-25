// Live clean-exit admission for OpenCodeRouterServer backed by the egress
// harvester's clean-exit pool file (written by egress-core/harvester.mjs).
//
// The harvester keeps a pinned listener slot per verified-clean exit and
// records it in the merged pool as:
//
//   nodes["<ip>|<model>"] = {
//     ip, node, status: "clean", verifiedAt, ttlMs, model,
//     proxy: "socks5h://127.0.0.1:<slotPort>",   // listener slot bound to this exit
//   }
//
// This adapter mirrors EVERY live clean entry that carries a `proxy` URL into
// an ExitFlow serving pool (the pool OpenCodeRouterServer selects exits from),
// re-syncing from the file on a timer and on demand so newly harvested exits
// are used and released/expired/rebound ones disappear. Serving feedback from
// the router (ok / rate-limited / exhausted) updates the same ExitFlow; quota
// exhaustion removes the exit and remembers the burn locally (optionally
// persisted) because the harvester pool file only records verification, not
// serving 429 state.

import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_EXHAUSTED_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  ExitFlow,
} from "../../egress-core/scheduler.mjs";
import { OPENCODE_MODEL } from "./adapter.mjs";

export const DEFAULT_CLEAN_POOL_PATH =
  "/home/gfardad/.local/state/native-free/clean-exit.json";

const STATE_VERSION = 1;
const DEFAULT_FAILURE_RETRY_MS = 30_000;

function toMs(value, fallback) {
  const date = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(date) ? date : fallback;
}

function parseSlot(proxyUrl) {
  const match = /:(\d+)\/?$/.exec(String(proxyUrl || ""));
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) ? port : null;
}

// Read the harvester pool file and return the clean entries this router can
// serve for `model`: clean, unexpired, with a usable proxy URL, deduped by
// exit IP. Never throws; returns { entries, error }.
export function readLiveCleanEntries(filePath, model, nowMs) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return { entries: [], error: "read_failed" };
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { entries: [], error: "parse_failed" };
  }
  const nodes = doc && typeof doc.nodes === "object" && doc.nodes ? doc.nodes : {};
  const wantModel = String(model || "").trim().toLowerCase();
  const entries = [];
  const seenIps = new Set();
  for (const [key, node] of Object.entries(nodes)) {
    if (!node || typeof node !== "object" || node.status !== "clean") continue;
    const nodeModel = String(node.model || "").trim().toLowerCase();
    if (wantModel && nodeModel && nodeModel !== wantModel) continue;
    const proxyUrl = typeof node.proxy === "string" ? node.proxy.trim() : "";
    if (!proxyUrl) continue;
    const ip = String(node.ip || String(key).split("|")[0] || "").trim();
    if (!ip || seenIps.has(ip)) continue;
    const verifiedMs = Date.parse(node.verifiedAt || "");
    const ttlMs = Number(node.ttlMs);
    if (!Number.isFinite(verifiedMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) continue;
    const expiresAt = verifiedMs + ttlMs;
    if (expiresAt <= nowMs) continue;
    const id = String(node.node || key).trim();
    if (!id) continue;
    seenIps.add(ip);
    entries.push({
      id,
      exitIp: ip,
      proxyUrl,
      slot: parseSlot(proxyUrl),
      model: nodeModel || wantModel,
      expiresAt,
    });
  }
  return { entries, error: null };
}

export class LivePoolAdmission {
  constructor(options = {}) {
    const {
      cleanPoolPath = DEFAULT_CLEAN_POOL_PATH,
      model = OPENCODE_MODEL,
      bufferSize = 64,
      syncIntervalMs = 1000,
      maxAgeMs = 6 * 60 * 60 * 1000,
      flowOptions = {},
      disqualifyCooldownMs = DEFAULT_EXHAUSTED_COOLDOWN_MS,
      rateLimitCooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
      failureRetryMs = DEFAULT_FAILURE_RETRY_MS,
      stateFile = null,
      persistIntervalMs = 5000,
      now = () => Date.now(),
      onLog = null,
    } = options;

    if (typeof cleanPoolPath !== "string" || !cleanPoolPath.trim()) {
      throw new TypeError("cleanPoolPath must be a non-empty string");
    }
    if (!Number.isInteger(bufferSize) || bufferSize <= 0) {
      throw new RangeError("bufferSize must be a positive integer");
    }
    if (typeof now !== "function") {
      throw new TypeError("now must be a function");
    }

    this.cleanPoolPath = cleanPoolPath;
    this.model = model || OPENCODE_MODEL;
    this.syncIntervalMs = Math.max(0, Number(syncIntervalMs) || 0);
    this.disqualifyCooldownMs = disqualifyCooldownMs;
    this.failureRetryMs = failureRetryMs;
    this.stateFile = stateFile ? String(stateFile) : null;
    this.persistIntervalMs = Math.max(0, Number(persistIntervalMs) || 0);
    this.now = now;
    this.onLog = typeof onLog === "function" ? onLog : null;

    this.servingPool = new ExitFlow({
      bufferSize,
      maxAgeMs,
      defaultCooldownMs: flowOptions.defaultCooldownMs ?? disqualifyCooldownMs,
      exhaustedCooldownMs: flowOptions.exhaustedCooldownMs ?? disqualifyCooldownMs,
      maxExhaustedCooldownMs: flowOptions.maxExhaustedCooldownMs ?? disqualifyCooldownMs,
      rateLimitCooldownMs: flowOptions.rateLimitCooldownMs ?? rateLimitCooldownMs,
      failureBackoffMs: flowOptions.failureBackoffMs ?? 5000,
      maxFailures: flowOptions.maxFailures ?? 2,
      now: () => this.nowMs(),
    });

    // id -> { exitIp, untilMs } — exits that answered 429 quota-exhausted.
    this.burned = new Map();
    // id -> in-flight request count (markInFlight/releaseInFlight).
    this.inFlight = new Map();
    this.counters = {
      syncs: 0,
      added: 0,
      removed: 0,
      rebound: 0,
      ok: 0,
      rateLimited: 0,
      exhausted: 0,
      errors: 0,
    };
    this.lastSyncMs = 0;
    this.lastSyncResult = { entries: 0, added: 0, removed: 0, rebound: 0, error: null };
    this._poolCache = null;
    this.lastPersistMs = 0;
    this.startedAtMs = this.nowMs();
    this.started = false;
    this._timer = null;

    this.loadState();
    this.sync(this.nowMs(), { force: true });
  }

  nowMs() {
    return toMs(this.now(), Date.now());
  }

  log(event, extra = {}) {
    if (!this.onLog) return;
    try {
      this.onLog({ event, ...extra });
    } catch {}
  }

  // ---- persisted burn state ------------------------------------------------

  loadState() {
    this.loadedState = false;
    if (!this.stateFile) return;
    this.loadedState = true;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
    } catch {
      return;
    }
    const burned = doc && typeof doc.burned === "object" && doc.burned ? doc.burned : {};
    const nowMs = this.nowMs();
    for (const [id, entry] of Object.entries(burned)) {
      if (!entry || typeof entry !== "object") continue;
      const untilMs = Number(entry.untilMs);
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue;
      this.burned.set(id, {
        exitIp: typeof entry.exitIp === "string" ? entry.exitIp : "",
        untilMs,
      });
    }
  }

  persistState(nowMs = this.nowMs(), force = false) {
    if (!this.stateFile) return;
    if (!force && this.persistIntervalMs > 0 && nowMs - this.lastPersistMs < this.persistIntervalMs) {
      return;
    }
    this.lastPersistMs = nowMs;
    const burned = {};
    for (const [id, entry] of this.burned.entries()) {
      if (entry.untilMs > nowMs) burned[id] = { exitIp: entry.exitIp, untilMs: entry.untilMs };
    }
    const payload = JSON.stringify(
      { version: STATE_VERSION, updatedAt: new Date(nowMs).toISOString(), burned },
      null,
      2
    );
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, payload + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch (err) {
      this.log("state_persist_failed", { error: String(err?.message || err) });
    }
  }

  // ---- live pool sync ------------------------------------------------------

  // Mirror the harvester's clean-exit file into the ExitFlow serving pool.
  // Throttled to syncIntervalMs unless force=true; returns the sync summary.
  sync(nowMs = this.nowMs(), options = {}) {
    const force = Boolean(options?.force);
    if (!force && this.syncIntervalMs > 0 && nowMs - this.lastSyncMs < this.syncIntervalMs) {
      return this.lastSyncResult;
    }
    this.lastSyncMs = nowMs;
    this.counters.syncs += 1;

    for (const [id, entry] of [...this.burned.entries()]) {
      if (entry.untilMs <= nowMs) this.burned.delete(id);
    }

    let entries;
    let error = null;
    let stat = null;
    try {
      stat = fs.statSync(this.cleanPoolPath, { bigint: true });
    } catch {
      error = "read_failed";
    }
    if (!error) {
      // Reuse the parsed pool when the file has not changed; a 1000-entry+
      // clean-exit.json is re-read on every sync otherwise.
      const cacheKey = `${stat.mtimeNs}:${stat.size}`;
      if (!force && this._poolCache && this._poolCache.key === cacheKey) {
        entries = this._poolCache.entries.filter((entry) => entry.expiresAt > nowMs);
      } else {
        const read = readLiveCleanEntries(this.cleanPoolPath, this.model, nowMs);
        error = read.error;
        entries = read.entries;
        if (!error) this._poolCache = { key: cacheKey, entries: read.entries };
      }
    }
    if (error) {
      this.lastSyncResult = { entries: 0, added: 0, removed: 0, rebound: 0, error };
      return this.lastSyncResult;
    }

    const desired = new Map(entries.map((entry) => [entry.id, entry]));
    const result = { entries: entries.length, added: 0, removed: 0, rebound: 0, error: null };

    // Drop exits that vanished from the clean pool, were burned, or whose slot
    // proxy changed (harvester re-pinned the node on a new slot).
    for (const exit of [...this.servingPool.exits.values()]) {
      const fresh = desired.get(exit.id);
      if (!fresh) {
        this.servingPool.removeExit(exit.id, "gone");
        result.removed += 1;
        continue;
      }
      if (this.burned.has(exit.id)) {
        this.servingPool.removeExit(exit.id, "burned");
        result.removed += 1;
        continue;
      }
      if (fresh.proxyUrl !== exit.proxyUrl) {
        this.servingPool.removeExit(exit.id, "rebound");
        result.removed += 1;
        result.rebound += 1;
        continue;
      }
      // Keep the ExitFlow expiry aligned with the harvester's verification TTL.
      exit.expiresAt = fresh.expiresAt;
    }

    // Admit every remaining live clean exit.
    for (const entry of desired.values()) {
      if (this.burned.has(entry.id)) continue;
      if (this.servingPool.exits.has(entry.id)) continue;
      const ipOwner = this.servingPool.byIp.get(entry.exitIp);
      if (ipOwner && ipOwner !== entry.id) continue;
      const remainingMs = Math.max(1, entry.expiresAt - nowMs);
      const added = this.servingPool.addExit(
        {
          id: entry.id,
          exitIp: entry.exitIp,
          proxyUrl: entry.proxyUrl,
          slot: entry.slot,
          mode: "harvester-slot",
          maxAgeMs: remainingMs,
        },
        { now: nowMs }
      );
      if (added.added) {
        const exit = this.servingPool.exits.get(entry.id);
        if (exit) exit.expiresAt = entry.expiresAt;
        result.added += 1;
      }
    }

    this.counters.added += result.added;
    this.counters.removed += result.removed;
    this.counters.rebound += result.rebound;
    this.lastSyncResult = result;
    this.persistState(nowMs, false);
    return result;
  }

  // ---- router-facing admission interface ----------------------------------

  acquire(now = this.nowMs()) {
    const nowMs = toMs(now, this.nowMs());
    this.sync(nowMs);
    return this.servingPool.acquire(nowMs);
  }

  report(id, result, now = this.nowMs()) {
    const nowMs = toMs(now, this.nowMs());
    const existing = this.servingPool.get(id, nowMs);
    if (!existing) return { id, removed: true, stale: true };
    const outcome = result && typeof result === "object" ? result.outcome : result;
    if (outcome === "exhausted") {
      const retryAfterMs = Number(result?.retryAfterMs);
      const cooldownMs =
        Number.isFinite(retryAfterMs) && retryAfterMs > 0
          ? retryAfterMs
          : this.disqualifyCooldownMs;
      this.burned.set(id, { exitIp: existing.exitIp || "", untilMs: nowMs + cooldownMs });
      this.counters.exhausted += 1;
      this.servingPool.removeExit(id, "disqualified");
      this.persistState(nowMs, true);
      return { id, removed: true, outcome: "exhausted", cooldownMs };
    }
    if (outcome === "rate-limited") this.counters.rateLimited += 1;
    else if (outcome === "ok") this.counters.ok += 1;
    else this.counters.errors += 1;
    const updated = this.servingPool.release(id, result, nowMs);
    // A transport error that retired the exit gets a short local skip so the
    // next sync does not immediately re-admit a dead proxy.
    if (updated && updated.status === "retired") {
      this.burned.set(id, {
        exitIp: existing.exitIp || "",
        untilMs: nowMs + Math.max(0, Number(this.failureRetryMs) || 0),
      });
      this.persistState(nowMs, true);
    }
    return updated;
  }

  markInFlight(id) {
    if (!id) return;
    this.inFlight.set(id, (this.inFlight.get(id) || 0) + 1);
  }

  releaseInFlight(id) {
    if (!id) return;
    const cur = this.inFlight.get(id) || 0;
    if (cur <= 1) this.inFlight.delete(id);
    else this.inFlight.set(id, cur - 1);
  }

  status(now = this.nowMs()) {
    const nowMs = toMs(now, this.nowMs());
    this.sync(nowMs);
    const stats = this.servingPool.stats(nowMs);
    const list = this.servingPool.list(nowMs);
    const inFlightCount = [...this.inFlight.values()].reduce((sum, n) => sum + n, 0);
    const bufferSize = this.servingPool.bufferSize;
    return {
      running: this.started,
      elapsedMs: Math.max(0, nowMs - this.startedAtMs),
      stages: {
        configs: {
          inBuffer: list.length,
          available: list.length,
          target: list.length,
          lowWater: 0,
          exact: list.length,
        },
        live: {
          inBuffer: list.length,
          standby: 0,
          target: 0,
          lowWater: 0,
          exact: list.length,
        },
        hot: {
          inBuffer: stats.hot,
          target: bufferSize,
          lowWater: 0,
          exact: stats.hot,
        },
        clean: {
          inBuffer: stats.readyNow,
          readyNow: stats.readyNow,
          held: stats.held,
          inFlight: inFlightCount,
          target: bufferSize,
          lowWater: Math.max(1, Math.floor(bufferSize / 2)),
          filling: stats.readyNow < bufferSize,
          full: stats.readyNow >= bufferSize,
        },
      },
      admissionCounters: {
        ...this.counters,
        burning: this.burned.size,
        inFlight: inFlightCount,
        cleanHitRate: 0,
      },
      servingStats: stats,
      source: {
        cleanPoolPath: this.cleanPoolPath,
        model: this.model,
        lastSyncMs: this.lastSyncMs,
        lastSyncError: this.lastSyncResult.error,
        poolEntries: this.lastSyncResult.entries,
        burned: this.burned.size,
        inFlight: inFlightCount,
      },
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.startedAtMs = this.nowMs();
    if (this.syncIntervalMs > 0) {
      this._timer = setInterval(() => {
        try {
          const nowMs = this.nowMs();
          this.sync(nowMs);
          this.persistState(nowMs, false);
        } catch {}
      }, Math.max(250, Math.min(this.syncIntervalMs, 5000)));
      if (typeof this._timer.unref === "function") this._timer.unref();
    }
    this.log("live_pool_started", {
      cleanPoolPath: this.cleanPoolPath,
      model: this.model,
      syncIntervalMs: this.syncIntervalMs,
    });
  }

  stop() {
    clearInterval(this._timer);
    this._timer = null;
    this.started = false;
    this.persistState(this.nowMs(), true);
  }
}

export function createLivePoolAdmission(options = {}) {
  return new LivePoolAdmission(options);
}
