import fs from "node:fs";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  buildBootstrapSpec,
  hostNftRuleset,
  namespaceRoutePlan,
  renderCandidateFile,
  renderProbeConfig,
} from "./lib.mjs";
import { createJudgmentOrchestrator } from "./judgment.mjs";

const DEFAULT_JUDGMENT_POOL_OPTIONS = Object.freeze({
  floor: 3,
  cap: 50,
  totalCap: 150,
  mihomoRamMb: 60,
  ramBudgetMb: 9216,
});


export const DEFAULT_IP_ECHO_URLS = Object.freeze([
  "https://checkip.amazonaws.com",
  "https://ipinfo.io/ip",
  "https://api.ipify.org",
]);
export const DEFAULT_IP_ECHO_URL = DEFAULT_IP_ECHO_URLS[0];
export const DEFAULT_PROBE_TARGETS = Object.freeze([
  "https://www.gstatic.com/generate_204",
  "https://checkip.amazonaws.com",
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function errorText(result) {
  const raw = `${result.stderr || ""}\n${result.stdout || ""}`.trim();
  return raw ? raw.split(/\r?\n/).slice(-1)[0].slice(0, 240) : "";
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function normalizeIpEchoUrls(ipEchoUrls, ipEchoUrl) {
  if (ipEchoUrls !== undefined) {
    if (!Array.isArray(ipEchoUrls) || ipEchoUrls.length === 0) {
      throw new TypeError("ipEchoUrls must be a non-empty array of http(s) URLs");
    }
    return ipEchoUrls.map((target) => {
      if (typeof target !== "string" || !/^https?:\/\//i.test(target.trim())) {
        throw new TypeError("each IP echo URL must be an http(s) URL");
      }
      return target.trim();
    });
  }
  if (ipEchoUrl !== undefined) {
    if (typeof ipEchoUrl !== "string" || !/^https?:\/\//i.test(ipEchoUrl.trim())) {
      throw new TypeError("ipEchoUrl must be an http(s) URL");
    }
    return [ipEchoUrl.trim()];
  }
  return [...DEFAULT_IP_ECHO_URLS];
}

export function normalizeProbeTargets(probeTargets) {
  if (probeTargets === undefined) return [...DEFAULT_PROBE_TARGETS];
  if (!Array.isArray(probeTargets)) {
    throw new TypeError("probeTargets must be an array of http(s) URLs");
  }
  const normalized = [];
  for (const target of probeTargets) {
    if (typeof target !== "string" || !/^https?:\/\//i.test(target.trim())) {
      throw new TypeError("each probe target must be an http(s) URL");
    }
    normalized.push(target.trim());
  }
  return normalized;
}

export function createSystem(options = {}) {
  const useSudo =
    options.sudo ?? (typeof process.getuid === "function" && process.getuid() !== 0);
  const sudoPrefix = useSudo ? ["sudo", "-n"] : [];
  const ipBin = options.ipBin ?? "ip";
  const nftBin = options.nftBin ?? "nft";
  const curlBin = options.curlBin ?? "curl";
  const mihomoBin = options.mihomoBin ?? "/usr/bin/mihomo";
  const iface = options.iface ?? "eth0";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const judgment = createJudgmentOrchestrator({
    sudo: options.sudo,
    stateDir: options.stateDir,
    providerUrl: options.providerUrl,
    model: options.model,
    poolOptions: DEFAULT_JUDGMENT_POOL_OPTIONS,
  });
  const probeTargets = normalizeProbeTargets(options.probeTargets);
  const ipEchoUrls = normalizeIpEchoUrls(options.ipEchoUrls, options.ipEchoUrl);
  let echoCursor = 0;

  function nextIpEchoUrl() {
    const url = ipEchoUrls[echoCursor % ipEchoUrls.length];
    echoCursor = (echoCursor + 1) % ipEchoUrls.length;
    return url;
  }

  function spawnAsync(bin, args, opts = {}) {
    const maxBuffer = opts.maxBuffer ?? 4 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, {
        stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
      });
      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      let settled = false;
      const done = (err, value) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(value);
      };
      child.stdout.on("data", (chunk) => {
        if (outLen < maxBuffer) {
          const remaining = maxBuffer - outLen;
          outChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          outLen += chunk.length;
        }
      });
      child.stderr.on("data", (chunk) => {
        if (errLen < maxBuffer) {
          const remaining = maxBuffer - errLen;
          errChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
          errLen += chunk.length;
        }
      });
      child.on("error", (err) => done(err));
      child.on("close", (code) => {
        done(null, {
          status: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
        });
      });
      if (opts.input !== undefined) {
        child.stdin.on("error", () => { });
        child.stdin.end(opts.input);
      }
    });
  }

  async function runPrivAsync(command, args, opts = {}) {
    const [bin, ...prefix] = [...sudoPrefix, command];
    const result = await spawnAsync(bin, [...prefix, ...args], opts);
    if (result.status !== 0 && !opts.allowFailure) {
      throw new Error(
        `${command} ${args.slice(0, 2).join(" ")} failed (exit ${result.status})${errorText(result) ? `: ${errorText(result)}` : ""
        }`
      );
    }
    return result;
  }

  function runPriv(command, args, opts = {}) {
    const [bin, ...prefix] = [...sudoPrefix, command];
    const result = spawnSync(bin, [...prefix, ...args], {
      encoding: "utf8",
      input: opts.input,
      maxBuffer: opts.maxBuffer ?? 4 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (result.status !== 0 && !opts.allowFailure) {
      throw new Error(
        `${command} ${args.slice(0, 2).join(" ")} failed (exit ${result.status})${errorText(result) ? `: ${errorText(result)}` : ""
        }`
      );
    }
    return result;
  }

  function readPid(spec) {
    try {
      const raw = fs.readFileSync(spec.pidPath, "utf8").trim();
      const pid = Number.parseInt(raw, 10);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      const result = runPriv("cat", [spec.pidPath], { allowFailure: true });
      if (result.status !== 0) return null;
      const pid = Number.parseInt(String(result.stdout).trim(), 10);
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }
  }

  function curlConfigValue(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, "");
  }

  async function writeResolv(spec) {
    runPriv("mkdir", ["-p", `/etc/netns/${spec.nsName}`]);
    runPriv(
      "sh",
      ["-c", 'cat > "$1"', "sh", `/etc/netns/${spec.nsName}/resolv.conf`],
      { input: "nameserver 1.1.1.1\nnameserver 8.8.8.8\n" }
    );
  }

  async function cleanupBootstrapNamespace(spec) {
    runPriv(nftBin, ["delete", "table", "inet", spec.nftTable], { allowFailure: true });
    runPriv(ipBin, ["netns", "del", spec.nsName], { allowFailure: true });
    runPriv(ipBin, ["link", "del", spec.hostVeth], { allowFailure: true });
    runPriv("rm", ["-rf", `/etc/netns/${spec.nsName}`], { allowFailure: true });
  }

  async function setupBootstrapNamespace(spec) {
    runPriv(ipBin, ["netns", "add", spec.nsName]);
    try {
      runPriv(ipBin, [
        "link",
        "add",
        spec.hostVeth,
        "type",
        "veth",
        "peer",
        "name",
        spec.slotVeth,
      ]);
      runPriv(ipBin, ["link", "set", spec.slotVeth, "netns", spec.nsName]);
      runPriv(ipBin, ["addr", "add", `${spec.hostIp}/30`, "dev", spec.hostVeth]);
      runPriv(ipBin, ["link", "set", spec.hostVeth, "up"]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", "lo", "up"]);
      runPriv(ipBin, [
        "netns",
        "exec",
        spec.nsName,
        ipBin,
        "addr",
        "add",
        `${spec.slotIp}/30`,
        "dev",
        spec.slotVeth,
      ]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", spec.slotVeth, "up"]);
      runPriv(ipBin, [
        "netns",
        "exec",
        spec.nsName,
        ipBin,
        "route",
        "add",
        "default",
        "via",
        spec.hostIp,
        "dev",
        spec.slotVeth,
      ]);
      await writeResolv(spec);
      runPriv(nftBin, ["-f", "-"], { input: hostNftRuleset(spec, { iface }) });
    } catch (err) {
      await cleanupBootstrapNamespace(spec);
      throw err;
    }
  }

  async function fetchViaBypass(url) {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new Error("bootstrap URL must be http(s)");
    }
    const usedIds = new Set();
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let id;
      do {
        id = crypto.randomBytes(3).toString("hex");
      } while (usedIds.has(id));
      usedIds.add(id);
      const spec = buildBootstrapSpec(id);
      try {
        await setupBootstrapNamespace(spec);
        let result;
        try {
          const config = [
            `url = "${curlConfigValue(url)}"`,
            "fail",
            "silent",
            "show-error",
            "location",
            "compressed",
            "max-time = 30",
            'user-agent = "clash-verge/v1.7.7"',
            "",
          ].join("\n");
          result = runPriv(ipBin, ["netns", "exec", spec.nsName, curlBin, "-K", "-"], {
            input: config,
            allowFailure: true,
            maxBuffer: 32 * 1024 * 1024,
          });
        } finally {
          await cleanupBootstrapNamespace(spec);
        }
        if (result.status !== 0) {
          throw new Error(`bootstrap fetch failed (exit ${result.status})`);
        }
        return String(result.stdout || "");
      } catch (err) {
        lastError = err;
        if (/bootstrap fetch failed/.test(String(err?.message || ""))) break;
      }
    }
    throw lastError || new Error("bootstrap fetch failed");
  }

  async function fetchViaSlot(spec, url, options = {}) {
    if (!spec || !spec.nsName) throw new TypeError("slot spec is required");
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new Error("source URL must be http(s)");
    }
    const timeoutSec = Math.max(2, Math.min(60, Math.ceil((options.timeoutMs ?? 15000) / 1000)));
    const config = [
      `url = "${curlConfigValue(url)}"`,
      "fail",
      "silent",
      "show-error",
      "location",
      "compressed",
      `max-time = ${timeoutSec}`,
      'user-agent = "egress-core/1.0"',
      "",
    ].join("\n");
    const result = await runPrivAsync(ipBin, ["netns", "exec", spec.nsName, curlBin, "-K", "-"], {
      input: config,
      allowFailure: true,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.status !== 0) {
      throw new Error(`slot ${spec.slot} fetch failed (exit ${result.status})`);
    }
    return String(result.stdout || "");
  }

  async function stopPidGroup(pid, timeoutMs = 2500) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    const targets = [`-${pid}`, String(pid)];
    await runPrivAsync("kill", ["-TERM", ...targets], { allowFailure: true });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && isAlive(pid)) await sleep(100);
    if (isAlive(pid)) {
      await runPrivAsync("kill", ["-KILL", ...targets], { allowFailure: true });
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isAlive(pid)) await sleep(50);
    }
  }

  async function stopMihomo(spec) {
    const pid = readPid(spec);
    if (pid && isAlive(pid)) {
      await runPrivAsync("kill", ["-TERM", String(pid)], { allowFailure: true });
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline && isAlive(pid)) await sleep(100);
      if (isAlive(pid)) {
        await runPrivAsync("kill", ["-KILL", String(pid)], { allowFailure: true });
        const killDeadline = Date.now() + 1000;
        while (Date.now() < killDeadline && isAlive(pid)) await sleep(50);
      }
    }
    try {
      fs.rmSync(spec.pidPath, { force: true });
    } catch { }
  }

  async function reapOrphans(baseDir, opts = {}) {
    if (!baseDir || typeof baseDir !== "string") return { killed: 0 };
    const resolved = path.resolve(baseDir);
    const probesPrefix = path.join(resolved, "probes") + path.sep;
    const facadesPrefix = path.join(resolved, "facades") + path.sep;
    const includeFacades = Boolean(opts.includeFacades);
    const result = await runPrivAsync("ps", ["-eo", "pid=,args="], {
      allowFailure: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) return { killed: 0 };
    const pids = [];
    for (const rawLine of String(result.stdout || "").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const spaceIdx = line.indexOf(" ");
      if (spaceIdx <= 0) continue;
      const pid = Number.parseInt(line.slice(0, spaceIdx), 10);
      const args = line.slice(spaceIdx + 1);
      if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
      if (!args.includes(mihomoBin) && !args.includes("mihomo")) continue;
      if (args.includes(probesPrefix) || (includeFacades && args.includes(facadesPrefix))) {
        pids.push(pid);
      }
    }
    if (pids.length === 0) return { killed: 0 };
    const pidArgs = pids.map(String);
    await runPrivAsync("kill", ["-TERM", ...pidArgs], { allowFailure: true });
    await sleep(400);
    const stillAlive = pids.filter((pid) => isAlive(pid));
    if (stillAlive.length > 0) {
      await runPrivAsync("kill", ["-KILL", ...stillAlive.map(String)], { allowFailure: true });
    }
    try {
      fs.rmSync(path.join(resolved, "probes"), { recursive: true, force: true });
    } catch { }
    return { killed: pids.length };
  }

  async function cleanup(spec) {
    await stopMihomo(spec);
    runPriv(nftBin, ["delete", "table", "inet", spec.nftTable], { allowFailure: true });
    runPriv(ipBin, ["netns", "del", spec.nsName], { allowFailure: true });
    runPriv(ipBin, ["link", "del", spec.hostVeth], { allowFailure: true });
    runPriv("rm", ["-rf", `/etc/netns/${spec.nsName}`], { allowFailure: true });
    await sleep(50);
  }

  async function setup(spec) {
    await cleanup(spec);
    fs.mkdirSync(spec.mihomoDir, { recursive: true, mode: 0o700 });

    runPriv(ipBin, ["netns", "add", spec.nsName]);
    try {
      runPriv(ipBin, ["link", "add", spec.hostVeth, "type", "veth", "peer", "name", spec.slotVeth]);
      runPriv(ipBin, ["link", "set", spec.slotVeth, "netns", spec.nsName]);
      runPriv(ipBin, ["addr", "add", `${spec.hostIp}/30`, "dev", spec.hostVeth]);
      runPriv(ipBin, ["link", "set", spec.hostVeth, "up"]);

      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", "lo", "up"]);
      runPriv(ipBin, [
        "netns",
        "exec",
        spec.nsName,
        ipBin,
        "addr",
        "add",
        `${spec.slotIp}/30`,
        "dev",
        spec.slotVeth,
      ]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", spec.slotVeth, "up"]);

      const plan = namespaceRoutePlan(spec);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, ...plan.route]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, ...plan.rule]);

      await writeResolv(spec);
      runPriv(nftBin, ["-f", "-"], { input: hostNftRuleset(spec, { iface }) });
    } catch (err) {
      await cleanup(spec);
      throw err;
    }
  }

  async function startMihomo(spec) {
    fs.mkdirSync(spec.mihomoDir, { recursive: true, mode: 0o700 });
    try {
      fs.rmSync(spec.pidPath, { force: true });
    } catch { }
    const logFd = fs.openSync(spec.logPath, "a", 0o600);
    const command = [
      ...sudoPrefix,
      ipBin,
      "netns",
      "exec",
      spec.nsName,
      "/bin/sh",
      "-c",
      'echo $$ > "$1"; chmod 644 "$1"; exec "$2" -d "$3" -f "$4"',
      "sh",
      spec.pidPath,
      mihomoBin,
      spec.mihomoDir,
      spec.configPath,
    ];
    const [bin, ...args] = command;
    let child;
    try {
      child = spawn(bin, args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (readPid(spec)) return;
      await sleep(50);
    }
    throw new Error(`slot ${spec.slot} mihomo did not start`);
  }

  async function waitReady(spec, secret, timeoutMs = 15000) {
    const url = `http://${spec.slotIp}:${spec.controllerPort}/version`;
    const deadline = Date.now() + timeoutMs;
    let lastError = "controller not reachable";
    while (Date.now() < deadline) {
      try {
        const response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const table = runPriv(
            ipBin,
            ["netns", "exec", spec.nsName, ipBin, "-4", "route", "show", "table", "2022"],
            { allowFailure: true }
          );
          const main = runPriv(
            ipBin,
            ["netns", "exec", spec.nsName, ipBin, "-4", "route", "show", "default"],
            { allowFailure: true }
          );
          const tableReady =
            table.status === 0 && /(^|\n)default\b[^\n]*\bdev Meta\b/.test(String(table.stdout));
          const mainReady =
            main.status === 0 && /(^|\n)default\b[^\n]*\bdev Meta\b/.test(String(main.stdout));
          if (tableReady || mainReady) return;
          lastError = "tun route not ready";
        } else {
          lastError = `HTTP ${response.status}`;
        }
      } catch (err) {
        lastError = err?.name || "error";
      }
      if (!readPid(spec)) {
        throw new Error(`slot ${spec.slot} mihomo exited before becoming ready`);
      }
      await sleep(150);
    }
    throw new Error(`slot ${spec.slot} controller did not become ready (${lastError})`);
  }

  async function probeExit(spec, timeoutMs = 12000) {
    const deadline = Date.now() + timeoutMs;
    let lastError = "";
    while (Date.now() < deadline) {
      const remainingMs = deadline - Date.now();
      const seconds = Math.max(2, Math.min(5, Math.ceil(remainingMs / 1000)));
      const started = Date.now();
      const result = runPriv(
        ipBin,
        [
          "netns",
          "exec",
          spec.nsName,
          curlBin,
          "-4",
          "-sS",
          "-m",
          String(seconds),
          nextIpEchoUrl(),
        ],
        { allowFailure: true }
      );
      if (result.status === 0) {
        const ip = String(result.stdout || "").trim();
        if (net.isIP(ip)) return { ip, latencyMs: Date.now() - started };
        lastError = "invalid exit IP";
      } else {
        lastError = `exit ${result.status}${errorText(result) ? `: ${errorText(result)}` : ""}`;
      }
      await sleep(300);
    }
    throw new Error(`slot ${spec.slot} exit probe failed (${lastError || "timeout"})`);
  }

  function findFreePort() {
    return new Promise((resolve, reject) => {
      const server = net.createServer();
      server.unref();
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;
        server.close(() => resolve(port));
      });
    });
  }

  async function runProxyProbe({ mode, spec, uri, baseDir, timeoutMs, targets = probeTargets }) {
    const probeDir = path.join(baseDir, "probes", crypto.randomBytes(6).toString("hex"));
    let logFd = null;
    let localPid = null;
    let slotChildPid = null;
    let slotPidPath = null;
    try {
      fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
      const port = await findFreePort();
      const configPath = path.join(probeDir, "config.yaml");
      const candidatePath = path.join(probeDir, "candidate.yaml");
      const logPath = path.join(probeDir, "mihomo.log");
      fs.writeFileSync(candidatePath, renderCandidateFile(uri), { mode: 0o600 });
      fs.writeFileSync(configPath, renderProbeConfig(port), { mode: 0o600 });
      logFd = fs.openSync(logPath, "w", 0o600);

      if (mode === "slot") {
        if (!spec || !spec.nsName) throw new Error("slot spec is required");
        const probePidPath = path.join(probeDir, "mihomo.pid");
        const command = [
          ...sudoPrefix,
          ipBin,
          "netns",
          "exec",
          spec.nsName,
          "/bin/sh",
          "-c",
          'echo $$ > "$1"; chmod 644 "$1"; exec "$2" -d "$3" -f "$4"',
          "sh",
          probePidPath,
          mihomoBin,
          probeDir,
          configPath,
        ];
        const [bin, ...args] = command;
        const child = spawn(bin, args, {
          detached: true,
          stdio: ["ignore", logFd, logFd],
        });
        child.unref();
        slotChildPid = child.pid || null;
        slotPidPath = probePidPath;
        const startDeadline = Date.now() + 5000;
        while (Date.now() < startDeadline) {
          if (fs.existsSync(probePidPath)) {
            const parsed = Number.parseInt(fs.readFileSync(probePidPath, "utf8").trim(), 10);
            if (Number.isInteger(parsed) && parsed > 0) break;
          }
          if (child.exitCode !== null) break;
          await sleep(50);
        }
        const startedPid = fs.existsSync(probePidPath)
          ? Number.parseInt(fs.readFileSync(probePidPath, "utf8").trim(), 10)
          : 0;
        if (!Number.isInteger(startedPid) || startedPid <= 0) {
          throw new Error("candidate mihomo did not start");
        }
      } else {
        const child = spawn(mihomoBin, ["-d", probeDir, "-f", configPath], {
          detached: true,
          stdio: ["ignore", logFd, logFd],
        });
        child.unref();
        localPid = child.pid || null;
      }
      try {
        fs.closeSync(logFd);
      } finally {
        logFd = null;
      }

      const deadline = Date.now() + timeoutMs;
      let exitIp = null;
      let latencyMs = null;
      while (Date.now() < deadline) {
        if (mode === "slot") {
          const pid = readPid({ pidPath: slotPidPath });
          if (!pid || !isAlive(pid)) break;
        } else if (localPid && !isAlive(localPid)) {
          break;
        }
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 500) break;
        const seconds = Math.max(2, Math.min(5, Math.ceil(remainingMs / 1000)));
        const args = [
          "-sS",
          "-m",
          String(seconds),
          "-x",
          `http://127.0.0.1:${port}`,
          nextIpEchoUrl(),
        ];
        const started = Date.now();
        const result =
          mode === "slot"
            ? await runPrivAsync(ipBin, ["netns", "exec", spec.nsName, curlBin, ...args], {
              allowFailure: true,
              maxBuffer: 1024 * 1024,
            })
            : await spawnAsync(curlBin, args, { maxBuffer: 1024 * 1024 });
        if (result.status === 0) {
          const candidateIp = String(result.stdout || "").trim();
          if (net.isIP(candidateIp)) {
            exitIp = candidateIp;
            latencyMs = Date.now() - started;
            break;
          }
        }
        await sleep(200);
      }
      if (!exitIp) return { ok: false, error: "candidate egress probe failed" };

      if (targets.length === 0) {
        return { ok: true, exitIp, latencyMs };
      }

      let lastCode = Number.NaN;
      let reached = false;
      for (const targetUrl of targets) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 500) {
          return { ok: false, error: "candidate reachability probe timed out" };
        }
        const seconds = Math.max(2, Math.min(8, Math.ceil(remainingMs / 1000)));
        const targetArgs = [
          "-sS",
          "-m",
          String(seconds),
          "-o",
          "/dev/null",
          "-w",
          "%{http_code}",
          "-x",
          `http://127.0.0.1:${port}`,
          targetUrl,
        ];
        const targetResult =
          mode === "slot"
            ? await runPrivAsync(ipBin, ["netns", "exec", spec.nsName, curlBin, ...targetArgs], {
              allowFailure: true,
              maxBuffer: 1024 * 1024,
            })
            : await spawnAsync(curlBin, targetArgs, { maxBuffer: 1024 * 1024 });
        const code =
          targetResult.status === 0
            ? Number.parseInt(String(targetResult.stdout || "").trim(), 10)
            : Number.NaN;
        if (Number.isFinite(code) && code >= 200 && code < 400) {
          reached = true;
          break;
        }
        lastCode = code;
      }
      if (!reached) {
        return {
          ok: false,
          error: `candidate reachability probe failed${Number.isFinite(lastCode) ? ` (HTTP ${lastCode})` : ""}`,
        };
      }
      return { ok: true, exitIp, latencyMs };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    } finally {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch { }
      }
      if (mode === "slot") {
        if (slotPidPath) {
          try {
            await stopMihomo({ pidPath: slotPidPath });
          } catch { }
        }
        if (slotChildPid && isAlive(slotChildPid)) {
          try {
            await stopPidGroup(slotChildPid, 1000);
          } catch { }
        }
      }
      if (localPid) {
        try {
          process.kill(localPid, "SIGTERM");
        } catch { }
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && isAlive(localPid)) await sleep(50);
        if (isAlive(localPid)) {
          try {
            process.kill(localPid, "SIGKILL");
          } catch { }
        }
      }
      try {
        fs.rmSync(probeDir, { recursive: true, force: true });
      } catch { }
    }
  }

  async function stopFacade(spec) {
    await stopMihomo({ pidPath: spec.pidPath });
  }

  async function startFacade(spec, options = {}) {
    const timeoutMs = options.timeoutMs ?? 12000;
    if (!spec || !spec.pidPath || !spec.configPath || !spec.dir || !spec.endpoint) {
      throw new TypeError("facade spec is incomplete");
    }
    if (spec.mode !== "slot" && spec.mode !== "direct") {
      throw new TypeError(`unsupported facade mode: ${spec.mode}`);
    }
    if (spec.mode === "slot" && !spec.nsName) {
      throw new TypeError("slot facade requires nsName");
    }
    fs.mkdirSync(spec.dir, { recursive: true, mode: 0o700 });
    try {
      fs.rmSync(spec.pidPath, { force: true });
    } catch { }
    const logFd = fs.openSync(spec.logPath, "a", 0o600);
    const command =
      spec.mode === "slot"
        ? [
          ...sudoPrefix,
          ipBin,
          "netns",
          "exec",
          spec.nsName,
          "/bin/sh",
          "-c",
          'echo $$ > "$1"; chmod 644 "$1"; exec "$2" -d "$3" -f "$4"',
          "sh",
          spec.pidPath,
          mihomoBin,
          spec.dir,
          spec.configPath,
        ]
        : [
          "/bin/sh",
          "-c",
          'echo $$ > "$1"; exec "$2" -d "$3" -f "$4"',
          "sh",
          spec.pidPath,
          mihomoBin,
          spec.dir,
          spec.configPath,
        ];
    let child;
    try {
      const [bin, ...args] = command;
      child = spawn(bin, args, {
        detached: true,
        stdio: ["ignore", logFd, logFd],
      });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();

    const startDeadline = Date.now() + 1500;
    while (Date.now() < startDeadline && !readPid(spec)) {
      await sleep(50);
    }
    if (!readPid(spec)) {
      throw new Error(`facade ${spec.endpoint} did not start`);
    }

    const deadline = Date.now() + timeoutMs;
    let lastError = "timeout";
    while (Date.now() < deadline) {
      const pid = readPid(spec);
      if (!pid || !isAlive(pid)) {
        lastError = "process exited";
        break;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 300) break;
      const seconds = Math.max(2, Math.min(5, Math.ceil(remainingMs / 1000)));
      const started = Date.now();
      const result = await runPrivAsync(
        curlBin,
        [
          "-4",
          "-sS",
          "-m",
          String(seconds),
          "-x",
          `http://${spec.endpoint}`,
          nextIpEchoUrl(),
        ],
        { allowFailure: true, maxBuffer: 1024 * 1024 }
      );
      if (result.status === 0) {
        const ip = String(result.stdout || "").trim();
        if (net.isIP(ip)) {
          return {
            ok: true,
            ip,
            latencyMs: Date.now() - started,
            endpoint: spec.endpoint,
            proxyUrl: `http://${spec.endpoint}`,
          };
        }
        lastError = "invalid exit IP";
      } else {
        lastError = `exit ${result.status}`;
      }
      await sleep(200);
    }
    await stopFacade(spec);
    throw new Error(`facade ${spec.endpoint} did not become ready (${lastError})`);
  }

  async function probeViaSlot(spec, uri, options = {}) {
    const baseDir = options.baseDir;
    const timeoutMs = options.timeoutMs ?? 12000;
    const targets = options.probeTargets !== undefined
      ? normalizeProbeTargets(options.probeTargets)
      : probeTargets;
    if (!baseDir) throw new TypeError("baseDir is required");
    if (!spec || !spec.nsName) throw new TypeError("slot spec is required");
    return await runProxyProbe({ mode: "slot", spec, uri, baseDir, timeoutMs, targets });
  }

  async function probeDirect(uri, options = {}) {
    const baseDir = options.baseDir;
    const timeoutMs = options.timeoutMs ?? 12000;
    const targets = options.probeTargets !== undefined
      ? normalizeProbeTargets(options.probeTargets)
      : probeTargets;
    if (!baseDir) throw new TypeError("baseDir is required");
    return await runProxyProbe({ mode: "direct", uri, baseDir, timeoutMs, targets });
  }

  function execInSlot(spec, argv) {
    const [bin, ...prefix] = [...sudoPrefix, ipBin, "netns", "exec", spec.nsName, ...argv];
    const result = spawnSync(bin, prefix, { stdio: "inherit" });
    if (result.error) throw result.error;
    return result.status ?? 1;
  }

  return {
    ipEchoUrls: [...ipEchoUrls],
    probeTargets: [...probeTargets],
    judgment,
    setup,
    cleanup,
    stopMihomo,
    startMihomo,
    waitReady,
    probeExit,
    execInSlot,
    fetchViaBypass,
    fetchViaSlot,
    startFacade,
    stopFacade,
    reapOrphans,
    probeViaSlot,
    probeDirect,
  };
}
