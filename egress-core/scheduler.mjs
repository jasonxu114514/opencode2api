export const FUNNEL_STAGES = [
  "sourcesFound",
  "candidatesParsed",
  "candidatesReachable",
  "uniqueExitIps",
  "exitsLive",
  "exitsReady",
  "exitsSustainable",
];

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60000;
export const DEFAULT_EXHAUSTED_COOLDOWN_MS = 3600000;
export const DEFAULT_EXHAUSTED_THRESHOLD_MS = 300000;

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new TypeError("now() must return a finite timestamp");
  return ms;
}

function positiveNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be positive`);
  }
  return value;
}

function positiveInteger(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
  return value;
}

function parseRetryAfterMs(result) {
  if (!result || typeof result !== "object") return null;
  if (
    typeof result.retryAfterMs === "number" &&
    Number.isFinite(result.retryAfterMs) &&
    result.retryAfterMs >= 0
  ) {
    return result.retryAfterMs;
  }
  const raw = result.retryAfter;
  if (raw !== undefined && raw !== null) {
    const numeric = Number(raw);
    if (Number.isFinite(numeric) && numeric >= 0) return numeric * 1000;
    const dateMs = Date.parse(String(raw));
    if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  return null;
}

const HOLDING_STATUSES = new Set(["rate-limited", "exhausted", "backoff"]);

export function classifyThrottle(input = {}, config = {}) {
  const rateLimitCooldownMs = config.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
  const exhaustedCooldownMs = config.exhaustedCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS;
  const maxExhaustedCooldownMs = config.maxExhaustedCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS;
  const exhaustedThresholdMs = config.exhaustedThresholdMs ?? DEFAULT_EXHAUSTED_THRESHOLD_MS;

  const retryAfterMs = parseRetryAfterMs(input);
  const explicitExhausted = input?.exhausted === true || input?.outcome === "exhausted";
  const explicitRateLimited = input?.exhausted === false || input?.outcome === "rate-limited";

  const isExhausted =
    explicitExhausted ||
    (!explicitRateLimited && retryAfterMs !== null && retryAfterMs >= exhaustedThresholdMs);

  if (isExhausted) {
    const candidate = retryAfterMs === null ? exhaustedCooldownMs : retryAfterMs;
    return {
      status: "exhausted",
      cooldownMs: Math.min(candidate, maxExhaustedCooldownMs),
    };
  }
  return {
    status: "rate-limited",
    cooldownMs: retryAfterMs === null ? rateLimitCooldownMs : retryAfterMs,
  };
}

function statusOf(result) {
  if (typeof result === "number") return result;
  if (result && typeof result === "object") return Number(result.status ?? result.httpStatus);
  return Number.NaN;
}

function normalizeOutcome(result) {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && typeof result.outcome === "string") {
    return result.outcome;
  }
  const status = statusOf(result);
  if (Number.isFinite(status) && status >= 200 && status < 300) return "ok";
  if (status === 429) return "throttled";
  return "error";
}

function publicExit(exit) {
  return {
    id: exit.id,
    exitIp: exit.exitIp,
    endpoint: exit.endpoint,
    proxyUrl: exit.proxyUrl,
    slot: exit.slot,
    mode: exit.mode,
    addedAt: exit.addedAt,
    expiresAt: exit.expiresAt,
    status: exit.status,
    rps: exit.rps,
    burst: exit.burst,
    tokens: exit.tokens,
    lastRefillAt: exit.lastRefillAt,
    lastUsedAt: exit.lastUsedAt,
    cooldownUntil: exit.cooldownUntil,
    first429At: exit.first429At,
    retryAfterMs: exit.retryAfterMs,
    requests: exit.requests,
    successes: exit.successes,
    rateLimits: exit.rateLimits,
    failures: exit.failures,
    lastStatus: exit.lastStatus,
  };
}

function compareExits(a, b) {
  return (
    a.expiresAt - b.expiresAt ||
    a.addedAt - b.addedAt ||
    a.id.localeCompare(b.id)
  );
}

export class ExitFlow {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.bufferSize = positiveInteger(options.bufferSize ?? 50, "bufferSize");
    this.maxAgeMs = positiveNumber(options.maxAgeMs ?? 30 * 60 * 1000, "maxAgeMs");
    this.defaultRps = positiveNumber(options.defaultRps ?? 1, "defaultRps");
    this.defaultBurst = positiveInteger(options.defaultBurst ?? 1, "defaultBurst");
    this.defaultCooldownMs = positiveNumber(
      options.defaultCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS,
      "defaultCooldownMs"
    );
    this.exhaustedCooldownMs = positiveNumber(
      options.exhaustedCooldownMs ?? this.defaultCooldownMs,
      "exhaustedCooldownMs"
    );
    this.maxExhaustedCooldownMs = positiveNumber(
      options.maxExhaustedCooldownMs ?? DEFAULT_EXHAUSTED_COOLDOWN_MS,
      "maxExhaustedCooldownMs"
    );
    this.rateLimitCooldownMs = positiveNumber(
      options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS,
      "rateLimitCooldownMs"
    );
    this.exhaustedThresholdMs = positiveNumber(
      options.exhaustedThresholdMs ?? DEFAULT_EXHAUSTED_THRESHOLD_MS,
      "exhaustedThresholdMs"
    );
    this.failureBackoffMs = positiveNumber(
      options.failureBackoffMs ?? 5000,
      "failureBackoffMs"
    );
    this.maxFailures = positiveInteger(options.maxFailures ?? 3, "maxFailures");
    if (
      options.onRemove !== undefined &&
      options.onRemove !== null &&
      typeof options.onRemove !== "function"
    ) {
      throw new TypeError("onRemove must be a function");
    }
    this.onRemove = options.onRemove ?? null;

    this.exits = new Map();
    this.byIp = new Map();
    this.counters = {
      added: 0,
      duplicates: 0,
      evicted: 0,
      expired: 0,
      retired: 0,
      requests: 0,
      successes: 0,
      rateLimits: 0,
      exhaustions: 0,
      rateLimit429: 0,
      failures: 0,
    };
    this.funnel = Object.fromEntries(FUNNEL_STAGES.map((stage) => [stage, 0]));
  }

  nowMs() {
    return toMs(this.now());
  }

  removeExit(id, reason = "removed") {
    const exit = this.exits.get(id);
    if (!exit) return false;
    const snapshot = publicExit(exit);
    this.exits.delete(id);
    if (this.byIp.get(exit.exitIp) === id) this.byIp.delete(exit.exitIp);
    if (typeof this.onRemove === "function") {
      try {
        this.onRemove(snapshot, reason);
      } catch {}
    }
    return true;
  }

  purge(nowMs = this.nowMs()) {
    for (const exit of [...this.exits.values()]) {
      if (exit.expiresAt <= nowMs) {
        this.removeExit(exit.id, "expired");
        this.counters.expired += 1;
      }
    }
    let hotCount = 0;
    const readyHolding = [];
    for (const exit of this.exits.values()) {
      if (exit.status === "hot") {
        hotCount += 1;
      } else if (HOLDING_STATUSES.has(exit.status) && exit.cooldownUntil <= nowMs) {
        readyHolding.push(exit);
      }
    }
    readyHolding.sort(
      (a, b) => a.cooldownUntil - b.cooldownUntil || compareExits(a, b)
    );
    for (const exit of readyHolding) {
      if (hotCount >= this.bufferSize) break;
      exit.status = "hot";
      exit.tokens = exit.burst;
      exit.lastRefillAt = nowMs;
      exit.cooldownUntil = 0;
      hotCount += 1;
    }
  }

  refill(exit, nowMs) {
    if (exit.status !== "hot") return;
    const elapsed = Math.max(0, nowMs - exit.lastRefillAt);
    if (elapsed > 0) {
      exit.tokens = Math.min(exit.burst, exit.tokens + (elapsed * exit.rps) / 1000);
      exit.lastRefillAt = nowMs;
    }
  }

  addExit(entry, options = {}) {
    if (!entry || typeof entry !== "object") {
      throw new TypeError("exit entry must be an object");
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new TypeError("exit id is required");
    }
    if (typeof entry.exitIp !== "string" || !entry.exitIp.trim()) {
      throw new TypeError("exitIp is required");
    }
    const proxyUrl =
      entry.proxyUrl ??
      (typeof entry.endpoint === "string" && entry.endpoint ? `http://${entry.endpoint}` : null);
    if (typeof proxyUrl !== "string" || !proxyUrl.trim()) {
      throw new TypeError("exit proxyUrl or endpoint is required");
    }
    const nowMs = toMs(options.now ?? this.nowMs());
    this.purge(nowMs);

    const existingId = this.exits.get(entry.id);
    if (existingId) {
      this.counters.duplicates += 1;
      return { added: false, duplicate: true, id: existingId.id, evicted: null };
    }
    const existingIp = this.byIp.get(entry.exitIp);
    if (existingIp) {
      this.counters.duplicates += 1;
      return { added: false, duplicate: true, id: existingIp, evicted: null };
    }

    let evicted = null;
    const hotExits = [...this.exits.values()].filter((exit) => exit.status === "hot");
    if (hotExits.length >= this.bufferSize) {
      const victim = hotExits.sort(compareExits)[0];
      this.removeExit(victim.id, "evicted");
      this.counters.evicted += 1;
      evicted = victim.id;
    }

    const maxAgeMs = positiveNumber(entry.maxAgeMs ?? options.maxAgeMs ?? this.maxAgeMs, "maxAgeMs");
    const rps = positiveNumber(entry.rps ?? this.defaultRps, "rps");
    const burst = positiveInteger(entry.burst ?? this.defaultBurst, "burst");
    const exit = {
      id: entry.id,
      exitIp: entry.exitIp,
      endpoint: entry.endpoint ?? null,
      proxyUrl,
      slot: entry.slot ?? null,
      mode: entry.mode ?? null,
      addedAt: nowMs,
      expiresAt: nowMs + maxAgeMs,
      status: "hot",
      rps,
      burst,
      tokens: burst,
      lastRefillAt: nowMs,
      lastUsedAt: null,
      cooldownUntil: 0,
      first429At: null,
      retryAfterMs: null,
      requests: 0,
      successes: 0,
      rateLimits: 0,
      failures: 0,
      lastStatus: null,
    };
    this.exits.set(exit.id, exit);
    this.byIp.set(exit.exitIp, exit.id);
    this.counters.added += 1;
    return { added: true, duplicate: false, id: exit.id, evicted };
  }

  list(nowMs = this.nowMs()) {
    this.purge(toMs(nowMs));
    return [...this.exits.values()].sort(compareExits).map(publicExit);
  }

  get(id, nowMs = this.nowMs()) {
    this.purge(toMs(nowMs));
    const exit = this.exits.get(id);
    return exit ? publicExit(exit) : null;
  }

  isReady(exitOrId, now = this.nowMs()) {
    const nowMs = toMs(now);
    const id = typeof exitOrId === "string" ? exitOrId : exitOrId?.id;
    if (!id) return false;
    const exit = this.exits.get(id);
    if (!exit) return false;
    this.refill(exit, nowMs);
    return exit.status === "hot" && exit.tokens >= 1;
  }

  acquireById(id, now = this.nowMs()) {
    const nowMs = toMs(now);
    this.purge(nowMs);
    const exit = this.exits.get(id);
    if (!exit) return { ok: false, reason: "missing", waitMs: null };
    this.refill(exit, nowMs);
    if (exit.status === "hot" && exit.tokens >= 1) {
      exit.tokens -= 1;
      exit.lastUsedAt = nowMs;
      return { ok: true, exit: publicExit(exit), waitMs: 0 };
    }
    return { ok: false, reason: exit.status === "hot" ? "rate-limited" : exit.status, waitMs: null };
  }

  acquire(now = this.nowMs()) {
    const nowMs = toMs(now);
    this.purge(nowMs);
    const ready = [];
    for (const exit of this.exits.values()) {
      this.refill(exit, nowMs);
      if (exit.status === "hot" && exit.tokens >= 1) ready.push(exit);
    }
    if (ready.length > 0) {
      const exit = ready.sort(compareExits)[0];
      exit.tokens -= 1;
      exit.lastUsedAt = nowMs;
      return { ok: true, exit: publicExit(exit), waitMs: 0 };
    }

    let waitMs = null;
    let hasHot = false;
    let hasHolding = false;
    for (const exit of this.exits.values()) {
      if (exit.status === "hot") {
        hasHot = true;
        const tokenWait = Math.ceil(((1 - exit.tokens) / exit.rps) * 1000);
        const nextAt = nowMs + tokenWait;
        if (nextAt < exit.expiresAt) {
          waitMs = waitMs === null ? tokenWait : Math.min(waitMs, tokenWait);
        }
      } else if (HOLDING_STATUSES.has(exit.status)) {
        hasHolding = true;
        if (exit.cooldownUntil < exit.expiresAt && exit.cooldownUntil > nowMs) {
          const cooldownWait = Math.ceil(exit.cooldownUntil - nowMs);
          waitMs = waitMs === null ? cooldownWait : Math.min(waitMs, cooldownWait);
        }
      }
    }
    if (waitMs === null) {
      return {
        ok: false,
        reason: this.exits.size
          ? hasHot
            ? "rate-limited"
            : hasHolding
              ? "cooldown"
              : "empty"
          : "empty",
        waitMs: null,
      };
    }
    return {
      ok: false,
      reason: hasHot ? "rate-limited" : hasHolding ? "cooldown" : "empty",
      waitMs,
    };
  }

  setRate(id, options = {}) {
    const exit = this.exits.get(id);
    if (!exit) throw new Error(`unknown exit: ${id}`);
    const rps = positiveNumber(options.rps ?? exit.rps, "rps");
    const burst = positiveInteger(options.burst ?? exit.burst, "burst");
    const nowMs = this.nowMs();
    this.purge(nowMs);
    if (!this.exits.has(id)) throw new Error(`unknown exit: ${id}`);
    exit.rps = rps;
    exit.burst = burst;
    exit.tokens = burst;
    exit.lastRefillAt = nowMs;
    return publicExit(exit);
  }

  release(id, result, now = this.nowMs()) {
    const nowMs = toMs(now);
    const exit = this.exits.get(id);
    if (!exit) throw new Error(`unknown exit: ${id}`);
    const payload =
      typeof result === "number"
        ? { status: result }
        : typeof result === "string"
          ? { outcome: result }
          : result || {};
    const status = statusOf(payload);
    const outcome = normalizeOutcome(payload);
    exit.requests += 1;
    exit.lastStatus = Number.isFinite(status) ? status : null;
    this.counters.requests += 1;

    if (outcome === "ok") {
      exit.successes += 1;
      this.counters.successes += 1;
      return publicExit(exit);
    }

    if (outcome === "rate-limited" || outcome === "exhausted" || outcome === "throttled") {
      const classified = classifyThrottle(
        {
          retryAfterMs: payload.retryAfterMs,
          retryAfter: payload.retryAfter,
          outcome: outcome === "throttled" ? undefined : outcome,
          exhausted:
            outcome === "exhausted"
              ? true
              : outcome === "rate-limited"
                ? false
                : undefined,
        },
        {
          exhaustedCooldownMs: this.exhaustedCooldownMs,
          maxExhaustedCooldownMs: this.maxExhaustedCooldownMs,
          rateLimitCooldownMs: this.rateLimitCooldownMs,
          exhaustedThresholdMs: this.exhaustedThresholdMs,
        }
      );
      exit.rateLimits += 1;
      exit.retryAfterMs = classified.cooldownMs;
      if (exit.first429At === null) exit.first429At = nowMs;
      exit.status = classified.status;
      exit.cooldownUntil = nowMs + classified.cooldownMs;
      exit.tokens = 0;
      exit.lastRefillAt = exit.cooldownUntil;
      this.counters.rateLimits += 1;
      if (classified.status === "exhausted") this.counters.exhaustions += 1;
      else this.counters.rateLimit429 += 1;
      return publicExit(exit);
    }

    exit.failures += 1;
    this.counters.failures += 1;
    if (exit.failures >= this.maxFailures) {
      this.removeExit(id, "retired");
      this.counters.retired += 1;
      return { ...publicExit(exit), status: "retired" };
    }
    exit.status = "backoff";
    exit.cooldownUntil = nowMs + this.failureBackoffMs;
    exit.tokens = 0;
    exit.lastRefillAt = exit.cooldownUntil;
    return publicExit(exit);
  }

  recordStage(stage, count = 1) {
    if (!FUNNEL_STAGES.includes(stage)) {
      throw new Error(`unknown funnel stage: ${stage}`);
    }
    nonNegativeInteger(count, "count");
    this.funnel[stage] += count;
  }

  conversionRates() {
    const rows = [];
    for (let index = 0; index < FUNNEL_STAGES.length - 1; index++) {
      const from = FUNNEL_STAGES[index];
      const to = FUNNEL_STAGES[index + 1];
      const fromValue = this.funnel[from];
      const toValue = this.funnel[to];
      rows.push({
        from,
        to,
        fromValue,
        toValue,
        ratio: fromValue > 0 ? toValue / fromValue : null,
      });
    }
    return rows;
  }

  stats(now = this.nowMs()) {
    const nowMs = toMs(now);
    this.purge(nowMs);
    let hot = 0;
    let rateLimited = 0;
    let exhausted = 0;
    let backoff = 0;
    let readyNow = 0;
    for (const exit of this.exits.values()) {
      this.refill(exit, nowMs);
      if (exit.status === "hot") {
        hot += 1;
        if (exit.tokens >= 1) readyNow += 1;
      } else if (exit.status === "rate-limited") {
        rateLimited += 1;
      } else if (exit.status === "exhausted") {
        exhausted += 1;
      } else if (exit.status === "backoff") {
        backoff += 1;
      }
    }
    const held = rateLimited + exhausted + backoff;
    return {
      inBuffer: hot,
      hot,
      cooldown: held,
      held,
      rateLimited,
      exhausted,
      backoff,
      readyNow,
      total: this.exits.size,
      ...this.counters,
      funnel: { ...this.funnel },
    };
  }
}

