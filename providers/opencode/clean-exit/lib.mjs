// Pure, dependency-free helpers for the clean-exit oracle.
//
// A "clean" exit means the native-free broker completed a real upstream
// request through that exit: the broker returned HTTP 200 with a non-empty
// assistant text. Everything else is either "burned" (429 / quota) or
// "unknown" (timeout, transport failure, malformed response, ...). This module
// has no I/O and no network so the tests can run offline.

import { isIP } from 'node:net';

export const POOL_VERSION = 2;
export const GROUP_NAME = 'egress-pool';
export const DEFAULT_MODEL = 'deepseek-v4.1-flash-free';
export const SCAN_MODELS = Object.freeze([DEFAULT_MODEL, 'muse-ember-1.1-free']);
export const DEFAULT_CONTROLLER = 'http://127.0.0.1:17893';
export const DEFAULT_PROXY = 'http://127.0.0.1:17892';
export const NATIVE_FREE_URL_ENV = 'NATIVE_FREE_URL';
export const NATIVE_FREE_API_KEY_ENV = 'NATIVE_FREE_API_KEY';
export const DEFAULT_OUT = './clean-exit.json';
export const DEFAULT_TIMEOUT_MS = 180_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 900_000;
export const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const DEFAULT_TTLS = Object.freeze({
  clean: 6 * 60 * 60 * 1000,
  burned: 60 * 60 * 1000,        // 1 hour — burned IPs reusable quickly
  unknown: 15 * 60 * 1000,
});

export const DEFAULT_SCAN_LIMIT = 5;
export const MAX_SCAN_LIMIT = 100;
export const DEFAULT_SCAN_CONCURRENCY = 1;
export const MAX_SCAN_CONCURRENCY = 8;
export const DEFAULT_VALIDATION_FACTOR = 10;
export const MAX_ACTIVE_IPS = 10_000;
export const SCAN_ORDERS = Object.freeze(['first', 'random']);
const SCAN_ORDER_SET = new Set(SCAN_ORDERS);

export const STATUSES = Object.freeze(['clean', 'burned', 'unknown']);
const STATUS_SET = new Set(STATUSES);

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,159}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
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

function isoOrNull(value) {
  const ms = timestampMs(value);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toISOString();
  } catch {
    return null;
  }
}

/**
 * Validate a literal IP address (IPv4 or IPv6).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidIp(value) {
  return typeof value === 'string' && value.length <= 64 && isIP(value) !== 0;
}

/**
 * Trim an exit-IP response body and accept it only when it is exactly one IP.
 * @param {unknown} value
 * @returns {string}
 */
export function parseExitIp(value) {
  if (typeof value !== 'string') return '';
  const ip = value.trim();
  if (!ip || ip.length > 64) return '';
  return isValidIp(ip) ? ip : '';
}

/**
 * A mihomo node name may contain spaces, pipes, and non-ASCII. Reject empty,
 * overlong, and control-character names; otherwise preserve it byte-for-byte
 * so it can be matched against the controller's `all` list.
 * @param {unknown} value
 * @returns {string}
 */
export function validateNodeName(value) {
  if (typeof value !== 'string' || value.length > 512) return '';
  if (!value.trim() || CONTROL_CHARACTERS.test(value)) return '';
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateModel(value) {
  if (typeof value !== 'string') return '';
  const model = value.trim();
  if (!MODEL_PATTERN.test(model)) return '';
  return model;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateSecret(value) {
  if (typeof value !== 'string' || value.length > 8192 || !value.trim()) return '';
  if (/[\u0000\r\n]/.test(value)) return '';
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateProxyAuth(value) {
  if (value === '' || value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > 4096) return '';
  if (/[\u0000\r\n]/.test(value)) return '';
  return value;
}

/**
 * Optional native-free broker bearer key. Empty disables local auth.
 * @param {unknown} value
 * @returns {string}
 */
export function validateApiKey(value) {
  return validateProxyAuth(value);
}

function validateHttpBase(value, label, protocols) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UsageError(`${label} must be a non-empty URL`);
  }
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    throw new UsageError(`${label} must be an absolute URL`);
  }
  if (!protocols.includes(url.protocol)) {
    throw new UsageError(`${label} must use ${protocols.join(' or ')}`);
  }
  if (!url.hostname) throw new UsageError(`${label} must include a host`);
  if (url.username || url.password) {
    throw new UsageError(`${label} must not embed credentials (use --secret/--proxy-auth)`);
  }
  if (url.search || url.hash) {
    throw new UsageError(`${label} must not contain a query or fragment`);
  }
  return url.href.replace(/\/$/, '');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateControllerUrl(value) {
  return validateHttpBase(value, '--controller', ['http:', 'https:']);
}

/**
 * The native-free broker is a local HTTP service. Require an explicit base URL
 * (or NATIVE_FREE_URL) so a missing native path fails clearly before any work.
 * @param {unknown} value
 * @returns {string}
 */
export function validateNativeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UsageError(
      `--native is required (${NATIVE_FREE_URL_ENV} may be set instead): native-free broker base URL`,
    );
  }
  return validateHttpBase(value, '--native', ['http:', 'https:']);
}

