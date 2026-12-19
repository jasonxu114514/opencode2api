import test from "node:test";
import assert from "node:assert/strict";
import { ContinuousPipeline, createBatchSource } from "./pipeline.mjs";

function makeUris(prefix, start, count) {
  return Array.from(
    { length: count },
    (_, i) => `vless://${prefix}-${start + i}@example.test:443#n${start + i}`
  );
}

function ipForUri(uri) {
  const match = /-(\d+)@/.exec(uri);
  const n = match ? Number.parseInt(match[1], 10) : 1;
  return `198.51.${Math.floor(n / 200) % 255}.${(n % 200) + 1}`;
}

test("ContinuousPipeline fills all stages to target and pauses via backpressure when full", async () => {
  let fetchCalls = 0;
  let probeCalls = 0;
  let activateCalls = 0;
  const deactivated = [];

  let nextSeq = 1;
  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 6, lowWater: 3 },
      live: { target: 4, lowWater: 2, concurrency: 2 },
      hot: { target: 2, lowWater: 2, concurrency: 2 },
    },
    tickIntervalMs: 25,
    fetchConfigs: async ({ needed }) => {
      fetchCalls += 1;
      const uris = makeUris("batch", nextSeq, needed);
      nextSeq += needed;
      return { uris };
    },
    probeCandidate: async (uri, { id }) => {
      probeCalls += 1;
      const ip = ipForUri(uri);
      return {
        live: true,
        id,
        exitIp: ip,
        endpoint: `10.200.1.2:${18000 + (probeCalls % 500)}`,
      };
    },
    activateExit: async (liveEntry) => {
      activateCalls += 1;
      return {
        id: `hot-${activateCalls}`,
        exitIp: liveEntry.exitIp,
        endpoint: liveEntry.endpoint,
        proxyUrl: `http://${liveEntry.endpoint}`,
      };
    },
    deactivateExit: async (exit, reason) => {
      deactivated.push([exit.id, reason]);
    },
  });

  try {
    pipeline.start();
    const snap = await pipeline.waitUntil(
      (s) => s.stages.hot.full && s.stages.live.full && s.stages.configs.full,
      { timeoutMs: 3000 }
    );
    assert.equal(snap.stages.hot.inBuffer, 2);
    assert.ok(snap.stages.live.standby >= 4);
    assert.ok(snap.stages.configs.available >= 6);
    assert.equal(snap.stages.hot.filling, false);
    assert.equal(snap.stages.live.filling, false);
    assert.equal(snap.stages.configs.filling, false);

    // Backpressure check: once every stage is full, idle ticks must not keep fetching/probing.
    const fetchesAtFull = fetchCalls;
    const probesAtFull = probeCalls;
    const activationsAtFull = activateCalls;
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(fetchCalls, fetchesAtFull);
    assert.equal(probeCalls, probesAtFull);
    assert.equal(activateCalls, activationsAtFull);
  } finally {
    await pipeline.stop();
  }
  assert.equal(deactivated.length, 2);
});

test("ContinuousPipeline disqualifies bad exits and cascades refills across hot -> live -> configs -> source", async () => {
  let nextSeq = 1;
  let fetchCalls = 0;
  let probeCalls = 0;
  let activateSeq = 0;
  const deactivated = [];

  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 4, lowWater: 4 },
      live: { target: 3, lowWater: 3, concurrency: 2 },
      hot: { target: 2, lowWater: 2, concurrency: 2 },
    },
    tickIntervalMs: 20,
    fetchConfigs: async ({ needed }) => {
      fetchCalls += 1;
      const count = Math.max(2, needed);
      const uris = makeUris("cascade", nextSeq, count);
      nextSeq += count;
      return { uris };
    },
    probeCandidate: async (uri, { id }) => {
      probeCalls += 1;
      const ip = ipForUri(uri);
      return {
        live: true,
        id,
        exitIp: ip,
        endpoint: `10.200.2.2:${19000 + probeCalls}`,
      };
    },
    activateExit: async (liveEntry) => {
      activateSeq += 1;
      return {
        id: `hot-${activateSeq}`,
        exitIp: liveEntry.exitIp,
        endpoint: liveEntry.endpoint,
        proxyUrl: `http://${liveEntry.endpoint}`,
      };
    },
    deactivateExit: async (exit, reason) => {
      deactivated.push([exit.id, reason]);
    },
  });

  try {
    pipeline.start();
    await pipeline.waitUntil(
      (s) => s.stages.hot.full && s.stages.live.full && s.stages.configs.full,
      { timeoutMs: 3000 }
    );

    const beforeFetch = fetchCalls;
    const beforeProbe = probeCalls;
    const beforeActivate = activateSeq;
    const got = pipeline.acquire();
    assert.equal(got.ok, true);
    const badId = got.exit.id;
    const badIp = got.exit.exitIp;

    // Disqualify one hot exit -> must remove it, deactivate it, and refill all 3 stages back to full!
    const disq = pipeline.disqualify(badId, "upstream-error");
    assert.equal(disq.removed, true);

    const refilled = await pipeline.waitUntil(
      (s) =>
        s.stages.hot.full &&
        s.stages.live.full &&
        s.stages.configs.full &&
        s.counters.activationsOk > beforeActivate,
      { timeoutMs: 3000 }
    );

    assert.equal(refilled.stages.hot.inBuffer, 2);
    assert.ok(deactivated.some(([id, reason]) => id === badId && reason === "disqualified"));
    assert.ok(probeCalls > beforeProbe, "live stage should have probed replacement config");
    assert.ok(fetchCalls > beforeFetch, "config stage should have fetched replacement configs");
    // Disqualified IP must not immediately re-enter the hot buffer.
    assert.equal(
      pipeline.flow.list().some((exit) => exit.exitIp === badIp),
      false
    );
  } finally {
    await pipeline.stop();
  }
});

