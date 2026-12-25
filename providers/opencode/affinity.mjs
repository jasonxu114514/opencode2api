import crypto from "node:crypto";

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

export function mintDescendingSessionId(nowMs = Date.now()) {
  // Official OpenCode Identifier.descending(): low 48 bits of ^((ms<<12)|1) as 12 hex + 14 Base62.
  const value = (~((BigInt(Math.max(0, Math.floor(nowMs))) << 12n) | 1n)) & 0xffffffffffffn;
  const timePart = value.toString(16).padStart(12, "0");
  const bytes = crypto.randomBytes(14);
  let suffix = "";
  for (let i = 0; i < 14; i++) {
    suffix += BASE62[bytes[i] % BASE62.length];
  }
  return `ses_${timePart}${suffix}`;
}

export function deriveConversationKey(headers = {}, body = null) {
  const getHeader = (name) => {
    const val = headers[name] ?? headers[name.toLowerCase()];
    return typeof val === "string" ? val.trim() : "";
  };
  for (const h of [
    "x-opencode-session",
    "x-opencode-session-id",
    "x-session-affinity",
    "x-session-id",
    "session_id",
    "conversation-id",
    "x-conversation-id",
  ]) {
    const v = getHeader(h);
    if (v) return `hdr:${v}`;
  }

  if (body && typeof body === "object") {
    if (typeof body.user === "string" && body.user.trim()) {
      return `usr:${body.user.trim()}`;
    }
    if (typeof body.metadata?.session_id === "string" && body.metadata.session_id.trim()) {
      return `meta:${body.metadata.session_id.trim()}`;
    }
    // Hash system prompt + first user message so multi-turn conversations stick automatically.
    const parts = [];
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) {
        if (!m || typeof m !== "object") continue;
        if (m.role === "system" || m.role === "developer") {
          parts.push(`sys:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`);
        } else if (m.role === "user") {
          parts.push(`usr:${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}`);
          break;
        }
      }
    } else if (Array.isArray(body.contents)) {
      // Gemini generateContent format
      if (body.systemInstruction || body.system_instruction) {
        parts.push(`gsys:${JSON.stringify(body.systemInstruction || body.system_instruction)}`);
      }
      for (const c of body.contents) {
        if (!c || typeof c !== "object") continue;
        if (!c.role || c.role === "user") {
          parts.push(`gusr:${JSON.stringify(c.parts || c)}`);
          break;
        }
      }
    }
    if (parts.length > 0) {
      const digest = crypto.createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
      return `conv:${digest}`;
    }
  }
  return `anon:${crypto.randomBytes(8).toString("hex")}`;
}