export async function measureExitRate(probe, options = {}) {
  if (typeof probe !== "function") throw new TypeError("probe must be a function");
  const maxRequests = positiveInteger(options.maxRequests ?? 10, "maxRequests");
  const intervalMs = options.intervalMs === undefined ? 1000 : options.intervalMs;
  if (typeof intervalMs !== "number" || !Number.isFinite(intervalMs) || intervalMs < 0) {
    throw new RangeError("intervalMs must be non-negative");
  }
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  const startMs = toMs(now());
  let successes = 0;
  let burst = 0;
  let requests = 0;
  let first429 = false;
  let retryAfterMs = null;
  let lastStatus = null;
  let stoppedBy = "maxRequests";
  let errorStatus = null;

  for (let attempt = 0; attempt < maxRequests; attempt++) {
    let result;
    try {
      result = await probe(attempt);
    } catch {
      requests += 1;
      stoppedBy = "error";
      errorStatus = 0;
      lastStatus = 0;
      break;
    }
    requests += 1;
    const status = statusOf(result);
    const outcome = normalizeOutcome(result);
    lastStatus = Number.isFinite(status) ? status : null;
    if (outcome === "rate-limited" || outcome === "exhausted" || outcome === "throttled") {
      first429 = true;
      retryAfterMs = parseRetryAfterMs(result);
      stoppedBy = "429";
      break;
    }
    if (outcome === "ok") {
      successes += 1;
      burst += 1;
      if (attempt < maxRequests - 1) await sleep(intervalMs);
      continue;
    }
    errorStatus = Number.isFinite(status) ? status : 0;
    stoppedBy = "error";
    break;
  }

  const endMs = toMs(now());
  const elapsedMs = endMs - startMs;
  return {
    requests,
    successes,
    burst,
    first429,
    retryAfterMs,
    elapsedMs,
    requestRps: elapsedMs > 0 ? (requests - 1) / (elapsedMs / 1000) : null,
    configuredRps: intervalMs > 0 ? 1000 / intervalMs : null,
    stoppedBy,
    lastStatus,
    errorStatus,
  };
}

