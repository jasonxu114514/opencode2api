import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BUILTIN_GITHUB_REPOS,
  BUILTIN_PROXY_LIST_URLS,
  BUILTIN_SUBSCRIPTION_URLS,
  buildSeedManifest,
  classifySeedLine,
  loadSeedFiles,
  parsePlainProxyLines,
} from "./sources.mjs";

test("built-in source catalog provides repos, subscription URLs, and plain proxy lists", () => {
  assert.ok(BUILTIN_GITHUB_REPOS.length >= 15);
  assert.ok(BUILTIN_SUBSCRIPTION_URLS.length >= 10);
  assert.ok(BUILTIN_PROXY_LIST_URLS.length >= 6);
  for (const entry of BUILTIN_PROXY_LIST_URLS) {
    assert.match(entry.url, /^https:\/\//);
    assert.ok(["http", "socks5"].includes(entry.scheme));
  }
});

test("parsePlainProxyLines normalizes ip:port lines and preserves valid proxy/tunnel URIs", () => {
  const input = [
    "# comment",
    "198.51.100.10:8080",
    "198.51.100.10:8080",
    "socks5://203.0.113.2:1080",
    "vless://id@example.test:443#n1",
    "bad-line",
    "198.51.100.11:99999",
    "[2001:db8::1]:3128",
  ].join("\n");
  assert.deepEqual(parsePlainProxyLines(input, "http"), [
    "http://198.51.100.10:8080",
    "socks5://203.0.113.2:1080",
    "vless://id@example.test:443#n1",
    "http://[2001:db8::1]:3128",
  ]);
  assert.deepEqual(parsePlainProxyLines("198.51.100.20:1080\n", "socks5"), [
    "socks5://198.51.100.20:1080",
  ]);
  assert.throws(() => parsePlainProxyLines("1.2.3.4:80", "ftp"), /unsupported plain proxy scheme/);
});

test("classifySeedLine and loadSeedFiles deduplicate repos and URLs while counting invalid lines", () => {
  assert.deepEqual(classifySeedLine("owner/repo"), { kind: "repo", value: "owner/repo" });
  assert.deepEqual(classifySeedLine("https://example.test/sub.txt#frag"), {
    kind: "url",
    value: "https://example.test/sub.txt",
  });
  assert.equal(classifySeedLine("# comment"), null);
  assert.equal(classifySeedLine("not a seed"), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "egress-core-sources-"));
  try {
    const f1 = path.join(dir, "a.txt");
    const f2 = path.join(dir, "b.txt");
    fs.writeFileSync(f1, "# header\nAlice/Subs\nhttps://example.test/one.txt\nbad line\n");
    fs.writeFileSync(f2, "alice/subs\nBob/Proxies\nhttps://example.test/one.txt#dup\nhttps://example.test/two.txt\n");

    const loaded = loadSeedFiles([f1, f2]);
    assert.deepEqual(loaded.repos, ["Alice/Subs", "Bob/Proxies"]);
    assert.deepEqual(loaded.urls, [
      "https://example.test/one.txt",
      "https://example.test/two.txt",
    ]);
    assert.equal(loaded.invalid, 1);

    const manifest = buildSeedManifest({ includeBuiltins: true, seedFiles: [f1, f2] });
    assert.equal(manifest.repos[0], "Alice/Subs");
    assert.ok(manifest.total > loaded.repos.length + loaded.urls.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
