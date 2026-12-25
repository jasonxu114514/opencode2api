#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ConfigCache,
  DEFAULT_CONFIG_TTL_MS,
  DEFAULT_LIVE_TTL_MS,
  LiveCache,
} from "./caches.mjs";
import { SLOT_MAX, SLOT_MIN } from "./lib.mjs";
import { createSlotPipeline } from "./pipeline.mjs";
import { SlotManager } from "./slots.mjs";
import { buildSeedManifest } from "./sources.mjs";
import { createSystem } from "./system.mjs";

const COMMANDS = new Set([
  "bootstrap",
  "up",
  "status",
  "swap",
  "exec",
  "down",
  "probe",
  "harvest",
  "run",
  "seeds",
  "facades",
  "live",
  "exits",
  "help",
]);

const USAGE = `Usage: egress-core [--state-dir DIR] [--iface IFACE] [--mihomo PATH] <command> [options]

Commands:
  bootstrap --source FILE [--source FILE ...]  Fetch via a temporary bypass namespace (or decode local file) into slots 1-5
  up [--slot N]                    Start configured stopped/error slot(s)
  status [--json]                  Show slot state (never prints secrets)
  swap --slot N --config FILE      Hot-swap a slot config with rollback on failure
  probe --config FILE [--slots N,...]
                                   Validate candidate config via running slot(s) and direct
  harvest --file FILE [--file FILE...] [--slots N,...] [--limit N] [--concurrency N]
          [--no-direct] [--shard-slots] [--retest]
                                   Validate URI subscriptions into the live pool in parallel
  run --config FILE [--until-full] [--max-seconds N] [--keep-running]
                                   Run continuous backpressured pipeline (seeds -> configs -> live -> hot)
  seeds [--file FILE...] [--out FILE] [--no-builtins]
                                   Export deduplicated public + custom repo/URL seeds
  facades up [--exit-list FILE]    Start slot-chained/direct listeners and write exit list
  facades status                   Show listener metadata
  facades export --exit-list FILE  Write exit list from running listeners
  facades down                     Stop all listener processes
  live [--json]                    Show live-pool metadata (no secrets)
  exits                            Print verified-exit inventory as JSON (read-only)
  exec --slot N -- COMMAND [ARG...]
                                   Run a command inside a running slot namespace
  down [--slot N]                  Stop one slot or all slots and clean kernel resources

Global options:
  --state-dir DIR   State directory (default: $XDG_STATE_HOME/egress-core or ~/.local/state/egress-core)
  --iface IFACE     Underlay interface (default: eth0)
  --mihomo PATH     mihomo binary (default: /usr/bin/mihomo)
  --reset          Remove persisted state (config/live caches and clean-exit.json) before running
  --help            Show this help
`;

function defaultStateDir() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(base, "egress-core");
}

function parseSlot(value) {
  const slot = Number(value);
  if (!Number.isInteger(slot) || slot < SLOT_MIN || slot > SLOT_MAX) {
    throw new Error(`--slot must be an integer from ${SLOT_MIN} to ${SLOT_MAX}`);
  }
  return slot;
}

