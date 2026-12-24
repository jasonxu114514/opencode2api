#!/usr/bin/env node
// Listener manager — pre-provisioned slot pool over a single host-netns mihomo.
//
// Model (verified on mihomo 1.19.35, see HARVESTER-DESIGN.md §3.6):
//   - Listeners are STATIC config: N slots, listener l<i> (socks port P+i) bound
//     to select group g<i> (use: [egress]). Loaded at mihomo start; resizing N
//     requires a restart.
//   - The NODE behind a slot is switchable LIVE: PUT /proxies/g<i> {name}.
//   - The proxy provider is refreshable LIVE: PUT /providers/proxies/egress.
//   => No restart per candidate; in-flight sessions stay alive.
//
// This module manages the slot pool: claim/release slots, ensure candidate nodes
// are loaded into the provider, and (optionally) resize by regenerating config +
// restarting mihomo. Builtins only.
//
// Usage (library):
//   import { createListenerManager } from "./listener-manager.mjs";
//   const lm = createListenerManager({ controller, secret, portBase, slots, providerPath });
//   await lm.ensureReady();          // verify controller, list slots
//   const slot = await lm.claim({ uri, nodeName });   // load node + bind a slot
//   // dial 127.0.0.1:slot.port ... use it ...
//   await lm.release(slot);          // free the slot for reuse
//   await lm.resize(newSlotCount);   // regenerate config + restart mihomo

import fs from "node:fs";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";

const DEFAULT_CONTROLLER = "http://127.0.0.1:18893";
const DEFAULT_SECRET = "";
const DEFAULT_PORT_BASE = 52000;
const DEFAULT_SLOTS = 64;
const DEFAULT_GROUP_PREFIX = "g";
const DEFAULT_PROVIDER_NAME = "egress";
const READY_POLL_MS = 250;
const READY_TIMEOUT_MS = 60_000;

function nowIso() {
  return new Date().toISOString();
}