export async function runFlow(options = {}) {
  const {
    flow,
    source,
    probe,
    dispatch,
    serve,
    total = Infinity,
    concurrency = 1,
    intakeConcurrency = 1,
    idleTimeoutMs = 10000,
    targetRps = null,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    signal = null,
  } = options;
  const executor = dispatch ?? serve;
  if (!flow || typeof flow.acquire !== "function" || typeof flow.addExit !== "function") {
    throw new TypeError("flow with acquire/addExit is required");
  }
  if (typeof probe !== "function") throw new TypeError("probe must be a function");
  if (typeof executor !== "function") throw new TypeError("dispatch must be a function");
  positiveInteger(concurrency, "concurrency");
  positiveInteger(intakeConcurrency, "intakeConcurrency");
  if (total !== Infinity) positiveInteger(total, "total");
  if (typeof idleTimeoutMs !== "number" || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
    throw new RangeError("idleTimeoutMs must be non-negative");
  }
  if (targetRps !== null) positiveNumber(targetRps, "targetRps");
  const dispatchIntervalMs = targetRps === null ? 0 : 1000 / targetRps;
  let nextDispatchAt = null;
  if (!source) throw new TypeError("source must be iterable");
  const iterator =
    typeof source[Symbol.asyncIterator] === "function"
      ? source[Symbol.asyncIterator]()
      : source[Symbol.iterator]();
  if (!iterator || typeof iterator.next !== "function") {
    throw new TypeError("source must be iterable");
  }

  const intake = { received: 0, admitted: 0, rejected: 0, probeFailed: 0 };
  let stopIntake = false;
  let intakeError = null;
  let pullChain = Promise.resolve();
  function pullNext() {
    const next = pullChain.then(() => iterator.next());
    pullChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async function intakeWorker() {
    try {
      while (!stopIntake && !signal?.aborted) {
        const next = await pullNext();
        if (next.done || stopIntake || signal?.aborted) break;
        intake.received += 1;
        let entry;
        try {
          entry = await probe(next.value);
        } catch {
          intake.probeFailed += 1;
          intake.rejected += 1;
          continue;
        }
        if (!entry) {
          intake.rejected += 1;
          continue;
        }
        const result = flow.addExit(entry);
        if (result.added) intake.admitted += 1;
        else intake.rejected += 1;
      }
    } catch (err) {
      if (intakeError === null) {
        intakeError = err instanceof Error ? err : new Error(String(err));
      }
      stopIntake = true;
    }
  }

  let inflowDone = false;
  const inflow = Promise.all(
    Array.from({ length: intakeConcurrency }, () => intakeWorker())
  )
    .catch((err) => {
      if (intakeError === null) {
        intakeError = err instanceof Error ? err : new Error(String(err));
      }
      stopIntake = true;
    })
    .finally(() => {
      inflowDone = true;
    });

  let claimed = 0;
  let completed = 0;
  let starved = false;
  const outcomes = { ok: 0, rateLimited: 0, exhausted: 0, failed: 0 };
  const startedAt = flow.nowMs ? flow.nowMs() : Date.now();

  async function requestWorker() {
    while (!signal?.aborted) {
      if (intakeError) return;
      if (claimed >= total) return;
      const preMs = flow.nowMs ? flow.nowMs() : Date.now();
      if (targetRps !== null && nextDispatchAt !== null && preMs < nextDispatchAt) {
        await sleep(Math.max(1, Math.ceil(nextDispatchAt - preMs)));
        continue;
      }
      const nowMs = flow.nowMs ? flow.nowMs() : Date.now();
      const got = flow.acquire(nowMs);
      if (got.ok) {
        if (targetRps !== null) {
          const dispatchMs = flow.nowMs ? flow.nowMs() : Date.now();
          if (nextDispatchAt === null || dispatchMs >= nextDispatchAt) {
            nextDispatchAt = dispatchMs + dispatchIntervalMs;
          }
        }
        const index = claimed;
        claimed += 1;
        let result;
        try {
          result = await executor(got.exit, index);
        } catch (err) {
          result = { outcome: "error", status: 0, error: String(err?.message || err) };
        }
        const releaseAt = flow.nowMs ? flow.nowMs() : Date.now();
        const released = flow.release(got.exit.id, result, releaseAt);
        completed += 1;
        const outcome = normalizeOutcome(result);
        if (outcome === "ok") {
          outcomes.ok += 1;
        } else if (outcome === "exhausted" || released?.status === "exhausted") {
          outcomes.exhausted += 1;
        } else if (outcome === "rate-limited" || outcome === "throttled") {
          outcomes.rateLimited += 1;
        } else {
          outcomes.failed += 1;
        }
        continue;
      }
      if (got.waitMs === null) {
        if (inflowDone) {
          starved = true;
          return;
        }
        await sleep(10);
        continue;
      }
      if (inflowDone && got.waitMs > idleTimeoutMs) {
        starved = true;
        return;
      }
      const wait = Math.min(Math.max(1, got.waitMs), 50);
      await sleep(wait);
    }
  }

  const workers = Array.from({ length: concurrency }, () => requestWorker());
  await Promise.all(workers);
  stopIntake = true;
  await inflow;
  if (typeof iterator.return === "function" && (claimed >= total || intakeError)) {
    try {
      await iterator.return();
    } catch {}
  }
  if (intakeError) throw intakeError;
  if (claimed < total && !signal?.aborted) starved = true;

  const endedAt = flow.nowMs ? flow.nowMs() : Date.now();
  return {
    completed,
    started: claimed,
    starved,
    intake,
    outcomes,
    elapsedMs: endedAt - startedAt,
    stats: flow.stats(),
  };
}
