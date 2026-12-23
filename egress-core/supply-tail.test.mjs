import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createSupplyTail } from "./supply-tail.mjs";

function tmpFile(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tail-")), name);
}

function append(p, text) {
  fs.appendFileSync(p, text);
}

test("readNew() returns lines appended since the last call", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "a\nb\n");
  const tail = createSupplyTail({ path: p });
  assert.deepEqual(tail.readNew(), ["a", "b"]);
  append(p, "c\nd\n");
  assert.deepEqual(tail.readNew(), ["c", "d"]);
  // Nothing new appended -> empty.
  assert.deepEqual(tail.readNew(), []);
});

test("partial line at EOF is withheld until it completes", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "a\npartial-without-newline");
  const tail = createSupplyTail({ path: p });
  assert.deepEqual(tail.readNew(), ["a"], "partial line must not be returned");
  append(p, "-finished\n");
  assert.deepEqual(tail.readNew(), ["partial-without-newline-finished"]);
});

test("offset advances and resumes from a saved offset", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "one\ntwo\n");
  const tail = createSupplyTail({ path: p });
  tail.readNew(); // consumes both, offset now past them
  append(p, "three\n");
  assert.deepEqual(tail.readNew(), ["three"]);

  // Simulate a restart: new tail restored from the saved offset.
  const offset = tail.offset;
  const resumed = createSupplyTail({ path: p, offset });
  append(p, "four\n");
  assert.deepEqual(resumed.readNew(), ["four"], "resumed tail must skip already-consumed lines");
});

test("multiple lines in one read, in order", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "");
  const tail = createSupplyTail({ path: p });
  append(p, "l1\nl2\nl3\nl4\nl5\n");
  assert.deepEqual(tail.readNew(), ["l1", "l2", "l3", "l4", "l5"]);
});

test("file shrunk (truncated/replaced) resets to 0 and rescans", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "a\nb\nc\n");
  const tail = createSupplyTail({ path: p });
  tail.readNew(); // consumed a,b,c
  // Violate append-only: replace with a shorter file.
  fs.writeFileSync(p, "z\n");
  const lines = tail.readNew();
  assert.deepEqual(lines, ["z"], "after shrink, rescan from 0");
});

test("missing file reads empty without throwing", () => {
  const p = path.join(os.tmpdir(), "definitely-missing-supply-file.txt");
  try { fs.rmSync(p, { force: true }); } catch { /* ignore */ }
  const tail = createSupplyTail({ path: p });
  assert.deepEqual(tail.readNew(), []);
  // File appears later.
  fs.writeFileSync(p, "x\ny\n");
  assert.deepEqual(tail.readNew(), ["x", "y"]);
});

test("blank lines are skipped", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "a\n\n\nb\n   \n");
  const tail = createSupplyTail({ path: p });
  assert.deepEqual(tail.readNew(), ["a", "b"]);
});
test("readNew({limit}) emits at most limit lines and advances past only those", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "a\nb\nc\nd\n");
  const tail = createSupplyTail({ path: p });
  assert.deepEqual(tail.readNew({ limit: 2 }), ["a", "b"]);
  assert.deepEqual(tail.readNew({ limit: 2 }), ["c", "d"]);
  assert.deepEqual(tail.readNew({ limit: 2 }), []);
});

test("limit resumes correctly after a simulated crash (offset rollback)", () => {
  const p = tmpFile("supply.txt");
  fs.writeFileSync(p, "1\n2\n3\n4\n5\n");
  const tail = createSupplyTail({ path: p });
  tail.readNew({ limit: 2 }); // consumes 1,2
  const saved = tail.offset;
  // Crash: new tail restored from the last persisted offset.
  const resumed = createSupplyTail({ path: p, offset: saved });
  assert.deepEqual(resumed.readNew({ limit: 10 }), ["3", "4", "5"]);
});
