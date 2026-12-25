import {
  DEFAULT_EXHAUSTED_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  ExitFlow,
} from "../../egress-core/scheduler.mjs";
import { createProviderDispatcher, DEFAULT_PROVIDER_URL, OPENCODE_MODEL } from "./adapter.mjs";

export class CleanExitAdmission {
  constructor(options = {}) {
    const {
      pipeline,
      validateExit,
      target = 40,
      lowWater = Math.max(1, Math.floor(target * 0.75)),
      concurrency = 8,
      flowOptions = {},
      disqualifyCooldownMs = DEFAULT_EXHAUSTED_COOLDOWN_MS,
      tickIntervalMs = 250,
      now = () => Date.now(),
      onSnapshot = null,
      onError = null,
    } = options;

    if (
      !pipeline ||
      typeof pipeline.start !== "function" ||
      typeof pipeline.stop !== "function" ||
      typeof pipeline.acquire !== "function" ||
      typeof pipeline.disqualify !== "function" ||
      typeof pipeline.status !== "function"
    ) {
      throw new TypeError("pipeline with start/stop/acquire/disqualify/status is required");
    }
    if (typeof validateExit !== "function") {
      throw new TypeError("validateExit must be a function");
    }
    if (!Number.isInteger(target) || target <= 0) {
      throw new RangeError("target must be a positive integer");
    }
    if (!Number.isInteger(lowWater) || lowWater < 1 || lowWater > target) {
      throw new RangeError("lowWater must be an integer between 1 and target");
    }
    if (!Number.isInteger(concurrency) || concurrency <= 0 || concurrency > 128) {
      throw new RangeError("concurrency must be an integer from 1 to 128");
    }

    this.pipeline = pipeline;
    this.validateExit = validateExit;
    this.target = target;
    this.lowWater = lowWater;
    this.concurrency = concurrency;
    this.disqualifyCooldownMs = disqualifyCooldownMs;
    this.tickIntervalMs = tickIntervalMs;
    this.now = now;
    this.onSnapshot = typeof onSnapshot === "function" ? onSnapshot : null;
    this.onError = typeof onError === "function" ? onError : null;

    this.servingPool = new ExitFlow({
      bufferSize: Math.max(target, flowOptions.bufferSize ?? target),
      maxAgeMs: flowOptions.maxAgeMs ?? 30 * 60 * 1000,
      defaultRps: flowOptions.defaultRps ?? 1,
      defaultBurst: flowOptions.defaultBurst ?? 2,
      defaultCooldownMs: flowOptions.defaultCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS,
      exhaustedCooldownMs: flowOptions.exhaustedCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS,
      maxExhaustedCooldownMs: flowOptions.maxExhaustedCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS,
      rateLimitCooldownMs: flowOptions.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS,
      maxFailures: flowOptions.maxFailures ?? 2,
      now: () => this.nowMs(),
      onRemove: (exit, reason) => this.handleServingRemoved(exit, reason),
    });

    this.filling = true;
    this.inFlightValidations = new Set();
    this.admittedIds = new Set();
    this.burnedIps = new Map();
    this._warmDeactivate = new Map();
    this.activePerExit = new Map();
    this._pendingDrains = new Map();
    this.drainTimeoutMs = options.drainTimeoutMs ?? 15_000;
    this.counters = {
      validationsStarted: 0,
      validationsClean: 0,
      validationsBurned: 0,
      validationsRateLimited: 0,
      validationsFailed: 0,
      servingExhausted: 0,
      servingRetired: 0,
    };

    this.running = false;
    this.stopRequested = false;
    this._workers = [];
    this._wakes = [];
    this._wakeScheduled = false;
    this._tickTimer = null;
    this._startedAt = null;
  }

  nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  notify() {
    if (this._wakeScheduled) return;
    this._wakeScheduled = true;
    setImmediate(() => {
      this._wakeScheduled = false;
      if (this._wakes.length === 0) return;
      const list = this._wakes.splice(0, this._wakes.length);
      for (const resolve of list) resolve();
    });
  }