/**
 * The mihomo mixed listener speaks HTTP CONNECT; HTTPS proxies are not
 * implemented, so fail closed instead of leaking proxy credentials.
 * @param {unknown} value
 * @returns {string}
 */
export function validateProxyUrl(value) {
  const normalized = validateHttpBase(value, '--proxy', ['http:']);
  const url = new URL(normalized);
  if (url.pathname !== '/') {
    throw new UsageError('--proxy must point at the proxy root, without a path');
  }
  return normalized;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function validateOutPath(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new UsageError('--out must be a non-empty path');
  }
  if (/[\u0000\r\n]/.test(value)) {
    throw new UsageError('--out must not contain control characters');
  }
  return value;
}

function parseIntegerOption(name, raw, min, max) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new UsageError(`${name} must be an integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

/**
 * Parse CLI arguments without touching the environment, files, or network.
 * `--help` short-circuits before any validation so it can never probe.
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<string, any>}
 */
export function parseArgs(argv, env = {}) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  if (args.includes('--help') || args.includes('-h')) return { help: true };

  const options = {
    node: '',
    model: DEFAULT_MODEL,
    controller: DEFAULT_CONTROLLER,
    native:
      typeof env[NATIVE_FREE_URL_ENV] === 'string' ? env[NATIVE_FREE_URL_ENV] : '',
    apiKey:
      typeof env[NATIVE_FREE_API_KEY_ENV] === 'string'
        ? env[NATIVE_FREE_API_KEY_ENV]
        : '',
    secret: typeof env.MIHOMO_SECRET === 'string' ? env.MIHOMO_SECRET : '',
    proxy: DEFAULT_PROXY,
    proxyAuth:
      typeof env.CLEAN_EXIT_PROXY_AUTH === 'string' ? env.CLEAN_EXIT_PROXY_AUTH : '',
    out: DEFAULT_OUT,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    cleanTtlMs: DEFAULT_TTLS.clean,
    burnedTtlMs: DEFAULT_TTLS.burned,
    unknownTtlMs: DEFAULT_TTLS.unknown,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      throw new UsageError(`unexpected argument: ${arg}`);
    }

    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    let value;
    if (equals === -1) {
      index += 1;
      if (index >= args.length) throw new UsageError(`${name} requires a value`);
      value = args[index];
    } else {
      value = arg.slice(equals + 1);
    }

    switch (name) {
      case '--node':
        options.node = value;
        break;
      case '--model':
        options.model = value;
        break;
      case '--controller':
        options.controller = value;
        break;
      case '--native':
        options.native = value;
        break;
      case '--api-key':
        options.apiKey = value;
        break;
      case '--secret':
        options.secret = value;
        break;
      case '--proxy':
        options.proxy = value;
        break;
      case '--proxy-auth':
        options.proxyAuth = value;
        break;
      case '--out':
        options.out = value;
        break;
      case '--timeout-ms':
        options.timeoutMs = parseIntegerOption(
          name,
          value,
          MIN_TIMEOUT_MS,
          MAX_TIMEOUT_MS,
        );
        break;
      case '--clean-ttl-ms':
        options.cleanTtlMs = parseIntegerOption(name, value, 0, MAX_TTL_MS);
        break;
      case '--burned-ttl-ms':
        options.burnedTtlMs = parseIntegerOption(name, value, 0, MAX_TTL_MS);
        break;
      case '--unknown-ttl-ms':
        options.unknownTtlMs = parseIntegerOption(name, value, 0, MAX_TTL_MS);
        break;
      default:
        throw new UsageError(`unknown option: ${name}`);
    }
  }

  const node = validateNodeName(options.node);
  if (!node) {
    throw new UsageError(
      '--node must be a non-empty mihomo node name (<=512 chars, no control characters)',
    );
  }
  const model = validateModel(options.model);
  if (!model) throw new UsageError('--model is not a valid provider/model name');
  const secret = validateSecret(options.secret);
  if (!secret) throw new UsageError('--secret is required (or set MIHOMO_SECRET)');

  options.node = node;
  options.model = model;
  options.secret = secret;
  options.native = validateNativeUrl(options.native);
  options.apiKey = validateApiKey(options.apiKey);
  options.controller = validateControllerUrl(options.controller);
  options.proxy = validateProxyUrl(options.proxy);
  options.proxyAuth = validateProxyAuth(options.proxyAuth);
  options.out = validateOutPath(options.out);

  if (options.burnedTtlMs >= options.cleanTtlMs) {
    throw new UsageError('--burned-ttl-ms must be shorter than --clean-ttl-ms');
  }

  return options;
}

/**
 * Parse batch-scanner arguments without touching the environment, files, or
 * network. `--help` short-circuits before any validation so it can never
 * probe. Repeatable `--node` values are preserved in order; deduplication is
 * part of candidate selection.
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<string, any>}
 */
export function parseScanArgs(argv, env = {}) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  if (args.includes('--help') || args.includes('-h')) return { help: true };

  const options = {
    nodes: [],
    model: DEFAULT_MODEL,
    controller: DEFAULT_CONTROLLER,
    native:
      typeof env[NATIVE_FREE_URL_ENV] === 'string' ? env[NATIVE_FREE_URL_ENV] : '',
    apiKey:
      typeof env[NATIVE_FREE_API_KEY_ENV] === 'string'
        ? env[NATIVE_FREE_API_KEY_ENV]
        : '',
    secret: typeof env.MIHOMO_SECRET === 'string' ? env.MIHOMO_SECRET : '',
    proxy: DEFAULT_PROXY,
    proxyAuth:
      typeof env.CLEAN_EXIT_PROXY_AUTH === 'string' ? env.CLEAN_EXIT_PROXY_AUTH : '',
    out: DEFAULT_OUT,
    limit: DEFAULT_SCAN_LIMIT,
    concurrency: DEFAULT_SCAN_CONCURRENCY,
    order: 'first',
    ifNeeded: false,
    activeIPs: 1,
    validationFactor: DEFAULT_VALIDATION_FACTOR,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    cleanTtlMs: DEFAULT_TTLS.clean,
    burnedTtlMs: DEFAULT_TTLS.burned,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      throw new UsageError(`unexpected argument: ${arg}`);
    }

    const equals = arg.indexOf('=');
    const name = equals === -1 ? arg : arg.slice(0, equals);
    if (name === '--if-needed') {
      if (equals !== -1) throw new UsageError('--if-needed does not take a value');
      options.ifNeeded = true;
      continue;
    }
    let value;
    if (equals === -1) {
      index += 1;
      if (index >= args.length) throw new UsageError(`${name} requires a value`);
      value = args[index];
    } else {
      value = arg.slice(equals + 1);
    }

    switch (name) {
      case '--node':
        options.nodes.push(value);
        break;
      case '--model':
        options.model = value;
        break;
      case '--controller':
        options.controller = value;
        break;
      case '--native':
        options.native = value;
        break;
      case '--api-key':
        options.apiKey = value;
        break;
      case '--secret':
        options.secret = value;
        break;
      case '--proxy':
        options.proxy = value;
        break;
      case '--proxy-auth':
        options.proxyAuth = value;
        break;
      case '--out':
        options.out = value;
        break;
      case '--limit':
        options.limit = parseIntegerOption(name, value, 1, MAX_SCAN_LIMIT);
        break;
      case '--concurrency':
        options.concurrency = parseIntegerOption(
          name,
          value,
          1,
          MAX_SCAN_CONCURRENCY,
        );
        break;
      case '--order':
        options.order = value;
        break;
      case '--if-needed':
        options.ifNeeded = true;
        break;
      case '--active-ips':
        options.activeIPs = parseIntegerOption(name, value, 1, MAX_ACTIVE_IPS);
        break;
      case '--validation-factor':
        options.validationFactor = parseIntegerOption(name, value, 1, 100);
        break;
      case '--timeout-ms':
        options.timeoutMs = parseIntegerOption(
          name,
          value,
          MIN_TIMEOUT_MS,
          MAX_TIMEOUT_MS,
        );
        break;
      case '--clean-ttl-ms':
        options.cleanTtlMs = parseIntegerOption(name, value, 0, MAX_TTL_MS);
        break;
      case '--burned-ttl-ms':
        options.burnedTtlMs = parseIntegerOption(name, value, 0, MAX_TTL_MS);
        break;
      default:
        throw new UsageError(`unknown option: ${name}`);
    }
  }

  if (!SCAN_ORDER_SET.has(options.order)) {
    throw new UsageError(`--order must be ${SCAN_ORDERS.join(' or ')}`);
  }

  const nodes = [];
  for (const raw of options.nodes) {
    const node = validateNodeName(raw);
    if (!node) {
      throw new UsageError(
        '--node must be a non-empty mihomo node name (<=512 chars, no control characters)',
      );
    }
    nodes.push(node);
  }

  let model;
  if (options.model === 'all') {
    model = 'all';
  } else {
    model = validateModel(options.model);
    if (!model) throw new UsageError('--model is not a valid provider/model name');
  }
  const secret = validateSecret(options.secret);
  if (!secret) throw new UsageError('--secret is required (or set MIHOMO_SECRET)');

  options.nodes = nodes;
  options.model = model;
  options.models = model === 'all' ? [...SCAN_MODELS] : [model];
  options.secret = secret;
  options.native = validateNativeUrl(options.native);
  options.apiKey = validateApiKey(options.apiKey);
  options.controller = validateControllerUrl(options.controller);
  options.proxy = validateProxyUrl(options.proxy);
  options.proxyAuth = validateProxyAuth(options.proxyAuth);
  options.out = validateOutPath(options.out);

  if (options.burnedTtlMs >= options.cleanTtlMs) {
    throw new UsageError('--burned-ttl-ms must be shorter than --clean-ttl-ms');
  }

  return options;
}

/**
 * @param {unknown} status
 * @param {{cleanTtlMs?: number, burnedTtlMs?: number, unknownTtlMs?: number}} [overrides]
 * @returns {number}
 */
export function ttlForStatus(status, overrides = {}) {
  if (!STATUS_SET.has(status)) throw new TypeError(`invalid status: ${status}`);
  const key = `${status}TtlMs`;
  const value = overrides[key] === undefined ? DEFAULT_TTLS[status] : overrides[key];
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${key} must be a non-negative integer`);
  }
  return value;
}

