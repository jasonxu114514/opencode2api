import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_EXHAUSTED_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  ExitFlow,
  FUNNEL_STAGES,
  classifyThrottle,
  measureExitRate,
  runFlow,
} from "./scheduler.mjs";

function makeFlow(overrides = {}) {
  let t = 0;
  const flow = new ExitFlow({
    now: () => t,
    bufferSize: 4,
    maxAgeMs: 10000,
    defaultRps: 1,
    defaultBurst: 1,
    defaultCooldownMs: 5000,
    failureBackoffMs: 1000,
    maxFailures: 2,
    ...overrides,
  });
  return {
    flow,
    setNow: (value) => {
      t = value;
    },
    advance: (ms) => {
      t += ms;
    },
    now: () => t,
  };
}

function exit(id, ip, extra = {}) {
  const port = 20000 + Number.parseInt(ip.split(".").pop(), 10) * 10;
  return {
    id,
    exitIp: ip,
    endpoint: `10.200.1.2:${port}`,
    proxyUrl: `http://10.200.1.2:${port}`,
    ...extra,
  };
}

test("classifyThrottle uses generic exhausted flag and retryAfterMs thresholds", () => {
  assert.equal(DEFAULT_RATE_LIMIT_COOLDOWN_MS, 60000);
  assert.equal(DEFAULT_EXHAUSTED_COOLDOWN_MS, 3600000);

  assert.deepEqual(
    classifyThrottle({ exhausted: true, retryAfterMs: 4500_000 }, { maxExhaustedCooldownMs: 3600_000 }),
    { status: "exhausted", cooldownMs: 3600_000 }
  );
  assert.deepEqual(
    classifyThrottle({ exhausted: true, retryAfterMs: null }, { exhaustedCooldownMs: 1800_000, maxExhaustedCooldownMs: 3600_000 }),
    { status: "exhausted", cooldownMs: 1800_000 }
  );
  assert.deepEqual(
    classifyThrottle({ exhausted: false, retryAfterMs: 2500 }),
    { status: "rate-limited", cooldownMs: 2500 }
  );
  assert.deepEqual(
    classifyThrottle({ retryAfterMs: 600_000 }),
    { status: "exhausted", cooldownMs: 600_000 }
  );
  assert.deepEqual(
    classifyThrottle({ retryAfterMs: 15_000 }),
    { status: "rate-limited", cooldownMs: 15_000 }
  );
});

test("ExitFlow keeps a bounded fresh buffer, dedupes by exit IP, and expires stale exits", () => {
  const { flow, setNow } = makeFlow({ bufferSize: 2, maxAgeMs: 1000 });

  const first = flow.addExit(exit("a", "198.51.100.1"));
  assert.equal(first.added, true);
  assert.equal(first.duplicate, false);

  setNow(50);
  const duplicate = flow.addExit(exit("a-copy", "198.51.100.1"));
  assert.equal(duplicate.added, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(flow.stats().inBuffer, 1);

  setNow(100);
  assert.equal(flow.addExit(exit("b", "198.51.100.2")).added, true);

  setNow(200);
  const overflow = flow.addExit(exit("c", "198.51.100.3"));
  assert.equal(overflow.added, true);
  assert.equal(overflow.evicted, "a");

  let stats = flow.stats();
  assert.equal(stats.inBuffer, 2);
  assert.equal(stats.evicted, 1);
  assert.equal(stats.duplicates, 1);
  assert.deepEqual(
    flow.list().map((entry) => entry.id).sort(),
    ["b", "c"]
  );

  setNow(2200);
  const acquired = flow.acquire();
  assert.equal(acquired.ok, false);
  assert.equal(acquired.reason, "empty");
  stats = flow.stats();
  assert.equal(stats.inBuffer, 0);
  assert.equal(stats.expired, 2);
});

test("ExitFlow serves hot exits until 429, then cools them down", () => {
  const { flow, advance, now } = makeFlow({ defaultCooldownMs: 5000 });

  flow.addExit(exit("a", "198.51.100.1", { maxAgeMs: 9000 }));
  flow.addExit(exit("b", "198.51.100.2", { maxAgeMs: 9000 }));

  // Both exits are hot and acquirable — no token limit, "a" sorts first alphabetically.
  assert.equal(flow.acquire().exit.id, "a");
  assert.equal(flow.acquire().exit.id, "a");
  assert.equal(flow.acquire().exit.id, "a");
  assert.equal(flow.acquire().exit.id, "a");

  // Release "a" with a 429 -> IP burned, exit enters cooldown.
  flow.release("a", { status: 429, retryAfterMs: 2000 });
  let stats = flow.stats();
  assert.equal(stats.rateLimits, 1);
  assert.equal(flow.get("a").cooldownUntil, now() + 2000);

  // "a" is in cooldown, "b" is still acquirable.
  const blocked = flow.acquireById("a");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "cooldown");
  assert.equal(blocked.waitMs, 2000);

  const available = flow.acquireById("b");
  assert.equal(available.ok, true);
  assert.equal(available.exit.id, "b");

  // Advance past cooldown -> "a" is acquirable again.
  advance(2100);
  const recovered = flow.acquireById("a");
  assert.equal(recovered.ok, true);
  assert.equal(recovered.exit.id, "a");
  assert.equal(flow.get("a").status, "hot");
});