test("ContinuousPipeline replaces exhausted and retired hot exits automatically from standby pool", async () => {
  let nextSeq = 1;
  let activateSeq = 0;
  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 6, lowWater: 2 },
      live: { target: 4, lowWater: 2, concurrency: 2 },
      hot: { target: 2, lowWater: 2, concurrency: 2 },
    },
    flowOptions: {
      maxFailures: 1,
      exhaustedCooldownMs: 3600_000,
    },
    tickIntervalMs: 20,
    fetchConfigs: async ({ needed }) => {
      const uris = makeUris("rep", nextSeq, Math.max(4, needed));
      nextSeq += Math.max(4, needed);
      return { uris };
    },
    probeCandidate: async (uri, { id }) => ({
      live: true,
      id,
      exitIp: ipForUri(uri),
      endpoint: `10.200.3.2:${20000 + nextSeq}`,
    }),
    activateExit: async (liveEntry) => {
      activateSeq += 1;
      return {
        id: `hot-${activateSeq}`,
        exitIp: liveEntry.exitIp,
        endpoint: liveEntry.endpoint,
        proxyUrl: `http://${liveEntry.endpoint}`,
      };
    },
  });

  try {
    pipeline.start();
    await pipeline.waitUntil((s) => s.stages.hot.full && s.stages.live.full, {
      timeoutMs: 3000,
    });

    // 1. Report an exit as exhausted -> enters holding pool, hot buffer immediately refills to 2!
    const first = pipeline.acquire();
    assert.equal(first.ok, true);
    pipeline.report(first.exit.id, { outcome: "exhausted", retryAfterMs: 3600_000 });
    const afterExhaust = await pipeline.waitUntil(
      (s) => s.stages.hot.inBuffer === 2 && s.stages.hot.exhausted === 1,
      { timeoutMs: 3000 }
    );
    assert.equal(afterExhaust.stages.hot.inBuffer, 2);
    assert.equal(afterExhaust.stages.hot.exhausted, 1);

    // 2. Report another exit as error (maxFailures=1 -> retired) -> hot buffer refills to 2 again!
    const second = pipeline.acquire();
    assert.equal(second.ok, true);
    pipeline.report(second.exit.id, { outcome: "error", status: 502 });
    const afterRetire = await pipeline.waitUntil(
      (s) => s.stages.hot.inBuffer === 2 && s.flowStats.retired === 1,
      { timeoutMs: 3000 }
    );
    assert.equal(afterRetire.stages.hot.inBuffer, 2);
    assert.equal(afterRetire.flowStats.retired, 1);
  } finally {
    await pipeline.stop();
  }
});

test("ContinuousPipeline recovers from activation failures and skips dead candidates", async () => {
  const source = createBatchSource([
    makeUris("mix", 1, 6),
    makeUris("mix", 7, 6),
  ]);
  let failOnce = true;
  let activateSeq = 0;

  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 4, lowWater: 2 },
      live: { target: 3, lowWater: 1, concurrency: 2 },
      hot: { target: 2, lowWater: 2, concurrency: 2 },
    },
    tickIntervalMs: 20,
    fetchConfigs: source,
    probeCandidate: async (uri, { id }) => {
      // Half of candidates fail reachability probe
      const num = Number.parseInt(/-(\d+)@/.exec(uri)[1], 10);
      if (num % 2 === 1) return { live: false };
      return {
        live: true,
        id,
        exitIp: ipForUri(uri),
        endpoint: `10.200.4.2:${21000 + num}`,
      };
    },
    activateExit: async (liveEntry) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("facade failed to bind");
      }
      activateSeq += 1;
      return {
        id: `hot-${activateSeq}`,
        exitIp: liveEntry.exitIp,
        endpoint: liveEntry.endpoint,
        proxyUrl: `http://${liveEntry.endpoint}`,
      };
    },
  });

  try {
    pipeline.start();
    const snap = await pipeline.waitUntil((s) => s.stages.hot.inBuffer === 2, {
      timeoutMs: 3000,
    });
    assert.equal(snap.stages.hot.inBuffer, 2);
    assert.ok(snap.counters.probesRejected >= 1);
    assert.equal(snap.counters.activationsFailed, 1);
    assert.equal(snap.counters.activationsOk, 2);
  } finally {
    await pipeline.stop();
  }
});

test("ContinuousPipeline does not starve libuv timers when upstream fetch has real I/O latency", async () => {
  let seq = 1;
  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 6, lowWater: 3 },
      live: { target: 4, lowWater: 2, concurrency: 8 },
      hot: { target: 2, lowWater: 2, concurrency: 4 },
    },
    tickIntervalMs: 30,
    fetchConfigs: async ({ needed }) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      const uris = makeUris("io", seq, needed);
      seq += needed;
      return { uris };
    },
    probeCandidate: async (uri, { id }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return {
        live: true,
        id,
        exitIp: ipForUri(uri),
        endpoint: `10.200.4.2:${21000 + seq}`,
      };
    },
    activateExit: async (liveEntry) => ({
      id: `hot-${liveEntry.id}`,
      exitIp: liveEntry.exitIp,
      endpoint: liveEntry.endpoint,
      proxyUrl: `http://${liveEntry.endpoint}`,
    }),
  });
  try {
    pipeline.start();
    const snap = await pipeline.waitUntil(
      (s) => s.stages.hot.full && s.stages.live.full && s.stages.configs.full,
      { timeoutMs: 2000 }
    );
    assert.equal(snap.stages.hot.inBuffer, 2);
    assert.ok(snap.stages.live.standby >= 4);
  } finally {
    await pipeline.stop();
  }
});
