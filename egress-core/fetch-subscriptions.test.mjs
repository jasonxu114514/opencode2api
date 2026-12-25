import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSubscriptionBody } from "./fetch-subscriptions.mjs";

test("normalizeSubscriptionBody: plain text URI list", () => {
  const body = [
    "vless://id@host:443?security=tls#a",
    "vmess://abc@host:443#b",
    "",
    "trojan://pw@host:443#c",
  ].join("\n");
  const uris = normalizeSubscriptionBody(body);
  assert.equal(uris.length, 3);
  assert.equal(uris[0], "vless://id@host:443?security=tls#a");
});

test("normalizeSubscriptionBody: base64 blob decodes to URIs", () => {
  const raw = "vless://id@host:443#a\nvmess://abc@host:443#b";
  const b64 = Buffer.from(raw).toString("base64");
  const uris = normalizeSubscriptionBody(b64);
  assert.equal(uris.length, 2);
  assert.equal(uris[0], "vless://id@host:443#a");
});

test("normalizeSubscriptionBody: base64url variant decodes", () => {
  const raw = "trojan://pw@host:443#c";
  const b64url = Buffer.from(raw).toString("base64url");
  const uris = normalizeSubscriptionBody(b64url);
  assert.equal(uris.length, 1);
  assert.equal(uris[0], "trojan://pw@host:443#c");
});

test("normalizeSubscriptionBody: clash yaml proxies block", () => {
  const body = [
    "proxies:",
    "  - {name: p1, type: vless, server: host1, port: 443}",
    "  - {name: p2, type: trojan, server: host2, port: 8443}",
    "  - {name: p3, type: ss, server: host3, port: 8388}",
  ].join("\n");
  const uris = normalizeSubscriptionBody(body);
  // vless + trojan normalized; ss has no scheme mapping in the normalizer.
  assert.ok(uris.length >= 2, `expected >=2 normalized uris, got ${uris.length}`);
  assert.ok(uris.some((u) => u.startsWith("vless://host1:443")));
  assert.ok(uris.some((u) => u.startsWith("trojan://host2:8443")));
});

test("normalizeSubscriptionBody: empty / junk returns []", () => {
  assert.deepEqual(normalizeSubscriptionBody(""), []);
  assert.deepEqual(normalizeSubscriptionBody("   "), []);
  assert.deepEqual(normalizeSubscriptionBody("<html>access denied</html>"), []);
  assert.deepEqual(normalizeSubscriptionBody(null), []);
});

test("normalizeSubscriptionBody: html error page is not a config list", () => {
  const body = "<html><body><h1>Access Denied</h1></body></html>";
  assert.deepEqual(normalizeSubscriptionBody(body), []);
});