test("ExitFlow records success, honors retry-after on throttle, and recovers after cooldown", () => {
  const { flow, advance, now } = makeFlow({
    defaultCooldownMs: 5000,
  });
  flow.addExit(exit("a", "198.51.100.1"));

  const first = flow.acquire();
  assert.equal(first.ok, true);
  flow.release("a", { outcome: "ok" });
  assert.equal(flow.stats().successes, 1);

  advance(100);
  const second = flow.acquire();
  assert.equal(second.ok, true);
  advance(50);
  flow.release("a", { outcome: "rate-limited", retryAfterMs: 2000 });
  let stats = flow.stats();
  assert.equal(stats.rateLimits, 1);
  assert.equal(stats.cooldown, 1);
  assert.equal(flow.get("a").cooldownUntil, now() + 2000);

  const blocked = flow.acquire();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.waitMs, 2000);

  advance(2100);
  const recovered = flow.acquire();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.exit.id, "a");
  assert.equal(flow.get("a").status, "hot");

  flow.release("a", { status: 429, retryAfterMs: 3000 });
  stats = flow.stats();
  assert.equal(stats.rateLimits, 2);
  assert.equal(flow.get("a").cooldownUntil, now() + 3000);
});

test("ExitFlow retires failing exits after maxFailures and honors short backoff", () => {
  const { flow, advance } = makeFlow({
    failureBackoffMs: 100,
    maxFailures: 2,
  });
  flow.addExit(exit("a", "198.51.100.1"));

  assert.equal(flow.acquire().ok, true);
  flow.release("a", { outcome: "error", status: 502 });
  let stats = flow.stats();
  assert.equal(stats.failures, 1);
  assert.equal(stats.cooldown, 1);

  const backoff = flow.acquire();
  assert.equal(backoff.ok, false);
  assert.equal(backoff.waitMs, 100);

  advance(100);
  assert.equal(flow.acquire().ok, true);
  flow.release("a", { outcome: "error", status: 502 });
  stats = flow.stats();
  assert.equal(stats.failures, 2);
  assert.equal(stats.retired, 1);
  assert.equal(stats.inBuffer, 0);
  assert.equal(flow.acquire().reason, "empty");
});

test("ExitFlow setRate is a no-op in 429-driven rule (returns exit unchanged)", () => {
  const { flow } = makeFlow();
  flow.addExit(exit("a", "198.51.100.1"));

  // setRate no longer adjusts rps/burst — those don't exist in the 429-driven rule.
  const result = flow.setRate("a", { rps: 4, burst: 3 });
  assert.equal(result.id, "a");
  assert.equal(result.exitIp, "198.51.100.1");

  // Exits are acquirable regardless of any prior setRate calls.
  assert.equal(flow.acquire().ok, true);
  assert.equal(flow.acquire().ok, true);
  assert.equal(flow.acquire().ok, true);

  assert.throws(() => flow.setRate("missing", { rps: 2 }), /unknown exit/);
});

