import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createHashLog, digestOf } from "./hash-log.mjs";

function tmpFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hashlog-")), name);
}

test("has() is false for an unseen digest, true after add()", () => {
  const log = createHashLog({ path: tmpFile("h.log") });
  assert.equal(log.has(0x1234n), false);
  log.add(0x1234n);
  assert.equal(log.has(0x1234n), true);
  assert.equal(log.size, 1);
});

test("add() is idempotent (duplicate add does not grow size)", () => {
  const log = createHashLog({ path: tmpFile("h.log") });
  log.add(0xa5n);
  log.add(0xa5n);
  log.add(0xa5n);
  assert.equal(log.size, 1);
  assert.equal(log.has(0xa5n), true);
});

test("zero digest is usable (not treated as empty slot)", () => {
  const log = createHashLog({ path: tmpFile("h.log") });
  log.add(0n);
  assert.equal(log.has(0n), true);
  assert.equal(log.has(1n), false);
  assert.equal(log.size, 1);
});

test("persists to disk and reloads with contents intact", () => {
  const p = tmpFile("h.log");
  const log = createHashLog({ path: p });
  const digests = [1n, 2n, 3n, 0xffffffffffffffffn, 123456789n];
  for (const d of digests) log.add(d);
  log.persist();

  const reloaded = createHashLog({ path: p });
  for (const d of digests) assert.equal(reloaded.has(d), true, `missing ${d}`);
  assert.equal(reloaded.has(999n), false);
  assert.equal(reloaded.size, digests.length);
});

test("rotate() caps the number of retained entries", () => {
  const log = createHashLog({ path: tmpFile("h.log"), maxEntries: 3 });
  for (let i = 0n; i < 10n; i++) log.add(i);
  assert.equal(log.size <= 3, true, `size ${log.size} should be <= maxEntries 3`);
});

test("growth rehashes and keeps all entries findable", () => {
  const log = createHashLog({ path: tmpFile("h.log"), initialCapacity: 4 });
  const digests = [];
  for (let i = 0n; i < 500n; i++) {
    const d = BigInt.asUintN(64, i * 0x9e3779b97f4a7c15n);
    digests.push(d);
    log.add(d);
  }
  assert.equal(log.size, digests.length);
  for (const d of digests) assert.equal(log.has(d), true, `missing ${d}`);
});

test("fromDigests() bulk-loads without per-add probing cost", () => {
  const p = tmpFile("h.log");
  const digests = [5n, 6n, 7n, 8n];
  const log = createHashLog({ path: p });
  log.fromDigests(digests);
  assert.equal(log.size, 4);
  for (const d of digests) assert.equal(log.has(d), true);
});

test("digestOf() maps a config uri to a stable 64-bit digest", () => {
  const a = digestOf("vless://uuid@1.2.3.4:443?security=tls#name1");
  const b = digestOf("vless://uuid@1.2.3.4:443?security=tls#name2"); // fragment stripped -> same
  const c = digestOf("vless://uuid@1.2.3.5:443?security=tls#name1");
  assert.equal(typeof a, "bigint");
  assert.equal(a, b, "same config under different fragment must hash equal");
  assert.notEqual(a, c);
  assert.ok(a >= 0n && a <= 0xffffffffffffffffn);
});