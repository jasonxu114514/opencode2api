import path from "node:path";

export const SLOT_MIN = 1;
export const SLOT_MAX = 5;
export const UNDERLAY_MARK = "0x7777";
export const UNDERLAY_MARK_DECIMAL = 0x7777;
export const UNDERLAY_TABLE = 100;
export const HOST_BYPASS_MARK = "0x00002024";
// MANDATE Change-3: mark that forces egress THROUGH Throne (host ip rule 9001:
// fwmark 0x2023 -> table 2022 -> throne-tun). Inverse of HOST_BYPASS_MARK.
export const HOST_THRONE_MARK = "0x00002023";
export const MIXED_PORT = 7890;
export const CONTROLLER_PORT = 9090;
export const EXIT_GROUP_NAME = "egress-pool";

const TUNNEL_SCHEMES = new Set([
  "vless",
  "vmess",
  "trojan",
  "ss",
  "ssr",
  "hysteria",
  "hysteria2",
  "hy2",
  "tuic",
  "wireguard",
  "wg",
]);

const PROXY_SCHEMES = new Set(["http", "https", "socks", "socks5", "socks5h"]);

export function classifyConfig(uri) {
  if (typeof uri !== "string") {
    return { eligible: false, reason: "config must be a string" };
  }
  const trimmed = uri.trim();
  if (!trimmed) {
    return { eligible: false, reason: "config is empty" };
  }
  if (/[\r\n]/.test(trimmed)) {
    return { eligible: false, reason: "config must contain exactly one line" };
  }
  const sep = trimmed.indexOf("://");
  if (sep <= 0) {
    return { eligible: false, reason: "config is not a URI" };
  }
  const protocol = trimmed.slice(0, sep).toLowerCase();
  if (!TUNNEL_SCHEMES.has(protocol)) {
    return { eligible: false, protocol, reason: `unsupported tunnel scheme: ${protocol}` };
  }
  return { eligible: true, protocol };
}

export function decodeSubscription(body) {
  if (typeof body !== "string") throw new TypeError("subscription body must be a string");
  const raw = body.trim();
  if (!raw) return [];
  let text = raw;
  if (!text.includes("://") && /^[A-Za-z0-9+/=\s]+$/.test(text)) {
    text = Buffer.from(text.replace(/\s+/g, ""), "base64").toString("utf8");
  }
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function classifyLiveConfig(uri) {
  if (typeof uri !== "string") return { ok: false, reason: "config must be a string" };
  const trimmed = uri.trim();
  if (!trimmed) return { ok: false, reason: "config is empty" };
  if (/[\r\n]/.test(trimmed)) {
    return { ok: false, reason: "config must contain exactly one line" };
  }
  const sep = trimmed.indexOf("://");
  if (sep <= 0) return { ok: false, reason: "config is not a URI" };
  const protocol = trimmed.slice(0, sep).toLowerCase();
  if (TUNNEL_SCHEMES.has(protocol)) return { ok: true, kind: "tunnel", protocol };
  if (PROXY_SCHEMES.has(protocol)) return { ok: true, kind: "proxy", protocol };
  return { ok: false, protocol, reason: `unsupported config scheme: ${protocol}` };
}

export function renderCandidateFile(uri) {
  const classified = classifyLiveConfig(uri);
  if (!classified.ok) throw new Error(classified.reason);
  return `${uri.trim()}\n`;
}

export function renderProbeConfig(port) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new RangeError("probe port must be an integer from 1024 to 65535");
  }
  return `mixed-port: ${port}
bind-address: 127.0.0.1
allow-lan: false
mode: rule
log-level: warning
ipv6: false
proxy-providers:
  candidate:
    type: file
    path: ./candidate.yaml
    health-check:
      enable: false
proxy-groups:
  - name: candidate
    type: select
    use:
      - candidate
rules:
  - MATCH,candidate
`;
}

export function renderFacadeConfig(port, options = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new RangeError("facade port must be an integer from 1024 to 65535");
  }
  const bindAddress = options.bindAddress ?? "127.0.0.1";
  assertSingleSafeToken(bindAddress, "bindAddress");
  const allowLan = Boolean(options.allowLan);
  return `mixed-port: ${port}
bind-address: ${bindAddress}
allow-lan: ${allowLan}
mode: rule
log-level: warning
ipv6: false
proxy-providers:
  candidate:
    type: file
    path: ./candidate.yaml
    health-check:
      enable: false
proxy-groups:
  - name: candidate
    type: select
    use:
      - candidate
rules:
  - MATCH,candidate
`;
}

export function buildBootstrapSpec(id) {
  if (typeof id !== "string" || !/^[0-9a-f]{4,6}$/.test(id)) {
    throw new TypeError("bootstrap id must be 4-6 lowercase hex characters");
  }
  const octet = (Number.parseInt(id.slice(0, 2), 16) % 254) + 1;
  return {
    id,
    nsName: `o2boot-${id}`,
    hostVeth: `o2bh${id}`,
    slotVeth: `o2bs${id}`,
    nftTable: `o2boot_${id}`,
    subnet: `10.210.${octet}.0/30`,
    hostIp: `10.210.${octet}.1`,
    slotIp: `10.210.${octet}.2`,
  };
}

