import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfigCache,
  LiveCache,
  DEFAULT_CONFIG_TTL_MS,
  DEFAULT_LIVE_TTL_MS,
  configId,
} from "./caches.mjs";

test("cache defaults match 4h config cache and 30m live cache", () => {
  assert.equal(DEFAULT_CONFIG_TTL_MS, 4 * 60 * 60 * 1000);
  assert.equal(DEFAULT_LIVE_TTL_MS, 30 * 60 * 1000);
  const config = new ConfigCache({ now: () => 0 });
  const live = new LiveCache({ now: () => 0 });
  assert.equal(config.ttlMs, DEFAULT_CONFIG_TTL_MS);
  assert.equal(live.ttlMs, DEFAULT_LIVE_TTL_MS);
});

test("ConfigCache refills from static subscriptions only when empty or expired and never modifies files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-config-"));
  try {
    const subscription = path.join(dir, "subscriptions.txt");
    const uri1 = "vless://one@example.test:443#one";
    const uri2 = "ss://method:pass@example.test:8388#two";
    const uri3 = "trojan://three@example.test:443#three";
    const original = `# manual subscription\n${uri1}\n${uri2}\n`;
    fs.writeFileSync(subscription, original);

    let t = 0;
    const cache = new ConfigCache({ now: () => t });
    const first = cache.getOrRefill([subscription]);
    assert.equal(first.refilled, true);
    assert.equal(first.entries.length, 2);
    assert.deepEqual(first.entries.map((entry) => entry.uri).sort(), [uri1, uri2].sort());
    assert.equal(cache.stats().inCache, 2);
    assert.equal(fs.readFileSync(subscription, "utf8"), original);
    assert.deepEqual(fs.readdirSync(dir), ["subscriptions.txt"]);
    assert.equal(configId(uri1), first.entries.find((entry) => entry.uri === uri1).id);

    fs.writeFileSync(subscription, `${original}${uri3}\n`);
    t = 60 * 60 * 1000;
    const cached = cache.getOrRefill([subscription]);
    assert.equal(cached.refilled, false);
    assert.equal(cached.entries.length, 2);
    assert.equal(cached.entries.some((entry) => entry.uri === uri3), false);

    t = DEFAULT_CONFIG_TTL_MS + 1;
    const refreshed = cache.getOrRefill([subscription]);
    assert.equal(refreshed.refilled, true);
    assert.equal(refreshed.entries.length, 3);
    assert.equal(refreshed.entries.some((entry) => entry.uri === uri3), true);
    assert.equal(cache.stats().expired, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LiveCache caches verified exits for 30m and refreshes only when empty", async () => {
  let t = 0;
  const cache = new LiveCache({ now: () => t });
  let calls = 0;
  const refresher = async () => {
    calls += 1;
    return [
      {
        id: "config-1",
        exitIp: "198.51.100.91",
        endpoint: "10.200.1.2:18100",
        proxyUrl: "http://10.200.1.2:18100",
        slot: 1,
        mode: "slot",
      },
    ];
  };

  const first = await cache.getOrRefresh(refresher);
  assert.equal(first.refreshed, true);
  assert.equal(first.entries.length, 1);
  assert.equal(calls, 1);
  assert.equal(cache.stats().inCache, 1);

  t = 10 * 60 * 1000;
  const cached = await cache.getOrRefresh(refresher);
  assert.equal(cached.refreshed, false);
  assert.equal(cached.entries.length, 1);
  assert.equal(calls, 1);

  t = DEFAULT_LIVE_TTL_MS + 1;
  const refreshed = await cache.getOrRefresh(refresher);
  assert.equal(refreshed.refreshed, true);
  assert.equal(refreshed.entries.length, 1);
  assert.equal(calls, 2);
  assert.equal(cache.stats().expired, 1);
});

test("LiveCache get respects TTL without extending it on reads", () => {
  let t = 0;
  const cache = new LiveCache({ now: () => t });
  cache.add({
    id: "a",
    exitIp: "198.51.100.95",
    proxyUrl: "http://10.200.1.2:18200",
  });
  assert.equal(cache.get("a").exitIp, "198.51.100.95");
  t = 29 * 60 * 1000;
  assert.notEqual(cache.get("a"), null);
  t = 30 * 60 * 1000;
  assert.equal(cache.get("a"), null);
  assert.equal(cache.stats().expired, 1);
});

test("ConfigCache and LiveCache persist entries across restarts with their TTLs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-persist-"));
  try {
    const configFile = path.join(dir, "config-cache.json");
    const liveFile = path.join(dir, "live-cache.json");
    const uri = "vless://persist@example.test:443#persist";
    let t = 0;
    const config = new ConfigCache({ now: () => t });
    config.add(uri);
    config.save(configFile);
    assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);

    const live = new LiveCache({ now: () => t });
    live.add({
      id: "config-1",
      exitIp: "198.51.100.111",
      endpoint: "10.200.1.2:18400",
      proxyUrl: "http://10.200.1.2:18400",
    });
    live.save(liveFile);
    assert.equal(fs.statSync(liveFile).mode & 0o777, 0o600);

    t = 3 * 60 * 60 * 1000;
    const loadedConfig = ConfigCache.load(configFile, { now: () => t });
    assert.equal(loadedConfig.stats().inCache, 1);
    assert.equal(loadedConfig.getFresh()[0].uri, uri);

    const loadedLive = LiveCache.load(liveFile, { now: () => t });
    assert.equal(loadedLive.get("config-1"), null);
    assert.equal(loadedLive.stats().expired, 1);

    t = DEFAULT_CONFIG_TTL_MS + 1;
    assert.equal(loadedConfig.stats().inCache, 0);

    const liveAgain = new LiveCache({ now: () => 0 });
    liveAgain.add({
      id: "config-2",
      exitIp: "198.51.100.112",
      proxyUrl: "http://10.200.1.2:18401",
    });
    liveAgain.save(liveFile);
    t = 10 * 60 * 1000;
    const freshLive = LiveCache.load(liveFile, { now: () => t });
    assert.equal(freshLive.get("config-2").exitIp, "198.51.100.112");
    t = DEFAULT_LIVE_TTL_MS + 1;
    assert.equal(freshLive.get("config-2"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
