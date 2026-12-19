// Dependency-free helpers for discovering, validating, and exporting free
// egress subscriptions. Everything here is deterministic and side-effect free.

const HTTP_PROTOCOLS = new Set(['http:', 'https:']);
const HEALTH_URL = 'http://www.gstatic.com/generate_204';

// Scraping every provider list on every start burns GitHub rate limits and
// re-fetches lists that cannot have changed. Re-scrape only when the prior
// report is missing/invalid, too few providers survived, or the interval
// elapsed. Unit tests exercise this gate without any network access.
export const DEFAULT_SCRAPE_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MAX_SCRAPE_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

const IMAGE_EXTENSION = /\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const HTML_EXTENSION = /\.(?:html?|xhtml)$/i;
const SUBSCRIPTION_EXTENSION = /\.(?:txt|ya?ml)$/i;

const BADGE_HOSTS = ['badgen.net', 'badge.fury.io', 'shields.io'];
const TELEGRAM_HOSTS = ['t.me', 'telegra.ph', 'telegram.dog', 'telegram.me', 'telegram.org'];
const HOST_KEYWORDS = new Set(['clash', 'mihomo', 'sub', 'trojan', 'vless', 'v2ray']);
const PATH_KEYWORDS = [
  'base64',
  'clash',
  'config',
  'hysteria',
  'mihomo',
  'sub',
  'trojan',
  'v2ray',
  'vless',
  'vmess',
];

const HTTP_URL_PATTERN = /https?:\/\/[^\s<>"'`\\]+/gi;
const URI_LINE_PATTERN = /^(?:ssr?|vmess|vless|trojan|hysteria2?|hy2|tuic|wg):\/\/\S/i;
const SUPPORTED_SS_METHODS = new Set([
  'aes-128-gcm',
  'aes-192-gcm',
  'aes-256-gcm',
  'aes-128-cfb',
  'aes-192-cfb',
  'aes-256-cfb',
  'aes-128-ctr',
  'aes-192-ctr',
  'aes-256-ctr',
  'rc4-md5',
  'rc4-md5-6',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
]);
// Plain "host:port" lines. Requiring a dotted host keeps YAML keys such as
// "mixed-port: 7890" from being mistaken for a proxy list.
const PLAIN_PROXY_PATTERN = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\[[0-9a-f:.]+\]|(?:[\w-]+\.)+[\w-]+):\d{1,5}$/i;

const IPV4_BLOCKED_RANGES = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/**
 * Decide whether an on-demand scrape should run. A missing or malformed
 * report always triggers a scrape; otherwise scraping is due when the prior
 * report has too few valid providers or is older than the interval. This is
 * pure: the caller owns the report read/write.
 * @param {unknown} report
 * @param {{now?: number|string|Date, minIntervalMs?: number, minProviders?: number}} [options]
 * @returns {boolean}
 */
export function shouldScrape(report, options = {}) {
  const {
    now = Date.now(),
    minIntervalMs = DEFAULT_SCRAPE_INTERVAL_MS,
    minProviders = 1,
  } = options;

  const at = timestampMs(now);
  if (!Number.isFinite(at)) throw new TypeError('now must be a valid timestamp');
  if (!Number.isSafeInteger(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > MAX_SCRAPE_INTERVAL_MS) {
    throw new TypeError(`minIntervalMs must be between 0 and ${MAX_SCRAPE_INTERVAL_MS}`);
  }
  if (!Number.isSafeInteger(minProviders) || minProviders < 0) {
    throw new TypeError('minProviders must be a non-negative integer');
  }

  if (!report || typeof report !== 'object' || Array.isArray(report)) return true;
  const timestamp = Date.parse(report.timestamp);
  if (!Number.isFinite(timestamp)) return true;

  const providers = Array.isArray(report.providers) ? report.providers.length : 0;
  if (providers < minProviders) return true;
  return at >= timestamp + minIntervalMs;
}

function timestampMs(value) {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : NaN;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

/**
 * Redact a URL for logging: keep scheme, host, and port only.
 * @param {string} raw
 * @returns {string}
 */
export function redactUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return '';
  }
  if (!url.host) return '';
  return `${url.protocol}//${url.host}/…`;
}

