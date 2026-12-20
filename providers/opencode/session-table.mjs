import { mintDescendingSessionId } from "./affinity.mjs";

const SESSION_ID_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

/**
 * Validate that a session ID is OpenCode-valid:
 * ses_ + 12 lowercase hex (48-bit timestamp) + 14 Base62 random chars
 */
export function isValidOpenCodeSessionId(id) {
  return typeof id === "string" && SESSION_ID_RE.test(id);
}

/**
 * Generate a new OpenCode-valid session ID.
 * Format: ses_ + 12 hex chars (descending timestamp) + 14 Base62 random chars.
 * Guaranteed unique across the system via crypto.randomBytes + timestamp.
 */
export function generateOpenCodeSessionId(nowMs = Date.now()) {
  return mintDescendingSessionId(nowMs);
}

/**
 * SessionTable maps client-facing session IDs to exit IPs.
 *
 * Design goals:
 *   - Each client-facing session ID is bound to exactly one exit IP (exit.id + exitIp).
 *   - All requests with that client session ID route through the same exit IP.
 *   - When a session gets a 429 on its exit IP, only THAT session rotates:
 *     it gets a new OpenCode-valid session ID and an unbound exit on next use.
 *   - Other sessions sharing the same IP are NOT rotated (they haven't hit 429).
 *   - Router-generated session IDs are OpenCode-valid and unique system-wide.
 *
 * Maps:
 *   sessions: routerSessionId -> { exitId, exitIp, clientId, createdAt, lastUsedAt, hits, valid }
 *   clientToRouter: clientSessionId -> routerSessionId
 *   exitSessions: exitId -> Set of routerSessionId
 *   ipSessions: exitIp -> Set of routerSessionId
 */
export class SessionTable {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs ?? 30 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 10000;
    this.now = options.now ?? (() => Date.now());

    // routerSessionId -> { exitId, exitIp, clientId, createdAt, lastUsedAt, hits, valid }
    this.sessions = new Map();

    // clientSessionId -> routerSessionId (reverse lookup from client-facing ID)
    this.clientToRouter = new Map();

    // exitId -> Set of routerSessionId (reverse mapping for exit-level queries)
    this.exitSessions = new Map();

    // exitIp -> Set of routerSessionId (IP-level tracking)
    this.ipSessions = new Map();

