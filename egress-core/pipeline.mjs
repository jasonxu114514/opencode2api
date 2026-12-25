import fs from "node:fs";
import {
  ConfigCache,
  DEFAULT_CONFIG_TTL_MS,
  DEFAULT_LIVE_TTL_MS,
  LiveCache,
  configId,
} from "./caches.mjs";
import { classifyLiveConfig, decodeSubscription } from "./lib.mjs";
import { ExitFlow } from "./scheduler.mjs";
import {
  BUILTIN_PROXY_LIST_URLS,
  BUILTIN_SUBSCRIPTION_URLS,
  buildSeedManifest,
  parsePlainProxyLines,
} from "./sources.mjs";
import { BatchDelayProber } from "./batch-probe.mjs";

export const DEFAULT_PIPELINE_CONFIG = Object.freeze({
  configs: Object.freeze({
    target: 2000,
    lowWater: 1000,
    ttlMs: DEFAULT_CONFIG_TTL_MS,
  }),
  live: Object.freeze({
    target: 200,
    lowWater: 150,
    ttlMs: DEFAULT_LIVE_TTL_MS,
    concurrency: 16,
  }),
  hot: Object.freeze({
    target: 50,
    lowWater: 50,
    ttlMs: DEFAULT_LIVE_TTL_MS,
    concurrency: 8,
  }),
  reprobeCooldownMs: 10 * 60 * 1000,
  disqualifyCooldownMs: 30 * 60 * 1000,
  sourceExhaustedBackoffMs: 5000,
  tickIntervalMs: 1000,
});

function positiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function nonNegativeNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be non-negative`);
  }
  return value;
}

function normalizeStageThresholds(input = {}, defaults = {}, name = "stage") {
  const target = positiveInt(input.target ?? defaults.target, `${name}.target`);
  const defaultLow = defaults.lowWater !== undefined ? Math.min(defaults.lowWater, target) : target;
  const lowWater = positiveInt(input.lowWater ?? defaultLow, `${name}.lowWater`);
  if (lowWater > target) {
    throw new RangeError(`${name}.lowWater (${lowWater}) cannot exceed ${name}.target (${target})`);
  }
  const ttlMs = input.ttlMs ?? defaults.ttlMs;
  const concurrency =
    input.concurrency !== undefined
      ? positiveInt(input.concurrency, `${name}.concurrency`)
      : defaults.concurrency;
  return { target, lowWater, ttlMs, concurrency };
}

export class ContinuousPipeline {
  constructor(options = {}) {
    if (typeof options.fetchConfigs !== "function") {
      throw new TypeError("fetchConfigs function is required");
    }
    if (typeof options.probeCandidate !== "function") {
      throw new TypeError("probeCandidate function is required");
    }

    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

    const stageInput = options.stages || {};
    this.stageConfig = {
      configs: normalizeStageThresholds(
        stageInput.configs,
        DEFAULT_PIPELINE_CONFIG.configs,
        "stages.configs"
      ),
      live: normalizeStageThresholds(
        stageInput.live,
        DEFAULT_PIPELINE_CONFIG.live,
        "stages.live"
      ),
      hot: normalizeStageThresholds(
        stageInput.hot,
        DEFAULT_PIPELINE_CONFIG.hot,
        "stages.hot"
      ),
    };

    this.reprobeCooldownMs = nonNegativeNumber(
      options.reprobeCooldownMs ?? DEFAULT_PIPELINE_CONFIG.reprobeCooldownMs,
      "reprobeCooldownMs"
    );
    this.disqualifyCooldownMs = nonNegativeNumber(
      options.disqualifyCooldownMs ?? DEFAULT_PIPELINE_CONFIG.disqualifyCooldownMs,
      "disqualifyCooldownMs"
    );
    this.sourceExhaustedBackoffMs = nonNegativeNumber(
      options.sourceExhaustedBackoffMs ?? DEFAULT_PIPELINE_CONFIG.sourceExhaustedBackoffMs,
      "sourceExhaustedBackoffMs"
    );
    this.tickIntervalMs = positiveInt(
      options.tickIntervalMs ?? DEFAULT_PIPELINE_CONFIG.tickIntervalMs,
      "tickIntervalMs"
    );

    this.fetchConfigs = options.fetchConfigs;
    this.probeCandidate = options.probeCandidate;
    this.batchProbe = typeof options.batchProbe === "function" ? options.batchProbe : null;
    this.batchSize = positiveInt(options.batchSize ?? 500, "batchSize");
    this.batchConcurrency = positiveInt(options.batchConcurrency ?? 2, "batchConcurrency");
    this.activateExit =
      options.activateExit ??
      (async (liveEntry) => ({
        ...liveEntry,
        id: liveEntry.id,
        exitIp: liveEntry.exitIp,
        proxyUrl: liveEntry.proxyUrl || `http://${liveEntry.endpoint}`,
      }));
    this.deactivateExit = options.deactivateExit ?? (async () => { });
    this.onSnapshot = typeof options.onSnapshot === "function" ? options.onSnapshot : null;
    this.onError = typeof options.onError === "function" ? options.onError : null;

    this.configCache =
      options.configCache ??
      new ConfigCache({ ttlMs: this.stageConfig.configs.ttlMs, now: this.now });
    this.liveCache =
      options.liveCache ??
      new LiveCache({ ttlMs: this.stageConfig.live.ttlMs, now: this.now });

    const userOnRemove = options.flowOptions?.onRemove;
    this.flow =
      options.flow ??
      new ExitFlow({
        bufferSize: this.stageConfig.hot.target,
        maxAgeMs: this.stageConfig.hot.ttlMs,
        ...(options.flowOptions || {}),
        now: this.now,
        onRemove: (exit, reason) => {
          this.handleHotRemoved(exit, reason);
          if (typeof userOnRemove === "function") {
            try {
              userOnRemove(exit, reason);
            } catch { }
          }
        },
      });

    if (options.flow) {
      const prevRemove = this.flow.onRemove;
      this.flow.onRemove = (exit, reason) => {
        this.handleHotRemoved(exit, reason);
        if (typeof prevRemove === "function") {
          try {
            prevRemove(exit, reason);
          } catch { }
        }
      };
    }

    this.inFlightProbes = new Set();
    this.recentlyProbed = new Map();
    this.randomSample = Boolean(options.randomSample);
    this.inFlightActivations = new Set();
    this.activeLiveIds = new Map(); // hotExitId -> liveId
    this.liveToHotId = new Map(); // liveId -> hotExitId
    this.disqualifiedIps = new Map(); // exitIp -> untilMs
    this.disqualifiedLiveIds = new Map(); // liveId -> untilMs

    this.filling = {
      configs: true,
      live: true,
      hot: true,
    };
    this.sourceBackoffUntil = 0;
    this.sourceExhausted = false;

    this.counters = {
      fetchBatches: 0,
      fetchedConfigs: 0,
      probesStarted: 0,
      probesLive: 0,
      probesRejected: 0,
      probesFailed: 0,
      activationsStarted: 0,
      activationsOk: 0,
      activationsFailed: 0,
      disqualified: 0,
      deactivated: 0,
    };

    this.running = false;
    this.stopping = false;
    this.stopRequested = false;
    this._loopPromises = [];
    this._deactivatePromises = new Set();
    this._stageWakes = {
      configs: [],
      live: [],
      hot: [],
      waiters: [],
    };
    this._pendingWakeStages = new Set();
    this._wakeScheduled = false;
    this._tickTimer = null;
    this._startedAt = null;
  }

  nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  _flushWakes() {
    this._wakeScheduled = false;
    const stages = [...this._pendingWakeStages];
    this._pendingWakeStages.clear();
    for (const stage of stages) {
      const queue = this._stageWakes[stage];
      if (!queue || queue.length === 0) continue;
      const resolvers = queue.splice(0, queue.length);
      for (const resolve of resolvers) resolve();
    }
  }

  notifyStage(stage) {
    if (!this._stageWakes[stage]) return;
    this._pendingWakeStages.add(stage);
    if (!this._wakeScheduled) {
      this._wakeScheduled = true;
      setImmediate(() => this._flushWakes());
    }
  }

  notify() {
    this.notifyStage("configs");
    this.notifyStage("live");
    this.notifyStage("hot");
    this.notifyStage("waiters");
  }

  waitForStage(stage, maxMs = this.tickIntervalMs) {
    if (this.stopRequested) return Promise.resolve();
    const queue = this._stageWakes[stage] || this._stageWakes.waiters;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      queue.push(finish);
      const timer = setTimeout(finish, Math.max(1, maxMs));
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  waitForWake(maxMs = this.tickIntervalMs) {
    return this.waitForStage("waiters", maxMs);
  }

  pruneInternal(nowMs = this.nowMs()) {
    this.configCache.prune(nowMs);
    this.liveCache.prune(nowMs);
    this.flow.purge(nowMs);

    for (const [id, until] of this.recentlyProbed.entries()) {
      if (until <= nowMs) this.recentlyProbed.delete(id);
    }
    for (const [ip, until] of this.disqualifiedIps.entries()) {
      if (until <= nowMs) this.disqualifiedIps.delete(ip);
    }
    for (const [id, until] of this.disqualifiedLiveIds.entries()) {
      if (until <= nowMs) this.disqualifiedLiveIds.delete(id);
    }
    if (this.sourceBackoffUntil > 0 && nowMs >= this.sourceBackoffUntil) {
      this.sourceBackoffUntil = 0;
    }
  }

  handleHotRemoved(exit, reason) {
    const liveId = this.activeLiveIds.get(exit.id);
    this.activeLiveIds.delete(exit.id);
    if (liveId && this.liveToHotId.get(liveId) === exit.id) {
      this.liveToHotId.delete(liveId);
    }
    if (reason === "retired" || reason === "disqualified") {
      const nowMs = this.nowMs();
      if (exit.exitIp && this.disqualifyCooldownMs > 0) {
        this.disqualifiedIps.set(exit.exitIp, nowMs + this.disqualifyCooldownMs);
      }
      if (liveId && this.disqualifyCooldownMs > 0) {
        this.disqualifiedLiveIds.set(liveId, nowMs + this.disqualifyCooldownMs);
      }
      this.liveCache.entries.delete(liveId ?? exit.id);
    }
    this.counters.deactivated += 1;
    const p = Promise.resolve()
      .then(() => this.deactivateExit(exit, reason))
      .catch((err) => {
        if (this.onError) this.onError("deactivate", err);
      })
      .finally(() => {
        this._deactivatePromises.delete(p);
      });
    this._deactivatePromises.add(p);
    this.updateFillModes();
    this.notify();
  }

  _isConfigAvailable(entry, nowMs) {
    if (entry.expiresAt <= nowMs) return false;
    if (this.inFlightProbes.has(entry.id)) return false;
    if (this.recentlyProbed.has(entry.id)) return false;
    if (this.liveCache.entries.has(entry.id)) {
      const liveEntry = this.liveCache.entries.get(entry.id);
      if (liveEntry && liveEntry.expiresAt > nowMs) return false;
    }
    if (this.disqualifiedLiveIds.has(entry.id)) return false;
    return true;
  }

  countAvailableConfigEntries(nowMs = this.nowMs()) {
    let count = 0;
    for (const entry of this.configCache.entries.values()) {
      if (this._isConfigAvailable(entry, nowMs)) count += 1;
    }
    return count;
  }

  getAvailableConfigEntries(nowMs = this.nowMs()) {
    const fresh = this.configCache.getFresh({ now: nowMs });
    return fresh.filter((entry) => {
      if (this.inFlightProbes.has(entry.id)) return false;
      if (this.recentlyProbed.has(entry.id)) return false;
      if (this.liveCache.get(entry.id, { now: nowMs })) return false;
      if (this.disqualifiedLiveIds.has(entry.id)) return false;
      return true;
    });
  }

  getStandbyLiveEntries(nowMs = this.nowMs()) {
    const activeIps = new Set();
    for (const e of this.flow.exits.values()) {
      if (e.expiresAt > nowMs) activeIps.add(e.exitIp);
    }
    const seenIps = new Set();
    const standby = [];
    for (const entry of this.liveCache.entries.values()) {
      if (entry.expiresAt <= nowMs) continue;
      if (this.inFlightActivations.has(entry.id)) continue;
      if (this.liveToHotId.has(entry.id)) continue;
      if (this.disqualifiedLiveIds.has(entry.id)) continue;
      if (this.disqualifiedIps.has(entry.exitIp)) continue;
      if (activeIps.has(entry.exitIp)) continue;
      if (seenIps.has(entry.exitIp)) continue;
      seenIps.add(entry.exitIp);
      standby.push(entry);
    }
    standby.sort((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id));
    return standby;
  }

  countStandbyLiveEntries(nowMs = this.nowMs()) {
    const activeIps = new Set();
    for (const e of this.flow.exits.values()) {
      if (e.expiresAt > nowMs) activeIps.add(e.exitIp);
    }
    const seenIps = new Set();
    let count = 0;
    for (const entry of this.liveCache.entries.values()) {
      if (entry.expiresAt <= nowMs) continue;
      if (this.inFlightActivations.has(entry.id)) continue;
      if (this.liveToHotId.has(entry.id)) continue;
      if (this.disqualifiedLiveIds.has(entry.id)) continue;
      if (this.disqualifiedIps.has(entry.exitIp)) continue;
      if (activeIps.has(entry.exitIp)) continue;
      if (seenIps.has(entry.exitIp)) continue;
      seenIps.add(entry.exitIp);
      count += 1;
    }
    return count;
  }

  updateFillModes(nowMs = this.nowMs()) {
    this.pruneInternal(nowMs);
    const flowStats = this.flow.stats(nowMs);
    const hotReady = flowStats.inBuffer;
    const hotCount = hotReady + this.inFlightActivations.size;
    const standbyLive = this.countStandbyLiveEntries(nowMs);
    const liveTotal = standbyLive + this.inFlightProbes.size;
    const availableConfigs = this.countAvailableConfigEntries(nowMs);

    // Stage 3: Hot working buffer — stay filling until completed exits reach target.
    const hotTarget = this.stageConfig.hot.target;
    const hotLow = this.stageConfig.hot.lowWater;
    if (hotReady < hotLow) {
      this.filling.hot = true;
    } else if (hotReady >= hotTarget) {
      this.filling.hot = false;
    }
    const hotDeficit = this.filling.hot ? Math.max(0, hotTarget - hotCount) : 0;

    // Stage 2: Live verified pool — refill when below lowWater or when hot would starve;
    // do not exit filling mode until hot is satisfied and standbyLive reaches target.
    const liveTarget = this.stageConfig.live.target;
    const liveLow = this.stageConfig.live.lowWater;
    if (standbyLive < liveLow || (this.filling.hot && standbyLive < hotDeficit)) {
      this.filling.live = true;
    } else if (standbyLive >= liveTarget && !this.filling.hot) {
      this.filling.live = false;
    }
    const liveGoal = liveTarget + hotDeficit;
    const liveDeficit = this.filling.live ? Math.max(0, liveGoal - liveTotal) : 0;

    // Stage 1: Config buffer — refill when below lowWater or when live would starve;
    // do not exit filling mode until live is satisfied and availableConfigs reaches target.
    const cfgTarget = this.stageConfig.configs.target;
    const cfgLow = this.stageConfig.configs.lowWater;
    if (availableConfigs < cfgLow || (this.filling.live && availableConfigs < liveDeficit)) {
      this.filling.configs = true;
    } else if (availableConfigs >= cfgTarget && !this.filling.live) {
      this.filling.configs = false;
    }
    const cfgGoal = cfgTarget + liveDeficit;

    return {
      hotReady,
      hotCount,
      hotDeficit,
      standbyLive,
      liveTotal,
      liveGoal,
      liveDeficit,
      availableConfigs,
      cfgGoal,
      flowStats,
    };
  }

  needsStage(stageName, nowMs = this.nowMs()) {
    const counts = this.updateFillModes(nowMs);
    if (stageName === "hot") {
      return this.filling.hot && counts.hotCount < this.stageConfig.hot.target;
    }
    if (stageName === "live") {
      if (this.batchProbe) {
        return this.filling.live && counts.standbyLive < counts.liveGoal;
      }
      return this.filling.live && counts.liveTotal < counts.liveGoal;
    }
    if (stageName === "configs") {
      return (
        this.filling.configs &&
        counts.availableConfigs < counts.cfgGoal &&
        nowMs >= this.sourceBackoffUntil
      );
    }
    return false;
  }

  isAllFull(nowMs = this.nowMs()) {
    const counts = this.updateFillModes(nowMs);
    return (
      counts.hotReady >= this.stageConfig.hot.target &&
      counts.standbyLive >= this.stageConfig.live.target &&
      counts.availableConfigs >= this.stageConfig.configs.target
    );
  }

  async runConfigFetcherLoop() {
    while (!this.stopRequested) {
      const nowMs = this.nowMs();
      if (!this.needsStage("configs", nowMs)) {
        await this.waitForStage("configs");
        continue;
      }
      const counts = this.updateFillModes(nowMs);
      const needed = Math.max(1, counts.cfgGoal - counts.availableConfigs);
      let fetched = null;
      try {
        this.counters.fetchBatches += 1;
        fetched = await this.fetchConfigs({
          needed,
          current: counts.availableConfigs,
          target: this.stageConfig.configs.target,
        });
      } catch (err) {
        if (this.onError) this.onError("fetchConfigs", err);
        this.sourceBackoffUntil = this.nowMs() + this.sourceExhaustedBackoffMs;
        await this.waitForStage("configs", this.sourceExhaustedBackoffMs);
        continue;
      }

      if (this.stopRequested) break;
      const uris = Array.isArray(fetched)
        ? fetched
        : Array.isArray(fetched?.uris)
          ? fetched.uris
          : [];
      const done = Boolean(fetched && !Array.isArray(fetched) && fetched.done);

      let addedNow = 0;
      const ts = this.nowMs();
      for (const raw of uris) {
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const classified = classifyLiveConfig(trimmed);
        if (!classified.ok) continue;
        const res = this.configCache.add(trimmed, { now: ts });
        if (res.added) {
          addedNow += 1;
          this.counters.fetchedConfigs += 1;
        }
      }

      if (addedNow > 0) {
        this.sourceExhausted = false;
        this.flow.recordStage("candidatesParsed", addedNow);
        this.updateFillModes();
        this.notifyStage("live");
        this.notifyStage("waiters");
        this.emitSnapshot();
      } else {
        if (done) this.sourceExhausted = true;
        this.sourceBackoffUntil = this.nowMs() + this.sourceExhaustedBackoffMs;
        await this.waitForStage("configs", this.sourceExhaustedBackoffMs);
      }
    }
  }

  claimNextBatchToProbe(maxCount = this.batchSize, nowMs = this.nowMs()) {
    const chosen = [];
    const seen = [];
    for (const entry of this.configCache.entries.values()) {
      if (!this._isConfigAvailable(entry, nowMs)) continue;
      seen.push(entry);
    }
    if (seen.length === 0) return [];
    if (this.randomSample && seen.length > 1) {
      const limit = Math.min(maxCount, seen.length);
      for (let i = 0; i < limit; i++) {
        const j = i + Math.floor(Math.random() * (seen.length - i));
        const tmp = seen[i];
        seen[i] = seen[j];
        seen[j] = tmp;
        chosen.push(seen[i]);
      }
    } else {
      for (let i = 0; i < Math.min(maxCount, seen.length); i++) {
        chosen.push(seen[i]);
      }
    }
    for (const entry of chosen) {
      this.inFlightProbes.add(entry.id);
    }
    return chosen.map((entry) => ({ ...entry }));
  }

  async runBatchProbeWorkerLoop(workerIndex) {
    while (!this.stopRequested) {
      const nowMs = this.nowMs();
      if (!this.needsStage("live", nowMs)) {
        await this.waitForStage("live");
        continue;
      }
      const batch = this.claimNextBatchToProbe(this.batchSize, nowMs);
      if (batch.length === 0) {
        this.updateFillModes(nowMs);
        if (this.filling.configs) this.notifyStage("configs");
        await this.waitForStage("live");
        continue;
      }
      this.counters.probesStarted += batch.length;
      try {
        const result = await this.batchProbe(batch, { workerIndex });
        const ts = this.nowMs();
        const liveList = Array.isArray(result?.live) ? result.live : [];
        const deadIds = Array.isArray(result?.deadIds) ? result.deadIds : [];
        let addedLive = 0;
        for (const item of liveList) {
          if (!item || !item.id || !item.exitIp) continue;
          if (this.disqualifiedIps.has(item.exitIp)) continue;
          const liveId = item.id;
          const proxyUrl =
            item.proxyUrl ||
            (item.endpoint ? `http://${item.endpoint}` : `pending://${liveId}`);
          this.liveCache.add(
            {
              id: liveId,
              managerEntryId: item.managerEntryId ?? liveId,
              exitIp: item.exitIp,
              endpoint: item.endpoint ?? null,
              proxyUrl,
              slot: item.slot ?? null,
              mode: item.mode ?? null,
            },
            { now: ts }
          );
          addedLive += 1;
        }
        this.counters.probesLive += addedLive;
        if (addedLive > 0) {
          this.flow.recordStage("candidatesReachable", addedLive);
          this.flow.recordStage("exitsLive", addedLive);
        }
        const deadCount = deadIds.length;
        this.counters.probesRejected += deadCount;
        if (this.reprobeCooldownMs > 0) {
          for (const deadId of deadIds) {
            this.recentlyProbed.set(deadId, ts + this.reprobeCooldownMs);
          }
        }
      } catch (err) {
        this.counters.probesFailed += batch.length;
        const ts = this.nowMs();
        if (this.reprobeCooldownMs > 0) {
          for (const entry of batch) {
            this.recentlyProbed.set(entry.id, ts + Math.min(this.reprobeCooldownMs, 60_000));
          }
        }
        if (this.onError) this.onError("batchProbe", err);
      } finally {
        for (const entry of batch) {
          this.inFlightProbes.delete(entry.id);
        }
        this.updateFillModes();
        if (this.filling.hot) this.notifyStage("hot");
        if (this.filling.configs) this.notifyStage("configs");
        this.notifyStage("waiters");
        this.emitSnapshot();
      }
    }
  }

  claimNextConfigToProbe(nowMs = this.nowMs()) {
    if (this.randomSample) {
      const size = this.configCache.entries.size;
      if (size === 0) return null;
      // Fast O(N) reservoir sample without sorting or cloning the full cache.
      let chosen = null;
      let seen = 0;
      for (const entry of this.configCache.entries.values()) {
        if (!this._isConfigAvailable(entry, nowMs)) continue;
        seen += 1;
        if (Math.random() * seen < 1) {
          chosen = entry;
        }
      }
      if (!chosen) return null;
      this.inFlightProbes.add(chosen.id);
      return { ...chosen };
    }
    const available = this.getAvailableConfigEntries(nowMs);
    if (available.length === 0) return null;
    const entry = available[0];
    this.inFlightProbes.add(entry.id);
    return entry;
  }

  exportCooldowns(nowMs = this.nowMs()) {
    this.pruneInternal(nowMs);
    return {
      version: 1,
      updatedAt: new Date(nowMs).toISOString(),
      recentlyProbed: Object.fromEntries(this.recentlyProbed),
      disqualifiedIps: Object.fromEntries(this.disqualifiedIps),
      disqualifiedLiveIds: Object.fromEntries(this.disqualifiedLiveIds),
    };
  }

  importCooldowns(data, nowMs = this.nowMs()) {
    if (!data || typeof data !== "object") return { loaded: 0 };
    let loaded = 0;
    const loadMap = (src, target) => {
      if (!src || typeof src !== "object") return;
      for (const [k, until] of Object.entries(src)) {
        if (typeof until === "number" && Number.isFinite(until) && until > nowMs) {
          const prev = target.get(k) || 0;
          if (until > prev) target.set(k, until);
          loaded += 1;
        }
      }
    };
    loadMap(data.recentlyProbed, this.recentlyProbed);
    loadMap(data.disqualifiedIps, this.disqualifiedIps);
    loadMap(data.disqualifiedLiveIds, this.disqualifiedLiveIds);
    return { loaded };
  }

  async runProbeWorkerLoop(workerIndex) {
    while (!this.stopRequested) {
      const nowMs = this.nowMs();
      if (!this.needsStage("live", nowMs)) {
        await this.waitForStage("live");
        continue;
      }
      const configEntry = this.claimNextConfigToProbe(nowMs);
      if (!configEntry) {
        this.updateFillModes(nowMs);
        if (this.filling.configs) this.notifyStage("configs");
        await this.waitForStage("live");
        continue;
      }

      this.counters.probesStarted += 1;
      try {
        const result = await this.probeCandidate(configEntry.uri, {
          id: configEntry.id,
          workerIndex,
        });
        const ts = this.nowMs();
        if (result && result.live && result.exitIp && !this.disqualifiedIps.has(result.exitIp)) {
          const liveId = result.id || configEntry.id;
          const proxyUrl =
            result.proxyUrl ||
            (result.endpoint ? `http://${result.endpoint}` : `pending://${liveId}`);
          this.liveCache.add(
            {
              id: liveId,
              managerEntryId: result.managerEntryId ?? liveId,
              exitIp: result.exitIp,
              endpoint: result.endpoint ?? null,
              proxyUrl,
              slot: result.slot ?? null,
              mode: result.mode ?? null,
            },
            { now: ts }
          );
          this.counters.probesLive += 1;
          this.flow.recordStage("candidatesReachable", 1);
          this.flow.recordStage("exitsLive", 1);
        } else {
          this.counters.probesRejected += 1;
          if (this.reprobeCooldownMs > 0) {
            this.recentlyProbed.set(configEntry.id, ts + this.reprobeCooldownMs);
          }
        }
      } catch (err) {
        this.counters.probesFailed += 1;
        if (this.reprobeCooldownMs > 0) {
          this.recentlyProbed.set(configEntry.id, this.nowMs() + this.reprobeCooldownMs);
        }
        if (this.onError) this.onError("probeCandidate", err);
      } finally {
        this.inFlightProbes.delete(configEntry.id);
        this.updateFillModes();
        if (this.filling.hot) this.notifyStage("hot");
        if (this.filling.configs) this.notifyStage("configs");
        this.notifyStage("waiters");
        this.emitSnapshot();
      }
    }
  }

  claimNextLiveToActivate(nowMs = this.nowMs()) {
    const standby = this.getStandbyLiveEntries(nowMs);
    if (standby.length === 0) return null;
    const entry = standby[0];
    this.inFlightActivations.add(entry.id);
    return entry;
  }

  async runActivationWorkerLoop(workerIndex) {
    while (!this.stopRequested) {
      const nowMs = this.nowMs();
      if (!this.needsStage("hot", nowMs)) {
        await this.waitForStage("hot");
        continue;
      }
      const liveEntry = this.claimNextLiveToActivate(nowMs);
      if (!liveEntry) {
        this.updateFillModes(nowMs);
        if (this.filling.live) this.notifyStage("live");
        if (this.filling.configs) this.notifyStage("configs");
        await this.waitForStage("hot");
        continue;
      }

      this.counters.activationsStarted += 1;
      try {
        const activated = await this.activateExit(liveEntry, { workerIndex });
        if (this.stopRequested) {
          if (activated) {
            await this.deactivateExit(activated, "stopped").catch(() => { });
          }
          break;
        }
        if (!activated || !activated.exitIp) {
          throw new Error("activateExit returned no exit");
        }
        const hotId = activated.id || activated.entryId || liveEntry.id;
        const added = this.flow.addExit(
          {
            id: hotId,
            exitIp: activated.exitIp,
            endpoint: activated.endpoint ?? liveEntry.endpoint ?? null,
            proxyUrl:
              activated.proxyUrl ||
              (activated.endpoint ? `http://${activated.endpoint}` : liveEntry.proxyUrl),
            slot: activated.slot ?? liveEntry.slot ?? null,
            mode: activated.mode ?? liveEntry.mode ?? null,
          },
          { now: this.nowMs() }
        );
        if (added.added) {
          this.activeLiveIds.set(hotId, liveEntry.id);
          this.liveToHotId.set(liveEntry.id, hotId);
          this.counters.activationsOk += 1;
          this.flow.recordStage("exitsReady", 1);
        } else {
          // Duplicate IP already in hot buffer — stop redundant listener cleanly
          // and retire this standby entry so activation advances to the next unique IP.
          this.liveCache.entries.delete(liveEntry.id);
          if (this.reprobeCooldownMs > 0) {
            this.recentlyProbed.set(liveEntry.id, this.nowMs() + this.reprobeCooldownMs);
          }
          await this.deactivateExit(activated, "duplicate").catch(() => { });
        }
      } catch (err) {
        this.counters.activationsFailed += 1;
        this.liveCache.entries.delete(liveEntry.id);
        if (this.reprobeCooldownMs > 0) {
          this.recentlyProbed.set(liveEntry.id, this.nowMs() + this.reprobeCooldownMs);
        }
        if (this.onError) this.onError("activateExit", err);
      } finally {
        this.inFlightActivations.delete(liveEntry.id);
        this.updateFillModes();
        if (this.filling.live) this.notifyStage("live");
        if (this.filling.configs) this.notifyStage("configs");
        this.notifyStage("waiters");
        this.emitSnapshot();
      }
    }
  }

  acquire(now = this.nowMs()) {
    const result = this.flow.acquire(now);
    this.updateFillModes(typeof now === "number" ? now : this.nowMs());
    if (!result.ok) this.notify();
    return result;
  }

  report(id, result, now = this.nowMs()) {
    const updated = this.flow.release(id, result, now);
    this.updateFillModes(typeof now === "number" ? now : this.nowMs());
    this.notify();
    this.emitSnapshot();
    return updated;
  }

  disqualify(id, reason = "disqualified", cooldownMs = this.disqualifyCooldownMs) {
    const nowMs = this.nowMs();
    const exit = this.flow.get(id, nowMs);
    if (exit && exit.exitIp && cooldownMs > 0) {
      this.disqualifiedIps.set(exit.exitIp, nowMs + cooldownMs);
    }
    const liveId = this.activeLiveIds.get(id) ?? id;
    if (cooldownMs > 0) {
      this.disqualifiedLiveIds.set(liveId, nowMs + cooldownMs);
    }
    this.liveCache.entries.delete(liveId);
    const removed = this.flow.removeExit(id, "disqualified");
    if (removed) {
      this.counters.disqualified += 1;
    }
    this.updateFillModes(nowMs);
    this.notify();
    this.emitSnapshot();
    return { id, removed, reason };
  }

  status(now = this.nowMs()) {
    const nowMs = typeof now === "number" ? now : this.nowMs();
    const counts = this.updateFillModes(nowMs);
    return {
      running: this.running,
      elapsedMs: this._startedAt === null ? 0 : Math.max(0, nowMs - this._startedAt),
      stages: {
        configs: {
          available: counts.availableConfigs,
          inCache: this.configCache.stats({ now: nowMs }).inCache,
          target: this.stageConfig.configs.target,
          lowWater: this.stageConfig.configs.lowWater,
          filling: this.filling.configs,
          full: counts.availableConfigs >= this.stageConfig.configs.target,
        },
        live: {
          standby: counts.standbyLive,
          inCache: this.liveCache.stats({ now: nowMs }).inCache,
          inFlight: this.inFlightProbes.size,
          target: this.stageConfig.live.target,
          lowWater: this.stageConfig.live.lowWater,
          filling: this.filling.live,
          full: counts.standbyLive >= this.stageConfig.live.target,
        },
        hot: {
          inBuffer: counts.flowStats.inBuffer,
          readyNow: counts.flowStats.readyNow,
          held: counts.flowStats.held,
          rateLimited: counts.flowStats.rateLimited,
          exhausted: counts.flowStats.exhausted,
          backoff: counts.flowStats.backoff,
          inFlight: this.inFlightActivations.size,
          target: this.stageConfig.hot.target,
          lowWater: this.stageConfig.hot.lowWater,
          filling: this.filling.hot,
          full: counts.flowStats.inBuffer >= this.stageConfig.hot.target,
        },
      },
      counters: { ...this.counters },
      flowStats: counts.flowStats,
    };
  }

  emitSnapshot() {
    if (!this.onSnapshot) return;
    try {
      this.onSnapshot(this.status());
    } catch { }
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    this.stopRequested = false;
    this._startedAt = this.nowMs();
    this.updateFillModes();

    const loops = [this.runConfigFetcherLoop()];
    if (this.batchProbe) {
      for (let i = 0; i < this.batchConcurrency; i++) {
        loops.push(this.runBatchProbeWorkerLoop(i));
      }
    } else {
      for (let i = 0; i < this.stageConfig.live.concurrency; i++) {
        loops.push(this.runProbeWorkerLoop(i));
      }
    }
    for (let i = 0; i < this.stageConfig.hot.concurrency; i++) {
      loops.push(this.runActivationWorkerLoop(i));
    }
    this._loopPromises = loops;

    this._tickTimer = setInterval(() => {
      if (this.stopRequested) return;
      this.updateFillModes();
      this.notify();
      this.emitSnapshot();
    }, this.tickIntervalMs);
    if (typeof this._tickTimer.unref === "function") this._tickTimer.unref();
  }

  async waitUntil(predicate, options = {}) {
    if (typeof predicate !== "function") throw new TypeError("predicate must be a function");
    const timeoutMs = options.timeoutMs ?? 30000;
    const pollMs = options.pollMs ?? 20;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const snap = this.status();
      if (predicate(snap)) return snap;
      await this.waitForWake(pollMs);
    }
    throw new Error("waitUntil timed out");
  }

  async stop(options = {}) {
    if (!this.running && !this.stopping) return this.status();
    this.stopping = true;
    this.stopRequested = true;
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    this.notify();
    await Promise.allSettled(this._loopPromises);
    this._loopPromises = [];

    if (options.deactivateAll !== false) {
      for (const exit of this.flow.list()) {
        this.flow.removeExit(exit.id, "stopped");
      }
    }
    if (this._deactivatePromises.size > 0) {
      await Promise.allSettled([...this._deactivatePromises]);
    }
    this.running = false;
    this.stopping = false;
    return this.status();
  }
}