/**
 * True when an entry is malformed or its verifiedAt + ttlMs is in the past.
 * @param {{verifiedAt?: unknown, ttlMs?: unknown}} entry
 * @param {number|string|Date} [now]
 * @returns {boolean}
 */
export function isEntryExpired(entry, now = Date.now()) {
  const at = timestampMs(now);
  const verified = timestampMs(entry?.verifiedAt);
  const ttl = entry?.ttlMs;
  if (!Number.isFinite(at) || !Number.isFinite(verified)) return true;
  if (!Number.isSafeInteger(ttl) || ttl < 0) return true;
  return at >= verified + ttl;
}

function canonicalEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const ip = parseExitIp(entry.ip);
  const node = validateNodeName(entry.node);
  const model = validateModel(entry.model);
  const verifiedAt = isoOrNull(entry.verifiedAt);
  const ttlMs = entry.ttlMs;
  if (!ip || !node || !model || !verifiedAt) return null;
  if (!STATUS_SET.has(entry.status)) return null;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) return null;
  return { ip, node, status: entry.status, verifiedAt, ttlMs, model };
}

function poolKey(entry) {
  return `${entry.ip}|${entry.model}`;
}

/**
 * Build one canonical pool entry. Throws on invalid input so a bad judgement
 * can never overwrite the pool with unvalidated data.
 * @param {{ip: unknown, node: unknown, status: unknown, model: unknown,
 *          verifiedAt?: unknown, ttlMs?: unknown}} input
 * @returns {{ip: string, node: string, status: string, verifiedAt: string,
 *            ttlMs: number, model: string}}
 */
