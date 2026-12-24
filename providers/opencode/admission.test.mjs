import test from "node:test";
import assert from "node:assert/strict";
import { ContinuousPipeline } from "../../egress-core/pipeline.mjs";
import { CleanExitAdmission } from "./admission.mjs";

function makeUris(prefix, start, count) {
  return Array.from(
    { length: count },
    (_, i) => `vless://${prefix}-${start + i}@example.test:443#n${start + i}`
  );
}

function ipForUri(uri) {
  const n = Number.parseInt(/-(\d+)@/.exec(uri)[1], 10);
  return `198.51.${Math.floor(n / 200) % 255}.${(n % 200) + 1}`;
}

test("CleanExitAdmission rejects burned 429 exits, admits only clean exits, and cascades upstream refills", async () => {
  let seq = 1;
  let activateSeq = 0;
  const burnedIps = new Set();

  const pipeline = new ContinuousPipeline({
    stages: {
      configs: { target: 12, lowWater: 6 },
      live: { target: 8, lowWater: 4, concurrency: 4 },
      hot: { target: 6, lowWater: 6, concurrency: 4 },
    },
    tickIntervalMs: 20,
    fetchConfigs: async ({ needed }) => {
      const uris = makeUris("adm", seq, Math.max(8, needed));
      seq += Math.max(8, needed);
      return { uris };
    },
    probeCandidate: async (uri, { id }) => ({
      live: true,
      id,
      exitIp: ipForUri(uri),
      endpoint: `10.200.2.2:${18000 + seq}`,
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

  const admission = new CleanExitAdmission({
    pipeline,
    target: 3,
    lowWater: 3,
    concurrency: 3,
    tickIntervalMs: 20,
    validateExit: async (exit) => {
      // Every odd last octet is burned (429), every even last octet is clean (200)
      const lastOctet = Number(exit.exitIp.split(".")[3]);
      if (lastOctet % 2 === 1) {
        burnedIps.add(exit.exitIp);
        return { outcome: "exhausted", status: 429, retryAfterMs: 3600_000 };
      }
      return { outcome: "ok", status: 200 };
    },
  });

  try {
    admission.start();
    const snap = await admission.waitUntil((s) => s.stages.clean.full, { timeoutMs: 4000 });
    assert.equal(snap.stages.clean.inBuffer, 3);
    assert.ok(snap.admissionCounters.validationsClean >= 3);
    assert.ok(snap.admissionCounters.validationsBurned >= 1);
    assert.ok(snap.pipelineCounters.disqualified >= 1);

    // Acquire one verified clean exit and verify it is NOT in burnedIps
    const got = admission.acquire();
    assert.equal(got.ok, true);
    assert.equal(burnedIps.has(got.exit.exitIp), false);

    // Now report that serving exit as exhausted -> must eject and auto-refill back to 3!
    const exhaustedIp = got.exit.exitIp;
    const beforeClean = snap.admissionCounters.validationsClean;
    admission.report(got.exit.id, { outcome: "exhausted", status: 429, retryAfterMs: 3600_000 });

    // Concurrent in-flight request reporting on an already-ejected exit must be a safe no-op
    const staleReport = admission.report(got.exit.id, { outcome: "ok", status: 200 });
    assert.equal(staleReport.stale, true);

    const refilled = await admission.waitUntil(
      (s) => s.stages.clean.full && s.admissionCounters.validationsClean > beforeClean,
      { timeoutMs: 4000 }
    );
    assert.equal(refilled.stages.clean.inBuffer, 3);
    assert.equal(refilled.admissionCounters.servingExhausted, 1);
    assert.equal(
      admission.servingPool.list().some((e) => e.exitIp === exhaustedIp),
      false
    );
  } finally {
    await admission.stop({ stopPipeline: true });
  }
});

test("CleanExitAdmission persists clean pool + burned IPs and restores valid clean exits warm", async () => {
  let nowMs = 1_700_000_000_000;
  const makeStubPipeline = () => ({
    running: false,
    disqualifiedIps: new Map(),
    start() {
      this.running = true;
    },
    async stop() {
      this.running = false;
    },
    acquire() {
      return { ok: false, exit: null, waitMs: null };
    },
    disqualify(id, _reason, cooldownMs) {
      if (cooldownMs > 0 && id === "burned-ip-id") {
        this.disqualifiedIps.set("203.0.113.99", nowMs + cooldownMs);
      }
    },
    status() {
      return { stages: {}, counters: {} };
    },
  });

  const p1 = makeStubPipeline();
  const a1 = new CleanExitAdmission({
    pipeline: p1,
    target: 5,
    lowWater: 3,
    concurrency: 1,
    now: () => nowMs,
    validateExit: async () => ({ outcome: "ok", status: 200 }),
  });

  a1.servingPool.addExit(
    { id: "c1", exitIp: "198.51.100.10", proxyUrl: "http://127.0.0.1:19001" },
    { now: nowMs }
  );
  a1.servingPool.addExit(
    { id: "c2", exitIp: "198.51.100.20", proxyUrl: "http://127.0.0.1:19002" },
    { now: nowMs }
  );
  a1.burnedIps.set("203.0.113.55", nowMs + 60_000);
  p1.disqualifiedIps.set("203.0.113.77", nowMs + 60_000);

  const exported = a1.exportState(nowMs);
  assert.equal(exported.version, 1);
  assert.equal(exported.kind, "clean-pool");
  assert.equal(exported.cleanEntries.length, 2);
  assert.ok(exported.burnedIps["203.0.113.55"]);
  assert.ok(exported.burnedIps["203.0.113.77"]);

  // Restore into a fresh instance: c1 matches IP (restored), c2 changed IP (rejected & deactivated)
  const p2 = makeStubPipeline();
  const a2 = new CleanExitAdmission({
    pipeline: p2,
    target: 5,
    lowWater: 3,
    concurrency: 1,
    now: () => nowMs,
    validateExit: async () => ({ outcome: "ok", status: 200 }),
  });
  const importedBurned = a2.importBurnedIps(exported.burnedIps, nowMs);
  assert.equal(importedBurned, 2);
  assert.equal(p2.disqualifiedIps.has("203.0.113.55"), true);
  assert.equal(p2.disqualifiedIps.has("203.0.113.77"), true);

  const deactivated = [];
  const res = await a2.restoreCleanExits(
    [
      ...exported.cleanEntries,
      { id: "c3", exitIp: "203.0.113.55", expiresAt: nowMs + 60_000 },
    ],
    {
      activateFn: async (entry) => ({
        id: entry.id,
        exitIp: entry.id === "c2" ? "198.51.100.250" : entry.exitIp,
        endpoint: "127.0.0.1:19100",
        proxyUrl: "http://127.0.0.1:19100",
      }),
      deactivateFn: async (exit, reason) => {
        deactivated.push({ id: exit.id, reason });
      },
      now: nowMs,
    }
  );
  assert.equal(res.restored, 1);
  assert.equal(res.skipped, 1);
  assert.equal(res.failed, 1);
  assert.equal(a2.servingPool.stats(nowMs).inBuffer, 1);
  assert.equal(deactivated.some((d) => d.id === "c2" && d.reason === "ip-changed"), true);

  a2.start();
  await a2.stop({ stopPipeline: true, deactivateAll: true });
  assert.equal(deactivated.some((d) => d.id === "c1" && d.reason === "stopped"), true);
});