export function createBatchSource(batches, options = {}) {
  if (!Array.isArray(batches)) throw new TypeError("batches must be an array");
  const loop = Boolean(options.loop);
  let index = 0;
  return async () => {
    if (batches.length === 0) return { uris: [], done: true };
    if (index >= batches.length) {
      if (!loop) return { uris: [], done: true };
      index = 0;
    }
    const batch = batches[index++];
    return {
      uris: Array.isArray(batch) ? batch : [batch],
      done: !loop && index >= batches.length,
    };
  };
}

function defaultSchemeForUrl(url) {
  const lower = String(url || "").toLowerCase();
  const builtin = BUILTIN_PROXY_LIST_URLS.find((entry) => entry.url === url);
  if (builtin) return builtin.scheme;
  if (lower.includes("socks5")) return "socks5";
  if (lower.includes("socks")) return "socks";
  return "http";
}

export function extractCandidateUris(rawText, url = "") {
  if (typeof rawText !== "string" || !rawText.trim()) return [];
  const uris = [];
  const seen = new Set();
  for (const line of decodeSubscription(rawText)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const classified = classifyLiveConfig(trimmed);
    if (classified.ok && !seen.has(trimmed)) {
      seen.add(trimmed);
      uris.push(trimmed);
    }
  }
  if (uris.length === 0) {
    for (const uri of parsePlainProxyLines(rawText, defaultSchemeForUrl(url))) {
      if (!seen.has(uri)) {
        seen.add(uri);
        uris.push(uri);
      }
    }
  }
  return uris;
}