export function buildPoolEntry(input = {}) {
  const verifiedAt = input.verifiedAt === undefined ? Date.now() : input.verifiedAt;
  const ttlMs = input.ttlMs === undefined ? ttlForStatus(input.status) : input.ttlMs;
  const entry = canonicalEntry({
    ip: input.ip,
    node: input.node,
    status: input.status,
    verifiedAt,
    ttlMs,
    model: input.model,
  });
  if (!entry) throw new TypeError('invalid pool entry');
  return entry;
}

/**
 * @param {number|string|Date} [now]
 * @returns {{version: number, updatedAt: string, nodes: Record<string, object>}}
 */
export function createPool(now = Date.now()) {
  const updatedAt = isoOrNull(now);
  if (!updatedAt) throw new TypeError('now must be a valid timestamp');
  return { version: POOL_VERSION, updatedAt, nodes: {} };
}

function sortNodes(nodes) {
  const sorted = {};
  for (const ip of Object.keys(nodes).sort()) sorted[ip] = nodes[ip];
  return sorted;
}

/**
 * Accept a parsed pool file, drop unknown fields, malformed entries, and
 * expired entries. Version 2 keys entries by `<ip>|<model>`; legacy version 1
 * files keyed by `<ip>` are read and upgraded to version 2. Anything with the
 * wrong shape becomes an empty pool.
 * @param {unknown} raw
 * @param {number|string|Date} [now]
 * @returns {{version: number, updatedAt: string, nodes: Record<string, object>}}
 */
