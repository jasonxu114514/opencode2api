import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodeSubscription } from "./lib.mjs";

export const DEFAULT_CONFIG_TTL_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_LIVE_TTL_MS = 30 * 60 * 1000;

function toMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new TypeError("now() must return a finite timestamp");
  return ms;
}

function positiveNumber(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be positive`);
  }
  return value;
}

export function configId(uri) {
  return crypto.createHash("sha256").update(uri.trim()).digest("hex");
}

function writePrivateJson(filePath, value) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new TypeError("cache path is required");
  }
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const tmp = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function readPrivateJson(filePath, kind) {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new TypeError("cache path is required");
  }
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) return null;
  const parsed = JSON.parse(fs.readFileSync(resolved, "utf8"));
  if (parsed.version !== 1 || parsed.kind !== kind || !Array.isArray(parsed.entries)) {
    throw new Error(`unsupported ${kind} file in ${resolved}`);
  }
  return parsed;
}

export class ConfigCache {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = positiveNumber(options.ttlMs ?? DEFAULT_CONFIG_TTL_MS, "ttlMs");
    this.entries = new Map();
    this.counters = { added: 0, refreshed: 0, expired: 0 };
  }

  nowMs() {
    return toMs(this.now());
  }

  add(uri, options = {}) {
    if (typeof uri !== "string") throw new TypeError("config URI must be a string");
    const trimmed = uri.trim();
    if (!trimmed) throw new TypeError("config URI is empty");
    if (/[\r\n]/.test(trimmed)) throw new TypeError("config URI must be one line");
    const nowMs = toMs(options.now ?? this.nowMs());
    const id = configId(trimmed);
    const existing = this.entries.get(id);
    if (existing) {
      existing.fetchedAt = nowMs;
      existing.expiresAt = nowMs + this.ttlMs;
      this.counters.refreshed += 1;
      return { added: false, refreshed: true, id, expiresAt: existing.expiresAt };
    }
    const entry = {
      id,
      uri: trimmed,
      fetchedAt: nowMs,
      expiresAt: nowMs + this.ttlMs,
    };
    this.entries.set(id, entry);
    this.counters.added += 1;
    return { added: true, refreshed: false, id, expiresAt: entry.expiresAt };
  }

  prune(nowMs = this.nowMs()) {
    for (const entry of [...this.entries.values()]) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(entry.id);
        this.counters.expired += 1;
      }
    }
  }

  countFresh(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return this.entries.size;
  }

  values() {
    return this.entries.values();
  }

  getFresh(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return [...this.entries.values()]
      .sort((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id))
      .map((entry) => ({ ...entry }));
  }

  refillFromFiles(files, options = {}) {
    if (!Array.isArray(files) || files.some((file) => typeof file !== "string" || !file.trim())) {
      throw new TypeError("files must be an array of non-empty paths");
    }
    const nowMs = toMs(options.now ?? this.nowMs());
    const seen = [];
    const unique = new Set();
    let added = 0;
    let refreshed = 0;
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const line of decodeSubscription(text)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        if (unique.has(trimmed)) continue;
        unique.add(trimmed);
        seen.push(trimmed);
        const result = this.add(trimmed, { now: nowMs });
        if (result.added) added += 1;
        else refreshed += 1;
      }
    }
    return {
      files: files.length,
      seen: seen.length,
      added,
      refreshed,
      uris: seen,
    };
  }

  getOrRefill(files, options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    const needsRefill = options.force === true || this.entries.size === 0;
    let refill = null;
    if (needsRefill) {
      if (!Array.isArray(files)) throw new TypeError("files must be an array");
      refill = this.refillFromFiles(files, { now: nowMs });
    }
    return {
      entries: this.getFresh({ now: nowMs }),
      refilled: needsRefill,
      refill,
    };
  }

  stats(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return {
      inCache: this.entries.size,
      ...this.counters,
    };
  }

  save(filePath) {
    const file = writePrivateJson(filePath, {
      version: 1,
      kind: "config-cache",
      ttlMs: this.ttlMs,
      entries: [...this.entries.values()],
    });
    return { file, entries: this.entries.size };
  }

  static load(filePath, options = {}) {
    const parsed = readPrivateJson(filePath, "config-cache");
    const cache = new ConfigCache({
      ...options,
      ttlMs: options.ttlMs ?? parsed?.ttlMs ?? DEFAULT_CONFIG_TTL_MS,
    });
    if (!parsed) return cache;
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        typeof entry.uri !== "string" ||
        typeof entry.fetchedAt !== "number" ||
        typeof entry.expiresAt !== "number"
      ) {
        continue;
      }
      cache.entries.set(entry.id, { ...entry });
    }
    cache.counters.added = cache.entries.size;
    return cache;
  }
}

export class LiveCache {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.ttlMs = positiveNumber(options.ttlMs ?? DEFAULT_LIVE_TTL_MS, "ttlMs");
    this.entries = new Map();
    this.counters = { added: 0, refreshed: 0, expired: 0 };
  }

  nowMs() {
    return toMs(this.now());
  }

  add(entry, options = {}) {
    if (!entry || typeof entry !== "object") {
      throw new TypeError("live entry must be an object");
    }
    if (typeof entry.id !== "string" || !entry.id.trim()) {
      throw new TypeError("live entry id is required");
    }
    if (typeof entry.exitIp !== "string" || !entry.exitIp.trim()) {
      throw new TypeError("live entry exitIp is required");
    }
    const proxyUrl =
      entry.proxyUrl ??
      (typeof entry.endpoint === "string" && entry.endpoint ? `http://${entry.endpoint}` : null);
    if (typeof proxyUrl !== "string" || !proxyUrl.trim()) {
      throw new TypeError("live entry proxyUrl or endpoint is required");
    }
    const nowMs = toMs(options.now ?? this.nowMs());
    const existing = this.entries.get(entry.id);
    const stored = {
      id: entry.id,
      managerEntryId: entry.managerEntryId ?? entry.id,
      exitIp: entry.exitIp,
      endpoint: entry.endpoint ?? null,
      proxyUrl,
      slot: entry.slot ?? null,
      mode: entry.mode ?? null,
      verifiedAt: nowMs,
      expiresAt: nowMs + this.ttlMs,
    };
    this.entries.set(entry.id, stored);
    if (existing) this.counters.refreshed += 1;
    else this.counters.added += 1;
    return {
      added: !existing,
      refreshed: Boolean(existing),
      id: stored.id,
      expiresAt: stored.expiresAt,
    };
  }

  prune(nowMs = this.nowMs()) {
    for (const entry of [...this.entries.values()]) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(entry.id);
        this.counters.expired += 1;
      }
    }
  }

  get(id, options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    const entry = this.entries.get(id);
    return entry ? { ...entry } : null;
  }

  countFresh(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return this.entries.size;
  }

  values() {
    return this.entries.values();
  }

  getFresh(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return [...this.entries.values()]
      .sort((a, b) => a.expiresAt - b.expiresAt || a.id.localeCompare(b.id))
      .map((entry) => ({ ...entry }));
  }

  async getOrRefresh(refresher, options = {}) {
    if (typeof refresher !== "function") throw new TypeError("refresher must be a function");
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    let refreshed = false;
    if (this.entries.size === 0 || options.force === true) {
      const list = await refresher();
      if (Array.isArray(list)) {
        for (const entry of list) this.add(entry, { now: nowMs });
      }
      refreshed = true;
    }
    return {
      entries: this.getFresh({ now: nowMs }),
      refreshed,
    };
  }

  stats(options = {}) {
    const nowMs = toMs(options.now ?? this.nowMs());
    this.prune(nowMs);
    return {
      inCache: this.entries.size,
      ...this.counters,
    };
  }

  save(filePath) {
    const file = writePrivateJson(filePath, {
      version: 1,
      kind: "live-cache",
      ttlMs: this.ttlMs,
      entries: [...this.entries.values()],
    });
    return { file, entries: this.entries.size };
  }

  static load(filePath, options = {}) {
    const parsed = readPrivateJson(filePath, "live-cache");
    const cache = new LiveCache({
      ...options,
      ttlMs: options.ttlMs ?? parsed?.ttlMs ?? DEFAULT_LIVE_TTL_MS,
    });
    if (!parsed) return cache;
    for (const entry of parsed.entries) {
      if (
        !entry ||
        typeof entry.id !== "string" ||
        typeof entry.exitIp !== "string" ||
        typeof entry.proxyUrl !== "string" ||
        typeof entry.verifiedAt !== "number" ||
        typeof entry.expiresAt !== "number"
      ) {
        continue;
      }
      cache.entries.set(entry.id, { ...entry });
    }
    cache.counters.added = cache.entries.size;
    return cache;
  }
}
