import test from "node:test";
import assert from "node:assert/strict";
import {
  EXIT_GROUP_NAME,
  SLOT_MAX,
  SLOT_MIN,
  buildBootstrapSpec,
  buildSlotSpec,
  classifyConfig,
  classifyLiveConfig,
  decodeSubscription,
  hostNftRuleset,
  namespaceRoutePlan,
  renderCandidateFile,
  renderFacadeConfig,
  renderMihomoConfig,
  renderProbeConfig,
  renderUpstreamFile,
} from "./lib.mjs";

test("classifyConfig accepts tunnel outbounds and rejects plain proxy endpoints", () => {
  const accepted = [
    ["vless://id@example.test:443#one", "vless"],
    ["vmess://eyJhZGQiOiJleGFtcGxlLnRlc3QifQ==", "vmess"],
    ["trojan://pass@example.test:443", "trojan"],
    ["ss://method:pass@example.test:8388", "ss"],
    ["hysteria2://pass@example.test:443", "hysteria2"],
    ["HY2://pass@example.test:443", "hy2"],
    ["tuic://id:pass@example.test:443", "tuic"],
    ["wireguard://key@example.test:51820", "wireguard"],
  ];
  for (const [uri, protocol] of accepted) {
    assert.deepEqual(classifyConfig(uri), { eligible: true, protocol }, uri);
  }

  for (const uri of [
    "http://user:pass@example.test:8080",
    "https://example.test:443",
    "socks5://user:pass@example.test:1080",
    "socks://user:pass@example.test:1080",
    "ftp://example.test:21",
    "",
    "   ",
    "vless://id@example.test:443\nvless://id2@example.test:443",
  ]) {
    const result = classifyConfig(uri);
    assert.equal(result.eligible, false, uri);
    assert.equal(typeof result.reason, "string");
  }
});

test("decodeSubscription handles base64 and plain URI lists", () => {
  const uris = [
    "vless://a@example.test:443#one",
    "ss://b@example.test:8388#two",
    "hysteria2://c@example.test:443#three",
  ];
  const encoded = Buffer.from(uris.join("\n")).toString("base64");
  assert.deepEqual(decodeSubscription(encoded), uris);
  assert.deepEqual(decodeSubscription(`\n${uris.join("\r\n")}\n\n`), uris);
  assert.deepEqual(decodeSubscription(""), []);
});

test("buildSlotSpec allocates isolated per-slot identities and private paths", () => {
  assert.equal(SLOT_MIN, 1);
  assert.equal(SLOT_MAX, 5);
  const stateDir = "/tmp/egress-core-test";
  const one = buildSlotSpec(1, { stateDir });
  const two = buildSlotSpec(2, { stateDir });
  assert.equal(one.slot, 1);
  assert.equal(one.nsName, "o2slot-1");
  assert.equal(one.hostVeth, "o2h1");
  assert.equal(one.slotVeth, "o2s1");
  assert.equal(one.nftTable, "o2slot_1");
  assert.equal(one.subnet, "10.200.1.0/30");
  assert.equal(one.hostIp, "10.200.1.1");
  assert.equal(one.slotIp, "10.200.1.2");
  assert.equal(one.underlayMark, "0x7777");
  assert.equal(one.underlayTable, 100);
  assert.ok(one.hostVeth.length <= 15 && one.slotVeth.length <= 15);
  assert.notEqual(one.subnet, two.subnet);
  assert.notEqual(one.nsName, two.nsName);
  assert.ok(one.mihomoDir.startsWith(stateDir));
  assert.equal(one.mihomoDir.includes(".."), false);
  for (const bad of [0, 6, 1.5, "1", null]) {
    assert.throws(() => buildSlotSpec(bad, { stateDir }));
  }
  assert.throws(() => buildSlotSpec(1, {}));
});

test("buildBootstrapSpec allocates short unique names and a dedicated bypass subnet", () => {
  const a = buildBootstrapSpec("a1b2c3");
  const b = buildBootstrapSpec("d4e5f6");
  assert.equal(a.nsName, "o2boot-a1b2c3");
  assert.equal(a.hostVeth, "o2bha1b2c3");
  assert.equal(a.slotVeth, "o2bsa1b2c3");
  assert.equal(a.nftTable, "o2boot_a1b2c3");
  assert.ok(a.hostVeth.length <= 15 && a.slotVeth.length <= 15);
  assert.match(a.subnet, /^10\.210\.\d+\.0\/30$/);
  assert.notEqual(a.subnet, b.subnet);
  assert.notEqual(a.nsName, b.nsName);
  assert.match(
    hostNftRuleset(a, { iface: "eth0" }),
    /iifname "o2bha1b2c3" meta mark set 0x00002024/
  );
  for (const bad of ["", "../bad", "ABC", "a", "a1b2c3d4"]) {
    assert.throws(() => buildBootstrapSpec(bad));
  }
});