export function normalizePool(raw, now = Date.now()) {
  const at = timestampMs(now);
  if (!Number.isFinite(at)) throw new TypeError('now must be a valid timestamp');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createPool(at);
  if (raw.version !== 1 && raw.version !== POOL_VERSION) return createPool(at);
  if (!raw.nodes || typeof raw.nodes !== 'object' || Array.isArray(raw.nodes)) {
    return createPool(at);
  }

  const updatedAt = isoOrNull(raw.updatedAt) || new Date(at).toISOString();
  const legacy = raw.version === 1;
  const nodes = {};
  for (const key of Object.keys(raw.nodes)) {
    const entry = canonicalEntry(raw.nodes[key]);
    if (!entry) continue;
    if (legacy ? entry.ip !== key : poolKey(entry) !== key) continue;
    if (isEntryExpired(entry, at)) continue;
    nodes[poolKey(entry)] = entry;
  }
  return { version: POOL_VERSION, updatedAt, nodes: sortNodes(nodes) };
}

/**
 * Pure read-modify-write for several entries at once: keep every unexpired
 * entry and add/replace each supplied entry by exit IP and model. An expired
 * supplied entry removes that `(ip, model)` entry. The caller is responsible
 * for the atomic file rename.
 * @param {unknown} pool
 * @param {unknown[]} entries
 * @param {number|string|Date} [now]
 * @returns {{version: number, updatedAt: string, nodes: Record<string, object>}}
 */
export function mergePoolEntries(pool, entries, now = Date.now()) {
  const at = timestampMs(now);
  if (!Number.isFinite(at)) throw new TypeError('now must be a valid timestamp');
  if (!Array.isArray(entries)) throw new TypeError('entries must be an array');
  const base = normalizePool(pool, at);

  const nodes = { ...base.nodes };
  for (const input of entries) {
    const canonical = canonicalEntry(input);
    if (!canonical) throw new TypeError('invalid pool entry');
    const key = poolKey(canonical);
    if (isEntryExpired(canonical, at)) {
      delete nodes[key];
    } else {
      nodes[key] = canonical;
    }
  }

  return {
    version: POOL_VERSION,
    updatedAt: new Date(at).toISOString(),
    nodes: sortNodes(nodes),
  };
}

/**
 * Pure read-modify-write: keep every unexpired entry and add/replace one.
 * The caller is responsible for the atomic file rename.
 * @param {unknown} pool
 * @param {unknown} entry
 * @param {number|string|Date} [now]
 * @returns {{version: number, updatedAt: string, nodes: Record<string, object>}}
 */
export function mergePoolEntry(pool, entry, now = Date.now()) {
  return mergePoolEntries(pool, [entry], now);
}

