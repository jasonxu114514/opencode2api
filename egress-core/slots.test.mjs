import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SlotManager } from "./slots.mjs";
import { ExitFlow } from "./scheduler.mjs";

const URI_1 = "vless://id1@example.test:443#one";
const URI_2 = "ss://method:pass@example.test:8388#two";
const URI_3 = "hysteria2://pass@example.test:443#three";
const URI_4 = "trojan://pass@example.test:443#four";
const URI_5 = "vmess://eyJhZGQiOiJleGFtcGxlLnRlc3QifQ==";

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-slots-"));
}

function encodeBase64(text) {
  return Buffer.from(text).toString("base64");
}

function makeSystem(overrides = {}) {
  const calls = {
    setup: [],
    startMihomo: [],
    stopMihomo: [],
    cleanup: [],
    waitReady: [],
    probeExit: [],
    exec: [],
    fetchViaBypass: [],
    probeViaSlot: [],
    probeDirect: [],
    startFacade: [],
    stopFacade: [],
  };
  const system = {
    async fetchViaBypass(url) {
      calls.fetchViaBypass.push(url);
      if (overrides.fetchViaBypass) return overrides.fetchViaBypass(url);
      return "";
    },
    async probeViaSlot(spec, uri, options) {
      calls.probeViaSlot.push({ slot: spec.slot, uri, options });
      if (overrides.probeViaSlot) return overrides.probeViaSlot(spec, uri, options);
      return { ok: false, error: "not probed" };
    },
    async probeDirect(uri, options) {
      calls.probeDirect.push({ uri, options });
      if (overrides.probeDirect) return overrides.probeDirect(uri, options);
      return { ok: false, error: "not probed" };
    },
    async startFacade(spec, options) {
      calls.startFacade.push({ spec, options });
      if (overrides.startFacade) return overrides.startFacade(spec, options);
      return {
        ok: true,
        ip: "198.51.100.99",
        latencyMs: 20,
        endpoint: spec.endpoint,
        proxyUrl: `http://${spec.endpoint}`,
      };
    },
    async stopFacade(spec) {
      calls.stopFacade.push(spec);
      if (overrides.stopFacade) return overrides.stopFacade(spec);
    },
    async setup(spec) {
      calls.setup.push(spec.slot);
      if (overrides.setup) return overrides.setup(spec);
    },
    async startMihomo(spec) {
      calls.startMihomo.push(spec.slot);
      if (overrides.startMihomo) return overrides.startMihomo(spec);
    },
    async waitReady(spec, secret, timeoutMs) {
      calls.waitReady.push({ slot: spec.slot, timeoutMs });
      if (overrides.waitReady) return overrides.waitReady(spec, secret, timeoutMs);
    },
    async probeExit(spec, timeoutMs) {
      calls.probeExit.push({ slot: spec.slot, timeoutMs });
      if (overrides.probeExit) return overrides.probeExit(spec, timeoutMs);
      return { ip: "198.51.100.10", latencyMs: 42 };
    },
    async stopMihomo(spec) {
      calls.stopMihomo.push(spec.slot);
      if (overrides.stopMihomo) return overrides.stopMihomo(spec);
    },
    async cleanup(spec) {
      calls.cleanup.push(spec.slot);
      if (overrides.cleanup) return overrides.cleanup(spec);
    },
    execInSlot(spec, argv) {
      calls.exec.push({ slot: spec.slot, argv });
      if (overrides.execInSlot) return overrides.execInSlot(spec, argv);
      return 0;
    },
  };
  return { system, calls };
}

function makeClock(start = "2026-12-18T00:00:00.000Z") {
  let n = 0;
  const times = [
    start,
    "2026-12-18T00:01:00.000Z",
    "2026-12-18T00:02:00.000Z",
    "2026-12-18T00:03:00.000Z",
    "2026-12-18T00:04:00.000Z",
    "2026-12-18T00:05:00.000Z",
  ];
  return () => new Date(times[Math.min(n++, times.length - 1)]);
}