test("classifyLiveConfig accepts tunnel and proxy configs with distinct kinds", () => {
  const tunnel = classifyLiveConfig("vless://id@example.test:443#one");
  assert.deepEqual(tunnel, { ok: true, kind: "tunnel", protocol: "vless" });
  const proxy = classifyLiveConfig("socks5://user:pass@example.test:1080");
  assert.deepEqual(proxy, { ok: true, kind: "proxy", protocol: "socks5" });
  const httpProxy = classifyLiveConfig("http://user:pass@example.test:8080");
  assert.deepEqual(httpProxy, { ok: true, kind: "proxy", protocol: "http" });
  for (const bad of ["", "   ", "ftp://example.test:21", "vless://a@example.test:1\nvless://b@example.test:2"]) {
    const result = classifyLiveConfig(bad);
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, "string");
  }
});

test("renderCandidateFile and renderProbeConfig build a mixed-only candidate probe", () => {
  assert.equal(
    renderCandidateFile("  socks5://user:pass@example.test:1080  "),
    "socks5://user:pass@example.test:1080\n"
  );
  assert.throws(() => renderCandidateFile("ftp://example.test:21"));
  const config = renderProbeConfig(18081);
  assert.match(config, /^mixed-port: 18081$/m);
  assert.match(config, /^bind-address: 127\.0\.0\.1$/m);
  assert.match(config, /^allow-lan: false$/m);
  assert.match(config, /path: \.\/candidate\.yaml/);
  assert.match(config, /name: candidate/);
  assert.match(config, /MATCH,candidate/);
  assert.equal(/^\s*tun:/m.test(config), false);
  assert.equal(/interface-name/.test(config), false);
  assert.equal(/routing-mark/.test(config), false);
  assert.equal(/dns-hijack/.test(config), false);
  for (const bad of [0, 1.5, 70000, "18081"]) {
    assert.throws(() => renderProbeConfig(bad));
  }
});

test("renderFacadeConfig binds a proxy-only listener for slot and direct facades", () => {
  const config = renderFacadeConfig(18081, {
    bindAddress: "10.200.2.2",
    allowLan: true,
  });
  assert.match(config, /^mixed-port: 18081$/m);
  assert.match(config, /^bind-address: 10\.200\.2\.2$/m);
  assert.match(config, /^allow-lan: true$/m);
  assert.match(config, /^mode: rule$/m);
  assert.match(config, /^ipv6: false$/m);
  assert.match(config, /^proxy-providers:$/m);
  assert.match(config, /path: \.\/candidate\.yaml/);
  assert.match(config, /name: candidate/);
  assert.match(config, /MATCH,candidate/);
  assert.equal(/^\s+tun:/m.test(config), false);
  assert.equal(/interface-name/.test(config), false);
  assert.equal(/routing-mark/.test(config), false);
  assert.equal(/external-controller/.test(config), false);
  const direct = renderFacadeConfig(18082);
  assert.match(direct, /^bind-address: 127\.0\.0\.1$/m);
  assert.match(direct, /^allow-lan: false$/m);
  for (const bad of [0, 1.5, 70000, "18081"]) {
    assert.throws(() => renderFacadeConfig(bad));
  }
  assert.throws(() => renderFacadeConfig(18081, { bindAddress: "10.200.2.2;bad" }));
});