/**
 * Pick at most `limit` nodes that still need a judgement. A node is excluded
 * when the pool already has an unexpired entry for it (matched by node name or
 * exit IP), regardless of status: a fresh clean entry is still usable and a
 * burned/unknown entry is spent. When `model` is given only entries for that
 * model count; otherwise entries for any model cover the candidate. Group and
 * explicit node lists are deduplicated; malformed group entries are counted
 * and dropped, while malformed or unknown explicit `nodes` fail closed.
 * @param {{groupNodes?: unknown[], pool?: unknown, nodes?: unknown[],
 *          model?: string, limit?: number, now?: number|string|Date,
 *          order?: 'first'|'random', rng?: () => number}} [options]
 * @returns {{candidates: string[], stats: Record<string, number|boolean|string>}}
 */
export function selectScanCandidates(options = {}) {
  const {
    groupNodes,
    pool = null,
    nodes = [],
    model,
    limit = DEFAULT_SCAN_LIMIT,
    now = Date.now(),
    order = 'first',
    rng = Math.random,
  } = options;

  if (!Array.isArray(groupNodes)) throw new TypeError('groupNodes must be an array');
  if (!Array.isArray(nodes)) throw new TypeError('nodes must be an array');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT) {
    throw new TypeError(`limit must be between 1 and ${MAX_SCAN_LIMIT}`);
  }
  if (!SCAN_ORDER_SET.has(order)) {
    throw new TypeError(`order must be ${SCAN_ORDERS.join(' or ')}`);
  }
  if (typeof rng !== 'function') throw new TypeError('rng must be a function');
  const at = timestampMs(now);
  if (!Number.isFinite(at)) throw new TypeError('now must be a valid timestamp');

  let scopedModel = '';
  if (model !== undefined && model !== null && model !== 'all') {
    scopedModel = validateModel(model);
    if (!scopedModel) throw new TypeError('model must be a valid model id');
  }

  const group = [];
  const groupSet = new Set();
  let groupMalformed = 0;
  let groupDuplicates = 0;
  for (const raw of groupNodes) {
    const name = validateNodeName(raw);
    if (!name) {
      groupMalformed += 1;
      continue;
    }
    if (groupSet.has(name)) {
      groupDuplicates += 1;
      continue;
    }
    groupSet.add(name);
    group.push(name);
  }

  const normalized = normalizePool(pool, at);
  const coveredByStatus = { clean: new Set(), burned: new Set(), unknown: new Set() };
  const coveredIps = new Set();
  for (const entry of Object.values(normalized.nodes)) {
    if (scopedModel && entry.model !== scopedModel) continue;
    coveredByStatus[entry.status].add(entry.node);
    coveredIps.add(entry.ip);
  }
  const covered = new Set([
    ...coveredByStatus.clean,
    ...coveredByStatus.burned,
    ...coveredByStatus.unknown,
  ]);

  const requested = [];
  const requestedSet = new Set();
  let requestedDuplicates = 0;
  for (const raw of nodes) {
    const name = validateNodeName(raw);
    if (!name) {
      throw new UsageError(
        '--node must be a non-empty mihomo node name (<=512 chars, no control characters)',
      );
    }
    if (requestedSet.has(name)) {
      requestedDuplicates += 1;
      continue;
    }
    if (!groupSet.has(name)) {
      throw new UsageError(`node is not in mihomo group ${GROUP_NAME}: ${name}`);
    }
    requestedSet.add(name);
    requested.push(name);
  }

  const explicit = nodes.length > 0;
  const base = explicit ? requested : group;
  const eligible = base.filter((name) => !covered.has(name) && !coveredIps.has(name));

  let ordered = eligible.slice();
  if (order === 'random') {
    for (let index = ordered.length - 1; index > 0; index -= 1) {
      const value = rng();
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value >= 1) {
        throw new TypeError('rng must return a number in [0, 1)');
      }
      const swap = Math.floor(value * (index + 1));
      [ordered[index], ordered[swap]] = [ordered[swap], ordered[index]];
    }
  }

  const candidates = ordered.slice(0, limit);
  return {
    candidates,
    stats: {
      groupTotal: groupNodes.length,
      groupValid: group.length,
      groupMalformed,
      groupDuplicates,
      explicit,
      requestedTotal: nodes.length,
      requestedValid: requested.length,
      requestedDuplicates,
      coveredClean: coveredByStatus.clean.size,
      coveredBurned: coveredByStatus.burned.size,
      coveredUnknown: coveredByStatus.unknown.size,
      coveredTotal: covered.size,
      eligible: eligible.length,
      selected: candidates.length,
      limit,
      order,
    },
  };
}