test("ExitFlow tracks generic funnel conversions between adjacent stages", () => {
  const { flow } = makeFlow();
  const values = {
    sourcesFound: 100,
    candidatesParsed: 1000,
    candidatesReachable: 50,
    uniqueExitIps: 20,
    exitsLive: 10,
    exitsReady: 5,
    exitsSustainable: 2,
  };
  for (const stage of FUNNEL_STAGES) {
    flow.recordStage(stage, values[stage]);
  }
  assert.throws(() => flow.recordStage("unknown", 1), /unknown funnel stage/);
  assert.throws(() => flow.recordStage("exitsLive", -1), /non-negative/);

  const rows = flow.conversionRates();
  assert.equal(rows.length, FUNNEL_STAGES.length - 1);
  assert.deepEqual(
    rows.map((row) => [row.from, row.to]),
    FUNNEL_STAGES.slice(0, -1).map((from, index) => [from, FUNNEL_STAGES[index + 1]])
  );
  const byTo = Object.fromEntries(rows.map((row) => [row.to, row.ratio]));
  assert.equal(byTo.candidatesParsed, 1000 / 100);
  assert.equal(byTo.candidatesReachable, 50 / 1000);
  assert.equal(byTo.uniqueExitIps, 20 / 50);
  assert.equal(byTo.exitsLive, 10 / 20);
  assert.equal(byTo.exitsReady, 5 / 10);
  assert.equal(byTo.exitsSustainable, 2 / 5);
  assert.equal(flow.stats().funnel.sourcesFound, 100);
});

test("measureExitRate stops on first throttle and reports burst, retry-after, and request RPS", async () => {
  let t = 0;
  const calls = [];
  const sleeps = [];
  let attempts = 0;
  const result = await measureExitRate(
    async (attempt) => {
      calls.push({ attempt, at: t });
      attempts++;
      if (attempt < 2) return { outcome: "ok", status: 200 };
      return { outcome: "rate-limited", status: 429, retryAfterMs: 1234 };
    },
    {
      maxRequests: 5,
      intervalMs: 1000,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    }
  );

  assert.equal(attempts, 3);
  assert.deepEqual(calls.map((call) => call.at), [0, 1000, 2000]);
  assert.deepEqual(sleeps, [1000, 1000]);
  assert.equal(result.requests, 3);
  assert.equal(result.successes, 2);
  assert.equal(result.burst, 2);
  assert.equal(result.first429, true);
  assert.equal(result.retryAfterMs, 1234);
  assert.equal(result.elapsedMs, 2000);
  assert.equal(result.requestRps, 1);
  assert.equal(result.stoppedBy, "429");
});

test("measureExitRate stops at maxRequests when no limit is hit", async () => {
  let t = 0;
  const result = await measureExitRate(
    async () => ({ outcome: "ok", status: 200 }),
    {
      maxRequests: 2,
      intervalMs: 500,
      now: () => t,
      sleep: async (ms) => {
        t += ms;
      },
    }
  );
  assert.equal(result.requests, 2);
  assert.equal(result.successes, 2);
  assert.equal(result.burst, 2);
  assert.equal(result.first429, false);
  assert.equal(result.retryAfterMs, null);
  assert.equal(result.elapsedMs, 500);
  assert.equal(result.stoppedBy, "maxRequests");
});