export class SessionAffinityManager {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 10000;
    this.now = options.now ?? (() => Date.now());
    // key -> { exitId, exitIp, sessionId, lastUsedMs, hits }
    this.sessions = new Map();
    this.stats = {
      stickyHits: 0,
      stickyMisses: 0,
      unpinnedAssignments: 0,
      uniqueIpAssignments: 0,
      strictWaits: 0,
      sharedFallbackAssignments: 0,
    };
  }

  nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  prune(nowMs = this.nowMs()) {
    for (const [key, entry] of this.sessions.entries()) {
      if (nowMs - entry.lastUsedMs > this.ttlMs) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size > this.maxSessions) {
      const excess = this.sessions.size - this.maxSessions;
      let removed = 0;
      for (const key of this.sessions.keys()) {
        this.sessions.delete(key);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  getOrCreateSessionId(conversationKey, explicitHeader = "", nowMs = this.nowMs()) {
    this.prune(nowMs);
    const existing = this.sessions.get(conversationKey);
    if (existing) {
      existing.lastUsedMs = nowMs;
      return existing.sessionId;
    }
    const sessionId = SESSION_ID_RE.test(explicitHeader)
      ? explicitHeader
      : mintDescendingSessionId(nowMs);
    this.sessions.set(conversationKey, {
      exitId: null,
      exitIp: null,
      sessionId,
      lastUsedMs: nowMs,
      hits: 0,
    });
    return sessionId;
  }

  pinCountsByExit(nowMs = this.nowMs()) {
    this.prune(nowMs);
    const counts = new Map();
    for (const entry of this.sessions.values()) {
      if (!entry.exitId) continue;
      counts.set(entry.exitId, (counts.get(entry.exitId) || 0) + 1);
    }
    return counts;
  }

  pinCountsByIp(nowMs = this.nowMs()) {
    this.prune(nowMs);
    const counts = new Map();
    for (const entry of this.sessions.values()) {
      if (!entry.exitIp) continue;
      counts.set(entry.exitIp, (counts.get(entry.exitIp) || 0) + 1);
    }
    return counts;
  }

  /**
   * Select a ready clean exit from admission.servingPool with:
   * 1. Sticky reuse of the session's last working exit (for KV-cache hit & low TTFT).
   * 2. Strict per-session unique IP & node isolation: every new session gets an
   *    unpinned exitId AND unpinned exitIp whenever available (or waits briefly
   *    when `strictOnly` is true before falling back to sharing).
   */
  selectExit(
    admission,
    conversationKey,
    excludeIds = new Set(),
    explicitHeader = "",
    nowMs = this.nowMs(),
    busyCounts = null,
    options = {}
  ) {
    const strictOnly = Boolean(options?.strictOnly);
    this.prune(nowMs);
    const sessionId = this.getOrCreateSessionId(conversationKey, explicitHeader, nowMs);
    const record = this.sessions.get(conversationKey);

    const pool = admission.servingPool;
    if (!pool || typeof pool.list !== "function") {
      const got = admission.acquire(nowMs);
      if (!got.ok || !got.exit) return null;
      record.exitId = got.exit.id;
      record.exitIp = got.exit.exitIp || null;
      record.lastUsedMs = nowMs;
      return { exit: got.exit, sessionId, sticky: false };
    }

    const readyExits = pool
      .list(nowMs)
      .filter((exit) => !excludeIds.has(exit.id) && pool.isReady(exit, nowMs));
    if (readyExits.length === 0) return null;

    // 1. Sticky hit: if the pinned exit is still alive & ready, reuse it!
    if (record.exitId && !excludeIds.has(record.exitId)) {
      const pinned = readyExits.find((e) => e.id === record.exitId);
      if (pinned) {
        const acquired = pool.acquireById ? pool.acquireById(pinned.id, nowMs) : null;
        const chosen = acquired?.ok ? acquired.exit : pinned;
        record.exitIp = chosen.exitIp || record.exitIp || null;
        record.lastUsedMs = nowMs;
        record.hits += 1;
        this.stats.stickyHits += 1;
        return { exit: chosen, sessionId, sticky: true };
      }
      this.stats.stickyMisses += 1;
    }

    // 2. Unique IP + unique node isolation: prefer exits with 0 in-flight, 0 exit pins, and 0 IP pins.
    const counts = this.pinCountsByExit(nowMs);
    const ipCounts = this.pinCountsByIp(nowMs);
    const isStrictlyUnique = (exit) =>
      (counts.get(exit.id) || 0) === 0 &&
      (!exit.exitIp || (ipCounts.get(exit.exitIp) || 0) === 0) &&
      (!busyCounts || (busyCounts.get(exit.id) || 0) === 0);

    const uniqueIdle = readyExits.filter(isStrictlyUnique);
    if (strictOnly && uniqueIdle.length === 0) {
      this.stats.strictWaits += 1;
      return null;
    }

    const poolToSort = uniqueIdle.length > 0 ? uniqueIdle : readyExits;
    poolToSort.sort((a, b) => {
      const ba = busyCounts ? busyCounts.get(a.id) || 0 : 0;
      const bb = busyCounts ? busyCounts.get(b.id) || 0 : 0;
      if (ba !== bb) return ba - bb;
      const ia = a.exitIp ? ipCounts.get(a.exitIp) || 0 : 0;
      const ib = b.exitIp ? ipCounts.get(b.exitIp) || 0 : 0;
      if (ia !== ib) return ia - ib;
      const ca = counts.get(a.id) || 0;
      const cb = counts.get(b.id) || 0;
      if (ca !== cb) return ca - cb;
      return (a.expiresAt ?? 0) - (b.expiresAt ?? 0);
    });
    const best = poolToSort[0];
    const bestPins = counts.get(best.id) || 0;
    const bestIpPins = best.exitIp ? ipCounts.get(best.exitIp) || 0 : 0;
    const acquired = pool.acquireById ? pool.acquireById(best.id, nowMs) : null;
    const chosen = acquired?.ok ? acquired.exit : best;
    record.exitId = chosen.id;
    record.exitIp = chosen.exitIp || null;
    record.lastUsedMs = nowMs;
    if (bestPins === 0 && bestIpPins === 0) {
      this.stats.unpinnedAssignments += 1;
      this.stats.uniqueIpAssignments += 1;
    } else if (bestPins === 0) {
      this.stats.unpinnedAssignments += 1;
    } else {
      this.stats.sharedFallbackAssignments += 1;
    }
    return { exit: chosen, sessionId, sticky: false };
  }

  unpinExit(exitId) {
    for (const entry of this.sessions.values()) {
      if (entry.exitId === exitId) {
        entry.exitId = null;
        entry.exitIp = null;
      }
    }
  }

  getStats() {
    this.prune();
    return {
      activeSessions: this.sessions.size,
      ...this.stats,
    };
  }
}