/**
 * Number of validated clean exits the pool should keep for a number of exits
 * actively carrying traffic. The default 10x margin absorbs a burst of 429s
 * without letting the pool shrink to the number of in-flight leases.
 * @param {number} activeIPs
 * @param {number} [factor]
 * @returns {number}
 */
export function validationTarget(activeIPs, factor = DEFAULT_VALIDATION_FACTOR) {
  if (!Number.isSafeInteger(activeIPs) || activeIPs < 0 || activeIPs > MAX_ACTIVE_IPS) {
    throw new TypeError(`activeIPs must be between 0 and ${MAX_ACTIVE_IPS}`);
  }
  if (!Number.isSafeInteger(factor) || factor < 1 || factor > 100) {
    throw new TypeError('factor must be between 1 and 100');
  }
  return activeIPs * factor;
}

/**
 * True only while the pool has fewer clean validated exits than the 10x
 * active-IP target. active 0 means no demand, so no validation is forced.
 * @param {number} cleanCount
 * @param {number} activeIPs
 * @param {number} [factor]
 * @returns {boolean}
 */
export function needsValidation(cleanCount, activeIPs, factor = DEFAULT_VALIDATION_FACTOR) {
  if (!Number.isSafeInteger(cleanCount) || cleanCount < 0) {
    throw new TypeError('cleanCount must be a non-negative integer');
  }
  return cleanCount < validationTarget(activeIPs, factor);
}

/**
 * Select only validated, unexpired clean entries for the data plane. Unlike
 * `normalizePool`, this is a read-only projection: burned, unknown, malformed,
 * and expired entries never appear. Ties on IP sort by node name.
 * @param {unknown} pool
 * @param {number|string|Date} [now]
 * @returns {object[]}
 */
export function selectCleanEntries(pool, now = Date.now()) {
  const normalized = normalizePool(pool, now);
  return Object.values(normalized.nodes)
    .filter((entry) => entry.status === 'clean')
    .sort((a, b) => {
      if (a.ip !== b.ip) return a.ip < b.ip ? -1 : 1;
      if (a.node !== b.node) return a.node < b.node ? -1 : 1;
      if (a.model !== b.model) return a.model < b.model ? -1 : 1;
      return 0;
    });
}

/**
 * @param {unknown} pool
 * @param {number|string|Date} [now]
 * @returns {number}
 */
export function cleanEntryCount(pool, now = Date.now()) {
  return selectCleanEntries(pool, now).length;
}

/**
 * Count verdicts and operational failures for one scan. A result counts as a
 * judgement only when its `status` is one of `clean`, `burned`, or `unknown`;
 * anything else (missing status, `failed: true`, null) is a failure.
 * @param {Array<{status?: unknown, failed?: unknown}>} results
 * @param {{startedAt?: number|string|Date, finishedAt?: number|string|Date}} [options]
 * @returns {{selected: number, judged: number, clean: number, burned: number,
 *            unknown: number, failed: number, durationMs: number}}
 */
export function summarizeScanResults(results, options = {}) {
  if (!Array.isArray(results)) throw new TypeError('results must be an array');

  const summary = {
    selected: results.length,
    judged: 0,
    clean: 0,
    burned: 0,
    unknown: 0,
    failed: 0,
  };
  for (const result of results) {
    if (result && result.failed !== true && STATUS_SET.has(result.status)) {
      summary.judged += 1;
      summary[result.status] += 1;
    } else {
      summary.failed += 1;
    }
  }

  const startedAt = timestampMs(options.startedAt);
  const finishedAt = timestampMs(options.finishedAt);
  summary.durationMs =
    Number.isFinite(startedAt) && Number.isFinite(finishedAt) && finishedAt >= startedAt
      ? finishedAt - startedAt
      : 0;
  return summary;
}

/**
 * Map a scan summary to the documented scan exit status. A run that stored at
 * least one verdict succeeds (0) even when some candidates were unreachable --
 * public egress nodes die often, so "some judges failed" is expected, not a
 * failed run. A run with no selected candidates is vacuous success (0), and
 * exit 1 only when candidates were selected but no verdict could be stored.
 *
 * @param {{selected?: unknown, judged?: unknown}} summary
 * @returns {0|1}
 */
export function scanExitCode(summary) {
  if (!summary || typeof summary !== 'object') throw new TypeError('summary must be an object');
  if (!summary.selected) return 0;
  return summary.judged > 0 ? 0 : 1;
}

