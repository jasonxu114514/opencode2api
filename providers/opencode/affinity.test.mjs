import test from "node:test";
import assert from "node:assert/strict";
import { ExitFlow } from "../../egress-core/scheduler.mjs";
import {
  deriveConversationKey,
  mintDescendingSessionId,
  SessionAffinityManager,
} from "./affinity.mjs";

test("mintDescendingSessionId produces valid OpenCode descending timestamp session IDs", () => {
  const s1 = mintDescendingSessionId(1797657263728);
  const s2 = mintDescendingSessionId(1797657264728);
  assert.match(s1, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  assert.match(s2, /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
  // Descending timestamp: later time produces lexicographically smaller hex prefix
  assert.ok(s2.slice(4, 16) < s1.slice(4, 16));
});

test("deriveConversationKey derives stable keys from headers and multi-turn messages", () => {
  const k1 = deriveConversationKey({ "x-session-id": "conv-abc" }, {});
  assert.equal(k1, "hdr:conv-abc");

  const turn1 = deriveConversationKey({}, {
    messages: [
      { role: "system", content: "You are helpful" },
      { role: "user", content: "Hello" },
    ],
  });
  const turn2 = deriveConversationKey({}, {
    messages: [
      { role: "system", content: "You are helpful" },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi!" },
      { role: "user", content: "Follow-up" },
    ],
  });
  assert.equal(turn1, turn2);
});

test("SessionAffinityManager keeps sessions sticky to the same exit and isolates new sessions to unpinned exits", () => {
  let now = 1_700_000_000_000;
  const pool = new ExitFlow({ bufferSize: 5, defaultRps: 5, defaultBurst: 5, now: () => now });
  pool.addExit({ id: "e1", exitIp: "198.51.100.1", proxyUrl: "http://10.200.2.2:18001" }, { now });
  pool.addExit({ id: "e2", exitIp: "198.51.100.2", proxyUrl: "http://10.200.2.2:18002" }, { now });
  const admission = { servingPool: pool, acquire: (t) => pool.acquire(t) };

  const affinity = new SessionAffinityManager({ now: () => now });

  // Session A gets exit e1
  const a1 = affinity.selectExit(admission, "conv:A");
  assert.ok(a1);
  assert.equal(a1.sticky, false);
  const exitA = a1.exit.id;

  // Session B must prefer the OTHER unpinned exit so it does not evict Session A's KV cache
  const b1 = affinity.selectExit(admission, "conv:B");
  assert.ok(b1);
  assert.notEqual(b1.exit.id, exitA);

  // Session A turn 2 must stick to the exact same exit & exact same ses_ ID!
  const a2 = affinity.selectExit(admission, "conv:A");
  assert.equal(a2.sticky, true);
  assert.equal(a2.exit.id, exitA);
  assert.equal(a2.sessionId, a1.sessionId);

  // If Session A's exit is unpinned/ejected, Session A fails over cleanly to the surviving exit
  pool.removeExit(exitA, "disqualified");
  affinity.unpinExit(exitA);
  const a3 = affinity.selectExit(admission, "conv:A");
  assert.ok(a3);
  assert.notEqual(a3.exit.id, exitA);
  assert.equal(a3.sessionId, a1.sessionId);
});