test("renderMihomoConfig binds TUN to slot veth with fail-closed routing and strict DNS", () => {
  assert.equal(EXIT_GROUP_NAME, "egress-pool");
  const spec = buildSlotSpec(1, { stateDir: "/tmp/egress-core-test" });
  const secret = "a".repeat(48);
  const config = renderMihomoConfig(spec, {
    secret,
    nameservers: ["1.1.1.1", "8.8.8.8"],
  });
  assert.match(config, /^mixed-port: 7890$/m);
  assert.match(config, /^bind-address: 0\.0\.0\.0$/m);
  assert.match(config, /^external-controller: 0\.0\.0\.0:9090$/m);
  assert.match(config, /^secret: a{48}$/m);
  assert.match(config, /^interface-name: o2s1$/m);
  assert.match(config, /^routing-mark: 30583$/m);
  assert.match(config, /^ipv6: false$/m);
  assert.match(config, /^\s+enable: true$/m);
  assert.match(config, /^\s+auto-route: true$/m);
  assert.match(config, /^\s+auto-detect-interface: true$/m);
  assert.match(config, /^\s+strict-route: true$/m);
  assert.match(config, /^\s+-\s+any:53$/m);
  assert.match(config, /^\s+-\s+1\.1\.1\.1$/m);
  assert.match(config, /^\s+-\s+8\.8\.8\.8$/m);
  assert.match(config, /path: \.\/bootstrap-upstream\.yaml/);
  assert.match(config, /name: egress-pool/);
  assert.match(config, /type: select/);
  assert.match(config, /-\s+MATCH,egress-pool/);
  assert.equal(config.includes("://"), false);
  assert.throws(() => renderMihomoConfig(spec, { secret: "short" }));
  assert.throws(() => renderMihomoConfig(spec, { secret: "z".repeat(48) }));
});

test("renderUpstreamFile writes one trimmed tunnel URI and rejects proxy or multi-line input", () => {
  assert.equal(
    renderUpstreamFile("  vless://id@example.test:443#one  \n"),
    "vless://id@example.test:443#one\n"
  );
  for (const bad of [
    "http://user:pass@example.test:8080",
    "socks5://user:pass@example.test:1080",
    "vless://a@example.test:443\nvless://b@example.test:443",
    "",
  ]) {
    assert.throws(() => renderUpstreamFile(bad));
  }
});

test("hostNftRuleset marks slot ingress before Throne and masquerades the slot subnet", () => {
  const spec = buildSlotSpec(3, { stateDir: "/tmp/egress-core-test" });
  const rules = hostNftRuleset(spec, { iface: "eth0" });
  assert.match(rules, /table inet o2slot_3 \{/);
  assert.match(rules, /hook prerouting priority dstnat - 2/);
  assert.match(rules, /iifname "o2h3" meta mark set 0x00002024/);
  assert.match(rules, /hook postrouting priority srcnat/);
  assert.match(rules, /oifname "eth0" ip saddr 10\.200\.3\.0\/30 masquerade/);
  assert.equal(rules.includes("o2h1"), false);
});

test("hostNftRuleset throne mode marks 0x2023 and masquerades via throne-tun (mandate Change-3)", () => {
  const spec = buildSlotSpec(3, { stateDir: "/tmp/egress-core-test" });
  const rules = hostNftRuleset(spec, { iface: "eth0", egressMode: "throne" });
  assert.match(rules, /iifname "o2h3" meta mark set 0x00002023/);
  assert.match(rules, /oifname "throne-tun" ip saddr 10\.200\.3\.0\/30 masquerade/);
  assert.equal(rules.includes("0x00002024"), false);
  assert.equal(rules.includes('oifname "eth0"'), false);
  // custom throne iface honored
  const custom = hostNftRuleset(spec, { iface: "eth0", egressMode: "throne", throneIface: "throne9" });
  assert.match(custom, /oifname "throne9" ip saddr 10\.200\.3\.0\/30 masquerade/);
  // invalid mode rejected
  assert.throws(() => hostNftRuleset(spec, { iface: "eth0", egressMode: "nope" }), /egressMode/);
});

test("namespaceRoutePlan keeps apps fail-closed while giving marked mihomo traffic an underlay route", () => {
  const spec = buildSlotSpec(2, { stateDir: "/tmp/egress-core-test" });
  const plan = namespaceRoutePlan(spec);
  assert.deepEqual(plan.route, [
    "route", "add", "table", "100", "default", "via", "10.200.2.1", "dev", "o2s2",
  ]);
  assert.deepEqual(plan.rule, [
    "rule", "add", "fwmark", spec.underlayMark, "table", "100", "priority", "100",
  ]);
  const joined = [...plan.route, ...plan.rule].join(" ");
  assert.equal(plan.route.includes("table"), true);
  assert.equal(new RegExp(`route add default via`).test(joined), false);
});