const BURN_PATTERNS = [
  /free usage limit/i,
  /\bquota\b/i,
  /\busage limit (?:reached|exceeded)\b/i,
  /\b429\b/,
  /\btoo many requests\b/i,
  /\brate[- ]?limit(?:ed| exceeded)?\b/i,
];

/**
 * @param {unknown} output
 * @returns {boolean}
 */
export function hasBurnMarker(output) {
  const value = String(output ?? '');
  return BURN_PATTERNS.some((pattern) => pattern.test(value));
}

function contentFromChoice(choice) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) return '';
  const message = choice.message || choice.delta;
  if (!message || typeof message !== 'object' || Array.isArray(message)) return '';
  return typeof message.content === 'string' ? message.content : '';
}

function parseSsePayloads(body) {
  const chunks = [];
  let malformed = 0;
  for (const rawLine of String(body ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const value = JSON.parse(payload);
      if (value && typeof value === 'object' && !Array.isArray(value)) chunks.push(value);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { chunks, malformed };
}

/**
 * Parse one native-free chat response body. The broker collapses upstream SSE
 * to a `chat.completion` for non-streaming clients when possible, but it
 * forwards SSE unchanged when collapse fails, so both shapes are accepted.
 * @param {unknown} body
 * @param {unknown} [contentType]
 * @returns {{text: string, chunks: number, malformed: number, sse: boolean}}
 */
export function parseNativeResponse(body, contentType = '') {
  const raw = typeof body === 'string' ? body : '';
  const looksSse =
    /text\/event-stream/i.test(String(contentType ?? '')) ||
    /(^|\n)\s*data:/.test(raw);

  if (looksSse) {
    const { chunks, malformed } = parseSsePayloads(raw);
    let text = '';
    for (const chunk of chunks) {
      if (Array.isArray(chunk.choices)) {
        for (const choice of chunk.choices) text += contentFromChoice(choice);
      }
    }
    return { text, chunks: chunks.length, malformed, sse: true };
  }

  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return { text: '', chunks: 0, malformed: raw.trim() ? 1 : 0, sse: false };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { text: '', chunks: 0, malformed: 1, sse: false };
  }
  let text = '';
  let chunks = 0;
  if (Array.isArray(value.choices)) {
    chunks = value.choices.length;
    for (const choice of value.choices) text += contentFromChoice(choice);
  }
  return { text, chunks, malformed: 0, sse: false };
}

/**
 * Classify a native-free broker response. The contract is deliberately strict:
 * - clean  only for HTTP 200 plus non-empty assistant text;
 * - burned for HTTP 429 or a quota/usage-limit marker anywhere in the body;
 * - unknown for timeouts, transport failures, overflow, other statuses, or an
 *   empty/malformed 200 body.
 * @param {{status?: number|null, body?: string, contentType?: string,
 *          timedOut?: boolean, overflow?: boolean, networkError?: unknown}} result
 * @returns {{status: 'clean'|'burned'|'unknown', reason: string, text: string,
 *            chunks: number, malformed: number}}
 */
export function classifyNativeResult(result = {}) {
  const body = typeof result.body === 'string' ? result.body : '';
  const parsed = parseNativeResponse(body, result.contentType);
  const common = {
    text: parsed.text,
    chunks: parsed.chunks,
    malformed: parsed.malformed,
  };

  if (
    !result.timedOut &&
    !result.overflow &&
    !result.networkError &&
    result.status === 200 &&
    parsed.text.trim().length > 0
  ) {
    return {
      status: 'clean',
      reason: 'native broker returned 200 with non-empty text',
      ...common,
    };
  }

  if (result.status === 429 || hasBurnMarker(body)) {
    return {
      status: 'burned',
      reason: 'native broker reported 429 or a quota/usage limit',
      ...common,
    };
  }

  let reason;
  if (result.timedOut) reason = 'native request timed out';
  else if (result.overflow) reason = 'native response exceeded the capture limit';
  else if (result.networkError) reason = 'native request failed before a response';
  else if (result.status === null || result.status === undefined) {
    reason = 'native request did not return an HTTP status';
  } else if (result.status !== 200) {
    reason = `native broker returned HTTP ${result.status}`;
  } else {
    reason = 'native response contained no non-empty text';
  }

  return { status: 'unknown', reason, ...common };
}