/**
 * Canonicalize an absolute (or base-relative) http(s) URL.
 * Fragments are dropped so equality means "same subscription".
 * @param {string} raw
 * @param {string} [base]
 * @returns {string|null}
 */
export function normalizeHttpUrl(raw, base = '') {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (!value) return null;
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim();
  value = trimTrailingPunctuation(value);
  if (!value) return null;

  let url;
  try {
    url = new URL(value);
  } catch {
    if (!base) return null;
    try {
      url = new URL(value, base);
    } catch {
      return null;
    }
  }
  if (!HTTP_PROTOCOLS.has(url.protocol)) return null;
  url.hash = '';
  return url.href;
}

/**
 * SSRF guard for remotely fetched subscription URLs.
 * @param {string} raw
 * @returns {boolean}
 */
export function isSafeRemoteUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    return false;
  }
  if (!HTTP_PROTOCOLS.has(url.protocol)) return false;

  let host = url.hostname.toLowerCase();
  if (!host) return false;

  if (host.startsWith('[') && host.endsWith(']')) {
    return isPublicIpv6(host.slice(1, -1));
  }

  host = host.replace(/\.+$/, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return false;
  }

  const ipv4 = parseIpv4(host);
  if (ipv4 !== null) return !isBlockedIpv4(ipv4);

  // Reject single-label hostnames (intranet names such as "router").
  return host.includes('.');
}

/**
 * Extract every unique absolute http(s) URL from text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractUrls(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = [];
  const seen = new Set();
  for (const match of text.matchAll(HTTP_URL_PATTERN)) {
    const normalized = normalizeHttpUrl(match[0]);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(normalized);
  }
  return found;
}

/**
 * Extract URLs that plausibly point at a proxy subscription.
 * @param {string} text
 * @param {string} [baseUrl]
 * @returns {string[]}
 */
export function extractSubscriptionCandidates(text, baseUrl = '') {
  if (typeof text !== 'string' || !text) return [];
  const base = typeof baseUrl === 'string' ? baseUrl : '';
  const urls = new Set(extractUrls(text));

  const add = (value) => {
    const normalized = normalizeHttpUrl(value, base);
    if (normalized) urls.add(normalized);
  };

  // Markdown inline links, reference definitions, autolinks, and HTML hrefs.
  for (const match of text.matchAll(/\]\(\s*(<[^>]*>|[^\s)]+)/g)) {
    let value = match[1];
    if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1);
    add(value);
  }
  for (const match of text.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)) add(match[1]);
  for (const match of text.matchAll(/<((?:https?:\/\/|\/)[^>\s]+)>/gi)) add(match[1]);
  for (const match of text.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) add(match[1]);

  const candidates = [];
  const seen = new Set();
  for (const url of urls) {
    if (seen.has(url) || !isLikelySubscriptionUrl(url)) continue;
    seen.add(url);
    candidates.push(url);
  }
  return candidates;
}

/**
 * Decode a base64 (including URL-safe and line-wrapped) UTF-8 payload.
 * Returns '' when the input is not printable base64.
 * @param {string} text
 * @returns {string}
 */
export function decodeBase64Text(text) {
  if (typeof text !== 'string') return '';
  const compact = text.replace(/\s+/g, '');
  if (compact.length < 4 || compact.length % 4 === 1) return '';

  const normalized = compact.replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) return '';

  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  let decoded;
  try {
    decoded = Buffer.from(padded, 'base64').toString('utf8');
  } catch {
    return '';
  }
  if (!decoded || decoded.includes('\uFFFD')) return '';

  for (const char of decoded) {
    const code = char.codePointAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || code === 0x7f) return '';
  }
  return decoded;
}

/**
 * Classify a response body as a subscription format.
 * Base64 payloads are decoded exactly once before classification.
 * @param {string} raw
 * @param {string} [contentType]
 * @returns {{kind: 'clash'|'uri-list'|'plain'|'html'|'empty'|'unknown', proxyCount: number, encoded: boolean}}
 */