    this.stats = {
      sessionsCreated: 0,
      sessionsRotated: 0,
      sessionsExpired: 0,
      sessionsEvicted: 0,
      rotationsTriggered: 0,
    };
  }

  nowMs() {
    const val = this.now();
    return val instanceof Date ? val.getTime() : Number(val);
  }

  prune(nowMs = this.nowMs()) {
    for (const [sessionId, entry] of this.sessions.entries()) {
      if (nowMs - entry.lastUsedAt > this.ttlMs) {
        this.expireSession(sessionId, nowMs);
      }
    }
    if (this.sessions.size > this.maxSessions) {
      const excess = this.sessions.size - this.maxSessions;
      let removed = 0;
      for (const sessionId of this.sessions.keys()) {
        this.expireSession(sessionId, nowMs);
        removed += 1;
        if (removed >= excess) break;
      }
    }
  }

  expireSession(sessionId, nowMs) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;

    if (entry.exitId) {
      const exitSet = this.exitSessions.get(entry.exitId);
      if (exitSet) {
        exitSet.delete(sessionId);
        if (exitSet.size === 0) this.exitSessions.delete(entry.exitId);
      }
    }
    if (entry.exitIp) {
      const ipSet = this.ipSessions.get(entry.exitIp);
      if (ipSet) {
        ipSet.delete(sessionId);
        if (ipSet.size === 0) this.ipSessions.delete(entry.exitIp);
      }
    }
    if (entry.clientId) {
      // Only delete clientToRouter if it points to this session ID
      // (avoid clobbering a newer mapping created by rotateSession)
      if (this.clientToRouter.get(entry.clientId) === sessionId) {
        this.clientToRouter.delete(entry.clientId);
      }
    }

    this.sessions.delete(sessionId);
    this.stats.sessionsExpired += 1;
  }

  /**
   * Bind a client-facing session ID to an exit IP.
   * Returns the OpenCode-valid router session ID to send upstream/to client.
   * If the client already has a binding, returns the existing router session ID.
   */
  bind(clientSessionId, exitId, exitIp, nowMs = this.nowMs()) {
    // If client already has a valid bound router session ID, return it (idempotent).
    // If the existing session is unbound (exitId null, e.g. after rotateSession),
    // invalidate it and create a new bound session.
    const existingRouterId = this.clientToRouter.get(clientSessionId);
    if (existingRouterId) {
      const entry = this.sessions.get(existingRouterId);
      if (entry && entry.valid && entry.exitId) {
        entry.lastUsedAt = nowMs;
        entry.hits += 1;
        return existingRouterId;
      }
      // Entry is unbound or invalid — invalidate it and fall through to create new.
      if (entry && entry.valid) {
        entry.valid = false;
        if (entry.exitId) {
          const exitSet = this.exitSessions.get(entry.exitId);
          if (exitSet) {
            exitSet.delete(existingRouterId);
            if (exitSet.size === 0) this.exitSessions.delete(entry.exitId);
          }
        }
        if (entry.exitIp) {
          const ipSet = this.ipSessions.get(entry.exitIp);
          if (ipSet) {
            ipSet.delete(existingRouterId);
            if (ipSet.size === 0) this.ipSessions.delete(entry.exitIp);
          }
        }
      }
    }

    const routerSessionId = generateOpenCodeSessionId(nowMs);

    const entry = {
      exitId,
      exitIp,
      clientId: clientSessionId || null,
      createdAt: nowMs,
      lastUsedAt: nowMs,
      hits: 1,
      valid: true,
    };

    this.sessions.set(routerSessionId, entry);

    if (exitId) {
      if (!this.exitSessions.has(exitId)) this.exitSessions.set(exitId, new Set());
      this.exitSessions.get(exitId).add(routerSessionId);
    }
    if (exitIp) {
      if (!this.ipSessions.has(exitIp)) this.ipSessions.set(exitIp, new Set());
      this.ipSessions.get(exitIp).add(routerSessionId);
    }
    if (clientSessionId) {
      this.clientToRouter.set(clientSessionId, routerSessionId);
    }

    this.stats.sessionsCreated += 1;
    return routerSessionId;
  }

  /**
   * Resolve a client session ID to its exit assignment.
   * Returns { sessionId, exitId, exitIp, hits } or null if not bound/invalid.
   */
  get(clientSessionId, nowMs = this.nowMs()) {
    this.prune(nowMs);

    const routerSessionId = this.clientToRouter.get(clientSessionId) || clientSessionId;
    const entry = this.sessions.get(routerSessionId);

    if (!entry || !entry.valid) return null;

    entry.lastUsedAt = nowMs;
    entry.hits += 1;

    return {
      sessionId: routerSessionId,
      exitId: entry.exitId,
      exitIp: entry.exitIp,
      hits: entry.hits,
    };
  }

  /**
   * Rotate a single session away from its current exit IP (called when that
   * session's exit returned 429). The old session ID is invalidated and a new
   * OpenCode-valid session ID is created, unbound from any exit IP.
   * Returns the new router session ID, or null if nothing to rotate.
   */
  rotateSession(clientSessionId, nowMs = this.nowMs()) {
    this.prune(nowMs);

    const routerSessionId = this.clientToRouter.get(clientSessionId) || clientSessionId;
    const entry = this.sessions.get(routerSessionId);
    if (!entry || !entry.valid) return null;

    // Mark old session invalid
    entry.valid = false;

    // Remove from exit/IP tracking
    if (entry.exitId) {
      const exitSet = this.exitSessions.get(entry.exitId);
      if (exitSet) {
        exitSet.delete(routerSessionId);
        if (exitSet.size === 0) this.exitSessions.delete(entry.exitId);
      }
    }
    if (entry.exitIp) {
      const ipSet = this.ipSessions.get(entry.exitIp);
      if (ipSet) {
        ipSet.delete(routerSessionId);
        if (ipSet.size === 0) this.ipSessions.delete(entry.exitIp);
      }
    }

    // Create new unbound OpenCode-valid session ID
    const newSessionId = generateOpenCodeSessionId(nowMs);

    const newEntry = {
      exitId: null,
      exitIp: null,
      clientId: entry.clientId || null,
      createdAt: nowMs,
      lastUsedAt: nowMs,
      hits: entry.hits,
      valid: true,
    };

    this.sessions.set(newSessionId, newEntry);

    // Update client->router mapping
    if (entry.clientId) {
      this.clientToRouter.set(entry.clientId, newSessionId);
    } else if (clientSessionId && clientSessionId !== routerSessionId) {
      this.clientToRouter.set(clientSessionId, newSessionId);
    }

    // Clean up old router session ID from clientToRouter if it pointed here
    if (clientSessionId && clientSessionId !== entry.clientId) {
      // clientSessionId was used directly, not via clientToRouter
      // The old routerSessionId won't be in clientToRouter unless it was set
    }

    this.stats.sessionsRotated += 1;
    this.stats.rotationsTriggered += 1;

    return newSessionId;
  }

  getSessionsByExit(exitId) {
    const exitSet = this.exitSessions.get(exitId);
    if (!exitSet) return [];
    return [...exitSet];
  }

  getSessionsByIp(exitIp) {
    const ipSet = this.ipSessions.get(exitIp);
    if (!ipSet) return [];
    return [...ipSet];
  }

  unbind(sessionId) {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;

    if (entry.exitId) {
      const exitSet = this.exitSessions.get(entry.exitId);
      if (exitSet) {
        exitSet.delete(sessionId);
        if (exitSet.size === 0) this.exitSessions.delete(entry.exitId);
      }
    }
    if (entry.exitIp) {
      const ipSet = this.ipSessions.get(entry.exitIp);
      if (ipSet) {
        ipSet.delete(sessionId);
        if (ipSet.size === 0) this.ipSessions.delete(entry.exitIp);
      }
    }
    if (entry.clientId) {
      this.clientToRouter.delete(entry.clientId);
    }

    this.sessions.delete(sessionId);
    return true;
  }

  getStats() {
    this.prune();
    return {
      activeSessions: this.sessions.size,
      activeExits: this.exitSessions.size,
      activeIPs: this.ipSessions.size,
      ...this.stats,
    };
  }
}
