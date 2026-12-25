import test from "node:test";
import assert from "node:assert/strict";
import {
  SessionTable,
  isValidOpenCodeSessionId,
  generateOpenCodeSessionId,
} from "./session-table.mjs";

test("isValidOpenCodeSessionId accepts valid IDs", () => {
  const valid = generateOpenCodeSessionId();
  assert.equal(isValidOpenCodeSessionId(valid), true);
  assert.equal(isValidOpenCodeSessionId("ses_000000000000aaaaaaaaaaaaaa"), true);
  assert.equal(isValidOpenCodeSessionId("invalid"), false);
  assert.equal(isValidOpenCodeSessionId(""), false);
  assert.equal(isValidOpenCodeSessionId(null), false);
  assert.equal(isValidOpenCodeSessionId("ses_tooshort"), false);
});

test("generateOpenCodeSessionId produces unique IDs", () => {
  const ids = new Set();
  for (let i = 0; i < 1000; i++) {
    ids.add(generateOpenCodeSessionId(i));
  }
  assert.equal(ids.size, 1000);
});

test("SessionTable bind creates OpenCode-valid session ID", () => {
  const table = new SessionTable({ ttlMs: 60000, now: () => 1000 });
  const routerId = table.bind("client-1", "exit-1", "198.51.100.1");

  assert.equal(isValidOpenCodeSessionId(routerId), true);
  assert.notEqual(routerId, "client-1");

  const resolved = table.get("client-1");
  assert.equal(resolved.sessionId, routerId);
  assert.equal(resolved.exitId, "exit-1");
  assert.equal(resolved.exitIp, "198.51.100.1");
  // bind sets hits=1, get() increments to 2
  assert.equal(resolved.hits, 2);
});

test("SessionTable routes same client session to same exit", () => {
  const now = () => 5000;
  const table = new SessionTable({ ttlMs: 60000, now });

  const id1 = table.bind("client-A", "exit-1", "198.51.100.1");
  const r1 = table.get("client-A");
  assert.equal(r1.exitId, "exit-1");
  assert.equal(r1.exitIp, "198.51.100.1");

  // Second request with same client session → same exit
  const r2 = table.get("client-A");
  assert.equal(r2.exitId, "exit-1");
  assert.equal(r2.exitIp, "198.51.100.1");
  // bind hits=1, first get=2, second get=3
  assert.equal(r2.hits, 3);

  // Different client session → can get different exit
  const id2 = table.bind("client-B", "exit-2", "198.51.100.2");
  const r3 = table.get("client-B");
  assert.equal(r3.exitId, "exit-2");
  assert.equal(r3.exitIp, "198.51.100.2");
});

test("SessionTable rotateSession invalidates session and creates new ID", () => {
  const now = () => 10000;
  const table = new SessionTable({ ttlMs: 60000, now });

  table.bind("client-A", "exit-1", "198.51.100.1");
  table.bind("client-B", "exit-1", "198.51.100.1");
  table.bind("client-C", "exit-2", "198.51.100.2");

  const oldSessionId = table.get("client-A").sessionId;

  // Rotate only client-A (the one that hit 429)
  const newSessionId = table.rotateSession("client-A", now() + 1000);

  assert.equal(isValidOpenCodeSessionId(newSessionId), true);
  assert.notEqual(newSessionId, oldSessionId);

  // client-A now resolves to new unbound session
  const newA = table.get("client-A", now() + 1000);
  assert.equal(newA.exitId, null);
  assert.equal(newA.exitIp, null);

  // client-B is NOT rotated (didn't hit 429)
  const rB = table.get("client-B", now() + 1000);
  assert.equal(rB.exitId, "exit-1");
  assert.equal(rB.exitIp, "198.51.100.1");

  // client-C is NOT rotated either
  const rC = table.get("client-C", now() + 1000);
  assert.equal(rC.exitId, "exit-2");
  assert.equal(rC.exitIp, "198.51.100.2");
});

test("SessionTable get returns null for unknown/invalid sessions", () => {
  const table = new SessionTable({ now: () => 1000 });
  assert.equal(table.get("unknown"), null);
  assert.equal(table.get(""), null);
});

test("SessionTable stats track rotations", () => {
  const table = new SessionTable({ ttlMs: 60000, now: () => 1000 });
  table.bind("client-A", "exit-1", "198.51.100.1");

  assert.equal(table.stats.sessionsCreated, 1);
  assert.equal(table.stats.sessionsRotated, 0);
  assert.equal(table.stats.rotationsTriggered, 0);

  table.rotateSession("client-A", 2000);

  assert.equal(table.stats.sessionsRotated, 1);
  assert.equal(table.stats.rotationsTriggered, 1);

  const stats = table.getStats();
  assert.equal(stats.activeSessions, 2);
  assert.equal(stats.activeExits, 0);
  assert.equal(stats.sessionsExpired, 0);
});

test("SessionTable unbind removes session", () => {
  const table = new SessionTable({ now: () => 1000 });
  table.bind("client-A", "exit-1", "198.51.100.1");

  // Get the router session ID for unbinding
  const clientARecord = table.get("client-A");
  assert.equal(table.unbind(clientARecord.sessionId), true);
  assert.equal(table.get("client-A"), null);
  assert.equal(table.unbind(clientARecord.sessionId), false);

  const stats = table.getStats();
  assert.equal(stats.activeSessions, 0);
});

test("SessionTable maxSessions eviction", () => {
  const table = new SessionTable({ maxSessions: 3, now: () => 1000 });
  table.bind("a", "e1", "ip1");
  table.bind("b", "e2", "ip2");
  table.bind("c", "e3", "ip3");
  // 4th should evict oldest
  table.bind("d", "e4", "ip4");

  const stats = table.getStats();
  assert.equal(stats.activeSessions, 3);
  assert.equal(table.stats.sessionsExpired, 1);
});

test("SessionTable unbind cleans up clientToRouter mapping", () => {
  const table = new SessionTable({ now: () => 1000 });
  table.bind("client-X", "exit-1", "198.51.100.1");

  // Direct session ID (not via clientToRouter) also works
  const directId = table.sessions.keys().next().value;
  const before = table.get(directId);
  assert.equal(before.exitId, "exit-1");

  assert.equal(table.unbind(directId), true);
  assert.equal(table.get(directId), null);
});
