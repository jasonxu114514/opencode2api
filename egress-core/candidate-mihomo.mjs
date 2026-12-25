#!/usr/bin/env node
// Per-candidate Throne-forced mihomo manager.
// Each candidate gets its OWN isolated mihomo in its own network namespace.
// The namespace egress is forced through Throne (mark 0x2023 -> table 2022 ->
// throne-tun), so the candidate's tunnel underlay never uses the host ISP IP.
// This removes the mihomo global-egress-pool-selector race: each candidate
// mihomo is independent, so liveness/quota/router judgments can run in
// parallel without racing on a shared selector.
//
// Warm pool: candidates can be kept running (warmStart) and borrowed by the
// judgment orchestrator without start-stop latency. Every warm candidate is
// verified to actually egress through throne-tun before being handed out.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  classifyConfig,
  hostNftRuleset,
  namespaceRoutePlan,
  renderMihomoConfig,
  renderUpstreamFile,
} from "./lib.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(result) {
  const t = String(result?.stderr || "").trim();
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

export function createCandidateManager(options = {}) {
  const useSudo =
    options.sudo ?? (typeof process.getuid === "function" && process.getuid() !== 0);
  const sudoPrefix = useSudo ? ["sudo", "-n"] : [];
  const ipBin = options.ipBin ?? "ip";
  const nftBin = options.nftBin ?? "nft";
  const curlBin = options.curlBin ?? "curl";
  const mihomoBin = options.mihomoBin ?? "/usr/bin/mihomo";
  const throneIface = options.throneIface ?? "throne-tun";
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const ipEchoUrls = Array.isArray(options.ipEchoUrls) && options.ipEchoUrls.length
    ? options.ipEchoUrls
    : ["https://api.ipify.org", "https://ifconfig.me/ip", "https://icanhazip.com"];
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : null;
  const subnetOctetBase = Number.isInteger(options.subnetOctetBase) ? options.subnetOctetBase : 30;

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
        `${command} ${args.slice(0, 2).join(" ")} failed (exit ${result.status})${errorText(result) ? `: ${errorText(result)}` : ""}`
      );
    }
    return result;
  }

  function buildCandidateSpec(idx, options = {}) {
    if (!Number.isInteger(idx) || idx < 0) throw new RangeError("candidate idx must be a non-negative integer");
    if (idx >= 254) throw new RangeError("candidate idx must be < 254 (subnet scheme bound)");
    const octet = ((subnetOctetBase + idx) % 254) + 1;
    const suffix = String(idx).padStart(3, "0");
    const basePort = 21000 + idx * 2;
    const dir = options.dir
      ? path.resolve(options.dir)
      : stateDir
        ? path.join(stateDir, "candidates", suffix)
        : path.join(process.cwd(), ".candidate-mihomo", suffix);
    return {
      idx,
      nsName: `o2cand-${suffix}`,
      hostVeth: `o2ch${suffix}`,
      candVeth: `o2cs${suffix}`,
      nftTable: `o2cand_${suffix}`,
      subnet: `10.230.${octet}.0/30`,
      hostIp: `10.230.${octet}.1`,
      candIp: `10.230.${octet}.2`,
      slotVeth: `o2cs${suffix}`,
      underlayTable: 100,
      underlayMark: 30583,
      mixedPort: basePort,
      controllerPort: basePort + 1,
      dir,
      configPath: path.join(dir, "config.yaml"),
      upstreamPath: path.join(dir, "bootstrap-upstream.yaml"),
      pidPath: path.join(dir, "mihomo.pid"),
      logPath: path.join(dir, "mihomo.log"),
    };
  }

  function writePrivateFile(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, content, { mode: 0o600 });
  }

  async function writeResolv(spec) {
    runPriv("mkdir", ["-p", `/etc/netns/${spec.nsName}`]);
    runPriv(
      "sh",
      ["-c", 'cat > "$1"', "sh", `/etc/netns/${spec.nsName}/resolv.conf`],
      { input: "nameserver 1.1.1.1\nnameserver 8.8.8.8\n" }
    );
  }

  async function setupNamespace(spec) {
    runPriv(ipBin, ["netns", "add", spec.nsName]);
    try {
      runPriv(ipBin, ["link", "add", spec.hostVeth, "type", "veth", "peer", "name", spec.candVeth]);
      runPriv(ipBin, ["link", "set", spec.candVeth, "netns", spec.nsName]);
      runPriv(ipBin, ["addr", "add", `${spec.hostIp}/30`, "dev", spec.hostVeth]);
      runPriv(ipBin, ["link", "set", spec.hostVeth, "up"]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", "lo", "up"]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "addr", "add", `${spec.candIp}/30`, "dev", spec.candVeth]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, "link", "set", spec.candVeth, "up"]);
      const plan = namespaceRoutePlan(spec);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, ...plan.route]);
      runPriv(ipBin, ["netns", "exec", spec.nsName, ipBin, ...plan.rule]);
      await writeResolv(spec);
      runPriv(nftBin, ["-f", "-"], { input: hostNftRuleset(spec, { egressMode: "throne", throneIface }) });
    } catch (err) {
      await cleanupNamespace(spec);
      throw err;
    }
  }

  async function cleanupNamespace(spec) {
    runPriv(nftBin, ["delete", "table", "inet", spec.nftTable], { allowFailure: true });
    runPriv(ipBin, ["netns", "del", spec.nsName], { allowFailure: true });
    runPriv(ipBin, ["link", "del", spec.hostVeth], { allowFailure: true });
    runPriv("rm", ["-rf", `/etc/netns/${spec.nsName}`], { allowFailure: true });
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

  async function startMihomo(spec, secret, uri) {
    fs.mkdirSync(spec.dir, { recursive: true, mode: 0o700 });
    const upstreamText = renderUpstreamFile(uri);
    const configText = renderMihomoConfig({ ...spec, slotVeth: spec.candVeth }, { secret });
    writePrivateFile(spec.upstreamPath, upstreamText);
    writePrivateFile(spec.configPath, configText);
    try { fs.rmSync(spec.pidPath, { force: true }); } catch { }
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
      spec.dir,
      spec.configPath,
    ];
    const [bin, ...args] = command;
    let child;
    try {
      child = spawn(bin, args, { detached: true, stdio: ["ignore", logFd, logFd] });
    } finally {
      fs.closeSync(logFd);
    }
    child.unref();
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (readPid(spec)) return readPid(spec);
      await sleep(50);
    }
    throw new Error(`candidate ${spec.idx} mihomo did not start`);
  }

  async function waitReady(spec, secret, timeoutMs = 15000) {
    const url = `http://${spec.candIp}:${spec.controllerPort}/version`;
    const deadline = Date.now() + timeoutMs;
    let lastError = "controller not reachable";
    while (Date.now() < deadline) {
      try {
        const response = await fetchImpl(url, {
          headers: { Authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(1000),
        });
        if (response.ok) {
          const tun = runPriv(
            ipBin,
            ["netns", "exec", spec.nsName, ipBin, "-4", "route", "show", "table", "2022", "default"],
            { allowFailure: true }
          );
          const tunReady =
            tun.status === 0 && /(^|\n)default\b[^\n]*\bdev Meta\b/.test(String(tun.stdout));
          if (tunReady) return;
          lastError = "tun route not ready";
        } else {
          lastError = `HTTP ${response.status}`;
        }
      } catch (err) {
        lastError = err?.name || err;
      }
      if (!readPid(spec)) throw new Error(`candidate ${spec.idx} mihomo exited before ready`);
      await sleep(50);
    }
    throw new Error(`candidate ${spec.idx} mihomo did not start (${lastError})`);
  }

  async function livenessProbe(spec, options = {}) {
    const deadline = Date.now() + (options.timeoutMs ?? 15000);
    while (Date.now() < deadline) {
      const result = runPriv(
        ipBin,
        ["netns", "exec", spec.nsName, ipBin, "-4", "route", "show", "table", "2022", "default"],
        { allowFailure: true }
      );
      const hasTun = result.status === 0 && /(^|\n)default\b[^\n]*\bdev Meta\b/.test(String(result.stdout));
      if (hasTun && readPid(spec)) return { ok: true };
      await sleep(500);
    }
    throw new Error(`candidate ${spec.idx} liveness probe failed (timeout)`);
  }

  // Verify that a candidate namespace's egress actually routes through throne-tun.
  // Runs "ip route get" from inside the netns to confirm the default route's
  // dev is throne-tun (not host ISP interface). Returns { ok, via, detail }.
  async function verifyThroneEgress(spec) {
    try {
      const result = runPriv(
        ipBin,
        ["netns", "exec", spec.nsName, ipBin, "-4", "route", "get", "1.1.1.1"],
        { allowFailure: true, maxBuffer: 4 * 1024 }
      );
      const out = String(result.stdout || result.stderr || "");
      const viaMatch = out.match(/\bdev\s+(\S+)/);
      const via = viaMatch ? viaMatch[1] : null;
      const ok = via === throneIface;
      return { ok, via, detail: ok ? `egress via ${throneIface}` : `egress via ${via ?? "unknown"}` };
    } catch (err) {
      return { ok: false, via: null, detail: String(err?.message || err) };
    }
  }

  // --- Warm pool support -----------------------------------------------------
  // Warm candidates are kept running (namespace + mihomo) so they can be
  // borrowed by the judgment orchestrator without start-stop latency.
  // Every warm candidate is verified to actually egress through throne-tun.
  const warmCandidates = new Map(); // idx -> { spec, secret, uri, role, throne, exitIp, protocol }

  async function warmStart(idx, uri, role, options = {}) {
    const classified = classifyConfig(uri);
    if (!classified.eligible) throw new Error(classified.reason);
    const spec = buildCandidateSpec(idx, options);
    spec.role = role;
    const secret = crypto.randomBytes(24).toString("hex");
    await setupNamespace(spec);
    try {
      await startMihomo(spec, secret, uri);
      await waitReady(spec, secret, options.readyTimeoutMs ?? 15000);
      await livenessProbe(spec, { timeoutMs: options.probeTimeoutMs ?? 15000 });
      const throne = await verifyThroneEgress(spec);
      if (!throne.ok) {
        await stopCandidate({ spec });
        throw new Error(`candidate ${idx} throne egress verification failed: ${throne.detail}`);
      }
      const record = {
        idx,
        spec,
        secret,
        uri,
        role,
        exitIp: spec.candIp,
        protocol: classified.protocol,
        throne,
        startedAt: Date.now(),
      };
      warmCandidates.set(idx, record);
      return record;
    } catch (err) {
      await cleanupNamespace(spec);
      throw err;
    }
  }

  async function warmStop(idx) {
    const record = warmCandidates.get(idx);
    if (!record) return false;
    try { await stopCandidate({ spec: record.spec }); } catch { }
    warmCandidates.delete(idx);
    return true;
  }

  function warmGet(idx) {
    return warmCandidates.get(idx) ?? null;
  }

  function warmList() {
    return [...warmCandidates.values()];
  }

  function warmSize() {
    return warmCandidates.size;
  }

  async function startCandidate(idx, uri, options = {}) {
    const classified = classifyConfig(uri);
    if (!classified.eligible) throw new Error(classified.reason);
    const spec = buildCandidateSpec(idx, options);
    const secret = crypto.randomBytes(24).toString("hex");
    await setupNamespace(spec);
    try {
      await startMihomo(spec, secret, uri);
      await waitReady(spec, secret, options.readyTimeoutMs ?? 15000);
      await livenessProbe(spec, { timeoutMs: options.probeTimeoutMs ?? 15000 });
      const throne = await verifyThroneEgress(spec);
      if (!throne.ok) {
        await stopCandidate({ spec });
        throw new Error(`candidate ${idx} throne egress verification failed: ${throne.detail}`);
      }
      return {
        spec,
        secret,
        pid: readPid(spec),
        exitIp: spec.candIp,
        protocol: classified.protocol,
        throne,
      };
    } catch (err) {
      await cleanupNamespace(spec);
      throw err;
    }
  }

  async function quotaProbe(candidate, options = {}) {
    const spec = candidate.spec;
    const ipEchoUrl = options.ipEchoUrl ?? nextIpEchoUrl();
    const timeoutSec = Math.max(2, Math.min(60, Math.ceil((options.timeoutMs ?? 15000) / 1000)));
    const config = [
      `url = "${ipEchoUrl}"`,
      "fail",
      "silent",
      "show-error",
      "location",
      "compressed",
      `max-time = ${timeoutSec}`,
      'user-agent = "candidate-mihomo/1.0"',
      "",
    ];
    const cfgPath = path.join(spec.dir, "curl-config.txt");
    fs.mkdirSync(spec.dir, { recursive: true });
    runPriv("sh", ["-c", 'cat > "$1"', "sh", cfgPath], { input: config.join("\n") });
    try {
      const result = runPriv(
        ipBin,
        ["netns", "exec", spec.nsName, curlBin, "-K", cfgPath],
        { allowFailure: true, maxBuffer: 256 * 1024 }
      );
      const body = String(result.stdout).trim();
      return { status: result.status === 0 ? 200 : null, clean: result.status === 0, bodyPreview: body.slice(0, 200) };
    } catch (err) {
      return { status: null, clean: false, bodyPreview: String(err?.message || err) };
    }
  }

  async function stopCandidate(candidate) {
    const spec = candidate.spec;
    const pid = readPid(spec);
    if (pid) {
      try { process.kill(-pid, "SIGTERM"); } catch { }
      try { runPriv("kill", ["-TERM", String(pid)], { allowFailure: true }); } catch { }
    }
    await sleep(300);
    await cleanupNamespace(spec);
  }

  return {
    buildCandidateSpec,
    startCandidate,
    stopCandidate,
    livenessProbe,
    quotaProbe,
    verifyThroneEgress,
    warmStart,
    warmStop,
    warmGet,
    warmList,
    warmSize,
  };
}
