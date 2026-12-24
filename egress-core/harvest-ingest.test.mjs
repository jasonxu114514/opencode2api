import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalUri, configHash, nodeNameFor, ingestSource, ingestSources } from "./harvest-ingest.mjs";

function tmpFile(content) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ingest-")), "src.yaml");
  fs.writeFileSync(p, content);
  return p;
}

test("configHash is stable and ignores the #fragment", () => {
  const a = configHash("vless://id@host:443?security=tls#name-one");
  const b = configHash("vless://id@host:443?security=tls#name-two");
  assert.equal(a, b, "hash must ignore the fragment");
  const c = configHash("vless://id@host:443?security=none#name-one");
  assert.notEqual(a, c, "different query must hash differently");
});

test("canonicalUri strips the fragment and trims", () => {
  assert.equal(canonicalUri("  vless://id@host:443#frag  "), "vless://id@host:443");
  assert.equal(canonicalUri("vmess://abc"), "vmess://abc");
});

test("nodeNameFor always uses a unique hash-derived name (fragments collide)", () => {
  // Fragment display names are not used as node names: many subscription
  // configs share names like "US"/"美国" and mihomo dedupes same-named proxies.
  assert.match(nodeNameFor("vless://id@h:443#plain-name", 0), /^cand-[0-9a-f]{16}$/);
  // URL-encoded fragment decodes to emoji -> not safe ASCII -> hash name.
  const enc = "vless://id@h:443#%F0%9F%87%AB%F0%9F%87%AE";
  assert.match(nodeNameFor(enc, 0), /^cand-[0-9a-f]{16}$/);
  // Plain emoji fragment -> hash name.
  assert.match(nodeNameFor("vless://id@h:443#🔒", 0), /^cand-[0-9a-f]{16}$/);
  // No fragment -> hash name.
  assert.match(nodeNameFor("vless://id@h:443", 3), /^cand-[0-9a-f]{16}$/);
  // Two configs with the same fragment name get distinct node names.
  assert.notEqual(
    nodeNameFor("vless://a@h:443#US", 0),
    nodeNameFor("vless://b@h:443#US", 0),
  );
});

test("ingestSource dedupes by config hash across lines", () => {
  const p = tmpFile([
    "vless://id@host:443?security=tls#a",
    "vless://id@host:443?security=tls#b", // same config, different name -> dup
    "vless://other@host:443?security=tls#c",
  ].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 2);
  assert.equal(r.duplicates, 1);
});

test("ingestSource allowlist keeps only mihomo-loadable schemes", () => {
  const p = tmpFile([
    "vless://id@h:443#a",
    "vmess://abc@h:443#b",
    "trojan://pw@h:443#c",
    "hysteria2://pw@h:443#d",
    "hy2://pw@h:443#e",
    "socks5://203.0.113.10:1080#s",
    "http://203.0.113.11:8080#h",
    "ss://m:pw@h:443#f", // dropped (unsupported)
    "ssr://abc@h:443#g", // dropped
    "tuic://id@h:443#h", // dropped
    "https://example.com/page", // dropped (non-proxy)
    "anytls://id@h:443#i", // dropped
    "wireguard://key@h:51820#j", // dropped
  ].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 7, "vless/vmess/trojan/hysteria2/hy2/socks5/http kept");
  assert.equal(r.unsupported, 6, "ss/ssr/tuic/https/anytls/wireguard dropped");
});

test("ingestSource drops mihomo-poisonous hy2 (obfs without obfs-password)", () => {
  const p = tmpFile([
    "hysteria2://pw@h:443?obfs=salamander#no-pw", // poison: obfs but no password
    "hysteria2://pw@h:443?obfs=salamander&obfs-password=x#ok", // fine
    "hy2://pw@h:443?obfs=none#obfs-none-no-pw", // poison: obfs= present, no password
    "hy2://pw@h:443#no-obfs-param", // fine: no obfs= at all
  ].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 2, "only the two valid hy2 kept");
  assert.equal(r.unsupported, 2, "the two obfs-without-password dropped");
});

test("ingestSource drops placeholder/example endpoints", () => {
  const p = tmpFile([
    "vless://id@example.com:443#a",
    "hysteria2://secret@peer.example:443#b",
    "vless://real@host:443#c",
  ].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].uri, "vless://real@host:443#c");
});

test("ingestSource drops structurally-invalid URIs (no valid host:port)", () => {
  const p = tmpFile([
    "trojan://garbage#trunc",
    "vless://id@host:99999#badport",
    "vless://id@host:0#zeroport",
    "vless://real@host:443#ok",
  ].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].uri, "vless://real@host:443#ok");
});

test("ingestSource decodes HTML-encoded ampersands in stored URI", () => {
  const p = tmpFile("hysteria2://pw@h:443?obfs=salamander&amp;obfs-password=x#amp");
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 1);
  assert.equal(r.candidates[0].uri.includes("&amp;"), false, "&amp; must be decoded to &");
  assert.equal(r.candidates[0].uri.includes("&obfs-password=x"), true);
});

test("ingestSource keeps standard base64 vmess URIs (no literal host:port)", () => {
  // vmess://<base64 JSON with add+port> is the standard form; the host:port
  // regex must NOT reject it.
  const mkVmess = (add, port) => {
    const json = JSON.stringify({ v: "2", ps: "n", add, port: String(port), id: "x" });
    return "vmess://" + Buffer.from(json).toString("base64");
  };
  const p = tmpFile([mkVmess("host1.example", 443), mkVmess("host2.example", 8443)].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 2, "both valid base64 vmess URIs kept");
  assert.equal(r.unsupported, 0);
});

test("ingestSource drops malformed base64 vmess (no add/port)", () => {
  const badJson = "vmess://" + Buffer.from(JSON.stringify({ v: "2", ps: "n" })).toString("base64"); // no add/port
  const p = tmpFile([badJson, "vmess://not-base64-at-all!!!"].join("\n"));
  const r = ingestSource(p, {});
  assert.equal(r.candidates.length, 0, "malformed vmess dropped");
});

test("ingestSource limit caps candidates (early stop)", () => {
  const lines = [];
  for (let i = 0; i < 50; i++) lines.push(`vless://id${i}@host:443#n${i}`);
  const p = tmpFile(lines.join("\n"));
  const r = ingestSource(p, { limit: 10 });
  assert.equal(r.candidates.length, 10);
});

test("ingestSources skip slices past the first N candidates", () => {
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push(`vless://id${i}@host:443#n${i}`);
  const p = tmpFile(lines.join("\n"));
  const r = ingestSources([p], { skip: 5, limit: 10 });
  assert.equal(r.candidates.length, 10);
  assert.equal(r.candidates[0].uri, "vless://id5@host:443#n5");
});

test("ingestSources accumulates unsupported across sources", () => {
  const p1 = tmpFile("ss://a@h:443#x\nvless://id@h:443#y");
  const p2 = tmpFile("ssr://b@h:443#z\ntrojan://pw@h:443#w");
  const r = ingestSources([p1, p2], {});
  assert.equal(r.candidates.length, 2, "vless + trojan kept");
  assert.equal(r.unsupported, 2, "ss + ssr dropped");
});