  waitForWake(maxMs = this.tickIntervalMs) {
    if (this.stopRequested) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      this._wakes.push(finish);
      const timer = setTimeout(finish, Math.max(1, maxMs));
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  pruneInternal(nowMs = this.nowMs()) {
    this.servingPool.purge(nowMs);
    for (const [ip, until] of this.burnedIps.entries()) {
      if (until <= nowMs) this.burnedIps.delete(ip);
    }
  }

  updateFillMode(nowMs = this.nowMs()) {
    this.pruneInternal(nowMs);
    const stats = this.servingPool.stats(nowMs);
    if (stats.inBuffer < this.lowWater) {
      this.filling = true;
    } else if (stats.inBuffer >= this.target) {
      this.filling = false;
    }
    return stats;
  }

  needsValidation(nowMs = this.nowMs()) {
    const stats = this.updateFillMode(nowMs);
    return this.filling && stats.inBuffer + this.inFlightValidations.size < this.target;
  }

  markInFlight(exitId) {
    if (!exitId) return;
    this.activePerExit.set(exitId, (this.activePerExit.get(exitId) || 0) + 1);
  }

  releaseInFlight(exitId) {
    if (!exitId) return;
    const cur = this.activePerExit.get(exitId) || 0;
    if (cur <= 1) {
      this.activePerExit.delete(exitId);
      const pending = this._pendingDrains.get(exitId);
      if (pending) {
        this._pendingDrains.delete(exitId);
        if (pending.timer) clearTimeout(pending.timer);
        pending.flush();
      }
    } else {
      this.activePerExit.set(exitId, cur - 1);
    }
  }

  _scheduleExitCleanup(exit, reason, cooldown, warmDeactivate) {
    const runCleanup = () => {
      if (warmDeactivate) {
        Promise.resolve()
          .then(() => warmDeactivate(exit, reason))
          .catch(() => {});
      } else {
        try {
          this.pipeline.disqualify(exit.id, `serving-${reason}`, cooldown);
        } catch {}
      }
    };
    const inFlight = this.activePerExit.get(exit.id) || 0;
    if (inFlight <= 0 || this.stopRequested || reason === "stopped") {
      runCleanup();
      return;
    }
    if (this._pendingDrains.has(exit.id)) return;
    const timer = setTimeout(() => {
      const entry = this._pendingDrains.get(exit.id);
      if (entry) {
        this._pendingDrains.delete(exit.id);
        entry.flush();
      }
    }, this.drainTimeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    this._pendingDrains.set(exit.id, { timer, flush: runCleanup });
  }

  handleServingRemoved(exit, reason) {
    this.admittedIds.delete(exit.id);
    const warmDeactivate = this._warmDeactivate.get(exit.id);
    if (warmDeactivate) {
      this._warmDeactivate.delete(exit.id);
    }
    if (reason === "retired" || reason === "disqualified" || reason === "expired") {
      if (reason === "retired") this.counters.servingRetired += 1;
      const cooldown = reason === "expired" ? 0 : this.disqualifyCooldownMs;
      if (exit.exitIp && cooldown > 0) {
        this.burnedIps.set(exit.exitIp, this.nowMs() + cooldown);
        if (this.pipeline.disqualifiedIps instanceof Map) {
          this.pipeline.disqualifiedIps.set(exit.exitIp, this.nowMs() + cooldown);
        }
      }
      this._scheduleExitCleanup(exit, reason, cooldown, warmDeactivate);
    } else if (warmDeactivate) {
      this._scheduleExitCleanup(exit, reason, 0, warmDeactivate);
    }
    this.updateFillMode();
    this.notify();
  }

  claimCandidateFromPipeline(nowMs = this.nowMs()) {
    // Scan currently hot exits in the upstream pipeline that are not already
    // admitted to servingPool or in-flight for validation.
    const hotList =
      typeof this.pipeline.flow?.list === "function" ? this.pipeline.flow.list(nowMs) : null;
    if (Array.isArray(hotList)) {
      for (const exit of hotList) {
        if (this.admittedIds.has(exit.id)) continue;
        if (this.inFlightValidations.has(exit.id)) continue;
        if (exit.exitIp && this.servingPool.byIp?.has(exit.exitIp)) {
          this.pipeline.disqualify(exit.id, "clean-duplicate", 0);
          continue;
        }
        if (
          exit.exitIp &&
          (this.burnedIps.has(exit.exitIp) ||
            this.pipeline.disqualifiedIps?.has(exit.exitIp))
        ) {
          this.pipeline.disqualify(exit.id, "burned-ip", this.disqualifyCooldownMs);
          continue;
        }
        this.inFlightValidations.add(exit.id);
        return exit;
      }
      return null;
    }
    const got = this.pipeline.acquire(nowMs);
    if (!got.ok || !got.exit) return null;
    if (this.admittedIds.has(got.exit.id) || this.inFlightValidations.has(got.exit.id)) {
      return null;
    }
    this.inFlightValidations.add(got.exit.id);
    return got.exit;
  }

  async runValidatorWorker(workerIndex) {
    while (!this.stopRequested) {
      const nowMs = this.nowMs();
      if (!this.needsValidation(nowMs)) {
        await this.waitForWake();
        continue;
      }
      const candidate = this.claimCandidateFromPipeline(nowMs);
      if (!candidate) {
        await this.waitForWake(Math.min(this.tickIntervalMs, 100));
        continue;
      }

      this.counters.validationsStarted += 1;
      try {
        const result = await this.validateExit(candidate, { workerIndex });
        if (this.stopRequested) break;
        const ts = this.nowMs();
        if (result && result.outcome === "ok") {
          const added = this.servingPool.addExit(
            {
              id: candidate.id,
              exitIp: candidate.exitIp,
              endpoint: candidate.endpoint ?? null,
              proxyUrl: candidate.proxyUrl,
              slot: candidate.slot ?? null,
              mode: candidate.mode ?? null,
            },
            { now: ts }
          );
          if (added.added) {
            this.admittedIds.add(candidate.id);
            this.counters.validationsClean += 1;
          } else {
            // Duplicate IP already in serving pool — eject redundant facade upstream.
            this.pipeline.disqualify(candidate.id, "clean-duplicate", 0);
          }
        } else if (result && result.outcome === "exhausted") {
          this.counters.validationsBurned += 1;
          const cooldown =
            typeof result.retryAfterMs === "number" && result.retryAfterMs > 0
              ? result.retryAfterMs
              : this.disqualifyCooldownMs;
          if (candidate.exitIp && cooldown > 0) {
            this.burnedIps.set(candidate.exitIp, ts + cooldown);
          }
          this.pipeline.disqualify(candidate.id, "provider-exhausted", cooldown);
        } else if (result && result.outcome === "rate-limited") {
          this.counters.validationsRateLimited += 1;
          const cooldown =
            typeof result.retryAfterMs === "number" && result.retryAfterMs > 0
              ? result.retryAfterMs
              : DEFAULT_RATE_LIMIT_COOLDOWN_MS;
          this.pipeline.disqualify(candidate.id, "provider-rate-limited", cooldown);
        } else if (result && /ECONNREFUSED|fetch failed/i.test(String(result.error || ""))) {
          // Local broker is temporarily unreachable — do NOT punish/disqualify this exit!
          this.counters.validationsFailed += 1;
          await this.waitForWake(1000);
        } else {
          this.counters.validationsFailed += 1;
          this.pipeline.disqualify(candidate.id, "provider-validation-failed", 60_000);
        }
      } catch (err) {
        this.counters.validationsFailed += 1;
        try {
          this.pipeline.disqualify(candidate.id, "provider-validation-error", 60_000);
        } catch {}
        if (this.onError) this.onError("validateExit", err);
      } finally {
        this.inFlightValidations.delete(candidate.id);
        this.updateFillMode();
        this.notify();
        this.emitSnapshot();
      }
    }
  }

  acquire(now = this.nowMs()) {
    const nowMs = typeof now === "number" ? now : this.nowMs();
    const got = this.servingPool.acquire(nowMs);
    this.updateFillMode(nowMs);
    if (!got.ok) this.notify();
    return got;
  }

  report(id, result, now = this.nowMs()) {
    const nowMs = typeof now === "number" ? now : this.nowMs();
    const existing = this.servingPool.get(id, nowMs);
    if (!existing) {
      return { id, removed: true, stale: true };
    }
    if (result && result.outcome === "exhausted") {
      this.counters.servingExhausted += 1;
      const cooldown =
        typeof result.retryAfterMs === "number" && result.retryAfterMs > 0
          ? result.retryAfterMs
          : this.disqualifyCooldownMs;
      if (existing.exitIp && cooldown > 0) {
        this.burnedIps.set(existing.exitIp, nowMs + cooldown);
        if (this.pipeline.disqualifiedIps instanceof Map) {
          this.pipeline.disqualifiedIps.set(existing.exitIp, nowMs + cooldown);
        }
      }
      const hadWarm = this._warmDeactivate.has(id);
      this.servingPool.removeExit(id, "disqualified");
      if (!hadWarm && !this._pendingDrains.has(id) && (this.activePerExit.get(id) || 0) <= 0) {
        this.pipeline.disqualify(id, "serving-exhausted", cooldown);
      }
      this.updateFillMode(nowMs);
      this.notify();
      this.emitSnapshot();
      return { id, removed: true, outcome: "exhausted", draining: this._pendingDrains.has(id) };
    }
    const updated = this.servingPool.release(id, result, nowMs);
    this.updateFillMode(nowMs);
    this.notify();
    this.emitSnapshot();
    return updated;
  }

  status(now = this.nowMs()) {
    const nowMs = typeof now === "number" ? now : this.nowMs();
    const servingStats = this.updateFillMode(nowMs);
    const upstream = this.pipeline.status(nowMs);
    const totalChecked =
      this.counters.validationsClean +
      this.counters.validationsBurned +
      this.counters.validationsRateLimited +
      this.counters.validationsFailed;
    return {
      running: this.running,
      elapsedMs: this._startedAt === null ? 0 : Math.max(0, nowMs - this._startedAt),
      stages: {
        ...upstream.stages,
        clean: {
          inBuffer: servingStats.inBuffer,
          readyNow: servingStats.readyNow,
          held: servingStats.held,
          inFlight: this.inFlightValidations.size,
          target: this.target,
          lowWater: this.lowWater,
          filling: this.filling,
          full: servingStats.inBuffer >= this.target,
        },
      },
      admissionCounters: {
        ...this.counters,
        cleanHitRate: totalChecked > 0 ? Number((this.counters.validationsClean / totalChecked).toFixed(4)) : 0,
      },
      pipelineCounters: upstream.counters,
      servingStats,
    };
  }

  emitSnapshot() {
    if (!this.onSnapshot) return;
    try {
      this.onSnapshot(this.status());
    } catch {}
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopRequested = false;
    this._startedAt = this.nowMs();
    if (!this.pipeline.running) this.pipeline.start();
    this.updateFillMode();
    this._workers = Array.from({ length: this.concurrency }, (_, idx) =>
      this.runValidatorWorker(idx)
    );
    this._tickTimer = setInterval(() => {
      if (this.stopRequested) return;
      this.updateFillMode();
      this.notify();
      this.emitSnapshot();
    }, this.tickIntervalMs);
    if (typeof this._tickTimer.unref === "function") this._tickTimer.unref();
  }

  async waitUntil(predicate, options = {}) {
    if (typeof predicate !== "function") throw new TypeError("predicate must be a function");
    const timeoutMs = options.timeoutMs ?? 30000;
    const pollMs = options.pollMs ?? 50;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const snap = this.status();
      if (predicate(snap)) return snap;
      await this.waitForWake(pollMs);
    }
    throw new Error("waitUntil timed out");
  }

  async stop(options = {}) {
    if (!this.running) return this.status();
    this.stopRequested = true;
    if (this._tickTimer) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    this.notify();
    await Promise.allSettled(this._workers);
    this._workers = [];
    this.running = false;
    if (this._pendingDrains.size > 0) {
      const drains = [...this._pendingDrains.values()];
      this._pendingDrains.clear();
      for (const drain of drains) {
        if (drain.timer) clearTimeout(drain.timer);
        drain.flush();
      }
    }
    if (options.deactivateAll !== false && this._warmDeactivate.size > 0) {
      const entries = [...this._warmDeactivate.entries()];
      this._warmDeactivate.clear();
      for (const [id, deactivate] of entries) {
        const exit = this.servingPool.get(id) || { id };
        this.servingPool.removeExit(id, "stopped");
        if (typeof deactivate === "function") {
          await Promise.resolve(deactivate(exit, "stopped")).catch(() => {});
        }
      }
    }
    if (options.stopPipeline !== false) {
      await this.pipeline.stop({ deactivateAll: options.deactivateAll !== false });
    }
    return this.status();
  }

  exportState(now = this.nowMs()) {
    const nowMs = typeof now === "number" ? now : this.nowMs();
    this.pruneInternal(nowMs);
    const mergedBurned = {};
    for (const [ip, until] of this.burnedIps.entries()) {
      if (until > nowMs) mergedBurned[ip] = until;
    }
    if (this.pipeline.disqualifiedIps instanceof Map) {
      for (const [ip, until] of this.pipeline.disqualifiedIps.entries()) {
        if (until > nowMs && (!mergedBurned[ip] || until > mergedBurned[ip])) {
          mergedBurned[ip] = until;
        }
      }
    }
    const cleanEntries = this.servingPool
      .list(nowMs)
      .filter((exit) => exit.status !== "exhausted" && exit.expiresAt > nowMs)
      .map((exit) => ({
        id: exit.id,
        managerEntryId: exit.managerEntryId ?? exit.id,
        exitIp: exit.exitIp,
        slot: exit.slot ?? null,
        mode: exit.mode ?? null,
        addedAt: exit.addedAt,
        expiresAt: exit.expiresAt,
      }));
    return {
      version: 1,
      kind: "clean-pool",
      updatedAt: new Date(nowMs).toISOString(),
      cleanEntries,
      burnedIps: mergedBurned,
    };
  }

  importBurnedIps(burnedIps, now = this.nowMs()) {
    if (!burnedIps || typeof burnedIps !== "object") return 0;
    const nowMs = typeof now === "number" ? now : this.nowMs();
    let loaded = 0;
    for (const [ip, until] of Object.entries(burnedIps)) {
      if (typeof until !== "number" || !Number.isFinite(until) || until <= nowMs) continue;
      const prev = this.burnedIps.get(ip) || 0;
      if (until > prev) {
        this.burnedIps.set(ip, until);
        loaded += 1;
      }
      if (this.pipeline.disqualifiedIps instanceof Map) {
        const pPrev = this.pipeline.disqualifiedIps.get(ip) || 0;
        if (until > pPrev) this.pipeline.disqualifiedIps.set(ip, until);
      }
    }
    return loaded;
  }

  async restoreCleanExits(entries, options = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
      return { attempted: 0, restored: 0, skipped: 0, failed: 0 };
    }
    const {
      activateFn,
      deactivateFn = null,
      maxCount = this.target,
      concurrency = 6,
      now = this.nowMs(),
    } = options;
    if (typeof activateFn !== "function") {
      throw new TypeError("activateFn is required for restoreCleanExits");
    }
    const nowMs = typeof now === "number" ? now : this.nowMs();
    this.pruneInternal(nowMs);
    const eligible = [];
    const seenIps = new Set();
    let skipped = 0;
    for (const entry of entries) {
      if (!entry || typeof entry.id !== "string" || typeof entry.exitIp !== "string") {
        skipped += 1;
        continue;
      }
      if (typeof entry.expiresAt === "number" && entry.expiresAt <= nowMs) {
        skipped += 1;
        continue;
      }
      if (this.burnedIps.has(entry.exitIp) || this.pipeline.disqualifiedIps?.has(entry.exitIp)) {
        skipped += 1;
        continue;
      }
      if (seenIps.has(entry.exitIp) || this.servingPool.byIp?.has(entry.exitIp)) {
        skipped += 1;
        continue;
      }
      seenIps.add(entry.exitIp);
      eligible.push(entry);
      if (eligible.length >= maxCount) break;
    }

    let cursor = 0;
    let restored = 0;
    let failed = 0;
    const workers = Array.from(
      { length: Math.min(Math.max(1, concurrency), Math.max(1, eligible.length)) },
      async () => {
        while (cursor < eligible.length) {
          if (this.servingPool.stats(this.nowMs()).inBuffer >= maxCount) break;
          const entry = eligible[cursor++];
          try {
            const activated = await activateFn(entry);
            if (!activated || !activated.exitIp || activated.exitIp !== entry.exitIp) {
              if (activated && typeof deactivateFn === "function") {
                await Promise.resolve(deactivateFn(activated, "ip-changed")).catch(() => {});
              }
              failed += 1;
              continue;
            }
            const ts = this.nowMs();
            const remainingMs =
              typeof entry.expiresAt === "number" ? Math.max(1000, entry.expiresAt - ts) : undefined;
            const added = this.servingPool.addExit(
              {
                id: activated.id || entry.id,
                exitIp: activated.exitIp,
                endpoint: activated.endpoint ?? null,
                proxyUrl: activated.proxyUrl || `http://${activated.endpoint}`,
                slot: activated.slot ?? entry.slot ?? null,
                mode: activated.mode ?? entry.mode ?? null,
                maxAgeMs: remainingMs,
              },
              { now: ts }
            );
            if (added.added) {
              this.admittedIds.add(added.id);
              if (typeof deactivateFn === "function") {
                this._warmDeactivate.set(added.id, deactivateFn);
              }
              restored += 1;
            } else if (typeof deactivateFn === "function") {
              await Promise.resolve(deactivateFn(activated, "duplicate")).catch(() => {});
              skipped += 1;
            }
          } catch {
            failed += 1;
          }
        }
      }
    );
    await Promise.all(workers);
    this.updateFillMode();
    return { attempted: eligible.length, restored, skipped, failed };
  }
}

export function createOpenCodeValidator(options = {}) {
  return createProviderDispatcher({
    providerUrl: options.providerUrl ?? DEFAULT_PROVIDER_URL,
    model: options.model ?? OPENCODE_MODEL,
    prompt: options.prompt ?? "Reply with exactly one word: ok",
    apiKey: options.apiKey ?? "",
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    requestTimeoutMs: options.requestTimeoutMs ?? 25000,
    exhaustedThresholdMs: options.exhaustedThresholdMs,
    now: options.now,
  });
}