export function createListenerManager(options = {}) {
  const controller = (options.controller ?? DEFAULT_CONTROLLER).replace(/\/$/, "");
  const secret = options.secret ?? DEFAULT_SECRET;
  const portBase = options.portBase ?? DEFAULT_PORT_BASE;
  let slots = options.slots ?? DEFAULT_SLOTS;
  const groupPrefix = options.groupPrefix ?? DEFAULT_GROUP_PREFIX;
  const providerName = options.providerName ?? DEFAULT_PROVIDER_NAME;
  const providerPath = options.providerPath ?? null;
  const configPath = options.configPath ?? null;
  const mihomoBin = options.mihomoBin ?? "/usr/bin/mihomo";
  const mihomoDir = options.mihomoDir ?? null;
  // 0x2024 (8228) is the mark that bypasses Throne's nft redirect (table
  // `inet sing-box` returns early for 0x2024/0x2025; routing goes main->eth0
  // direct). 8227 (0x2023) sent the harvester's traffic into table 2022 ->
  // throne-tun -> ThroneCore, so every Throne hiccup killed all probes.
  const routingMark = options.routingMark ?? 0x2024;
  const log = options.log ?? (() => { });

  // slot index -> { index, group, port, node|null, status: free|claimed }
  const slotState = new Map();
  // nodeName -> slot index (so we can reuse a slot already bound to a node)
  const nodeToSlot = new Map();
  let nextFreeSlot = 0;

  function groupName(i) {
    return `${groupPrefix}${i}`;
  }
  function slotPort(i) {
    return portBase + i;
  }

  async function ctrl(method, endpoint, body) {
    const headers = { authorization: `Bearer ${secret}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await fetch(controller + endpoint, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text };
  }

  function initSlots() {
    slotState.clear();
    nodeToSlot.clear();
    nextFreeSlot = 0;
    for (let i = 0; i < slots; i++) {
      slotState.set(i, { index: i, group: groupName(i), port: slotPort(i), node: null, status: "free" });
    }
  }

  // Verify the controller is reachable and the provider group exists. Also
  // wait for the proxy provider to finish its initial load so the first binds
  // do not race it ("proxy not exist").
  async function ensureReady(opts = {}) {
    const waitProviderMs = opts.waitProviderMs ?? 0;
    const v = await ctrl("GET", "/version");
    if (!v.ok) throw new Error(`mihomo controller not reachable at ${controller}: HTTP ${v.status}`);
    const g = await ctrl("GET", `/proxies/${groupName(0)}`);
    if (!g.ok) {
      throw new Error(
        `slot group ${groupName(0)} not found — mihomo config has no pre-provisioned slots. ` +
        `Provision ${slots} listeners/groups first (see renderSlotPoolConfig).`
      );
    }
    initSlots();
    if (waitProviderMs > 0) {
      const deadline = Date.now() + waitProviderMs;
      for (; ;) {
        const p = await ctrl("GET", `/providers/proxies/${providerName}`);
        if (p.ok && !/"proxy\s+not\s+exist"/i.test(p.text)) break;
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    // Populate the loaded-node cache once so binds skip the per-bind poll.
    await ensureLoadedCache();
    return { version: JSON.parse(v.text || "{}").meta ? "mihomo" : "unknown", slots };
  }

  // In-memory cache of node names mihomo has ACTUALLY LOADED from the provider.
  // This is authoritative for skipping the expensive ?include=all bind poll.
  // IMPORTANT: it must reflect mihomo's loaded set, NOT the provider file
  // contents — mihomo silently drops URIs it cannot parse (e.g. ~30% of a
  // free-proxy pool), so a node can be in the file but never loadable. Seeding
  // the cache from the file would make binds "succeed" the presence check and
  // then fail with "proxy not exist". Populated only from ?include=all responses.
  const loadedProviderNodes = new Set();
  let loadedCacheValid = false;

  // Fetch mihomo's loaded node set once and cache it. Called lazily before the
  // first bind so the common case (node already loaded) skips the per-bind poll.
  async function ensureLoadedCache() {
    if (loadedCacheValid) return;
    const r = await ctrl("GET", `/proxies/${groupName(0)}?include=all`);
    if (r.ok) {
      try {
        const data = JSON.parse(r.text);
        const all = data.allCandidates ?? data.all ?? [];
        if (Array.isArray(all) && all.length > 0) {
          loadedProviderNodes.clear();
          for (const n of all) loadedProviderNodes.add(n);
          loadedCacheValid = true;
        }
      } catch { /* leave cache invalid; fall back to per-bind poll */ }
    }
  }

  // Drop the cached loaded-node set and refetch mihomo's real loaded set once
  // (used after the batch loader reloads the provider). Doing this before
  // screening starts avoids a thundering herd of full provider-file parses and
  // ?include=all polls from concurrent claims that see an invalid cache.
  async function refreshLoadedCache() {
    loadedProviderNodes.clear();
    loadedCacheValid = false;
    await ensureLoadedCache();
  }

  // Ensure a candidate node is present in the proxy provider, refreshing live.
  // `uris` is an array of provider URIs to append if the node is missing.
  // The harvester pre-writes all run candidates into the provider file before
  // mihomo starts, so in the common case nothing is appended here and no reload
  // is triggered (reloading on every claim causes churn -> "proxy not exist").
  //
  // Fast path: when the batch loader already put every requested node into the
  // provider and mihomo has loaded it (cache from ?include=all), skip the
  // synchronous full-file read + per-line parse of the provider file. Without
  // this, every claim re-read and re-parsed the whole ~3.5 MB provider file on
  // the event loop (~9.5k full parses per batch), which halved screen throughput.
  async function ensureNodesInProvider(nodeNames, urisByName = {}) {
    if (!providerPath) {
      // No provider file configured; assume nodes already loaded. Just refresh.
      await ctrl("PUT", `/providers/proxies/${providerName}`);
      return { refreshed: true, added: 0 };
    }
    if (loadedCacheValid && nodeNames.length > 0 && nodeNames.every((n) => loadedProviderNodes.has(n))) {
      return { refreshed: false, added: 0 };
    }
    // Resolve against mihomoDir (mihomo's home), NOT the process CWD — the
    // providerPath is relative to mihomoDir, and a CWD-relative read/write
    // would hit a stale file and trigger pointless reloads.
    const providerAbs = mihomoDir ? `${mihomoDir}/${providerPath}` : providerPath;
    let text = "";
    try {
      text = fs.readFileSync(providerAbs, "utf8");
    } catch {
      text = "";
    }
    const existing = new Set(
      text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
        .map((l) => {
          if (l.startsWith("vmess://")) {
            const h = l.indexOf("#");
            const body = (h === -1 ? l.slice(8) : l.slice(8, h)).trim();
            try {
              const b64 = body.replace(/-/g, "+").replace(/_/g, "/");
              const json = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
              return typeof json?.ps === "string" && json.ps.trim() ? json.ps.trim() : null;
            } catch {
              return null;
            }
          }
          const m = l.match(/#([^#/]+)$/);
          return m ? m[1].trim() : null;
        })
        .filter(Boolean)
    );
    const toAdd = [];
    for (const name of nodeNames) {
      if (!existing.has(name) && urisByName[name]) toAdd.push(urisByName[name]);
    }
    if (toAdd.length > 0) {
      fs.appendFileSync(providerAbs, toAdd.join("\n") + "\n");
      const r = await ctrl("PUT", `/providers/proxies/${providerName}`);
      if (!r.ok) throw new Error(`provider refresh failed: HTTP ${r.status} ${r.text}`);
      // A reload happened; the loaded-node cache is stale.
      loadedProviderNodes.clear();
      loadedCacheValid = false;
    }
    return { refreshed: toAdd.length > 0, added: toAdd.length };
  }

  // Wait until a node is actually present in the provider mihomo LOADED. If the
  // node is in the cached loaded set, skip the expensive ?include=all poll.
  // The cache reflects mihomo's real loaded set (not the file), so a node mihomo
  // could not parse is correctly treated as absent and the poll/timeout handles
  // it instead of a false-positive bind that fails with "proxy not exist".
  async function waitForNodeInProvider(group, nodeName, timeoutMs = 4000) {
    if (loadedCacheValid && loadedProviderNodes.has(nodeName)) return true;
    const deadline = Date.now() + timeoutMs;
    for (; ;) {
      const r = await ctrl("GET", `/proxies/${group}?include=all`);
      if (r.ok) {
        try {
          const data = JSON.parse(r.text);
          const all = data.allCandidates ?? data.all ?? [];
          if (Array.isArray(all)) {
            for (const n of all) loadedProviderNodes.add(n);
            loadedCacheValid = true;
            if (all.includes(nodeName)) return true;
          }
        } catch { /* fall through to retry */ }
      }
      if (Date.now() >= deadline) return false;
      await new Promise((res) => setTimeout(res, 100));
    }
  }

  // Bind a node to a specific slot group (live, no restart).
  async function bindSlotNode(index, nodeName) {
    const slot = slotState.get(index);
    if (!slot) throw new Error(`slot ${index} out of range (0..${slots - 1})`);
    // Wait for the provider reload to surface the node before binding, so a
    // concurrent/async mihomo load cannot make the selector return "proxy not exist".
    const present = await waitForNodeInProvider(slot.group, nodeName);
    if (!present) {
      throw new Error(`node ${nodeName} not present in provider ${providerName} after refresh (group ${slot.group})`);
    }
    const r = await ctrl("PUT", `/proxies/${slot.group}`, { name: nodeName });
    if (!r.ok) throw new Error(`bind slot ${index} (${slot.group}) to ${nodeName} failed: HTTP ${r.status} ${r.text}`);
    slot.node = nodeName;
    slot.status = "claimed";
    nodeToSlot.set(nodeName, index);
    return slot;
  }

  // Ensure a URI carries the #nodeName fragment so the provider refresh loads
  // it under the expected name. Returns the (possibly rewritten) URI.
  function uriWithFragment(uri, nodeName) {
    if (typeof uri !== "string" || !nodeName) return uri;
    // Base64-JSON vmess:// URIs are named by their JSON `ps` field (mihomo
    // rejects a #fragment on those). Rewrite `ps` to the unique node name so
    // the loaded proxy name matches what the harvester binds (this also avoids
    // name collisions between configs sharing a display name).
    // URL-style vmess://uuid@host:port?... URIs are NOT base64 JSON: mihomo
    // names them from the `#fragment` (verified), so stripping the fragment
    // left them with garbage names ('', -01…) and every claim failed with
    // "node cand-… not present in provider egress after refresh" (batch of
    // 2026-12-24 12:16 — URL-style vmess is ~99% of that supply region).
    // Append #nodeName for that form instead.
    if (uri.startsWith("vmess://")) {
      const h = uri.indexOf("#");
      const body = (h === -1 ? uri.slice(8) : uri.slice(8, h)).trim();
      try {
        const b64 = body.replace(/-/g, "+").replace(/_/g, "/");
        const pad = b64.length % 4 === 0 ? "" : "=".repeat(4 - (b64.length % 4));
        const json = JSON.parse(Buffer.from(b64 + pad, "base64").toString("utf8"));
        json.ps = nodeName;
        return `vmess://${Buffer.from(JSON.stringify(json), "utf8").toString("base64")}`;
      } catch {
        return `vmess://${body}#${nodeName}`;
      }
    }
    const hashIdx = uri.indexOf("#");
    const base = (hashIdx === -1 ? uri : uri.slice(0, hashIdx)).trim();
    const existingFrag = hashIdx === -1 ? "" : uri.slice(hashIdx + 1).trim();
    if (existingFrag === nodeName) return uri;
    return `${base}#${nodeName}`;
  }

  // Claim a free slot and bind it to a candidate node. Returns the slot.
  // `uri` (single candidate) is converted into the { [nodeName]: uri } map that
  // ensureNodesInProvider needs; `nodeNames`/`urisByName` override for batches.
  async function claim({ uri, nodeName, nodeNames, urisByName }) {
    // Reuse a slot already bound to this node, if any.
    if (nodeName && nodeToSlot.has(nodeName)) {
      return slotState.get(nodeToSlot.get(nodeName));
    }
    // Find a free slot and RESERVE IT SYNCHRONOUSLY before any await, so
    // concurrent claimers cannot all pick the same slot and race the binds.
    // If every slot is busy (e.g. clean nodes pinned for serving), wait
    // briefly for a release instead of failing the candidate outright.
    let slot = null;
    const waitDeadline = Date.now() + 15000;
    for (; ;) {
      for (let i = 0; i < slots; i++) {
        const s = slotState.get(i);
        if (s.status === "free") {
          slot = s;
          break;
        }
      }
      if (slot) break;
      if (Date.now() > waitDeadline) {
        throw new Error(`no free slot (pool size ${slots}); resize or release slots`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    slot.status = "claimed";
    // Build the name->uri map. A single `uri` + `nodeName` is the common case.
    const map = { ...(urisByName ?? {}) };
    const names = nodeNames ?? (nodeName ? [nodeName] : []);
    if (uri && nodeName && !map[nodeName]) {
      map[nodeName] = uriWithFragment(uri, nodeName);
    }
    try {
      if (names.length > 0) {
        await ensureNodesInProvider(names, map);
      }
      if (nodeName) {
        await bindSlotNode(slot.index, nodeName);
        slot.node = nodeName;
        nodeToSlot.set(nodeName, slot.index);
      }
    } catch (e) {
      // Revert the reservation so the slot is reusable after a failed bind.
      if (nodeName && nodeToSlot.get(nodeName) === slot.index) nodeToSlot.delete(nodeName);
      slot.node = null;
      slot.status = "free";
      throw e;
    }
    return slot;
  }

  // Release a slot (free it for reuse). Does not unbind the node from the group
  // (harmless); just marks the slot free so it can be reassigned.
  async function release(slotOrIndex) {
    const index = typeof slotOrIndex === "number" ? slotOrIndex : slotOrIndex?.index;
    const slot = slotState.get(index);
    if (!slot) return;
    if (slot.node) nodeToSlot.delete(slot.node);
    slot.node = null;
    slot.status = "free";
  }

  // Current pool occupancy.
  function status() {
    let free = 0;
    let claimed = 0;
    for (const s of slotState.values()) {
      if (s.status === "free") free++;
      else claimed++;
    }
    return { slots, free, claimed, portBase, portEnd: portBase + slots - 1 };
  }

  // Render a slot-pool mihomo config (N listeners l<i> -> g<i> select over the
  // egress provider). Used by resize() and by provisioning a fresh mihomo.
  function renderSlotPoolConfig(opts = {}) {
    const n = opts.slots ?? slots;
    const pb = opts.portBase ?? portBase;
    const providerPathResolved = opts.providerPath ?? providerPath;
    const lines = [
      `mixed-port: 0`,
      `bind-address: 127.0.0.1`,
      `allow-lan: false`,
      `mode: rule`,
      `log-level: warning`,
      `routing-mark: ${routingMark}`,
      `external-controller: ${controller.replace(/^https?:\/\//, "")}`,
      `secret: ${secret}`,
      // DNS: 127.0.0.1:5053 is the local DNS-over-TCP forwarder (UDP 53 to
      // public resolvers is filtered on the direct path, TCP/53 marked works,
      // and 127.0.0.53->Throne DNS dies whenever Throne flaps). Keep the
      // system stub + public resolvers as fallbacks.
      `dns:`,
      `  enable: true`,
      `  listen: 127.0.0.1:15353`,
      `  ipv6: true`,
      `  nameserver:`,
      `    - 127.0.0.1:5053`,
      `    - 127.0.0.53`,
      `    - 1.1.1.1`,
      `    - 8.8.8.8`,
      `    - 9.9.9.9`,
      `proxy-providers:`,
      `  ${providerName}:`,
      `    type: file`,
      `    path: "${providerPathResolved}"`,
      `    health-check:`,
      `      enable: false`,
      `proxy-groups:`,
    ];
    for (let i = 0; i < n; i++) {
      lines.push(
        `  - name: ${groupName(i)}`,
        `    type: select`,
        `    use:`,
        `      - ${providerName}`
      );
    }
    lines.push(`listeners:`);
    for (let i = 0; i < n; i++) {
      lines.push(
        `  - name: l${i}`,
        `    type: socks`,
        `    listen: 127.0.0.1`,
        `    port: ${pb + i}`,
        `    proxy: ${groupName(i)}`
      );
    }
    lines.push(`rules:`, `  - MATCH,${groupName(0)}`);
    return lines.join("\n") + "\n";
  }

  // Resize the pool: regenerate config + restart mihomo. This is the ONLY
  // operation that restarts mihomo (drops in-flight connections). Batch resizes.
  // Handles grow AND shrink: slotState is rebuilt for the new count, stale slots
  // are dropped, and `slots` (mutable) is updated so claim()/status() bounds follow.
  async function resize(newSlotCount, opts = {}) {
    if (!configPath || !mihomoDir) {
      throw new Error("resize requires configPath and mihomoDir (to rewrite config + restart)");
    }
    if (!Number.isInteger(newSlotCount) || newSlotCount < 1) {
      throw new Error(`resize: slot count must be a positive integer, got ${newSlotCount}`);
    }
    const cfg = renderSlotPoolConfig({ ...opts, slots: newSlotCount });
    fs.writeFileSync(configPath, cfg);
    await restartMihomo();
    // Rebuild slot state for the new count (grow or shrink).
    slots = newSlotCount;
    slotState.clear();
    nodeToSlot.clear();
    for (let i = 0; i < slots; i++) {
      slotState.set(i, { index: i, group: groupName(i), port: slotPort(i), node: null, status: "free" });
    }
    return status();
  }

  // Wait until a TCP port is free (not bound), so a relaunch does not hit
  // "address already in use" from a lingering listener after pkill.
  function waitForPortFree(port, timeoutMs = 15_000) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const check = () => {
        const sock = net.connect(port, "127.0.0.1");
        const done = (free) => {
          sock.destroy();
          if (free) return resolve(true);
          if (Date.now() > deadline) return resolve(false);
          setTimeout(check, 250);
        };
        sock.once("connect", () => done(false)); // still bound -> not free
        sock.once("error", () => done(true)); // refused -> free
      };
      check();
    });
  }

  // Find PIDs of mihomo processes for this dir (via /proc cmdline scan, which is
  // more reliable than pkill -f pattern matching).
  function findMihomoPids() {
    const pids = [];
    let entries;
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return pids;
    }
    const needle = `mihomo -d ${mihomoDir}`;
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      let cmd = "";
      try {
        cmd = fs.readFileSync(`/proc/${name}/cmdline`, "utf8").replace(/\0/g, " ");
      } catch {
        continue;
      }
      if (cmd.includes(needle)) pids.push(Number(name));
    }
    return pids;
  }

  // Kill mihomo for this dir by explicit PID (pkill -f is unreliable here: the
  // sudo wrapper + forked child make pattern matching miss the listener holder).
  function killMihomo() {
    const useSudo = typeof process.getuid === "function" && process.getuid() !== 0;
    const pids = findMihomoPids();
    for (const pid of pids) {
      try {
        if (useSudo) {
          spawnSync("sudo", ["-n", "kill", "-9", String(pid)], { stdio: "ignore" });
        } else {
          process.kill(pid, "SIGKILL");
        }
      } catch {
        // already gone
      }
    }
    return pids.length;
  }

  // Restart mihomo. Requires root for routing-mark (CAP_NET_ADMIN): we spawn via
  // `sudo -n` when not already root, so the unprivileged caller can still apply
  // routing-mark 8227. After killing we wait for the listener ports to be
  // released before relaunching, otherwise the new instance hits "bind: address
  // already in use" and the slot pool is broken.
  function restartMihomo() {
    const useSudo = typeof process.getuid === "function" && process.getuid() !== 0;
    return new Promise((resolve, reject) => {
      killMihomo();
      // Wait for all listener ports AND the controller port to free before
      // relaunching. Missing the controller port means the new instance cannot
      // bind it, /version never responds, and restart hangs.
      const controllerPort = Number(new URL(controller).port) || 9090;
      const portChecks = [];
      for (let i = 0; i < slots; i++) portChecks.push(waitForPortFree(slotPort(i)));
      portChecks.push(waitForPortFree(controllerPort));
      Promise.all(portChecks).then(async () => {
        const runArgs = useSudo
          ? ["-n", mihomoBin, "-d", mihomoDir, "-f", configPath]
          : ["-d", mihomoDir, "-f", configPath];
        const proc = spawn(useSudo ? "sudo" : mihomoBin, runArgs, {
          stdio: "ignore",
          detached: true,
        });
        proc.unref();
        const deadline = Date.now() + READY_TIMEOUT_MS;
        const poll = async () => {
          try {
            const r = await ctrl("GET", "/version");
            if (r.ok) return resolve();
          } catch {
            // not up yet
          }
          if (Date.now() > deadline) return reject(new Error("mihomo did not become ready after restart"));
          setTimeout(poll, READY_POLL_MS);
        };
        poll();
      });
    });
  }

  return {
    ensureReady,
    claim,
    release,
    bindSlotNode,
    ensureNodesInProvider,
    refreshLoadedCache,
    status,
    renderSlotPoolConfig,
    resize,
    // exposed for testing / advanced use
    _ctrl: ctrl,
    _slots: slotState,
    groupName,
    slotPort,
    uriWithFragment,
    // Write the provider file directly (used by the harvester's batch-splitting
    // loader to bisect around malformed configs). mihomo reads the provider from
    // its home dir (mihomoDir), and providerPath is relative to that dir, so
    // resolve against mihomoDir — NOT the process CWD.
    writeProvider: (text) => {
      if (!providerPath) throw new Error("no providerPath configured");
      const abs = mihomoDir ? `${mihomoDir}/${providerPath}` : providerPath;
      fs.writeFileSync(abs, text);
    },
  };
}

// CLI: status / provision helpers
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const args = process.argv.slice(2);
  const cmd = args[0] || "status";
  const opts = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--controller") opts.controller = args[++i];
    else if (args[i] === "--secret") opts.secret = args[++i];
    else if (args[i] === "--slots") opts.slots = Number(args[++i]);
    else if (args[i] === "--port-base") opts.portBase = Number(args[++i]);
    else if (args[i] === "--provider") opts.providerPath = args[++i];
  }
  const lm = createListenerManager(opts);
  if (cmd === "status") {
    lm.ensureReady().then(() => console.log(JSON.stringify(lm.status(), null, 2))).catch((e) => { console.error(String(e)); process.exit(1); });
  } else {
    console.error("usage: listener-manager.mjs status [--controller URL] [--secret S] [--slots N] [--port-base P] [--provider PATH]");
    process.exit(2);
  }
}
