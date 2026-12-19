import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { configId } from "./caches.mjs";
import {
  SLOT_MAX,
  SLOT_MIN,
  buildSlotSpec,
  classifyConfig,
  classifyLiveConfig,
  decodeSubscription,
  renderCandidateFile,
  renderFacadeConfig,
  renderMihomoConfig,
  renderUpstreamFile,
} from "./lib.mjs";

const STATE_VERSION = 1;

function emptySlotMeta(id, nowIso) {
  return {
    id,
    status: "empty",
    protocol: null,
    configId: null,
    exitIp: null,
    latencyMs: null,
    startedAt: null,
    updatedAt: nowIso,
    lastError: null,
  };
}

function extractSecret(configText) {
  const match = /^secret: ([0-9a-f]+)$/m.exec(configText || "");
  return match ? match[1] : "";
}

export class SlotManager {
  constructor(options = {}) {
    const {
      stateDir,
      system,
      now = () => new Date(),
      randomBytes = crypto.randomBytes,
      readyTimeoutMs = 15000,
      probeTimeoutMs = 12000,
      facadePortBase = 18000,
      facadePortSpan = 1000,
    } = options;
    if (typeof stateDir !== "string" || !stateDir.trim()) {
      throw new TypeError("stateDir is required");
    }
    if (!system) throw new TypeError("system is required");
    this.stateDir = path.resolve(stateDir);
    this.statePath = path.join(this.stateDir, "state.json");
    this.system = system;
    this.now = now;
    this.randomBytes = randomBytes;
    this.readyTimeoutMs = readyTimeoutMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.facadePortBase = facadePortBase;
    this.facadePortSpan = facadePortSpan;
    this._poolWriteChain = Promise.resolve();
    this._facadeWriteChain = Promise.resolve();
    this._reservedEndpoints = new Set();
  }

  enqueuePoolWrite(fn) {
    const next = this._poolWriteChain.then(fn, fn);
    this._poolWriteChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  enqueueFacadeWrite(fn) {
    const next = this._facadeWriteChain.then(fn, fn);
    this._facadeWriteChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  nowIso() {
    return new Date(this.now()).toISOString();
  }

  defaultState() {
    const ts = this.nowIso();
    const slots = {};
    for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
      slots[String(slot)] = emptySlotMeta(slot, ts);
    }
    return { version: STATE_VERSION, updatedAt: ts, slots };
  }

  loadState() {
    if (!fs.existsSync(this.statePath)) return this.defaultState();
    const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
    if (parsed.version !== STATE_VERSION || !parsed.slots) {
      throw new Error(`unsupported state file version in ${this.statePath}`);
    }
    const ts = this.nowIso();
    for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
      const key = String(slot);
      if (!parsed.slots[key]) parsed.slots[key] = emptySlotMeta(slot, ts);
      else parsed.slots[key] = { ...emptySlotMeta(slot, ts), ...parsed.slots[key], id: slot };
    }
    return parsed;
  }

  saveState(state) {
    const ts = this.nowIso();
    state.updatedAt = ts;
    this.writePrivateFile(
      this.statePath,
      `${JSON.stringify(state, null, 2)}\n`
    );
  }

  writePrivateFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  }

  livePoolPath() {
    return path.join(this.stateDir, "live-pool.json");
  }

  loadLivePool() {
    const file = this.livePoolPath();
    if (!fs.existsSync(file)) {
      return { version: 1, updatedAt: this.nowIso(), entries: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") {
      throw new Error(`unsupported live-pool file version in ${file}`);
    }
    return parsed;
  }

  saveLivePool(pool) {
    pool.updatedAt = this.nowIso();
    this.writePrivateFile(this.livePoolPath(), `${JSON.stringify(pool, null, 2)}\n`);
  }

  facadesPath() {
    return path.join(this.stateDir, "facades.json");
  }

  loadFacades() {
    const file = this.facadesPath();
    if (!fs.existsSync(file)) {
      return { version: 1, updatedAt: this.nowIso(), facades: {} };
    }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed.version !== 1 || !parsed.facades || typeof parsed.facades !== "object") {
      throw new Error(`unsupported facades file version in ${file}`);
    }
    return parsed;
  }

  saveFacades(facades) {
    facades.updatedAt = this.nowIso();
    this.writePrivateFile(this.facadesPath(), `${JSON.stringify(facades, null, 2)}\n`);
  }

  exitListDefaultPath() {
    return path.join(this.stateDir, "exit-list.txt");
  }

  async readSource(sourcePaths) {
    const paths = Array.isArray(sourcePaths)
      ? sourcePaths
      : sourcePaths
        ? [sourcePaths]
        : [];
    if (paths.length === 0) {
      throw new TypeError("bootstrap source path is required");
    }
    const texts = [];
    for (const sourcePath of paths) {
      if (typeof sourcePath !== "string" || !sourcePath.trim()) {
        throw new TypeError("bootstrap source path is required");
      }
      const content = fs.readFileSync(sourcePath, "utf8").trim();
      if (/^https?:\/\//i.test(content)) {
        let body;
        try {
          body = await this.system.fetchViaBypass(content);
        } catch (err) {
          const message = String(err?.message || "network error").split(content).join("[redacted-url]");
          throw new Error(`bootstrap fetch failed: ${message}`);
        }
        if (typeof body !== "string") {
          throw new Error("bootstrap fetch failed: invalid response");
        }
        texts.push(body);
      } else {
        texts.push(content);
      }
    }
    return texts.join("\n");
  }

  pastRunSourcePaths(current) {
    const paths = [];
    const seen = new Set();
    const add = (p) => {
      if (typeof p !== "string" || !p.trim()) return;
      if (!seen.has(p)) {
        seen.add(p);
        paths.push(p);
      }
    };
    const slots = (current && current.slots) || {};
    for (const key of Object.keys(slots)) {
      const slot = Number(key);
      if (!Number.isInteger(slot) || slot < SLOT_MIN || slot > SLOT_MAX) continue;
      const spec = this.slotSpec(slot);
      if (fs.existsSync(spec.upstreamPath)) add(spec.upstreamPath);
    }
    let pool = null;
    try {
      pool = this.loadLivePool();
    } catch { }
    if (pool && pool.entries) {
      for (const id of Object.keys(pool.entries)) {
        const p = path.join(this.stateDir, "configs", `${id}.yaml`);
        if (fs.existsSync(p)) add(p);
      }
    }
    return paths;
  }

  bootstrapSources(sourcePathOrPaths, current) {
    const given = Array.isArray(sourcePathOrPaths)
      ? sourcePathOrPaths
      : sourcePathOrPaths
        ? [sourcePathOrPaths]
        : [];
    const paths = [];
    for (const sourcePath of given) {
      if (typeof sourcePath !== "string" || !sourcePath.trim()) {
        throw new TypeError("bootstrap source path is required");
      }
      if (!paths.includes(sourcePath)) paths.push(sourcePath);
    }
    for (const pastPath of this.pastRunSourcePaths(current)) {
      if (!paths.includes(pastPath)) paths.push(pastPath);
    }
    return paths;
  }

  normalizeSlot(meta, slot, ts) {
    return { ...emptySlotMeta(slot, ts), ...meta, id: slot };
  }

  async bootstrap(sourcePathOrPaths) {
    const current = this.loadState();
    if (Object.values(current.slots).some((meta) => meta.status === "running")) {
      throw new Error("cannot bootstrap while slots are running");
    }

    const text = await this.readSource(sourcePathOrPaths);
    const entries = decodeSubscription(text);
    const seen = new Set();
    const eligible = [];
    let ineligible = 0;
    let duplicates = 0;
    for (const entry of entries) {
      const trimmed = entry.trim();
      const classified = classifyConfig(trimmed);
      if (!classified.eligible) {
        ineligible += 1;
        continue;
      }
      if (seen.has(trimmed)) {
        duplicates += 1;
        continue;
      }
      seen.add(trimmed);
      eligible.push({ uri: trimmed, protocol: classified.protocol });
    }

    const ts = this.nowIso();
    const next = {
      version: STATE_VERSION,
      updatedAt: ts,
      slots: {},
    };
    let slotsAssigned = 0;
    for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
      const key = String(slot);
      const candidate = eligible[slot - 1];
      if (!candidate) {
        const spec = buildSlotSpec(slot, { stateDir: this.stateDir });
        fs.rmSync(spec.upstreamPath, { force: true });
        fs.rmSync(spec.configPath, { force: true });
        next.slots[key] = emptySlotMeta(slot, ts);
        continue;
      }
      const spec = buildSlotSpec(slot, { stateDir: this.stateDir });
      this.writePrivateFile(spec.upstreamPath, renderUpstreamFile(candidate.uri));
      if (fs.existsSync(spec.configPath)) fs.rmSync(spec.configPath, { force: true });
      next.slots[key] = {
        id: slot,
        status: "stopped",
        protocol: candidate.protocol,
        configId: configId(candidate.uri),
        exitIp: null,
        latencyMs: null,
        startedAt: null,
        updatedAt: ts,
        lastError: null,
      };
      slotsAssigned += 1;
    }
    this.saveState(next);

    return {
      totalEntries: entries.length,
      eligible: eligible.length,
      ineligible,
      duplicates,
      slotsAssigned,
    };
  }

  slotSpec(slot) {
    return buildSlotSpec(slot, { stateDir: this.stateDir });
  }

  requireSlot(state, slot) {
    const key = String(slot);
    const meta = state.slots[key];
    if (!meta) throw new RangeError(`unknown slot ${key}`);
    return meta;
  }

  async start(slot) {
    const spec = this.slotSpec(slot);
    const state = this.loadState();
    const meta = this.requireSlot(state, slot);
    if (meta.status === "empty" || !meta.configId) {
      throw new Error(`slot ${slot} is not configured`);
    }
    if (meta.status === "running") {
      throw new Error(`slot ${slot} is already running`);
    }

    let upstreamText;
    try {
      upstreamText = renderUpstreamFile(fs.readFileSync(spec.upstreamPath, "utf8"));
    } catch (err) {
      throw new Error(`slot ${slot} upstream config is unavailable: ${err.message}`);
    }
    const secret = this.randomBytes(24).toString("hex");
    const configText = renderMihomoConfig(spec, { secret });
    this.writePrivateFile(spec.upstreamPath, upstreamText);
    this.writePrivateFile(spec.configPath, configText);

    try {
      await this.system.setup(spec);
      await this.system.startMihomo(spec);
      await this.system.waitReady(spec, secret, this.readyTimeoutMs);
      const probe = await this.system.probeExit(spec, this.probeTimeoutMs);
      if (!probe || typeof probe.ip !== "string" || !probe.ip) {
        throw new Error("exit probe returned no IP");
      }
      const ts = this.nowIso();
      meta.status = "running";
      meta.exitIp = probe.ip;
      meta.latencyMs = probe.latencyMs ?? null;
      meta.startedAt = ts;
      meta.updatedAt = ts;
      meta.lastError = null;
      this.saveState(state);
      return { ...meta };
    } catch (err) {
      try {
        await this.system.cleanup(spec);
      } catch { }
      const ts = this.nowIso();
      meta.status = "error";
      meta.exitIp = null;
      meta.latencyMs = null;
      meta.startedAt = null;
      meta.updatedAt = ts;
      meta.lastError = err?.message || String(err);
      this.saveState(state);
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async stop(slot) {
    const spec = this.slotSpec(slot);
    const state = this.loadState();
    const meta = this.requireSlot(state, slot);
    const facades = this.loadFacades();
    for (const facade of Object.values(facades.facades)) {
      if (facade.mode === "slot" && facade.slot === slot) {
        await this.stopFacade(facade.entryId);
      }
    }
    await this.system.cleanup(spec);
    const ts = this.nowIso();
    meta.status = meta.configId ? "stopped" : "empty";
    meta.exitIp = null;
    meta.latencyMs = null;
    meta.startedAt = null;
    meta.updatedAt = ts;
    meta.lastError = null;
    this.saveState(state);
    return { ...meta };
  }

  async swap(slot, uri) {
    const classified = classifyConfig(uri);
    if (!classified.eligible) {
      throw new Error(`slot ${slot} replacement rejected: ${classified.reason}`);
    }
    const upstreamText = renderUpstreamFile(uri);
    const newProtocol = classified.protocol;
    const newConfigId = configId(uri);

    const spec = this.slotSpec(slot);
    const state = this.loadState();
    const meta = this.requireSlot(state, slot);
    if (meta.status === "empty" || !meta.configId) {
      throw new Error(`slot ${slot} is not configured`);
    }

    const oldUpstream = fs.existsSync(spec.upstreamPath)
      ? fs.readFileSync(spec.upstreamPath, "utf8")
      : null;
    const oldConfig = fs.existsSync(spec.configPath)
      ? fs.readFileSync(spec.configPath, "utf8")
      : null;
    const oldMeta = { ...meta };

    const ts = this.nowIso();
    if (meta.status !== "running") {
      this.writePrivateFile(spec.upstreamPath, upstreamText);
      if (fs.existsSync(spec.configPath)) fs.rmSync(spec.configPath, { force: true });
      meta.status = meta.status === "error" ? "stopped" : meta.status;
      meta.protocol = newProtocol;
      meta.configId = newConfigId;
      meta.exitIp = null;
      meta.latencyMs = null;
      meta.startedAt = null;
      meta.updatedAt = ts;
      meta.lastError = null;
      this.saveState(state);
      return { ...meta };
    }

    const newSecret = this.randomBytes(24).toString("hex");
    this.writePrivateFile(spec.upstreamPath, upstreamText);
    this.writePrivateFile(spec.configPath, renderMihomoConfig(spec, { secret: newSecret }));

    let swapError = null;
    try {
      await this.system.stopMihomo(spec);
      await this.system.startMihomo(spec);
      await this.system.waitReady(spec, newSecret, this.readyTimeoutMs);
      const probe = await this.system.probeExit(spec, this.probeTimeoutMs);
      if (!probe || typeof probe.ip !== "string" || !probe.ip) {
        throw new Error("exit probe returned no IP");
      }
      const tsOk = this.nowIso();
      meta.status = "running";
      meta.protocol = newProtocol;
      meta.configId = newConfigId;
      meta.exitIp = probe.ip;
      meta.latencyMs = probe.latencyMs ?? null;
      meta.startedAt = tsOk;
      meta.updatedAt = tsOk;
      meta.lastError = null;
      this.saveState(state);
      return { ...meta };
    } catch (err) {
      swapError = err instanceof Error ? err : new Error(String(err));
    }

    try {
      await this.system.stopMihomo(spec);
    } catch { }

    try {
      if (oldUpstream !== null) this.writePrivateFile(spec.upstreamPath, oldUpstream);
      else fs.rmSync(spec.upstreamPath, { force: true });
      if (oldConfig !== null) this.writePrivateFile(spec.configPath, oldConfig);
      else fs.rmSync(spec.configPath, { force: true });
    } catch (restoreErr) {
      const tsErr = this.nowIso();
      meta.status = "error";
      meta.protocol = oldMeta.protocol;
      meta.configId = oldMeta.configId;
      meta.exitIp = null;
      meta.latencyMs = null;
      meta.startedAt = null;
      meta.updatedAt = tsErr;
      meta.lastError = `swap failed: ${swapError.message}; restore failed: ${restoreErr.message}`;
      this.saveState(state);
      throw new Error(meta.lastError);
    }

    try {
      const oldSecret = extractSecret(oldConfig);
      await this.system.startMihomo(spec);
      await this.system.waitReady(spec, oldSecret, this.readyTimeoutMs);
      const probe = await this.system.probeExit(spec, this.probeTimeoutMs);
      const tsRollback = this.nowIso();
      meta.status = "running";
      meta.protocol = oldMeta.protocol;
      meta.configId = oldMeta.configId;
      meta.exitIp = probe?.ip || oldMeta.exitIp;
      meta.latencyMs = probe?.latencyMs ?? oldMeta.latencyMs;
      meta.startedAt = tsRollback;
      meta.updatedAt = tsRollback;
      meta.lastError = null;
      this.saveState(state);
      throw swapError;
    } catch (rollbackErr) {
      if (rollbackErr === swapError) throw swapError;
      const tsErr = this.nowIso();
      meta.status = "error";
      meta.protocol = oldMeta.protocol;
      meta.configId = oldMeta.configId;
      meta.exitIp = null;
      meta.latencyMs = null;
      meta.startedAt = null;
      meta.updatedAt = tsErr;
      meta.lastError = `swap failed: ${swapError.message}; rollback failed: ${rollbackErr.message}`;
      this.saveState(state);
      throw new Error(meta.lastError);
    }
  }

  async probeCandidate(uri, options = {}) {
    const classified = classifyLiveConfig(uri);
    if (!classified.ok) {
      throw new Error(`candidate rejected: ${classified.reason}`);
    }
    const candidateText = renderCandidateFile(uri);
    const state = this.loadState();

    let slotIds;
    if (options.slotIds !== undefined) {
      if (!Array.isArray(options.slotIds) || options.slotIds.some((v) => !Number.isInteger(v))) {
        throw new TypeError("slotIds must be an array of integers");
      }
      for (const slot of options.slotIds) {
        const meta = this.requireSlot(state, slot);
        if (meta.status !== "running") throw new Error(`slot ${slot} is not running`);
      }
      slotIds = [...new Set(options.slotIds)].sort((a, b) => a - b);
    } else {
      slotIds = [];
      for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
        if (state.slots[String(slot)].status === "running") slotIds.push(slot);
      }
    }

    const attempts = { slots: [], direct: { ok: false } };
    const viaSlots = [];
    const successLatencies = [];
    let exitIp = null;

    for (const slot of slotIds) {
      const spec = this.slotSpec(slot);
      let result;
      try {
        result = await this.system.probeViaSlot(spec, uri, {
          baseDir: this.stateDir,
          timeoutMs: this.probeTimeoutMs,
        });
      } catch (err) {
        result = { ok: false, error: err?.message || String(err) };
      }
      const slotExitIp = state.slots[String(slot)]?.exitIp || null;
      const leakedSlotIp =
        Boolean(result?.ok) &&
        !options.allowSlotExitIp &&
        Boolean(slotExitIp) &&
        Boolean(result?.exitIp) &&
        result.exitIp === slotExitIp;
      const ok = Boolean(result?.ok) && !leakedSlotIp;
      if (ok) {
        viaSlots.push(slot);
        if (!exitIp && result.exitIp) exitIp = result.exitIp;
        if (typeof result.latencyMs === "number") successLatencies.push(result.latencyMs);
        attempts.slots.push({
          slot,
          ok: true,
          exitIp: result.exitIp ?? null,
          latencyMs: result.latencyMs ?? null,
        });
      } else {
        attempts.slots.push({
          slot,
          ok: false,
          error: String(
            leakedSlotIp ? "candidate exit IP matched outer slot IP" : result?.error || "unreachable"
          ).slice(0, 180),
        });
      }
    }

    let direct = false;
    if (options.direct !== false) {
      let directResult;
      try {
        directResult = await this.system.probeDirect(uri, {
          baseDir: this.stateDir,
          timeoutMs: this.probeTimeoutMs,
        });
      } catch (err) {
        directResult = { ok: false, error: err?.message || String(err) };
      }
      direct = Boolean(directResult?.ok);
      if (direct) {
        attempts.direct = {
          ok: true,
          exitIp: directResult.exitIp ?? null,
          latencyMs: directResult.latencyMs ?? null,
        };
        if (!exitIp && directResult.exitIp) exitIp = directResult.exitIp;
        if (typeof directResult.latencyMs === "number") {
          successLatencies.push(directResult.latencyMs);
        }
      } else {
        attempts.direct = {
          ok: false,
          error: String(directResult?.error || "blocked").slice(0, 180),
        };
      }
    } else {
      attempts.direct = { ok: false, skipped: true };
    }

    const live = viaSlots.length > 0 || direct;
    const id = configId(uri);
    if (!live) {
      return {
        live: false,
        id: null,
        kind: classified.kind,
        protocol: classified.protocol,
        viaSlots: [],
        direct: false,
        exitIp: null,
        latencyMs: null,
        attempts,
      };
    }

    const entry = await this.enqueuePoolWrite(() => {
      this.writePrivateFile(path.join(this.stateDir, "configs", `${id}.yaml`), candidateText);
      const pool = this.loadLivePool();
      const existing = pool.entries[id] || null;
      const mergedVia = [...new Set([...(existing?.viaSlots || []), ...viaSlots])].sort(
        (a, b) => a - b
      );
      const mergedDirect = Boolean(existing?.direct || direct);
      const latencies = [
        existing?.latencyMs,
        ...successLatencies,
      ].filter((v) => typeof v === "number");
      const saved = {
        id,
        kind: classified.kind,
        protocol: classified.protocol,
        viaSlots: mergedVia,
        direct: mergedDirect,
        exitIp: exitIp || existing?.exitIp || null,
        latencyMs: latencies.length ? Math.min(...latencies) : null,
        verifiedAt: this.nowIso(),
      };
      pool.entries[id] = saved;
      this.saveLivePool(pool);
      return saved;
    });
    return { live: true, ...entry, attempts };
  }

  async recordLiveEntry({ uri, id, exitIp, viaSlots = [], direct = false, latencyMs = null }) {
    const classified = classifyLiveConfig(uri);
    if (!classified.ok) throw new Error(`candidate rejected: ${classified.reason}`);
    if (typeof exitIp !== "string" || !exitIp.trim()) {
      throw new TypeError("exitIp is required");
    }
    const entryId = id || configId(uri);
    const candidateText = renderCandidateFile(uri);
    return await this.enqueuePoolWrite(() => {
      this.writePrivateFile(path.join(this.stateDir, "configs", `${entryId}.yaml`), candidateText);
      const pool = this.loadLivePool();
      const existing = pool.entries[entryId] || null;
      const mergedVia = [...new Set([...(existing?.viaSlots || []), ...viaSlots])].sort(
        (a, b) => a - b
      );
      const latencies = [existing?.latencyMs, latencyMs].filter((v) => typeof v === "number");
      const saved = {
        id: entryId,
        kind: classified.kind,
        protocol: classified.protocol,
        viaSlots: mergedVia,
        direct: Boolean(existing?.direct || direct),
        exitIp,
        latencyMs: latencies.length ? Math.min(...latencies) : null,
        verifiedAt: this.nowIso(),
      };
      pool.entries[entryId] = saved;
      this.saveLivePool(pool);
      return saved;
    });
  }

  async harvest(files, options = {}) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new TypeError("harvest requires at least one source file");
    }
    let limit = Infinity;
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit <= 0) {
        throw new TypeError("limit must be a positive integer");
      }
      limit = options.limit;
    }
    let concurrency = 1;
    if (options.concurrency !== undefined) {
      if (!Number.isInteger(options.concurrency) || options.concurrency <= 0 || options.concurrency > 256) {
        throw new TypeError("concurrency must be an integer from 1 to 256");
      }
      concurrency = options.concurrency;
    }
    const direct = options.direct !== false;
    const shardSlots = Boolean(options.shardSlots);

    const state = this.loadState();
    let slotIds = options.slotIds;
    if (slotIds !== undefined) {
      if (!Array.isArray(slotIds) || slotIds.some((v) => !Number.isInteger(v))) {
        throw new TypeError("slotIds must be an array of integers");
      }
      for (const slot of slotIds) {
        const meta = this.requireSlot(state, slot);
        if (meta.status !== "running") throw new Error(`slot ${slot} is not running`);
      }
      slotIds = [...new Set(slotIds)].sort((a, b) => a - b);
    } else if (shardSlots) {
      slotIds = [];
      for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
        if (state.slots[String(slot)].status === "running") slotIds.push(slot);
      }
    }

    const uris = [];
    const seen = new Set();
    let invalid = 0;
    let duplicates = 0;
    for (const file of files) {
      if (typeof file !== "string" || !file.trim()) {
        throw new TypeError("harvest source path must be a non-empty string");
      }
      const lines = decodeSubscription(fs.readFileSync(file, "utf8"));
      for (const line of lines) {
        if (uris.length >= limit) break;
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const classified = classifyLiveConfig(trimmed);
        if (!classified.ok) {
          invalid++;
          continue;
        }
        if (seen.has(trimmed)) {
          duplicates++;
          continue;
        }
        seen.add(trimmed);
        uris.push(trimmed);
      }
      if (uris.length >= limit) break;
    }

    const pool = this.loadLivePool();
    const pending = [];
    let skippedLive = 0;
    for (const uri of uris) {
      const id = configId(uri);
      if (!options.retest && pool.entries[id]) {
        skippedLive++;
        continue;
      }
      pending.push(uri);
    }

    const liveEntries = [];
    const errors = [];
    let live = 0;
    let unreachable = 0;
    let failed = 0;
    let cursor = 0;

    const workerCount = Math.min(concurrency, Math.max(1, pending.length));
    const workers = Array.from({ length: workerCount }, async (_, workerIndex) => {
      while (cursor < pending.length) {
        const idx = cursor++;
        const uri = pending[idx];
        const probeOpts = { direct };
        if (slotIds !== undefined) {
          if (shardSlots && slotIds.length > 0) {
            probeOpts.slotIds = [slotIds[(idx + workerIndex) % slotIds.length]];
          } else {
            probeOpts.slotIds = slotIds;
          }
        }
        try {
          const result = await this.probeCandidate(uri, probeOpts);
          if (result.live) {
            live++;
            liveEntries.push({
              id: result.id,
              kind: result.kind,
              protocol: result.protocol,
              direct: result.direct,
              viaSlots: result.viaSlots,
              exitIp: result.exitIp,
              latencyMs: result.latencyMs,
            });
          } else {
            unreachable++;
          }
        } catch (err) {
          failed++;
          if (errors.length < 10) {
            errors.push(String(err?.message || err).slice(0, 160));
          }
        }
      }
    });
    await Promise.all(workers);

    return {
      sources: files.length,
      candidates: uris.length,
      invalid,
      duplicates,
      skippedLive,
      probed: live + unreachable + failed,
      live,
      unreachable,
      failed,
      concurrency: workerCount,
      errors: errors.slice(0, 10),
      liveEntries,
    };
  }

  async startFacade(entryId, options = {}) {
    if (typeof entryId !== "string" || !entryId) {
      throw new TypeError("facade requires a live-pool entry id");
    }
    const existingFacades = this.loadFacades();
    if (existingFacades.facades[entryId]) {
      await this.stopFacade(entryId);
    }
    const pool = this.loadLivePool();
    const entry = pool.entries[entryId];
    if (!entry) {
      throw new Error(`live config not found: ${entryId.slice(0, 12)}`);
    }
    const rawPath = path.join(this.stateDir, "configs", `${entryId}.yaml`);
    if (!fs.existsSync(rawPath)) {
      throw new Error(`live config file is missing for ${entryId.slice(0, 12)}`);
    }
    const raw = fs.readFileSync(rawPath, "utf8").trim();
    const classified = classifyLiveConfig(raw);
    if (!classified.ok) throw new Error(`live config is invalid: ${classified.reason}`);

    const state = this.loadState();
    let mode;
    let slotNumber = null;
    let slotSpec = null;
    if (options.slotId !== undefined) {
      const meta = this.requireSlot(state, options.slotId);
      if (meta.status !== "running") {
        throw new Error(`slot ${options.slotId} is not running`);
      }
      if (!entry.direct && !(entry.viaSlots || []).includes(options.slotId)) {
        throw new Error(`live config was not validated via slot ${options.slotId}`);
      }
      mode = "slot";
      slotNumber = options.slotId;
      slotSpec = this.slotSpec(slotNumber);
    } else if (entry.direct) {
      mode = "direct";
    } else {
      const slot = (entry.viaSlots || []).find(
        (candidate) => state.slots[String(candidate)]?.status === "running"
      );
      if (slot === undefined) {
        throw new Error(`no running slot for live config ${entryId.slice(0, 12)}`);
      }
      mode = "slot";
      slotNumber = slot;
      slotSpec = this.slotSpec(slotNumber);
    }

    const { port, endpoint } = await this.enqueueFacadeWrite(() => {
      const facades = this.loadFacades();
      const usedEndpoints = new Set(
        Object.values(facades.facades).map((facade) => facade.endpoint)
      );
      for (const reserved of this._reservedEndpoints) usedEndpoints.add(reserved);
      for (let offset = 0; offset < this.facadePortSpan; offset++) {
        const candidatePort = this.facadePortBase + offset;
        const candidateEndpoint =
          mode === "slot"
            ? `${slotSpec.slotIp}:${candidatePort}`
            : `127.0.0.1:${candidatePort}`;
        if (!usedEndpoints.has(candidateEndpoint)) {
          this._reservedEndpoints.add(candidateEndpoint);
          return { port: candidatePort, endpoint: candidateEndpoint };
        }
      }
      throw new Error("no free facade port available");
    });

    const dirName = `${entryId.slice(0, 16)}-${mode}${mode === "slot" ? `-${slotNumber}` : ""
      }-${port}`;
    const dir = path.join(this.stateDir, "facades", dirName);
    const configPath = path.join(dir, "config.yaml");
    const candidatePath = path.join(dir, "candidate.yaml");
    const pidPath = path.join(dir, "mihomo.pid");
    const logPath = path.join(dir, "mihomo.log");
    const candidateText = renderCandidateFile(raw);
    const configText = renderFacadeConfig(port, {
      bindAddress: mode === "slot" ? slotSpec.slotIp : "127.0.0.1",
      allowLan: mode === "slot",
    });
    this.writePrivateFile(candidatePath, candidateText);
    this.writePrivateFile(configPath, configText);

    const spec = {
      mode,
      nsName: slotSpec?.nsName ?? null,
      slot: slotNumber,
      port,
      dir,
      configPath,
      candidatePath,
      pidPath,
      logPath,
      endpoint,
    };
    let result;
    try {
      try {
        result = await this.system.startFacade(spec, {
          timeoutMs: options.timeoutMs ?? this.probeTimeoutMs,
        });
        if (!result || typeof result.ip !== "string" || !result.ip) {
          throw new Error(`facade ${endpoint} returned no exit IP`);
        }
      } catch (err) {
        try {
          if (this.system.stopFacade) {
            await this.system.stopFacade({ pidPath, dir, mode, endpoint });
          }
        } catch { }
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch { }
        throw err instanceof Error ? err : new Error(String(err));
      }

      const facade = {
        entryId,
        mode,
        slot: slotNumber,
        port,
        endpoint,
        proxyUrl: `http://${endpoint}`,
        dir,
        pidPath,
        exitIp: result.ip,
        latencyMs: typeof result.latencyMs === "number" ? result.latencyMs : null,
        startedAt: this.nowIso(),
      };
      await this.enqueueFacadeWrite(() => {
        const latest = this.loadFacades();
        latest.facades[entryId] = facade;
        this.saveFacades(latest);
      });
      return facade;
    } finally {
      this._reservedEndpoints.delete(endpoint);
    }
  }

  async stopFacade(entryId) {
    const existing = await this.enqueueFacadeWrite(() => {
      const facades = this.loadFacades();
      return facades.facades[entryId] || null;
    });
    if (!existing) return { entryId, stopped: false };
    try {
      if (this.system.stopFacade) {
        await this.system.stopFacade({
          pidPath: existing.pidPath,
          dir: existing.dir,
          mode: existing.mode,
          endpoint: existing.endpoint,
        });
      }
    } catch { }
    try {
      if (existing.dir) fs.rmSync(existing.dir, { recursive: true, force: true });
    } catch { }
    await this.enqueueFacadeWrite(() => {
      const latest = this.loadFacades();
      delete latest.facades[entryId];
      this.saveFacades(latest);
    });
    return { entryId, stopped: true };
  }

  async stopAllFacades() {
    const facades = this.loadFacades();
    const ids = Object.keys(facades.facades);
    let stopped = 0;
    for (const entryId of ids) {
      const result = await this.stopFacade(entryId);
      if (result.stopped) stopped++;
    }
    return { stopped };
  }

  async startFacades(options = {}) {
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit <= 0) {
        throw new TypeError("limit must be a positive integer");
      }
    }
    await this.stopAllFacades();
    const pool = this.loadLivePool();
    const entries = Object.values(pool.entries).sort((a, b) => a.id.localeCompare(b.id));
    const started = [];
    const failed = [];
    const seenExitIps = new Set();
    let skippedDuplicate = 0;
    let attempted = 0;
    for (const entry of entries) {
      if (options.limit !== undefined && attempted >= options.limit) break;
      const key = entry.exitIp || entry.id;
      if (seenExitIps.has(key)) {
        skippedDuplicate++;
        continue;
      }
      attempted++;
      try {
        const facade = await this.startFacade(entry.id, options);
        seenExitIps.add(key);
        started.push({
          entryId: facade.entryId,
          mode: facade.mode,
          slot: facade.slot,
          endpoint: facade.endpoint,
          proxyUrl: facade.proxyUrl,
          exitIp: facade.exitIp,
          latencyMs: facade.latencyMs,
        });
      } catch (err) {
        failed.push({
          entryId: entry.id.slice(0, 12),
          error: String(err?.message || err).slice(0, 160),
        });
      }
    }
    const listSummary = await this.writeExitList(
      options.exitList || this.exitListDefaultPath()
    );
    return {
      started,
      failed,
      skippedDuplicate,
      exitList: listSummary.exitList,
      count: listSummary.count,
      endpoints: listSummary.endpoints,
    };
  }

  async writeExitList(filePath) {
    if (typeof filePath !== "string" || !filePath.trim()) {
      throw new TypeError("exit list path is required");
    }
    const resolved = path.resolve(filePath);
    const facades = this.loadFacades();
    const list = Object.values(facades.facades).sort((a, b) =>
      a.entryId.localeCompare(b.entryId)
    );
    const lines = [];
    const endpoints = [];
    for (const facade of list) {
      const proxyUrl = facade.proxyUrl || `http://${facade.endpoint}`;
      endpoints.push(proxyUrl);
      lines.push(
        `# ${facade.entryId.slice(0, 12)} ${facade.exitIp || "-"} ${facade.mode}${facade.slot ? `-${facade.slot}` : ""
        }`
      );
      lines.push(proxyUrl);
    }
    this.writePrivateFile(resolved, lines.length ? `${lines.join("\n")}\n` : "");
    return { exitList: resolved, count: endpoints.length, endpoints };
  }

  statusFacades() {
    return this.loadFacades();
  }

  inventory() {
    const pool = this.loadLivePool();
    const facades = this.loadFacades();
    const live = Object.values(pool.entries).sort((a, b) => a.id.localeCompare(b.id));
    const listeners = Object.values(facades.facades)
      .sort((a, b) => a.entryId.localeCompare(b.entryId))
      .map((facade) => ({
        entryId: facade.entryId,
        mode: facade.mode,
        slot: facade.slot,
        endpoint: facade.endpoint,
        proxyUrl: facade.proxyUrl || `http://${facade.endpoint}`,
        exitIp: facade.exitIp,
        latencyMs: facade.latencyMs,
        startedAt: facade.startedAt,
      }));
    return {
      stateDir: this.stateDir,
      updatedAt: this.nowIso(),
      liveCount: live.length,
      facadeCount: listeners.length,
      live,
      facades: listeners,
    };
  }

  async syncFlow(flow) {
    if (!flow || typeof flow.addExit !== "function") {
      throw new TypeError("flow with addExit is required");
    }
    const facades = this.loadFacades();
    const list = Object.values(facades.facades).sort((a, b) =>
      a.entryId.localeCompare(b.entryId)
    );
    let added = 0;
    let duplicates = 0;
    let evicted = 0;
    for (const facade of list) {
      const result = flow.addExit({
        id: facade.entryId,
        exitIp: facade.exitIp,
        endpoint: facade.endpoint,
        proxyUrl: facade.proxyUrl || `http://${facade.endpoint}`,
        slot: facade.slot ?? null,
        mode: facade.mode ?? null,
      });
      if (result.added) added++;
      if (result.duplicate) duplicates++;
      if (result.evicted) evicted++;
    }
    return { considered: list.length, added, duplicates, evicted };
  }

  async exec(slot, argv) {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some((x) => typeof x !== "string")) {
      throw new TypeError("exec requires a non-empty argv array of strings");
    }
    const spec = this.slotSpec(slot);
    const state = this.loadState();
    const meta = this.requireSlot(state, slot);
    if (meta.status !== "running") {
      throw new Error(`slot ${slot} is not running`);
    }
    return await this.system.execInSlot(spec, argv);
  }

  async status() {
    const state = this.loadState();
    return JSON.parse(JSON.stringify(state));
  }
}