test("runFlow continuously feeds exits and replaces a throttled exit immediately", async () => {
  let t = 0;
  const flow = new ExitFlow({
    now: () => t,
    bufferSize: 4,
    maxAgeMs: 1000,
    defaultCooldownMs: 500,
    failureBackoffMs: 50,
    maxFailures: 2,
  });
  const sleep = async (ms) => {
    t += ms;
  };
  const dispatched = [];
  const result = await runFlow({
    flow,
    source: ["c1", "c2", "c3"],
    probe: async (candidate) => {
      if (candidate === "c1") return exit("e1", "198.51.100.11");
      if (candidate === "c3") return exit("e2", "198.51.100.12");
      return null;
    },
    dispatch: async (current) => {
      dispatched.push(current.id);
      if (current.id === "e1") return { outcome: "rate-limited", retryAfterMs: 500 };
      return { outcome: "ok" };
    },
    total: 2,
    concurrency: 1,
    idleTimeoutMs: 100,
    sleep,
  });

  assert.equal(result.completed, 2);
  assert.equal(result.starved, false);
  assert.deepEqual(dispatched, ["e1", "e2"]);
  assert.equal(result.intake.received, 3);
  assert.equal(result.intake.admitted, 2);
  assert.equal(result.intake.rejected, 1);
  assert.deepEqual(result.outcomes, { ok: 1, rateLimited: 1, exhausted: 0, failed: 0 });
  const stats = flow.stats();
  assert.equal(stats.successes, 1);
  assert.equal(stats.rateLimits, 1);
});

test("runFlow reports starvation instead of hanging when intake and buffer are empty", async () => {
  let t = 0;
  const flow = new ExitFlow({
    now: () => t,
    bufferSize: 2,
    maxAgeMs: 1000,
    defaultCooldownMs: 500,
  });
  const result = await runFlow({
    flow,
    source: [],
    probe: async () => null,
    dispatch: async () => ({ outcome: "ok" }),
    total: 1,
    concurrency: 1,
    idleTimeoutMs: 50,
    sleep: async (ms) => {
      t += ms;
    },
  });
  assert.equal(result.completed, 0);
  assert.equal(result.starved, true);
  assert.equal(result.intake.received, 0);
});

test("runFlow paces global dispatch to target RPS while exits are used immediately", async () => {
  let t = 0;
  const flow = new ExitFlow({
    now: () => t,
    bufferSize: 4,
    maxAgeMs: 10000,
    defaultRps: 100,
    defaultBurst: 1,
  });
  flow.addExit(exit("e1", "198.51.100.21"));
  flow.addExit(exit("e2", "198.51.100.22"));
  const times = [];
  const result = await runFlow({
    flow,
    source: [],
    probe: async () => null,
    dispatch: async () => {
      times.push(t);
      return { outcome: "ok" };
    },
    total: 2,
    concurrency: 2,
    targetRps: 10,
    idleTimeoutMs: 1000,
    sleep: async (ms) => {
      t += ms;
    },
  });
  assert.equal(result.completed, 2);
  assert.deepEqual(times.sort((a, b) => a - b), [0, 100]);
});

test("ExitFlow reports eviction, expiry, and retirement to its cleanup hook", () => {
  const removed = [];
  const { flow, setNow, advance } = makeFlow({
    bufferSize: 1,
    maxAgeMs: 1000,
    failureBackoffMs: 1000,
    maxFailures: 2,
    onRemove: (entry, reason) => removed.push([entry.id, reason]),
  });

  flow.addExit(exit("a", "198.51.100.41"));
  flow.addExit(exit("b", "198.51.100.42"));
  setNow(1500);
  assert.equal(flow.acquire().reason, "empty");

  flow.addExit(exit("c", "198.51.100.43", { maxAgeMs: 5000 }));
  assert.equal(flow.acquire().ok, true);
  flow.release("c", { outcome: "error" });
  advance(1000);
  assert.equal(flow.acquire().ok, true);
  flow.release("c", { outcome: "error" });

  assert.deepEqual(removed, [
    ["a", "evicted"],
    ["b", "expired"],
    ["c", "retired"],
  ]);
});

test("runFlow fails fast when the source iterator rejects", async () => {
  const controller = new AbortController();
  const flow = new ExitFlow({
    now: () => 0,
    maxAgeMs: 1000,
  });
  const rejectingSource = {
    [Symbol.iterator]() {
      return {
        next() {
          throw new Error("source failed");
        },
      };
    },
  };
  await assert.rejects(
    () =>
      runFlow({
        flow,
        source: rejectingSource,
        probe: async () => null,
        dispatch: async () => ({ outcome: "ok" }),
        total: 1,
        concurrency: 1,
        idleTimeoutMs: 50,
        signal: controller.signal,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
      }),
    /source failed/
  );
});