export function parseArgs(argv) {
  const result = {
    command: null,
    stateDir: process.env.EGRESS_CORE_STATE_DIR || defaultStateDir(),
    iface: "eth0",
    mihomoBin: process.env.EGRESS_CORE_MIHOMO || "/usr/bin/mihomo",
    source: null,
    slot: null,
    slots: null,
    configFile: null,
    files: [],
    retest: false,
    limit: null,
    concurrency: 16,
    direct: true,
    shardSlots: false,
    includeBuiltins: true,
    outFile: null,
    untilFull: false,
    maxSeconds: null,
    keepRunning: false,
    facadeAction: null,
    exitList: null,
    json: false,
    help: false,
    reset: false,
    execArgv: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      result.execArgv.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      continue;
    }
    if (arg === "--reset") {
      result.reset = true;
      continue;
    }
    if (arg === "--state-dir") {
      result.stateDir = argv[++i];
      if (!result.stateDir) throw new Error("--state-dir requires a value");
      continue;
    }
    if (arg === "--iface") {
      result.iface = argv[++i];
      if (!result.iface) throw new Error("--iface requires a value");
      continue;
    }
    if (arg === "--mihomo") {
      result.mihomoBin = argv[++i];
      if (!result.mihomoBin) throw new Error("--mihomo requires a value");
      continue;
    }
    if (!result.command) {
      if (!COMMANDS.has(arg)) throw new Error(`unknown command: ${arg}`);
      result.command = arg;
      continue;
    }
    if (result.command === "bootstrap") {
      if (arg === "--source") {
        const value = argv[++i];
        if (!value) throw new Error("--source requires a value");
        if (!Array.isArray(result.source)) result.source = [];
        result.source.push(value);
        continue;
      }
      throw new Error(`unknown bootstrap argument: ${arg}`);
    }
    if (result.command === "up" || result.command === "down") {
      if (arg === "--slot") {
        result.slot = parseSlot(argv[++i]);
        continue;
      }
      throw new Error(`unknown ${result.command} argument: ${arg}`);
    }
    if (result.command === "status" || result.command === "live") {
      if (arg === "--json") {
        result.json = true;
        continue;
      }
      throw new Error(`unknown ${result.command} argument: ${arg}`);
    }
    if (result.command === "exits") {
      if (arg === "--json") {
        result.json = true;
        continue;
      }
      throw new Error(`unknown exits argument: ${arg}`);
    }
    if (result.command === "probe") {
      if (arg === "--config") {
        result.configFile = argv[++i];
        if (!result.configFile) throw new Error("--config requires a value");
        continue;
      }
      if (arg === "--slots") {
        const value = argv[++i];
        if (!value) throw new Error("--slots requires a comma-separated list");
        result.slots = value.split(",").map((part) => parseSlot(part.trim()));
        continue;
      }
      throw new Error(`unknown probe argument: ${arg}`);
    }
    if (result.command === "harvest") {
      if (arg === "--file") {
        const value = argv[++i];
        if (!value) throw new Error("--file requires a value");
        result.files.push(value);
        continue;
      }
      if (arg === "--slots") {
        const value = argv[++i];
        if (!value) throw new Error("--slots requires a comma-separated list");
        result.slots = value.split(",").map((part) => parseSlot(part.trim()));
        continue;
      }
      if (arg === "--limit") {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value <= 0) {
          throw new Error("--limit requires a positive integer");
        }
        result.limit = value;
        continue;
      }
      if (arg === "--concurrency") {
        const value = Number(argv[++i]);
        if (!Number.isInteger(value) || value <= 0 || value > 256) {
          throw new Error("--concurrency requires an integer from 1 to 256");
        }
        result.concurrency = value;
        continue;
      }
      if (arg === "--no-direct") {
        result.direct = false;
        continue;
      }
      if (arg === "--shard-slots") {
        result.shardSlots = true;
        continue;
      }
      if (arg === "--retest") {
        result.retest = true;
        continue;
      }
      throw new Error(`unknown harvest argument: ${arg}`);
    }
    if (result.command === "run") {
      if (arg === "--config") {
        result.configFile = argv[++i];
        if (!result.configFile) throw new Error("--config requires a value");
        continue;
      }
      if (arg === "--until-full") {
        result.untilFull = true;
        continue;
      }
      if (arg === "--max-seconds") {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--max-seconds requires a positive number");
        }
        result.maxSeconds = value;
        continue;
      }
      if (arg === "--keep-running") {
        result.keepRunning = true;
        continue;
      }
      throw new Error(`unknown run argument: ${arg}`);
    }
    if (result.command === "seeds") {
      if (arg === "--file") {
        const value = argv[++i];
        if (!value) throw new Error("--file requires a value");
        result.files.push(value);
        continue;
      }
      if (arg === "--out") {
        const value = argv[++i];
        if (!value) throw new Error("--out requires a value");
        result.outFile = value;
        continue;
      }
      if (arg === "--no-builtins") {
        result.includeBuiltins = false;
        continue;
      }
      throw new Error(`unknown seeds argument: ${arg}`);
    }
    if (result.command === "facades") {
      if (!result.facadeAction && ["up", "down", "status", "export"].includes(arg)) {
        result.facadeAction = arg;
        continue;
      }
      if (arg === "--exit-list") {
        result.exitList = argv[++i];
        if (!result.exitList) throw new Error("--exit-list requires a value");
        continue;
      }
      if (arg === "--json") {
        result.json = true;
        continue;
      }
      throw new Error(`unknown facades argument: ${arg}`);
    }
    if (result.command === "swap") {
      if (arg === "--slot") {
        result.slot = parseSlot(argv[++i]);
        continue;
      }
      if (arg === "--config") {
        result.configFile = argv[++i];
        if (!result.configFile) throw new Error("--config requires a value");
        continue;
      }
      throw new Error(`unknown swap argument: ${arg}`);
    }
    if (result.command === "exec") {
      if (arg === "--slot") {
        result.slot = parseSlot(argv[++i]);
        continue;
      }
      result.execArgv.push(arg);
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return result;
}