export function buildSlotSpec(slot, options = {}) {
  if (!Number.isInteger(slot) || slot < SLOT_MIN || slot > SLOT_MAX) {
    throw new RangeError(`slot must be an integer from ${SLOT_MIN} to ${SLOT_MAX}`);
  }
  const { stateDir } = options;
  if (typeof stateDir !== "string" || !stateDir.trim()) {
    throw new TypeError("stateDir is required");
  }
  const root = path.resolve(stateDir);
  const mihomoDir = path.join(root, "slots", String(slot), "mihomo");
  return {
    slot,
    nsName: `o2slot-${slot}`,
    hostVeth: `o2h${slot}`,
    slotVeth: `o2s${slot}`,
    nftTable: `o2slot_${slot}`,
    subnet: `10.200.${slot}.0/30`,
    hostIp: `10.200.${slot}.1`,
    slotIp: `10.200.${slot}.2`,
    underlayMark: UNDERLAY_MARK,
    underlayTable: UNDERLAY_TABLE,
    mihomoDir,
    configPath: path.join(mihomoDir, "config.yaml"),
    upstreamPath: path.join(mihomoDir, "bootstrap-upstream.yaml"),
    pidPath: path.join(mihomoDir, "mihomo.pid"),
    logPath: path.join(mihomoDir, "mihomo.log"),
    mixedPort: MIXED_PORT,
    controllerPort: CONTROLLER_PORT,
  };
}

function assertSingleSafeToken(value, label) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_.:-]+$/.test(value)) {
    throw new TypeError(`${label} contains unsupported characters`);
  }
  return value;
}

export function renderUpstreamFile(uri) {
  const classified = classifyConfig(uri);
  if (!classified.eligible) throw new Error(classified.reason);
  return `${uri.trim()}\n`;
}

export function renderMihomoConfig(spec, options = {}) {
  const {
    secret,
    nameservers = ["1.1.1.1", "8.8.8.8"],
    groupName = EXIT_GROUP_NAME,
  } = options;
  if (typeof secret !== "string" || !/^[0-9a-f]{32,}$/.test(secret)) {
    throw new TypeError("secret must be at least 32 lowercase hex characters");
  }
  if (!Array.isArray(nameservers) || nameservers.length === 0) {
    throw new TypeError("nameservers must be a non-empty array");
  }
  for (const ns of nameservers) assertSingleSafeToken(ns, "nameserver");
  assertSingleSafeToken(spec.slotVeth, "slotVeth");
  const group = assertSingleSafeToken(groupName, "groupName");

  const dnsLines = nameservers.map((ns) => `    - ${ns}`).join("\n");
  return `mixed-port: ${spec.mixedPort}
bind-address: 0.0.0.0
allow-lan: false
mode: rule
log-level: warning
ipv6: false
interface-name: ${spec.slotVeth}
routing-mark: ${UNDERLAY_MARK_DECIMAL}
external-controller: 0.0.0.0:${spec.controllerPort}
secret: ${secret}
tun:
  enable: true
  stack: system
  auto-route: true
  auto-detect-interface: true
  strict-route: true
  dns-hijack:
    - any:53
dns:
  enable: true
  ipv6: false
  nameserver:
${dnsLines}
proxy-providers:
  bootstrap:
    type: file
    path: ./bootstrap-upstream.yaml
    health-check:
      enable: false
proxy-groups:
  - name: ${group}
    type: select
    use:
      - bootstrap
rules:
  - MATCH,${group}
`;
}

export function hostNftRuleset(spec, options = {}) {
  const iface = assertSingleSafeToken(options.iface ?? "eth0", "iface");
  assertSingleSafeToken(spec.hostVeth, "hostVeth");
  assertSingleSafeToken(spec.nftTable, "nftTable");
  if (!/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(spec.subnet)) {
    throw new TypeError("subnet is invalid");
  }
  // MANDATE Change-3: egressMode "throne" marks discovery/slot egress with
  // HOST_THONE_MARK (0x2023) so host ip rule 9001 routes it via table 2022 ->
  // throne-tun, and masquerades the slot subnet out the Throne interface.
  // Default ("bypass") keeps the legacy behavior: mark 0x2024 (avoid Throne)
  // and masquerade out `iface` (eth0/ISP).
  const egressMode = options.egressMode ?? "bypass";
  if (egressMode !== "bypass" && egressMode !== "throne") {
    throw new TypeError(`egressMode must be bypass or throne, got: ${egressMode}`);
  }
  const mark = egressMode === "throne" ? HOST_THRONE_MARK : HOST_BYPASS_MARK;
  const masqIface = egressMode === "throne" ? (options.throneIface ?? "throne-tun") : iface;
  return `table inet ${spec.nftTable} {
  chain pre {
    type filter hook prerouting priority dstnat - 2; policy accept;
    iifname "${spec.hostVeth}" meta mark set ${mark}
  }
  chain post {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "${masqIface}" ip saddr ${spec.subnet} masquerade
  }
}
`;
}

export function namespaceRoutePlan(spec) {
  return {
    route: [
      "route",
      "add",
      "table",
      String(spec.underlayTable),
      "default",
      "via",
      spec.hostIp,
      "dev",
      spec.slotVeth,
    ],
    rule: [
      "rule",
      "add",
      "fwmark",
      spec.underlayMark,
      "table",
      String(spec.underlayTable),
      "priority",
      "100",
    ],
  };
}
