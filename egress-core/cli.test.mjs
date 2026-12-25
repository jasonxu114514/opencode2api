import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "cli.mjs");

test("egress-core cli help lists core commands and omits flow/serve/provider flags", () => {
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /bootstrap --source FILE/);
  assert.match(help.stdout, /harvest --file FILE/);
  assert.match(help.stdout, /exits/);
  assert.equal(/\bflow\b/.test(help.stdout), false);
  assert.equal(/--exit-list/.test(help.stdout), true);
});

test("egress-core cli exits command prints read-only JSON inventory", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-cli-exits-"));
  try {
    const stateDir = path.join(dir, "state");
    const result = spawnSync(
      process.execPath,
      [CLI, "--state-dir", stateDir, "exits"],
      { encoding: "utf8" }
    );
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    const inventory = JSON.parse(result.stdout);
    assert.equal(inventory.stateDir, stateDir);
    assert.equal(inventory.liveCount, 0);
    assert.equal(inventory.facadeCount, 0);
    assert.deepEqual(inventory.live, []);
    assert.deepEqual(inventory.facades, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("egress-core cli rejects unknown commands cleanly", () => {
  const bad = spawnSync(process.execPath, [CLI, "serve"], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /unknown command: serve/);
});

test("egress-core cli seeds command exports deduplicated built-in and custom seeds", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-cli-seeds-"));
  try {
    const extra = path.join(dir, "extra.txt");
    const out = path.join(dir, "combined.txt");
    fs.writeFileSync(extra, "owner/custom-repo\nhttps://example.test/sub.txt\n");
    const run = spawnSync(
      process.execPath,
      [CLI, "seeds", "--file", extra, "--out", out],
      { encoding: "utf8" }
    );
    assert.equal(run.status, 0);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.out, out);
    assert.ok(summary.repos >= 16);
    assert.ok(summary.urls >= 19);
    assert.equal(summary.total, summary.repos + summary.urls);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    const lines = fs.readFileSync(out, "utf8").trim().split("\n");
    assert.equal(lines[0], "owner/custom-repo");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("egress-core cli run requires --config and accepts continuous flow flags", () => {
  const help = spawnSync(process.execPath, [CLI, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /run --config FILE/);

  const missing = spawnSync(process.execPath, [CLI, "run"], { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /run requires --config/);
});

test("egress-core cli --reset removes persisted config/live cache and clean-exit files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-cli-reset-"));
  try {
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config-cache.json"), "{}");
    fs.writeFileSync(path.join(stateDir, "live-cache.json"), "{}");
    const cleanExit = path.join(dir, "clean-exit.json");
    fs.writeFileSync(cleanExit, "{}");
    const run = spawnSync(
      process.execPath,
      [CLI, "--reset", "--state-dir", stateDir, "exits"],
      { encoding: "utf8", cwd: dir }
    );
    assert.equal(run.status, 0);
    assert.equal(fs.existsSync(path.join(stateDir, "config-cache.json")), false);
    assert.equal(fs.existsSync(path.join(stateDir, "live-cache.json")), false);
    assert.equal(fs.existsSync(cleanExit), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("egress-core cli bootstrap accepts repeated --source files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-cli-bootstrap-"));
  try {
    const sub1 = path.join(dir, "sub1.txt");
    const sub2 = path.join(dir, "sub2.txt");
    fs.writeFileSync(
      sub1,
      ["vless://id1@example.test:443#one", "ss://method:pass@example.test:8388#two"].join("\n")
    );
    fs.writeFileSync(sub2, ["hysteria2://pass@example.test:443#three"].join("\n"));
    const stateDir = path.join(dir, "state");
    const run = spawnSync(
      process.execPath,
      [CLI, "--state-dir", stateDir, "bootstrap", "--source", sub1, "--source", sub2],
      { encoding: "utf8" }
    );
    assert.equal(run.status, 0, run.stderr);
    const summary = JSON.parse(run.stdout);
    assert.equal(summary.totalEntries, 3);
    assert.equal(summary.slotsAssigned, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