export function classifySubscription(raw, contentType = '') {
  const text = typeof raw === 'string' ? raw : '';
  const type = String(contentType || '').toLowerCase();
  if (type.includes('html')) {
    return { kind: 'html', proxyCount: 0, encoded: false };
  }

  const direct = detectSubscriptionFormat(text);
  if (direct.kind !== 'unknown' && direct.kind !== 'empty') {
    return { ...direct, encoded: false };
  }

  // Cap decoding at one level: detectSubscriptionFormat never decodes.
  const decoded = decodeBase64Text(text);
  if (decoded) {
    const inner = detectSubscriptionFormat(decoded);
    if (inner.kind !== 'unknown' && inner.kind !== 'empty') {
      return { ...inner, encoded: true };
    }
  }
  return { ...direct, encoded: false };
}

/**
 * Strip URI entries that mihomo cannot initialize. The public lists contain a
 * few obsolete ss ciphers whose presence aborts the whole provider pull.
 * @param {string} text
 * @returns {string}
 */
export function filterMihomoUriList(text) {
  if (typeof text !== 'string') return '';
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    if (line.startsWith('ss://') && isUnsupportedSsLine(line)) continue;
    if (line.startsWith('vmess://') && isUnsupportedVmessLine(line)) continue;
    out.push(line);
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

export const EXIT_GROUP_NAME = 'egress-pool';

/**
 * Build a mihomo config whose load-balance group fans out over every provider.
 * Providers with `type: 'file'` are already-materialized local URI lists;
 * `type: 'http'` providers are downloaded by mihomo.
 * @param {{providers?: Array<{name?: string, type?: string, url?: string, path?: string}>, mixedPort?: number, authentication?: string|string[], groupName?: string, bindAddress?: string, allowLan?: boolean}} [options]
 * @returns {string}
 */
export function buildMihomoConfig({
  providers = [],
  mixedPort = 7890,
  authentication = '',
  groupName = EXIT_GROUP_NAME,
  bindAddress = '127.0.0.1',
  allowLan = false,
} = {}) {
  const port = normalizePort(mixedPort);
  const group = typeof groupName === 'string' && groupName.trim() ? groupName.trim() : EXIT_GROUP_NAME;
  const bind = typeof bindAddress === 'string' && bindAddress.trim() ? bindAddress.trim() : '127.0.0.1';
  const auth = normalizeAuthentication(authentication);
  const entries = normalizeProviders(providers);

  const lines = [
    `mixed-port: ${port}`,
    `bind-address: ${yamlScalar(bind)}`,
    `allow-lan: ${allowLan ? 'true' : 'false'}`,
  ];
  if (auth.length > 0) {
    lines.push('authentication:');
    for (const value of auth) lines.push(`  - ${yamlScalar(value)}`);
  }
  lines.push('mode: rule', 'log-level: warning');

  lines.push('proxy-providers:');
  for (const provider of entries) {
    lines.push(`  ${yamlScalar(provider.name)}:`);
    lines.push(`    type: ${provider.type}`);
    if (provider.type === 'http') {
      lines.push(`    url: ${yamlScalar(provider.url)}`);
      lines.push('    interval: 86400');
    }
    lines.push(`    path: ${yamlScalar(provider.path)}`);
    lines.push('    health-check:');
    lines.push('      enable: true');
    lines.push(`      url: ${yamlScalar(HEALTH_URL)}`);
    lines.push('      interval: 300');
    lines.push('      timeout: 5000');
    lines.push('      expected-status: 204');
  }

  lines.push('proxy-groups:');
  lines.push(`  - name: ${yamlScalar(group)}`);
  lines.push('    type: load-balance');
  lines.push('    strategy: round-robin');
  lines.push(`    use: [${entries.map((provider) => yamlScalar(provider.name)).join(', ')}]`);
  lines.push(`    url: ${yamlScalar(HEALTH_URL)}`);
  lines.push('    interval: 300');
  lines.push('rules:');
  lines.push(`  - ${yamlScalar(`MATCH,${group}`)}`);
  return `${lines.join('\n')}\n`;
}

/**
 * Build the single-line pool proxy entry pointing at the local mihomo.
 * @param {{mixedPort?: number, authentication?: string, host?: string}} [options]
 * @returns {string}
 */
export function buildPoolEntry({ mixedPort = 7890, authentication = '', host = '127.0.0.1' } = {}) {
  const port = normalizePort(mixedPort);
  const userinfo = encodeUserInfo(authentication);
  const auth = userinfo ? `${userinfo}@` : '';
  const rawHost = typeof host === 'string' && host.trim() ? host.trim() : '127.0.0.1';
  const targetHost = rawHost.includes(':') && !rawHost.startsWith('[') ? `[${rawHost}]` : rawHost;
  return `http://${auth}${targetHost}:${port}#pool\n`;
}

/**
 * Lowercase a human-readable label into a mihomo-friendly token.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeName(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64);
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function trimTrailingPunctuation(value) {
  let result = value;
  const punctuation = '.,;:!?\'"*';
  while (result.length > 0) {
    const last = result[result.length - 1];
    if (punctuation.includes(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(result, ')') > countChar(result, '(')) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(result, ']') > countChar(result, '[')) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(result, '}') > countChar(result, '{')) {
      result = result.slice(0, -1);
      continue;
    }
    break;
  }
  return result;
}

function countChar(value, char) {
  let count = 0;
  for (const current of value) if (current === char) count += 1;
  return count;
}

function isLikelySubscriptionUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!isSafeRemoteUrl(raw)) return false;

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const path = url.pathname;
  if (IMAGE_EXTENSION.test(path)) return false;
  if (HTML_EXTENSION.test(path)) return false;
  if (BADGE_HOSTS.some((badge) => host === badge || host.endsWith(`.${badge}`))) return false;
  if (TELEGRAM_HOSTS.some((telegram) => host === telegram || host.endsWith(`.${telegram}`))) return false;

  if (host === 'github.com' && !/\/(?:raw|blob|releases)(?:\/|$)/i.test(path)) return false;
  if (host === 'raw.githubusercontent.com' || host === 'gist.githubusercontent.com') return true;

  const haystack = `${path}${url.search}`.toLowerCase();
  // "ss" is too noisy as a substring; only accept it as a standalone token.
  if (/(?:^|[^a-z0-9])ss(?:[^a-z0-9]|$)/.test(haystack)) return true;
  if (PATH_KEYWORDS.some((keyword) => haystack.includes(keyword))) return true;
  if (SUBSCRIPTION_EXTENSION.test(path)) return true;
  if (HOST_KEYWORDS.has(host.split('.')[0])) return true;
  return false;
}

function detectSubscriptionFormat(text) {
  const cleaned = text.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return { kind: 'empty', proxyCount: 0 };
  if (looksLikeHtml(cleaned)) return { kind: 'html', proxyCount: 0 };

  const clash = countClashProxies(cleaned);
  if (clash.found) return { kind: 'clash', proxyCount: clash.count };

  const uriCount = countUriLines(cleaned);
  if (uriCount > 0) return { kind: 'uri-list', proxyCount: uriCount };

  const plainCount = countPlainLines(cleaned);
  if (plainCount > 0) return { kind: 'plain', proxyCount: plainCount };

  return { kind: 'unknown', proxyCount: 0 };
}

function looksLikeHtml(text) {
  const head = text.slice(0, 2048);
  return (
    /<!doctype\s+html/i.test(head) ||
    /<html[\s>]/i.test(head) ||
    /<head[\s>]/i.test(head) ||
    /<body[\s>]/i.test(head)
  );
}

function countClashProxies(text) {
  let found = false;
  let count = 0;
  let inProxies = false;

  for (const line of text.split(/\r?\n/)) {
    if (!found) {
      if (/^proxies\s*:\s*(?:\[\s*\])?\s*(?:#.*)?$/.test(line)) {
        found = true;
        inProxies = true;
      }
      continue;
    }
    if (!inProxies) break;
    if (/^[^\s#]/.test(line)) {
      inProxies = false;
      break;
    }
    if (/^\s+-\s+name\s*:/.test(line)) count += 1;
  }

  return { found, count };
}

function countUriLines(text) {
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    if (!URI_LINE_PATTERN.test(line)) continue;
    seen.add(line);
  }
  return seen.size;
}

function isUnsupportedSsLine(line) {
  if (line.toLowerCase().includes('chacha20-poly1305')) return true;
  const body = line.slice('ss://'.length).split('#', 1)[0];
  const at = body.lastIndexOf('@');
  if (at < 0) return false;
  const userinfo = body.slice(0, at).split('?', 1)[0];
  const decoded = decodeBase64Text(userinfo);
  if (!decoded) return true;
  const method = decoded.split(':', 1)[0].trim().toLowerCase();
  return !SUPPORTED_SS_METHODS.has(method);
}

function isUnsupportedVmessLine(line) {
  const payload = line.slice('vmess://'.length).split('#', 1)[0];
  const decoded = decodeBase64Text(payload);
  if (!decoded) return false;
  try {
    const vmess = JSON.parse(decoded);
    const security = vmess?.scy;
    return security == null || security === '' || String(security).toLowerCase() === 'null';
  } catch {
    return false;
  }
}

function countPlainLines(text) {
  const seen = new Set();
  let lines = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    lines += 1;
    if (!PLAIN_PROXY_PATTERN.test(line)) return 0;
    seen.add(line);
  }
  return lines > 0 ? seen.size : 0;
}

function normalizeProviders(providers) {
  const list = Array.isArray(providers) ? providers : [];
  const entries = [];
  const used = new Set();

  for (let index = 0; index < list.length; index += 1) {
    const provider = list[index];
    if (!provider || typeof provider !== 'object') continue;
    const type = provider.type === 'file' ? 'file' : 'http';
    const url = type === 'http' && typeof provider.url === 'string' ? provider.url : '';
    if (type === 'http' && !url) continue;

    const baseName =
      typeof provider.name === 'string' && provider.name.trim()
        ? provider.name.trim()
        : `provider-${index + 1}`;
    let name = baseName;
    for (let suffix = 2; used.has(name); suffix += 1) name = `${baseName}-${suffix}`;
    used.add(name);

    const fallbackPath = `./providers/${sanitizeName(name) || `provider-${index + 1}`}.yaml`;
    const path =
      typeof provider.path === 'string' && provider.path ? provider.path : fallbackPath;
    entries.push({ name, type, url, path });
  }
  return entries;
}

function normalizeAuthentication(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => typeof item === 'string' && item.length > 0);
  }
  return typeof value === 'string' && value.length > 0 ? [value] : [];
}

function encodeUserInfo(value) {
  if (typeof value !== 'string' || !value) return '';
  const separator = value.indexOf(':');
  if (separator === -1) return encodeURIComponent(value);
  const user = encodeURIComponent(value.slice(0, separator));
  const password = encodeURIComponent(value.slice(separator + 1));
  return `${user}:${password}`;
}

function yamlScalar(value) {
  return JSON.stringify(String(value));
}

function normalizePort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 7890;
}

function parseIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  if (parts.some((part) => part > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isBlockedIpv4(ip) {
  return IPV4_BLOCKED_RANGES.some(([block, bits]) => {
    const base = parseIpv4(block);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  });
}

function isPublicIpv6(host) {
  const groups = expandIpv6(host);
  if (!groups) return false;

  // IPv4-mapped and IPv4-compatible forms defer to the IPv4 guard.
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0 || groups[5] === 0xffff)) {
    const embedded = ((groups[6] << 16) | groups[7]) >>> 0;
    return !isBlockedIpv4(embedded);
  }
  if (groups.every((group) => group === 0)) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;

  // fc00::/7 (unique local) and fe80::/10 (link local).
  if ((groups[0] & 0xfe00) === 0xfc00) return false;
  if ((groups[0] & 0xffc0) === 0xfe80) return false;
  return true;
}

function expandIpv6(host) {
  let value = host.toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  if (!/^[0-9a-f:.]+$/.test(value)) return null;

  const halves = value.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return Number.NaN;
    return Number.parseInt(part, 16);
  };

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const leftGroups = left.map(parse);
  const rightGroups = right.map(parse);
  if ([...leftGroups, ...rightGroups].some(Number.isNaN)) return null;

  if (halves.length === 2) {
    const fill = 8 - leftGroups.length - rightGroups.length;
    if (fill < 0) return null;
    return [...leftGroups, ...Array(fill).fill(0), ...rightGroups];
  }
  return leftGroups.length === 8 ? leftGroups : null;
}