export function createStreamingSourceFetcher(options = {}) {
  const {
    subscriptionFiles = [],
    seedFiles = [],
    includeBuiltins = true,
    fetchUrl,
    urlsPerBatch = 4,
    loop = true,
    shuffle = true,
  } = options;

  let fileQueueLoaded = false;
  let fileUris = [];
  let fileCursor = 0;

  const ensureFileQueue = () => {
    if (fileQueueLoaded) return;
    fileQueueLoaded = true;
    const seen = new Set();
    for (const file of subscriptionFiles) {
      if (typeof file !== "string" || !file.trim() || !fs.existsSync(file)) continue;
      const text = fs.readFileSync(file, "utf8");
      for (const uri of extractCandidateUris(text, file)) {
        if (!seen.has(uri)) {
          seen.add(uri);
          fileUris.push(uri);
        }
      }
    }
    if (shuffle && fileUris.length > 1) {
      for (let i = fileUris.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = fileUris[i];
        fileUris[i] = fileUris[j];
        fileUris[j] = tmp;
      }
    }
  };

  const manifest = buildSeedManifest({ includeBuiltins, seedFiles });
  const prioritized = [];
  const seenUrls = new Set();
  const pushUrl = (u) => {
    if (!seenUrls.has(u)) {
      seenUrls.add(u);
      prioritized.push(u);
    }
  };
  if (includeBuiltins) {
    for (const u of BUILTIN_SUBSCRIPTION_URLS) pushUrl(u);
    for (const entry of BUILTIN_PROXY_LIST_URLS) pushUrl(entry.url);
  }
  const httpsUrls = [];
  const otherUrls = [];
  for (const u of manifest.urls) {
    if (seenUrls.has(u)) continue;
    if (/^https:\/\//i.test(u)) httpsUrls.push(u);
    else otherUrls.push(u);
  }
  for (const u of httpsUrls) pushUrl(u);
  for (const u of otherUrls) pushUrl(u);
  const urls = prioritized;
  let urlIndex = 0;

  return async function fetchConfigs({ needed = 500 } = {}) {
    ensureFileQueue();
    const batchTarget = Math.max(1, needed);
    const collected = [];
    const seen = new Set();
    const pushUris = (list) => {
      for (const uri of list) {
        if (!seen.has(uri)) {
          seen.add(uri);
          collected.push(uri);
        }
      }
    };

    while (fileCursor < fileUris.length && collected.length < batchTarget) {
      const uri = fileUris[fileCursor++];
      if (!seen.has(uri)) {
        seen.add(uri);
        collected.push(uri);
      }
    }

    if (collected.length >= batchTarget) {
      return { uris: collected, done: false };
    }

    if (typeof fetchUrl === "function" && urls.length > 0) {
      const batchUrls = [];
      while (batchUrls.length < urlsPerBatch) {
        if (urlIndex >= urls.length) {
          if (!loop) break;
          urlIndex = 0;
        }
        batchUrls.push(urls[urlIndex++]);
        if (batchUrls.length >= urls.length) break;
      }
      const results = await Promise.allSettled(
        batchUrls.map(async (targetUrl) => ({
          targetUrl,
          text: await fetchUrl(targetUrl),
        }))
      );
      for (const res of results) {
        if (res.status === "fulfilled") {
          pushUris(extractCandidateUris(res.value.text, res.value.targetUrl));
        }
      }
    }

    if (collected.length === 0 && loop && fileUris.length > 0) {
      fileCursor = 0;
    }

    const done =
      !loop &&
      fileCursor >= fileUris.length &&
      (typeof fetchUrl !== "function" || urlIndex >= urls.length);
    return { uris: collected, done };
  };
}

export function createSlotPipeline(options = {}) {
  const {
    manager,
    slotIds,
    direct = false,
    shardSlots = true,
    subscriptionFiles = [],
    seedFiles = [],
    includeBuiltins = true,
    fetchUrl,
    urlsPerBatch = 4,
    loopSources = true,
    shuffleSources = true,
    stages,
    flowOptions,
    configCache,
    liveCache,
    onSnapshot,
    onError,
    now,
    tickIntervalMs,
    reprobeCooldownMs,
    disqualifyCooldownMs,
    sourceExhaustedBackoffMs,
    batchProbe: useBatchProbe = false,
    batchSize = 500,
    batchConcurrency,
    batchDelayTimeoutMs = 3000,
    batchMaxSurvivors = 40,
  } = options;

  if (
    !manager ||
    typeof manager.probeCandidate !== "function" ||
    typeof manager.startFacade !== "function" ||
    typeof manager.stopFacade !== "function"
  ) {
    throw new TypeError("manager with probeCandidate/startFacade/stopFacade is required");
  }

  let slotCursor = 0;
  const pickRunningSlots = () => {
    if (Array.isArray(slotIds) && slotIds.length > 0) return slotIds;
    const state = manager.loadState();
    return Object.values(state.slots)
      .filter((meta) => meta.status === "running")
      .map((meta) => meta.id)
      .sort((a, b) => a - b);
  };

  const urlFetcher =
    fetchUrl ??
    (async (url) => {
      const running = pickRunningSlots();
      if (running.length > 0 && typeof manager.system?.fetchViaSlot === "function") {
        const slot = running[slotCursor++ % running.length];
        return manager.system.fetchViaSlot(manager.slotSpec(slot), url, { timeoutMs: 15000 });
      }
      if (typeof manager.system?.fetchViaBypass === "function") {
        return manager.system.fetchViaBypass(url);
      }
      // MANDATE Change-3 / INVARIANT E-1: no raw host fetch. The previous
      // globalThis.fetch fallback egressed via the ISP NIC (eth0), leaking the
      // system IP. Fail closed instead: discovery must go through a
      // Throne-routed path (fetchViaSlot / fetchViaBypass with egressMode
      // "throne"), never the host default route.
      throw new Error(
        "discovery fetch has no Throne-routed path (no running slot and no " +
        "fetchViaBypass); refusing to egress via the ISP NIC (mandate E-1)"
      );
    });

  const fetchConfigs = createStreamingSourceFetcher({
    subscriptionFiles,
    seedFiles,
    includeBuiltins,
    fetchUrl: urlFetcher,
    urlsPerBatch,
    loop: loopSources,
    shuffle: shuffleSources,
  });

  let batchProber = null;
  let batchProbeFn = null;
  if (useBatchProbe && typeof manager.recordLiveEntry === "function") {
    batchProber = new BatchDelayProber({
      manager,
      delayTimeoutMs: batchDelayTimeoutMs,
      maxSurvivorsPerBatch: batchMaxSurvivors,
      mihomoBin: manager.system?.mihomoBin || "/usr/bin/mihomo",
    });
    batchProbeFn = async (batch, { workerIndex }) => {
      const running = pickRunningSlots();
      if (running.length === 0) {
        return { live: [], deadIds: [], scanned: 0, delayLive: 0, elapsedMs: 0 };
      }
      const slotId = running[(workerIndex + slotCursor++) % running.length];
      const res = await batchProber.probeBatch(batch, slotId);
      const savedLive = [];
      for (const item of res.live) {
        try {
          const saved = await manager.recordLiveEntry({
            uri: item.uri,
            id: item.id,
            exitIp: item.exitIp,
            viaSlots: [item.slot],
            latencyMs: item.latencyMs,
          });
          savedLive.push({
            id: saved.id,
            managerEntryId: saved.id,
            exitIp: saved.exitIp,
            latencyMs: saved.latencyMs,
            slot: item.slot,
          });
        } catch { }
      }
      return { ...res, live: savedLive };
    };
  }

  const pipeline = new ContinuousPipeline({
    stages,
    flowOptions,
    configCache,
    liveCache,
    onSnapshot,
    onError,
    now,
    tickIntervalMs,
    reprobeCooldownMs,
    disqualifyCooldownMs,
    sourceExhaustedBackoffMs,
    randomSample: shuffleSources,
    fetchConfigs,
    batchProbe: batchProbeFn,
    batchSize,
    batchConcurrency:
      batchConcurrency ?? Math.max(1, Math.min(4, pickRunningSlots().length || 1)),
    probeCandidate: async (uri, { workerIndex }) => {
      const running = pickRunningSlots();
      const probeOpts = { direct };
      if (running.length > 0) {
        if (shardSlots) {
          probeOpts.slotIds = [running[(workerIndex + slotCursor++) % running.length]];
        } else {
          probeOpts.slotIds = running;
        }
      }
      const result = await manager.probeCandidate(uri, probeOpts);
      if (!result || !result.live) return { live: false };
      return {
        live: true,
        id: result.id,
        managerEntryId: result.id,
        exitIp: result.exitIp,
      };
    },
    activateExit: async (liveEntry) => {
      const facade = await manager.startFacade(liveEntry.managerEntryId || liveEntry.id);
      return {
        id: facade.entryId,
        exitIp: facade.exitIp,
        endpoint: facade.endpoint,
        proxyUrl: facade.proxyUrl || `http://${facade.endpoint}`,
        slot: facade.slot ?? null,
        mode: facade.mode ?? null,
      };
    },
    deactivateExit: async (exit) => {
      await manager.stopFacade(exit.id);
    },
  });
  if (batchProber) {
    const origStop = pipeline.stop.bind(pipeline);
    pipeline.stop = async (stopOpts) => {
      batchProber.stop();
      return await origStop(stopOpts);
    };
  }
  return pipeline;
}