test("ExitFlow defaults to a 50-entry working buffer and 30-minute live TTL", () => {
  const flow = new ExitFlow({ now: () => 0 });
  assert.equal(flow.bufferSize, 50);
  assert.equal(flow.maxAgeMs, 30 * 60 * 1000);
});

test("ExitFlow separates exhausted and rate-limited pools outside the working buffer cap", () => {
  const { flow, advance } = makeFlow({
    bufferSize: 2,
    maxAgeMs: 2 * 3600 * 1000,
    defaultCooldownMs: 3600 * 1000,
    rateLimitCooldownMs: 60 * 1000,
    exhaustedThresholdMs: 300000,
  });
  flow.addExit(exit("a", "198.51.100.61"));
  flow.addExit(exit("b", "198.51.100.62"));

  const first = flow.acquire();
  assert.equal(first.exit.id, "a");
  flow.release("a", { outcome: "exhausted", retryAfterMs: 5000 });
  let stats = flow.stats();
  assert.equal(flow.get("a").status, "exhausted");
  assert.equal(stats.inBuffer, 1);
  assert.equal(stats.exhausted, 1);
  assert.equal(stats.rateLimited, 0);

  flow.addExit(exit("c", "198.51.100.63"));
  stats = flow.stats();
  assert.equal(stats.inBuffer, 2);
  assert.equal(stats.evicted, 0);
  assert.equal(stats.total, 3);

  const second = flow.acquire();
  assert.equal(second.exit.id, "b");
  flow.release("b", { outcome: "rate-limited", retryAfterMs: 2000 });
  stats = flow.stats();
  assert.equal(flow.get("b").status, "rate-limited");
  assert.equal(stats.inBuffer, 1);
  assert.equal(stats.rateLimited, 1);
  assert.equal(stats.exhausted, 1);

  flow.addExit(exit("d", "198.51.100.64", { maxAgeMs: 100 }));
  flow.addExit(exit("e", "198.51.100.65", { maxAgeMs: 100 }));
  stats = flow.stats();
  assert.equal(stats.evicted, 1);
  assert.equal(flow.get("a").status, "exhausted");
  assert.equal(flow.get("b").status, "rate-limited");
  assert.equal(stats.inBuffer, 2);

  advance(2000);
  const recovered = flow.acquire();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.exit.id, "b");
  assert.equal(flow.get("b").status, "hot");
});

test("exhausted outcome holds exit up to maxExhaustedCooldownMs and returns it to working buffer", () => {
  const { flow, advance, now } = makeFlow({
    bufferSize: 1,
    maxAgeMs: 2 * 3600 * 1000,
    defaultCooldownMs: 3600 * 1000,
    maxExhaustedCooldownMs: 3600 * 1000,
  });
  flow.addExit(exit("a", "198.51.100.71"));
  assert.equal(flow.acquire().ok, true);
  flow.release("a", { outcome: "exhausted", retryAfterMs: 4500 * 1000 });
  let stats = flow.stats();
  assert.equal(flow.get("a").status, "exhausted");
  assert.equal(stats.exhausted, 1);
  assert.equal(stats.exhaustions, 1);
  assert.equal(stats.inBuffer, 0);
  assert.equal(flow.get("a").cooldownUntil, now() + 3600 * 1000);

  const blocked = flow.acquire();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.waitMs, 3600 * 1000);

  advance(3600 * 1000);
  const recovered = flow.acquire();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.exit.id, "a");
  assert.equal(flow.get("a").status, "hot");

  flow.release("a", { status: 429, retryAfterMs: 600 * 1000 });
  stats = flow.stats();
  assert.equal(flow.get("a").status, "exhausted");
  assert.equal(stats.exhaustions, 2);
});