async function bootstrapTwo(manager, dir) {
  const sub = path.join(dir, "sub.txt");
  fs.writeFileSync(sub, [URI_1, URI_2].join("\n"));
  return manager.bootstrap(sub);
}

test("bootstrap assigns eligible unique configs to five slots and persists only metadata", async () => {
  const dir = tempDir();
  try {
    const sub = path.join(dir, "sub.txt");
    fs.writeFileSync(
      sub,
      encodeBase64(
        [URI_1, URI_2, "http://user:pass@example.test:8080", URI_3, URI_1, URI_4, URI_5].join("\n")
      )
    );
    const { system, calls } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    const summary = await manager.bootstrap(sub);
    assert.deepEqual(summary, {
      totalEntries: 7,
      eligible: 5,
      ineligible: 1,
      duplicates: 1,
      slotsAssigned: 5,
    });
    assert.equal(calls.setup.length, 0);
    const statePath = path.join(dir, "state", "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(state.version, 1);
    assert.equal(Object.keys(state.slots).length, 5);
    assert.equal(state.slots["1"].status, "stopped");
    assert.equal(state.slots["1"].protocol, "vless");
    assert.equal(state.slots["5"].protocol, "vmess");
    assert.equal(state.slots["1"].configId.length, 64);
    assert.equal(state.slots["1"].exitIp, null);
    const stateText = fs.readFileSync(statePath, "utf8");
    for (const uri of [URI_1, URI_2, URI_3, URI_4, URI_5]) {
      assert.equal(stateText.includes(uri), false);
      assert.equal(JSON.stringify(summary).includes(uri), false);
    }
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
    const upstream1 = path.join(dir, "state", "slots", "1", "mihomo", "bootstrap-upstream.yaml");
    assert.equal(fs.readFileSync(upstream1, "utf8"), `${URI_1}\n`);
    assert.equal(fs.statSync(upstream1).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap fetches URL sources through the isolated bypass namespace and keeps failures redacted", async () => {
  const dir = tempDir();
  try {
    const source = path.join(dir, "Bootstrap.txt");
    const fakeUrl = "https://subscription.invalid/secret-token-path";
    fs.writeFileSync(source, `${fakeUrl}\n`);
    const fetched = [];
    const { system, calls } = makeSystem({
      fetchViaBypass: async (url) => {
        fetched.push(url);
        return encodeBase64(`${URI_1}\n${URI_2}`);
      },
    });
    const manager = new SlotManager({
      stateDir: path.join(dir, "state"),
      system,
      now: makeClock(),
    });
    const summary = await manager.bootstrap(source);
    assert.deepEqual(fetched, [fakeUrl]);
    assert.deepEqual(calls.fetchViaBypass, [fakeUrl]);
    assert.equal(summary.slotsAssigned, 2);
    assert.equal(summary.totalEntries, 2);
    const { system: failingSystem } = makeSystem({
      fetchViaBypass: async () => {
        throw new Error("HTTP 403");
      },
    });
    const failing = new SlotManager({
      stateDir: path.join(dir, "state-fail"),
      system: failingSystem,
      now: makeClock(),
    });
    await assert.rejects(
      () => failing.bootstrap(source),
      (err) => {
        assert.match(err.message, /HTTP 403/);
        assert.equal(err.message.includes("secret-token-path"), false);
        return true;
      }
    );
    assert.equal(fs.existsSync(path.join(dir, "state-fail", "state.json")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap merges multiple --source files into one subscription stream", async () => {
  const dir = tempDir();
  try {
    const sub1 = path.join(dir, "sub1.txt");
    const sub2 = path.join(dir, "sub2.txt");
    fs.writeFileSync(sub1, [URI_1, URI_2].join("\n"));
    fs.writeFileSync(sub2, [URI_3].join("\n"));
    const { system } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    const summary = await manager.bootstrap([sub1, sub2]);
    assert.deepEqual(summary, {
      totalEntries: 3,
      eligible: 3,
      ineligible: 0,
      duplicates: 0,
      slotsAssigned: 3,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap includes live vpns from past runs", async () => {
  const dir = tempDir();
  try {
    const sub1 = path.join(dir, "sub1.txt");
    fs.writeFileSync(sub1, [URI_1, URI_2].join("\n"));
    const sub2 = path.join(dir, "sub2.txt");
    fs.writeFileSync(sub2, [URI_3].join("\n"));
    const { system } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    const first = await manager.bootstrap(sub1);
    assert.equal(first.slotsAssigned, 2);
    const state = await manager.status();
    const sources = manager.bootstrapSources(sub2, state);
    assert.equal(sources.length, 3);
    const second = await manager.bootstrap(sources);
    assert.equal(second.totalEntries, 3);
    assert.equal(second.eligible, 3);
    assert.equal(second.slotsAssigned, 3);
    const upstream1 = fs.readFileSync(
      path.join(dir, "state", "slots", "1", "mihomo", "bootstrap-upstream.yaml"),
      "utf8"
    );
    assert.equal(upstream1, `${URI_3}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("start provisions a slot, probes exit, and stores private config without leaking the secret", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({
      probeExit: async () => ({ ip: "198.51.100.10", latencyMs: 42 }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    const meta = await manager.start(1);
    assert.equal(meta.status, "running");
    assert.equal(meta.exitIp, "198.51.100.10");
    assert.equal(meta.latencyMs, 42);
    assert.equal(meta.protocol, "vless");
    assert.equal(meta.lastError, null);
    assert.deepEqual(calls.setup, [1]);
    assert.equal(calls.startMihomo.length, 1);
    assert.equal(calls.waitReady.length, 1);
    assert.equal(calls.probeExit.length, 1);
    const statePath = path.join(dir, "state", "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.equal(state.slots["1"].status, "running");
    assert.equal(state.slots["1"].exitIp, "198.51.100.10");
    const configPath = path.join(dir, "state", "slots", "1", "mihomo", "config.yaml");
    const config = fs.readFileSync(configPath, "utf8");
    assert.match(config, /^secret: [0-9a-f]{48}$/m);
    const secretValue = config.match(/^secret: (.+)$/m)[1];
    assert.equal(fs.readFileSync(statePath, "utf8").includes(secretValue), false);
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

    await assert.rejects(() => manager.start(1), /already running/);
    await assert.rejects(() => manager.start(4), /not configured/);
    assert.equal(calls.setup.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("start failure cleans up partial resources and records an error state", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({
      probeExit: async () => {
        throw new Error("exit probe failed");
      },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await assert.rejects(() => manager.start(1), /exit probe failed/);
    assert.deepEqual(calls.cleanup, [1]);
    const meta = await manager.status().then((s) => s.slots["1"]);
    assert.equal(meta.status, "error");
    assert.match(meta.lastError, /exit probe failed/);
    assert.equal(meta.exitIp, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stop tears down resources and returns a configured slot to stopped", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const meta = await manager.stop(1);
    assert.equal(meta.status, "stopped");
    assert.equal(meta.exitIp, null);
    assert.deepEqual(calls.cleanup, [1]);
    await manager.stop(1);
    assert.deepEqual(calls.cleanup, [1, 1]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("swap on a running slot keeps namespace identity and replaces active config", async () => {
  const dir = tempDir();
  try {
    let n = 0;
    const { system, calls } = makeSystem({
      probeExit: async () => {
        n += 1;
        return { ip: n === 1 ? "198.51.100.10" : "203.0.113.20", latencyMs: n === 1 ? 30 : 55 };
      },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const beforeSetup = calls.setup.length;
    const meta = await manager.swap(1, URI_3);
    assert.equal(meta.status, "running");
    assert.equal(meta.protocol, "hysteria2");
    assert.equal(meta.exitIp, "203.0.113.20");
    assert.equal(meta.latencyMs, 55);
    assert.equal(calls.setup.length, beforeSetup);
    assert.ok(calls.stopMihomo.length >= 1);
    assert.equal(calls.startMihomo.length, 2);
    const upstreamPath = path.join(dir, "state", "slots", "1", "mihomo", "bootstrap-upstream.yaml");
    assert.equal(fs.readFileSync(upstreamPath, "utf8"), `${URI_3}\n`);
    const state = await manager.status();
    assert.equal(state.slots["1"].configId.length, 64);
    assert.equal(state.slots["1"].protocol, "hysteria2");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("swap failure restores the previous config and restarts the old mihomo", async () => {
  const dir = tempDir();
  try {
    let probeCalls = 0;
    const { system, calls } = makeSystem({
      probeExit: async () => {
        probeCalls += 1;
        if (probeCalls === 1) return { ip: "198.51.100.10", latencyMs: 30 };
        if (probeCalls === 2) throw new Error("new config probe failed");
        return { ip: "198.51.100.10", latencyMs: 35 };
      },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const upstreamPath = path.join(dir, "state", "slots", "1", "mihomo", "bootstrap-upstream.yaml");
    const configPath = path.join(dir, "state", "slots", "1", "mihomo", "config.yaml");
    const oldUpstream = fs.readFileSync(upstreamPath, "utf8");
    const oldConfig = fs.readFileSync(configPath, "utf8");
    await assert.rejects(() => manager.swap(1, URI_3), /new config probe failed/);
    assert.equal(fs.readFileSync(upstreamPath, "utf8"), oldUpstream);
    assert.equal(fs.readFileSync(configPath, "utf8"), oldConfig);
    assert.equal(calls.startMihomo.length, 3);
    assert.equal(calls.stopMihomo.length, 2);
    const meta = (await manager.status()).slots["1"];
    assert.equal(meta.status, "running");
    assert.equal(meta.protocol, "vless");
    assert.equal(meta.exitIp, "198.51.100.10");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("swap on a stopped slot updates config metadata without kernel operations", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    const meta = await manager.swap(1, URI_4);
    assert.equal(meta.status, "stopped");
    assert.equal(meta.protocol, "trojan");
    assert.equal(calls.setup.length, 0);
    assert.equal(calls.startMihomo.length, 0);
    assert.equal(calls.stopMihomo.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("exec runs only inside a running slot and forwards argv", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({ execInSlot: async () => 7 });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await assert.rejects(() => manager.exec(1, ["curl", "--version"]), /not running/);
    await manager.start(1);
    const code = await manager.exec(1, ["curl", "https://example.test"]);
    assert.equal(code, 7);
    assert.deepEqual(calls.exec, [{ slot: 1, argv: ["curl", "https://example.test"] }]);
    await bootstrapTwo(manager, dir).then(
      () => assert.fail("bootstrap while running should fail"),
      (err) => assert.match(err.message, /running/)
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap refuses while a slot is running and preserves state", async () => {
  const dir = tempDir();
  try {
    const { system } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const before = JSON.stringify(await manager.status());
    await assert.rejects(() => bootstrapTwo(manager, dir), /running/);
    assert.equal(JSON.stringify(await manager.status()), before);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bootstrap removes stale upstream and config files from slots it no longer assigns", async () => {
  const dir = tempDir();
  try {
    const { system } = makeSystem();
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    await manager.stop(1);
    const slot1Dir = path.join(dir, "state", "slots", "1", "mihomo");
    const slot2Dir = path.join(dir, "state", "slots", "2", "mihomo");
    assert.equal(fs.existsSync(path.join(slot1Dir, "config.yaml")), true);
    assert.equal(fs.existsSync(path.join(slot2Dir, "bootstrap-upstream.yaml")), true);

    const shortSub = path.join(dir, "short.txt");
    fs.writeFileSync(shortSub, URI_4);
    const summary = await manager.bootstrap(shortSub);
    assert.equal(summary.slotsAssigned, 1);
    assert.equal(fs.existsSync(path.join(slot1Dir, "config.yaml")), false);
    assert.equal(fs.existsSync(path.join(slot1Dir, "bootstrap-upstream.yaml")), true);
    assert.equal(fs.readFileSync(path.join(slot1Dir, "bootstrap-upstream.yaml"), "utf8"), `${URI_4}\n`);
    assert.equal(fs.existsSync(path.join(slot2Dir, "bootstrap-upstream.yaml")), false);
    const state = await manager.status();
    assert.equal(state.slots["1"].protocol, "trojan");
    assert.equal(state.slots["2"].status, "empty");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const PROXY_URI = "socks5://user:pass@example.test:1080#proxy";

test("probeCandidate records a slot-only proxy live config without exposing its URI", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({
      probeViaSlot: async (spec) =>
        spec.slot === 1
          ? { ok: true, exitIp: "203.0.113.5", latencyMs: 80 }
          : { ok: false, error: "unreachable" },
      probeDirect: async () => ({ ok: false, error: "blocked" }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const result = await manager.probeCandidate(PROXY_URI);
    assert.equal(result.live, true);
    assert.equal(result.kind, "proxy");
    assert.equal(result.protocol, "socks5");
    assert.deepEqual(result.viaSlots, [1]);
    assert.equal(result.direct, false);
    assert.equal(result.exitIp, "203.0.113.5");
    assert.equal(result.latencyMs, 80);
    assert.equal(result.id.length, 64);
    assert.deepEqual(calls.probeViaSlot.map((x) => x.slot), [1]);
    assert.equal(calls.probeDirect.length, 1);
    const poolPath = path.join(dir, "state", "live-pool.json");
    const poolText = fs.readFileSync(poolPath, "utf8");
    assert.equal(poolText.includes(PROXY_URI), false);
    const pool = JSON.parse(poolText);
    assert.deepEqual(pool.entries[result.id], {
      id: result.id,
      kind: "proxy",
      protocol: "socks5",
      viaSlots: [1],
      direct: false,
      exitIp: "203.0.113.5",
      latencyMs: 80,
      verifiedAt: pool.entries[result.id].verifiedAt,
    });
    assert.equal(fs.statSync(poolPath).mode & 0o777, 0o600);
    const rawPath = path.join(dir, "state", "configs", `${result.id}.yaml`);
    assert.equal(fs.readFileSync(rawPath, "utf8"), `${PROXY_URI}\n`);
    assert.equal(fs.statSync(rawPath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeCandidate marks direct reachability and merges slot evidence across runs", async () => {
  const dir = tempDir();
  try {
    const allow = { slot1: false, slot2: true, direct: true };
    const { system } = makeSystem({
      probeViaSlot: async (spec) => {
        if (spec.slot === 2 && allow.slot2) return { ok: true, exitIp: "198.51.100.77", latencyMs: 120 };
        if (spec.slot === 1 && allow.slot1) return { ok: true, exitIp: "198.51.100.77", latencyMs: 90 };
        return { ok: false, error: "unreachable" };
      },
      probeDirect: async () =>
        allow.direct
          ? { ok: true, exitIp: "198.51.100.77", latencyMs: 60 }
          : { ok: false, error: "blocked" },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    await manager.start(2);
    const first = await manager.probeCandidate(URI_4);
    assert.equal(first.live, true);
    assert.deepEqual(first.viaSlots, [2]);
    assert.equal(first.direct, true);
    assert.equal(first.latencyMs, 60);

    allow.slot1 = true;
    allow.direct = false;
    const second = await manager.probeCandidate(URI_4, { slotIds: [1] });
    assert.equal(second.live, true);
    assert.deepEqual(second.viaSlots, [1, 2]);
    assert.equal(second.direct, true);
    assert.equal(second.latencyMs, 60);

    const pool = JSON.parse(fs.readFileSync(path.join(dir, "state", "live-pool.json"), "utf8"));
    assert.deepEqual(pool.entries[first.id].viaSlots, [1, 2]);
    assert.equal(pool.entries[first.id].direct, true);
    assert.equal(pool.entries[first.id].latencyMs, 60);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeCandidate leaves unreachable and unsupported candidates out of the live pool", async () => {
  const dir = tempDir();
  try {
    const { system } = makeSystem({
      probeViaSlot: async () => ({ ok: false, error: "unreachable" }),
      probeDirect: async () => ({ ok: false, error: "blocked" }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const result = await manager.probeCandidate(URI_5);
    assert.equal(result.live, false);
    assert.equal(result.id, null);
    assert.deepEqual(result.viaSlots, []);
    assert.equal(result.direct, false);
    assert.equal(result.exitIp, null);
    assert.equal(fs.existsSync(path.join(dir, "state", "live-pool.json")), false);
    assert.equal(fs.existsSync(path.join(dir, "state", "configs")), false);
    await assert.rejects(() => manager.probeCandidate(URI_5, { slotIds: [4] }), /not running/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest probes subscription files into the live pool without exposing URIs", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({
      probeViaSlot: async (spec, uri) => {
        if (uri === URI_1 && spec.slot === 1) {
          return { ok: true, exitIp: "198.51.100.11", latencyMs: 70 };
        }
        return { ok: false, error: "unreachable" };
      },
      probeDirect: async (uri) => {
        if (uri === URI_2) {
          return { ok: true, exitIp: "198.51.100.22", latencyMs: 50 };
        }
        return { ok: false, error: "blocked" };
      },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);

    const listFile = path.join(dir, "list.txt");
    const subFile = path.join(dir, "subscription.b64");
    fs.writeFileSync(
      listFile,
      `# comment\n${URI_1}\n${URI_1}\nftp://unsupported\n`
    );
    fs.writeFileSync(subFile, encodeBase64(`${URI_2}\n${URI_3}\n`));

    const summary = await manager.harvest([listFile, subFile], { slotIds: [1] });
    assert.equal(summary.candidates, 3);
    assert.equal(summary.invalid, 1);
    assert.equal(summary.duplicates, 1);
    assert.equal(summary.probed, 3);
    assert.equal(summary.live, 2);
    assert.equal(summary.unreachable, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.liveEntries.length, 2);
    assert.deepEqual(
      summary.liveEntries.map((entry) => [entry.protocol, entry.direct, entry.viaSlots]),
      [
        ["vless", false, [1]],
        ["ss", true, []],
      ]
    );
    assert.equal(JSON.stringify(summary).includes("://"), false);
    assert.equal(calls.probeViaSlot.every((call) => call.slot === 1), true);
    const pool = manager.loadLivePool();
    assert.equal(Object.keys(pool.entries).length, 2);

    const probesBefore = calls.probeViaSlot.length;
    const second = await manager.harvest([listFile, subFile], { slotIds: [1] });
    assert.equal(second.skippedLive, 2);
    assert.equal(second.probed, 1);
    assert.equal(second.live, 0);
    assert.equal(calls.probeViaSlot.length, probesBefore + 1);
    const third = await manager.harvest([listFile, subFile], {
      slotIds: [1],
      limit: 1,
      retest: true,
    });
    assert.equal(third.candidates, 1);
    assert.equal(calls.probeViaSlot.length, probesBefore + 2);

    await assert.rejects(
      () => manager.harvest([listFile], { slotIds: [4] }),
      /not running/
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startFacades starts slot-chained and direct listeners and writes exit list", async () => {
  const dir = tempDir();
  try {
    const { system, calls } = makeSystem({
      probeViaSlot: async (spec, uri) => {
        if (uri === PROXY_URI && spec.slot === 1) {
          return { ok: true, exitIp: "203.0.113.5", latencyMs: 80 };
        }
        if (uri === URI_4 && spec.slot === 1) {
          return { ok: true, exitIp: "203.0.113.5", latencyMs: 80 };
        }
        return { ok: false, error: "unreachable" };
      },
      probeDirect: async (uri) => {
        if (uri === URI_2) {
          return { ok: true, exitIp: "198.51.100.22", latencyMs: 60 };
        }
        return { ok: false, error: "blocked" };
      },
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const slotEntry = await manager.probeCandidate(PROXY_URI);
    const directEntry = await manager.probeCandidate(URI_2);
    const duplicateExitEntry = await manager.probeCandidate(URI_4);
    assert.equal(slotEntry.exitIp, "203.0.113.5");
    assert.equal(duplicateExitEntry.exitIp, slotEntry.exitIp);

    const exitListPath = path.join(dir, "out", "exit-list.txt");
    const summary = await manager.startFacades({ exitList: exitListPath });
    assert.equal(summary.failed.length, 0);
    assert.equal(summary.skippedDuplicate, 1);
    assert.equal(summary.started.length, 2);
    assert.equal(summary.count, 2);
    assert.equal(summary.endpoints.length, 2);
    assert.equal(summary.exitList, exitListPath);
    assert.equal(calls.startFacade.length, 2);

    const slotSpec = calls.startFacade.find((call) => call.spec.mode === "slot");
    const directSpec = calls.startFacade.find((call) => call.spec.mode === "direct");
    assert.equal(slotSpec.spec.nsName, "o2slot-1");
    assert.equal(slotSpec.spec.endpoint.startsWith("10.200.1.2:"), true);
    assert.equal(directSpec.spec.endpoint.startsWith("127.0.0.1:"), true);
    const slotConfig = fs.readFileSync(slotSpec.spec.configPath, "utf8");
    assert.match(slotConfig, /^bind-address: 10\.200\.1\.2$/m);
    assert.match(slotConfig, /^allow-lan: true$/m);
    assert.equal(/^\s+tun:/m.test(slotConfig), false);
    const directConfig = fs.readFileSync(directSpec.spec.configPath, "utf8");
    assert.match(directConfig, /^bind-address: 127\.0\.0\.1$/m);
    assert.match(directConfig, /^allow-lan: false$/m);
    assert.equal(fs.statSync(exitListPath).mode & 0o777, 0o600);
    const deck = fs.readFileSync(exitListPath, "utf8");
    assert.equal(deck.includes("http://10.200.1.2:"), true);
    assert.equal(deck.includes("http://127.0.0.1:"), true);
    assert.equal(deck.includes("://id1@"), false);
    assert.equal(deck.split("\n").filter((line) => line && !line.startsWith("#")).length, 2);

    const exported = await manager.writeExitList(path.join(dir, "out", "custom.txt"));
    assert.equal(exported.count, 2);
    assert.equal(manager.statusFacades().updatedAt !== undefined, true);
    const inv = manager.inventory();
    assert.equal(inv.liveCount, 3);
    assert.equal(inv.facadeCount, 2);

    await manager.stop(1);
    assert.equal(calls.stopFacade.length, 1);
    assert.equal(Object.keys(manager.statusFacades().facades).length, 1);
    const stopped = await manager.stopAllFacades();
    assert.equal(stopped.stopped, 1);
    assert.equal(Object.keys(manager.statusFacades().facades).length, 0);
    assert.equal(fs.existsSync(slotSpec.spec.dir), false);
    assert.equal(fs.existsSync(directSpec.spec.dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("startFacades reports slot-chained entries that have no running slot", async () => {
  const dir = tempDir();
  try {
    const { system } = makeSystem({
      probeViaSlot: async () => ({
        ok: true,
        exitIp: "203.0.113.8",
        latencyMs: 70,
      }),
      probeDirect: async () => ({ ok: false, error: "blocked" }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const entry = await manager.probeCandidate(PROXY_URI);
    assert.equal(entry.live, true);
    await manager.stop(1);
    const summary = await manager.startFacades();
    assert.equal(summary.started.length, 0);
    assert.equal(summary.failed.length, 1);
    assert.match(summary.failed[0].error, /no running slot/);
    const deck = fs.readFileSync(path.join(dir, "state", "exit-list.txt"), "utf8");
    assert.equal(deck, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("syncFlow registers running facade exits in a flow scheduler", async () => {
  const dir = tempDir();
  try {
    const { system } = makeSystem({
      probeViaSlot: async (spec, uri) => {
        if (uri === PROXY_URI && spec.slot === 1) {
          return { ok: true, exitIp: "203.0.113.5", latencyMs: 80 };
        }
        return { ok: false, error: "unreachable" };
      },
      probeDirect: async (uri) => {
        if (uri === URI_2) return { ok: true, exitIp: "198.51.100.22", latencyMs: 60 };
        return { ok: false, error: "blocked" };
      },
      startFacade: async (spec) => ({
        ok: true,
        ip: spec.mode === "slot" ? "203.0.113.5" : "198.51.100.22",
        latencyMs: 20,
        endpoint: spec.endpoint,
        proxyUrl: `http://${spec.endpoint}`,
      }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    const slotEntry = await manager.probeCandidate(PROXY_URI);
    const directEntry = await manager.probeCandidate(URI_2);
    assert.equal(slotEntry.exitIp, "203.0.113.5");
    assert.equal(directEntry.exitIp, "198.51.100.22");
    await manager.startFacades({ exitList: path.join(dir, "out", "exit-list.txt") });

    const flow = new ExitFlow({
      now: () => new Date("2026-12-18T00:00:00.000Z"),
      bufferSize: 4,
      maxAgeMs: 60000,
    });
    const first = await manager.syncFlow(flow);
    assert.equal(first.considered, 2);
    assert.equal(first.added, 2);
    assert.equal(first.duplicates, 0);
    assert.equal(first.evicted, 0);
    const entries = flow.list().sort((a, b) => a.id.localeCompare(b.id));
    assert.equal(entries.length, 2);
    assert.equal(entries.some((entry) => entry.proxyUrl.startsWith("http://10.200.1.2:")), true);
    assert.equal(entries.some((entry) => entry.proxyUrl.startsWith("http://127.0.0.1:")), true);
    assert.equal(JSON.stringify(entries).includes("://id1@"), false);
    assert.equal(entries.every((entry) => entry.status === "hot"), true);

    const second = await manager.syncFlow(flow);
    assert.equal(second.considered, 2);
    assert.equal(second.added, 0);
    assert.equal(second.duplicates, 2);
    assert.equal(flow.stats().inBuffer, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("harvest runs parallel probes with slot sharding and skips direct probes when direct=false", async () => {
  const dir = tempDir();
  try {
    let inFlight = 0;
    let peakInFlight = 0;
    const { system, calls } = makeSystem({
      probeViaSlot: async (spec, uri) => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return { ok: true, exitIp: `198.51.100.${spec.slot * 10 + (uri.length % 9)}`, latencyMs: 25 };
      },
      probeDirect: async () => ({ ok: true, exitIp: "198.51.100.250", latencyMs: 10 }),
    });
    const manager = new SlotManager({ stateDir: path.join(dir, "state"), system, now: makeClock() });
    await bootstrapTwo(manager, dir);
    await manager.start(1);
    await manager.start(2);

    const listFile = path.join(dir, "parallel.txt");
    fs.writeFileSync(listFile, [URI_1, URI_2, URI_3, URI_4].join("\n"));

    const summary = await manager.harvest([listFile], {
      slotIds: [1, 2],
      concurrency: 4,
      direct: false,
      shardSlots: true,
    });
    assert.equal(summary.live, 4);
    assert.equal(summary.concurrency, 4);
    assert.ok(peakInFlight >= 2, `expected parallel probing, got peak ${peakInFlight}`);
    assert.equal(calls.probeDirect.length, 0);
    assert.equal(calls.probeViaSlot.length, 4);
    const pool = manager.loadLivePool();
    assert.equal(Object.keys(pool.entries).length, 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
