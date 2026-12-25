import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { configId } from "./caches.mjs";
import { classifyLiveConfig } from "./lib.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function tagCandidateUri(uri, name) {
  const hashIdx = uri.indexOf("#");
  const base = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  return `${base}#${name}`;
}

export function renderBatchProbeConfig({
  slotIp,
  mixedPort,
  controllerPort,
  secret,
  proxyAuthUser,
  proxyAuthPass,
  providerFile = "./candidates.yaml",
}) {
  return `mixed-port: ${mixedPort}
bind-address: ${slotIp}
allow-lan: true
authentication:
  - "${proxyAuthUser}:${proxyAuthPass}"
mode: rule
log-level: warning
ipv6: false
external-controller: ${slotIp}:${controllerPort}
secret: ${secret}
proxy-providers:
  batch:
    type: file
    path: ${providerFile}
    health-check:
      enable: false
proxy-groups:
  - name: chk
    type: select
    use:
      - batch
rules:
  - MATCH,chk
`;
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * BatchDelayProber tests 200-1000 candidate proxy/tunnel URIs in parallel inside
 * one mihomo process per outer slot using /group/chk/delay, then verifies exit
 * IPs of only the live survivors — 50-80x faster than spawning one mihomo per
 * candidate while using ~60 MB RAM per slot.
 */
export class BatchDelayProber {
  constructor(options = {}) {
    const {
      manager,
      delayTargetUrl = "https://www.gstatic.com/generate_204",
      ipEchoUrls = [
        "https://checkip.amazonaws.com",
        "https://ipinfo.io/ip",
        "https://api.ipify.org",
      ],
      delayTimeoutMs = 3000,
      exitCheckTimeoutMs = 4000,
      maxSurvivorsPerBatch = 120,
      mihomoBin = "/usr/bin/mihomo",
      ipBin = "ip",
      curlBin = "curl",
      fetchImpl = globalThis.fetch,
      sudo = typeof process.getuid === "function" && process.getuid() !== 0,
    } = options;

    if (!manager || typeof manager.slotSpec !== "function") {
      throw new TypeError("manager with slotSpec() is required");
    }
    this.manager = manager;
    this.delayTargetUrl = delayTargetUrl;
    this.ipEchoUrls = ipEchoUrls;
    this.delayTimeoutMs = delayTimeoutMs;
    this.exitCheckTimeoutMs = exitCheckTimeoutMs;
    this.maxSurvivorsPerBatch = maxSurvivorsPerBatch;
    this.mihomoBin = mihomoBin;
    this.ipBin = ipBin;
    this.curlBin = curlBin;
    this.fetchImpl = fetchImpl;
    this.sudoPrefix = sudo ? ["sudo", "-n"] : [];
    this.echoCursor = 0;
    this.activeProcs = new Set();
    this.stopped = false;
  }

  nextIpEchoUrl() {
    const url = this.ipEchoUrls[this.echoCursor % this.ipEchoUrls.length];
    this.echoCursor = (this.echoCursor + 1) % this.ipEchoUrls.length;
    return url;
  }

  async _runCurl(proxyUrl, targetUrl, timeoutMs) {
    const sec = Math.max(2, Math.min(8, Math.ceil(timeoutMs / 1000)));
    return await new Promise((resolve) => {
      const child = spawn(
        this.curlBin,
        ["-4", "-sS", "-m", String(sec), "-x", proxyUrl, targetUrl],
        { stdio: ["ignore", "pipe", "ignore"] }
      );
      let out = "";
      child.stdout.on("data", (c) => {
        if (out.length < 1024) out += c.toString("utf8");
      });
      child.on("error", () => resolve({ ok: false, stdout: "" }));
      child.on("close", (code) => resolve({ ok: code === 0, stdout: out.trim() }));
    });
  }

  async _stopChild(child, pidPath, probeDir) {
    this.activeProcs.delete(child);
    let pid = null;
    try {
      if (pidPath && fs.existsSync(pidPath)) {
        const parsed = Number.parseInt(fs.readFileSync(pidPath, "utf8").trim(), 10);
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
      }
    } catch {}
    if (pid && isAlive(pid)) {
      const killArgs = [...this.sudoPrefix, "kill", "-TERM", String(pid)];
      spawn(killArgs[0], killArgs.slice(1), { stdio: "ignore" });
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && isAlive(pid)) await sleep(50);
      if (isAlive(pid)) {
        const forceArgs = [...this.sudoPrefix, "kill", "-KILL", String(pid)];
        spawn(forceArgs[0], forceArgs.slice(1), { stdio: "ignore" });
      }
    }
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    if (probeDir) {
      try {
        fs.rmSync(probeDir, { recursive: true, force: true });
      } catch {}
    }
  }

  /**
   * Run one parallel batch delay scan on `slotId`, returning:
   *   { live: [{ id, uri, exitIp, delayMs, slot, kind, protocol }], deadIds: string[], scanned: number, delayLive: number, elapsedMs: number }
   */
  async probeBatch(candidates, slotId, options = {}) {
    if (this.stopped || !Array.isArray(candidates) || candidates.length === 0) {
      return { live: [], deadIds: [], scanned: 0, delayLive: 0, elapsedMs: 0 };
    }
    const startedAt = Date.now();
    const spec = this.manager.slotSpec(slotId);
    const state = this.manager.loadState();
    const slotExitIp = state?.slots?.[String(slotId)]?.exitIp || null;
    const delayTimeoutMs = options.delayTimeoutMs ?? this.delayTimeoutMs;
    const verifyExitIp = options.verifyExitIp !== false;

    const valid = [];
    const deadIds = [];
    const nameToEntry = new Map();
    const lines = [];
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      const uri = typeof item === "string" ? item : item?.uri;
      const id = (typeof item === "object" && item?.id) || (uri ? configId(uri) : null);
      if (!uri || !id) continue;
      const classified = classifyLiveConfig(uri);
      if (!classified.ok) {
        deadIds.push(id);
        continue;
      }
      const tag = `c_${i}`;
      nameToEntry.set(tag, { id, uri: uri.trim(), kind: classified.kind, protocol: classified.protocol });
      valid.push({ id, tag });
      lines.push(tagCandidateUri(uri.trim(), tag));
    }
    if (lines.length === 0) {
      return { live: [], deadIds, scanned: 0, delayLive: 0, elapsedMs: Date.now() - startedAt };
    }

    const probeDir = path.join(
      this.manager.stateDir,
      "probes",
      `batch-${slotId}-${crypto.randomBytes(4).toString("hex")}`
    );
    const candidatePath = path.join(probeDir, "candidates.yaml");
    const configPath = path.join(probeDir, "config.yaml");
    const pidPath = path.join(probeDir, "mihomo.pid");
    const logPath = path.join(probeDir, "mihomo.log");
    let child = null;
    let logFd = null;

    try {
      fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
      const mixedPort = await findFreePort();
      let controllerPort = await findFreePort();
      if (controllerPort === mixedPort) controllerPort = await findFreePort();
      const secret = crypto.randomBytes(16).toString("hex");
      const proxyAuthUser = "probe";
      const proxyAuthPass = crypto.randomBytes(12).toString("hex");

      fs.writeFileSync(candidatePath, `${lines.join("\n")}\n`, { mode: 0o600 });
      fs.writeFileSync(
        configPath,
        renderBatchProbeConfig({
          slotIp: spec.slotIp,
          mixedPort,
          controllerPort,
          secret,
          proxyAuthUser,
          proxyAuthPass,
        }),
        { mode: 0o600 }
      );
      logFd = fs.openSync(logPath, "w", 0o600);
      const command = [
        ...this.sudoPrefix,
        this.ipBin,
        "netns",
        "exec",
        spec.nsName,
        "/bin/sh",
        "-c",
        'echo $$ > "$1"; chmod 644 "$1"; exec "$2" -d "$3" -f "$4"',
        "sh",
        pidPath,
        this.mihomoBin,
        probeDir,
        configPath,
      ];
      child = spawn(command[0], command.slice(1), {
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
      child.unref();
      this.activeProcs.add(child);
      fs.closeSync(logFd);
      logFd = null;

      const ctrlBase = `http://${spec.slotIp}:${controllerPort}`;
      const authHeaders = { Authorization: `Bearer ${secret}` };
      let ready = false;
      const bootDeadline = Date.now() + 8000;
      while (Date.now() < bootDeadline && !this.stopped) {
        try {
          const res = await this.fetchImpl(`${ctrlBase}/version`, {
            headers: authHeaders,
            signal: AbortSignal.timeout(1000),
          });
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {}
        await sleep(80);
      }
      if (!ready) {
        return {
          live: [],
          deadIds: valid.map((v) => v.id),
          scanned: valid.length,
          delayLive: 0,
          elapsedMs: Date.now() - startedAt,
        };
      }

      // Let proxy-provider finish parsing large batches before /group/chk/delay.
      const waitProviderDeadline = Date.now() + 3000;
      while (Date.now() < waitProviderDeadline && !this.stopped) {
        try {
          const r = await this.fetchImpl(`${ctrlBase}/providers/proxies/batch`, {
            headers: authHeaders,
            signal: AbortSignal.timeout(1000),
          });
          if (r.ok) {
            const j = await r.json();
            if (Array.isArray(j?.proxies) && j.proxies.length > 0) break;
          }
        } catch {}
        await sleep(80);
      }

      const delayUrl = `${ctrlBase}/group/chk/delay?timeout=${delayTimeoutMs}&url=${encodeURIComponent(
        this.delayTargetUrl
      )}`;
      const delayRes = await this.fetchImpl(delayUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(delayTimeoutMs + 12_000),
      });
      if (!delayRes.ok) {
        return {
          live: [],
          deadIds: valid.map((v) => v.id),
          scanned: valid.length,
          delayLive: 0,
          elapsedMs: Date.now() - startedAt,
        };
      }
      const delays = await delayRes.json();
      const survivors = [];
      for (const [name, delayMs] of Object.entries(delays || {})) {
        if (typeof delayMs === "number" && delayMs > 0 && nameToEntry.has(name)) {
          survivors.push({ name, delayMs, ...nameToEntry.get(name) });
        }
      }
      survivors.sort((a, b) => a.delayMs - b.delayMs);
      const aliveNames = new Set(survivors.map((s) => s.name));
      for (const { id, tag } of valid) {
        if (!aliveNames.has(tag)) deadIds.push(id);
      }

      const live = [];
      if (!verifyExitIp) {
        for (const s of survivors.slice(0, this.maxSurvivorsPerBatch)) {
          live.push({
            id: s.id,
            uri: s.uri,
            exitIp: null,
            latencyMs: s.delayMs,
            slot: slotId,
            kind: s.kind,
            protocol: s.protocol,
          });
        }
      } else {
        const proxyUrl = `http://${proxyAuthUser}:${proxyAuthPass}@${spec.slotIp}:${mixedPort}`;
        const toVerify = survivors.slice(0, this.maxSurvivorsPerBatch);
        for (const s of toVerify) {
          if (this.stopped) break;
          const putRes = await this.fetchImpl(`${ctrlBase}/proxies/chk`, {
            method: "PUT",
            headers: { ...authHeaders, "Content-Type": "application/json" },
            body: JSON.stringify({ name: s.name }),
            signal: AbortSignal.timeout(1500),
          }).catch(() => null);
          if (!putRes || !putRes.ok) continue;
          const curlRes = await this._runCurl(proxyUrl, this.nextIpEchoUrl(), this.exitCheckTimeoutMs);
          if (!curlRes.ok || !net.isIP(curlRes.stdout)) {
            deadIds.push(s.id);
            continue;
          }
          if (slotExitIp && curlRes.stdout === slotExitIp) {
            deadIds.push(s.id);
            continue;
          }
          live.push({
            id: s.id,
            uri: s.uri,
            exitIp: curlRes.stdout,
            latencyMs: s.delayMs,
            slot: slotId,
            kind: s.kind,
            protocol: s.protocol,
          });
        }
      }

      return {
        live,
        deadIds,
        scanned: valid.length,
        delayLive: survivors.length,
        elapsedMs: Date.now() - startedAt,
      };
    } catch {
      return {
        live: [],
        deadIds: valid.map((v) => v.id),
        scanned: valid.length,
        delayLive: 0,
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {}
      }
      await this._stopChild(child, pidPath, probeDir);
    }
  }

  stop() {
    this.stopped = true;
    for (const child of this.activeProcs) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  }
}