function printStatus(state) {
  const lines = ["slot\tstatus\tprotocol\texit_ip\tlatency_ms\tlast_error"];
  for (let slot = SLOT_MIN; slot <= SLOT_MAX; slot++) {
    const meta = state.slots[String(slot)];
    lines.push(
      [
        slot,
        meta.status,
        meta.protocol ?? "-",
        meta.exitIp ?? "-",
        meta.latencyMs ?? "-",
        meta.lastError ?? "-",
      ].join("\t")
    );
  }
  console.log(lines.join("\n"));
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help || parsed.command === "help" || !parsed.command) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.reset) {
    for (const file of ["config-cache.json", "live-cache.json"]) {
      try { fs.rmSync(path.join(parsed.stateDir, file), { force: true }); } catch { }
    }
    try { fs.rmSync(path.resolve("clean-exit.json"), { force: true }); } catch { }
  }

  const system = createSystem({ iface: parsed.iface, mihomoBin: parsed.mihomoBin });
  const manager = new SlotManager({ stateDir: parsed.stateDir, system });

  if (parsed.command === "bootstrap") {
    if (!parsed.source || parsed.source.length === 0) throw new Error("bootstrap requires --source FILE");
    const summary = await manager.bootstrap(parsed.source);
    console.log(JSON.stringify(summary));
    return 0;
  }

  if (parsed.command === "status") {
    const state = await manager.status();
    if (parsed.json) console.log(JSON.stringify(state, null, 2));
    else printStatus(state);
    return 0;
  }

  if (parsed.command === "up") {
    const state = await manager.status();
    const requested = parsed.slot
      ? [parsed.slot]
      : Array.from({ length: SLOT_MAX }, (_, idx) => idx + SLOT_MIN);
    const started = [];
    const skipped = [];
    const failed = [];
    for (const slot of requested) {
      const meta = state.slots[String(slot)];
      if (meta.status === "empty") {
        skipped.push({ slot, reason: "not configured" });
        continue;
      }
      if (meta.status === "running") {
        skipped.push({ slot, reason: "already running" });
        continue;
      }
      try {
        const startedMeta = await manager.start(slot);
        started.push({
          slot,
          exitIp: startedMeta.exitIp,
          latencyMs: startedMeta.latencyMs,
        });
      } catch (err) {
        failed.push({ slot, error: err?.message || String(err) });
      }
    }
    console.log(JSON.stringify({ started, skipped, failed }));
    return failed.length ? 1 : 0;
  }

  if (parsed.command === "down") {
    const requested = parsed.slot
      ? [parsed.slot]
      : Array.from({ length: SLOT_MAX }, (_, idx) => idx + SLOT_MIN);
    const facades = parsed.slot ? null : await manager.stopAllFacades();
    const stopped = [];
    const failed = [];
    for (const slot of requested) {
      try {
        await manager.stop(slot);
        stopped.push(slot);
      } catch (err) {
        failed.push({ slot, error: err?.message || String(err) });
      }
    }
    console.log(JSON.stringify({ stopped, failed, facadesStopped: facades?.stopped ?? 0 }));
    return failed.length ? 1 : 0;
  }

  if (parsed.command === "live") {
    const pool = manager.loadLivePool();
    if (parsed.json) {
      console.log(JSON.stringify(pool, null, 2));
    } else {
      const lines = ["id\tkind\tprotocol\tdirect\tvia_slots\texit_ip\tlatency_ms\tverified_at"];
      for (const entry of Object.values(pool.entries).sort((a, b) => a.id.localeCompare(b.id))) {
        lines.push(
          [
            entry.id.slice(0, 12),
            entry.kind,
            entry.protocol,
            entry.direct,
            entry.viaSlots.join(",") || "-",
            entry.exitIp ?? "-",
            entry.latencyMs ?? "-",
            entry.verifiedAt ?? "-",
          ].join("\t")
        );
      }
      console.log(lines.join("\n"));
    }
    return 0;
  }

  if (parsed.command === "exits") {
    console.log(JSON.stringify(manager.inventory(), null, 2));
    return 0;
  }

  if (parsed.command === "probe") {
    if (!parsed.configFile) throw new Error("probe requires --config FILE");
    const uri = fs.readFileSync(parsed.configFile, "utf8").trim();
    const result = await manager.probeCandidate(
      uri,
      parsed.slots ? { slotIds: parsed.slots } : {}
    );
    console.log(JSON.stringify(result, null, 2));
    return result.live ? 0 : 2;
  }

  if (parsed.command === "harvest") {
    if (!parsed.files.length) throw new Error("harvest requires --file FILE");
    const summary = await manager.harvest(parsed.files, {
      slotIds: parsed.slots ?? undefined,
      limit: parsed.limit ?? undefined,
      concurrency: parsed.concurrency,
      direct: parsed.direct,
      shardSlots: parsed.shardSlots,
      retest: parsed.retest,
    });
    console.log(JSON.stringify(summary));
    return 0;
  }

  if (parsed.command === "run") {
    if (!parsed.configFile) throw new Error("run requires --config FILE");
    const cfg = JSON.parse(fs.readFileSync(parsed.configFile, "utf8"));
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      throw new Error("harvester config must be a JSON object");
    }
    const stateDir = cfg.state_dir || cfg.stateDir || parsed.stateDir;
    const runSystem = createSystem({
      iface: cfg.iface ?? parsed.iface,
      mihomoBin: cfg.mihomo_bin ?? cfg.mihomoBin ?? parsed.mihomoBin,
      ipEchoUrls: cfg.ip_echo_urls ?? cfg.ipEchoUrls,
      probeTargets: cfg.probe_targets ?? cfg.probeTargets,
      // MANDATE Change-3: discovery egress forced through Throne (mark 0x2023).
      egressMode: cfg.egress_mode ?? cfg.egressMode ?? "throne",
    });
    const runManager = new SlotManager({ stateDir, system: runSystem });

    // Auto-bootstrap & start outer slots if configured and none are running yet.
    let currentState = await runManager.status();
    let runningSlots = Object.values(currentState.slots)
      .filter((meta) => meta.status === "running")
      .map((meta) => meta.id);
    const bootstrapSource = cfg.bootstrap_source || cfg.bootstrapSource || null;
    if (runningSlots.length === 0 && bootstrapSource) {
      const configured = Object.values(currentState.slots).some((meta) => meta.status !== "empty");
      if (!configured) {
        const sources = runManager.bootstrapSources(bootstrapSource, currentState);
        const bootSummary = await runManager.bootstrap(sources);
        console.log(JSON.stringify({ event: "bootstrap", ...bootSummary }));
        currentState = await runManager.status();
      }
      const wantedSlots = Array.isArray(cfg.slots) && cfg.slots.length > 0
        ? cfg.slots
        : Array.from({ length: SLOT_MAX }, (_, idx) => idx + SLOT_MIN);
      const started = [];
      const failed = [];
      for (const slot of wantedSlots) {
        const meta = currentState.slots[String(slot)];
        if (!meta || meta.status === "empty" || meta.status === "running") continue;
        try {
          const startedMeta = await runManager.start(slot);
          started.push({ slot, exitIp: startedMeta.exitIp, latencyMs: startedMeta.latencyMs });
        } catch (err) {
          failed.push({ slot, error: err?.message || String(err) });
        }
      }
      console.log(JSON.stringify({ event: "slots_up", started, failed }));
      currentState = await runManager.status();
      runningSlots = Object.values(currentState.slots)
        .filter((meta) => meta.status === "running")
        .map((meta) => meta.id);
    }

    const stagesCfg = cfg.stages || {};
    const configTtlMs = cfg.config_ttl_ms ?? cfg.configTtlMs ?? DEFAULT_CONFIG_TTL_MS;
    const liveTtlMs = cfg.live_ttl_ms ?? cfg.liveTtlMs ?? DEFAULT_LIVE_TTL_MS;
    const configCachePath = path.join(stateDir, "config-cache.json");
    const liveCachePath = path.join(stateDir, "live-cache.json");
    const statusPath = path.join(stateDir, "pipeline-status.json");
    const judgmentStatusPath = path.join(stateDir, "judgment-status.json");
    const exitListPath = cfg.exit_list || cfg.exitList || runManager.exitListDefaultPath();
    const configCache = ConfigCache.load(configCachePath, { ttlMs: configTtlMs });
    const liveCache = LiveCache.load(liveCachePath, { ttlMs: liveTtlMs });

    const statusIntervalMs = cfg.status_interval_ms ?? cfg.statusIntervalMs ?? 3000;
    let lastEmitMs = 0;
    let lastHotCount = -1;

    const persistOutputs = async (snap, forcePrint = false) => {
      const now = Date.now();
      const hotChanged = snap.stages.hot.inBuffer !== lastHotCount;
      const shouldEmit = forcePrint || now - lastEmitMs >= statusIntervalMs;
      if (hotChanged) {
        lastHotCount = snap.stages.hot.inBuffer;
        try {
          await runManager.writeExitList(exitListPath);
        } catch { }
      }
      if (!shouldEmit) return;
      lastEmitMs = now;
      try {
        configCache.save(configCachePath);
        liveCache.save(liveCachePath);
        runManager.writePrivateFile(statusPath, `${JSON.stringify(snap, null, 2)}\n`);
        try {
          if (runSystem?.judgment?.status) {
            runManager.writePrivateFile(
              judgmentStatusPath,
              `${JSON.stringify({ t: new Date().toISOString(), ...runSystem.judgment.status() }, null, 2)}\n`
            );
          }
        } catch { }
      } catch { }
      console.log(
        JSON.stringify({
          event: "pipeline_status",
          elapsedMs: snap.elapsedMs,
          configs: `${snap.stages.configs.available}/${snap.stages.configs.target}`,
          live: `${snap.stages.live.standby}/${snap.stages.live.target}`,
          hot: `${snap.stages.hot.inBuffer}/${snap.stages.hot.target}`,
          probesLive: snap.counters.probesLive,
          probesRejected: snap.counters.probesRejected,
          activationsOk: snap.counters.activationsOk,
          disqualified: snap.counters.disqualified,
        })
      );
    };

    const pipeline = createSlotPipeline({
      manager: runManager,
      slotIds: runningSlots.length > 0 ? runningSlots : undefined,
      direct: cfg.direct ?? false,
      shardSlots: cfg.shard_slots ?? cfg.shardSlots ?? true,
      subscriptionFiles: cfg.subscription_files ?? cfg.subscriptionFiles ?? [],
      seedFiles: cfg.seed_files ?? cfg.seedFiles ?? [],
      includeBuiltins: cfg.include_builtins ?? cfg.includeBuiltins ?? true,
      urlsPerBatch: cfg.urls_per_batch ?? cfg.urlsPerBatch ?? 4,
      loopSources: cfg.loop_sources ?? cfg.loopSources ?? true,
      configCache,
      liveCache,
      stages: {
        configs: {
          target: stagesCfg.configs?.target ?? 2000,
          lowWater: stagesCfg.configs?.low_water ?? stagesCfg.configs?.lowWater ?? 1000,
          ttlMs: configTtlMs,
        },
        live: {
          target: stagesCfg.live?.target ?? 200,
          lowWater: stagesCfg.live?.low_water ?? stagesCfg.live?.lowWater ?? 150,
          ttlMs: liveTtlMs,
          concurrency: stagesCfg.live?.concurrency ?? cfg.concurrency ?? 16,
        },
        hot: {
          target: stagesCfg.hot?.target ?? 50,
          lowWater: stagesCfg.hot?.low_water ?? stagesCfg.hot?.lowWater ?? 50,
          ttlMs: liveTtlMs,
          concurrency: stagesCfg.hot?.concurrency ?? 8,
        },
      },
      onSnapshot: (snap) => {
        void persistOutputs(snap, false);
      },
    });

    let stoppedBySignal = false;
    const stopPromise = new Promise((resolve) => {
      const onSig = () => {
        stoppedBySignal = true;
        resolve();
      };
      process.once("SIGINT", onSig);
      process.once("SIGTERM", onSig);
      if (parsed.maxSeconds) {
        const t = setTimeout(resolve, parsed.maxSeconds * 1000);
        if (typeof t.unref === "function") t.unref();
      }
    });

    pipeline.start();
    try {
      if (parsed.untilFull) {
        const waitMs = parsed.maxSeconds ? parsed.maxSeconds * 1000 : 10 * 60 * 1000;
        await Promise.race([
          pipeline.waitUntil(
            (s) => s.stages.hot.full && s.stages.live.full && s.stages.configs.full,
            { timeoutMs: waitMs }
          ),
          stopPromise,
        ]);
      } else {
        await stopPromise;
      }
    } finally {
      const finalSnap = await pipeline.stop({ deactivateAll: !parsed.keepRunning });
      await persistOutputs(finalSnap, true);
      if (!parsed.keepRunning && stoppedBySignal) {
        console.log(JSON.stringify({ event: "stopped", exitList: exitListPath }));
      }
    }
    return 0;
  }

  if (parsed.command === "seeds") {
    const manifest = buildSeedManifest({
      includeBuiltins: parsed.includeBuiltins,
      seedFiles: parsed.files,
    });
    if (parsed.outFile) {
      const resolved = path.resolve(parsed.outFile);
      fs.mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
      fs.writeFileSync(resolved, `${manifest.lines.join("\n")}\n`, { mode: 0o600 });
      console.log(
        JSON.stringify({
          out: resolved,
          repos: manifest.repos.length,
          urls: manifest.urls.length,
          total: manifest.total,
        })
      );
      return 0;
    }
    console.log(
      JSON.stringify({
        repos: manifest.repos.length,
        urls: manifest.urls.length,
        total: manifest.total,
        sources: manifest.lines,
      })
    );
    return 0;
  }

  if (parsed.command === "facades") {
    if (!parsed.facadeAction) {
      throw new Error("facades requires up, down, status, or export");
    }
    if (parsed.facadeAction === "up") {
      const summary = await manager.startFacades(
        parsed.exitList ? { exitList: parsed.exitList } : {}
      );
      console.log(JSON.stringify(summary));
      return summary.failed.length && !summary.started.length ? 1 : 0;
    }
    if (parsed.facadeAction === "down") {
      console.log(JSON.stringify(await manager.stopAllFacades()));
      return 0;
    }
    if (parsed.facadeAction === "status") {
      console.log(JSON.stringify(manager.statusFacades(), null, 2));
      return 0;
    }
    const result = await manager.writeExitList(
      parsed.exitList || manager.exitListDefaultPath()
    );
    console.log(JSON.stringify(result));
    return 0;
  }

  if (parsed.command === "swap") {
    if (!parsed.slot) throw new Error("swap requires --slot N");
    if (!parsed.configFile) throw new Error("swap requires --config FILE");
    const uri = fs.readFileSync(parsed.configFile, "utf8").trim();
    const meta = await manager.swap(parsed.slot, uri);
    console.log(
      JSON.stringify({
        slot: meta.id,
        status: meta.status,
        protocol: meta.protocol,
        exitIp: meta.exitIp,
        latencyMs: meta.latencyMs,
      })
    );
    return 0;
  }

  if (parsed.command === "exec") {
    if (!parsed.slot) throw new Error("exec requires --slot N");
    if (!parsed.execArgv.length) throw new Error("exec requires a command after --");
    return await manager.exec(parsed.slot, parsed.execArgv);
  }

  throw new Error(`unknown command: ${parsed.command}`);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((err) => {
      console.error(`error: ${err?.message || String(err)}`);
      process.exitCode = 1;
    });
}
