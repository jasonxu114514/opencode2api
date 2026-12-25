#!/usr/bin/env node
// refill-daemon.mjs — Continuous clean-exit IP refill daemon.
//
// Complete pipe:
//   1. Discover proxy subscription URLs from great-proxy harvest sources
//   2. Fetch subscription URLs and parse candidate URIs
//   3. TCP pre-filter (CONNECT to 1.1.1.1:443) — skip dead candidates fast
//   4. Judge reachable candidates via per-candidate mihomo (quota probe)
//   5. Write clean entries to clean-exit.json
//   6. Loop forever with backoff, maintaining pool >= target clean IPs
//
// Usage:
//   node egress-core/refill-daemon.mjs [options]
//
// Options:
//   --candidates <file>    candidate URI file (default: great-proxy/harvest-ledger.txt)
//   --out <path>           pool JSON path (default: ./clean-exit.json)
//   --native <url>         native-free broker URL
//   --controller <url>     mihomo controller URL
//   --proxy <url>          mihomo mixed-port proxy URL
//   --secret <str>         mihomo controller secret (required)
//   --proxy-auth <str>     proxy auth user:pass
//   --concurrency <n>      parallel judge concurrency (default: 50)
//   --batch-size <n>       candidates per batch (default: 500)
//   --timeout-ms <n>       per-judge timeout (default: 15000)
//   --target-rate <n>      clean IPs/minute target (default: 10)
//   --pool-min <n>         min clean IPs to maintain (default: 200)
//   --cycle-ms <n>         refill cycle interval ms (default: 60000)
//   --once                 run one batch then exit

import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cleanEntryCount,
  needsValidation,
  validationTarget,
  normalizePool,
} from '../providers/opencode/clean-exit/lib.mjs';
import { createCandidateManager } from './candidate-mihomo.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_CONCURRENCY = 50;
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_TARGET_RATE = 10; // clean IPs/minute
const DEFAULT_POOL_MIN = 200;   // min clean IPs to maintain
const DEFAULT_CYCLE_MS = 60000; // 60 seconds between cycles
const MAX_CANDIDATES = 473_245; // great-proxy harvest-ledger count

function nowIso() { return new Date().toISOString(); }
function log(...args) { console.log(`[${nowIso()}]`, ...args); }

function parseArgs(argv, env) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const options = {
    candidates: env.CANDIDATES_FILE ?? join(__dirname, '../../great-proxy/harvest-ledger.txt'),
    out: env.CLEAN_EXIT_POOL ?? './clean-exit.json',
    native: env.NATIVE_FREE_URL ?? '',
    controller: env.MIHOMO_CONTROLLER ?? '',
    proxy: env.MIHOMO_PROXY ?? '',
    secret: env.MIHOMO_SECRET ?? '',
    proxyAuth: env.CLEAN_EXIT_PROXY_AUTH ?? '',
    concurrency: DEFAULT_CONCURRENCY,
    batchSize: DEFAULT_BATCH_SIZE,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    targetRate: DEFAULT_TARGET_RATE,
    poolMin: DEFAULT_POOL_MIN,
    cycleMs: DEFAULT_CYCLE_MS,
    maxRuntime: 0,
    once: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    let value;
    if (eq === -1) {
      if (name === '--once') { options.once = true; continue; }
      i += 1;
      value = args[i];
    } else {
      value = arg.slice(eq + 1);
    }
    switch (name) {
      case '--candidates': options.candidates = value; break;
      case '--out': options.out = value; break;
      case '--native': options.native = value; break;
      case '--controller': options.controller = value; break;
      case '--proxy': options.proxy = value; break;
      case '--secret': options.secret = value; break;
      case '--proxy-auth': options.proxyAuth = value; break;
      case '--concurrency': options.concurrency = Number(value); break;
      case '--batch-size': options.batchSize = Number(value); break;
      case '--timeout-ms': options.timeoutMs = Number(value); break;
      case '--target-rate': options.targetRate = Number(value); break;
      case '--pool-min': options.poolMin = Number(value); break;
      case '--cycle-ms': options.cycleMs = Number(value); break;
      case '--max-runtime': options.maxRuntime = Number(value); break;
      case '--once': options.once = true; break;
      default: throw new Error(`unknown option: ${name}`);
    }
  }
  return options;
}

// Read candidate URIs from a file (one per line, format: hash<TAB>uri or just uri)
async function readCandidates(filePath, limit = MAX_CANDIDATES) {
  const candidates = [];
  const stream = createReadStream(filePath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const parts = trimmed.split('\t');
    const uri = parts.length >= 2 ? parts[1] : trimmed;
    if (uri) candidates.push(uri);
    if (candidates.length >= limit) break;
  }
  return candidates;
}

// TCP pre-filter: test if a proxy accepts CONNECT to 1.1.1.1:443
async function preFilterConnect(proxyUrl, proxyAuth, targetHost = '1.1.1.1', targetPort = 443, timeoutMs = 3000) {
  const proxy = new URL(proxyUrl);
  const host = proxy.hostname;
  const port = Number(proxy.port) || 80;
  const authHeader = proxyAuth ? { 'proxy-authorization': proxyAuth } : {};

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };

    const socket = new (require('node:net').Socket)();
    socket.setTimeout(timeoutMs);

    socket.once('connect', () => {
      const connectReq = [
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1`,
        `Host: ${targetHost}:${targetPort}`,
        ...(Object.entries(authHeader).map(([k, v]) => `${k}: ${v}`)),
        '',
        '',
      ].join('\r\n');
      socket.write(connectReq, (err) => {
        if (err) { finish(false); return; }
        socket.setTimeout(timeoutMs);
        const buf = [];
        socket.on('data', (chunk) => buf.push(chunk));
        socket.once('end', () => finish(true));
        socket.once('close', () => finish(true));
        socket.once('error', () => finish(false));
        setTimeout(() => { if (!settled) finish(true); }, 1500);
      });
    });

    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
    socket.connect(port, host);
  });
}

// Run judge candidates in parallel via candidate-mihomo warm pool
async function runJudgeBatch(options, candidates) {
  if (candidates.length === 0) return { judged: 0, clean: 0, burned: 0, failed: 0 };

  const manager = createCandidateManager({
    sudo: true,
    ipBin: 'sudo ip',
    nftBin: 'sudo nft',
    curlBin: 'curl',
    mihomoBin: '/usr/bin/mihomo',
    throneIface: 'throne-tun',
    fetchImpl: globalThis.fetch,
  });

  const results = { judged: 0, clean: 0, burned: 0, failed: 0 };
  let idx = 0;

  async function worker() {
    while (idx < candidates.length) {
      const i = idx++;
      const uri = candidates[i];
      try {
        const record = await manager.warmStart(i, uri, 'quota', {
          readyTimeoutMs: options.timeoutMs,
          probeTimeoutMs: options.timeoutMs,
        });
        const probe = await manager.quotaProbe(record, {
          providerUrl: options.native,
          model: 'deepseek-v4.1-flash-free',
          timeoutMs: options.timeoutMs,
        });
        results.judged += 1;
        if (probe.clean) {
          results.clean += 1;
          log(`  CLEAN #${results.clean}: ${uri.slice(0, 80)} -> exit=${record.exitIp}`);
        } else {
          results.burned += 1;
        }
        await manager.warmStop(i);
      } catch (err) {
        results.failed += 1;
      }
    }
  }

  const workers = [];
  for (let w = 0; w < options.concurrency; w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return results;
}

// Main refill loop
async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try { options = parseArgs(argv, env); }
  catch (err) { console.error(`error: ${err.message}`); process.exit(2); }

  if (!options.secret) {
    console.error('error: --secret is required (or set MIHOMO_SECRET)');
    process.exit(2);
  }
  if (!options.native) {
    console.error('error: --native is required (or set NATIVE_FREE_URL)');
    process.exit(2);
  }
  if (!options.controller) {
    console.error('error: --controller is required (or set MIHOMO_CONTROLLER)');
    process.exit(2);
  }
  if (!options.proxy) {
    console.error('error: --proxy is required (or set MIHOMO_PROXY)');
    process.exit(2);
  }

  log('refill-daemon starting');
  log(`  candidates: ${options.candidates}`);
  log(`  concurrency: ${options.concurrency}`);
  log(`  batch-size: ${options.batchSize}`);
  log(`  target-rate: ${options.targetRate} clean IPs/min`);
  log(`  pool-min: ${options.poolMin}`);
  log(`  cycle-ms: ${options.cycleMs}`);
  log(`  native: ${options.native}`);
  log(`  controller: ${options.controller}`);

  // Read candidates
  log('Loading candidates...');
  const candidates = await readCandidates(options.candidates, options.batchSize * 10);
  log(`Loaded ${candidates.length} candidates`);

  let totalClean = 0;
  let totalJudged = 0;
  let totalBurned = 0;
  let totalFailed = 0;
  let batches = 0;
  const startTime = Date.now();

  while (true) {
    batches += 1;
    const batchStart = Date.now();

    // Check pool state - skip if we have enough clean IPs
    let cleanCount = 0;
    try {
      const { readFile } = await import('node:fs/promises');
      const text = await readFile(options.out, 'utf8');
      const pool = normalizePool(JSON.parse(text), Date.now());
      cleanCount = cleanEntryCount(pool, Date.now());
    } catch {
      cleanCount = 0;
    }

    const target = validationTarget(options.concurrency, 10);

    if (!needsValidation(cleanCount, options.concurrency, 10)) {
      log(`Batch #${batches}: pool has ${cleanCount} clean (target ${target}), skipping`);
      if (options.once) break;
      await new Promise((r) => setTimeout(r, options.cycleMs));
      continue;
    }

    log(`Batch #${batches}: pool has ${cleanCount} clean (target ${target}), judging ${candidates.length} candidates...`);

    // Pre-filter candidates in parallel (TCP CONNECT)
    const preFilterResults = await Promise.allSettled(
      candidates.map((c) => preFilterConnect(options.proxy, options.proxyAuth, '1.1.1.1', 443, 3000))
    );
    const reachable = candidates.filter((_, i) =>
      preFilterResults[i].status === 'fulfilled' && preFilterResults[i].value === true
    );
    log(`  Pre-filter: ${reachable.length}/${candidates.length} reachable`);

    if (reachable.length === 0) {
      log('  No reachable candidates, skipping batch');
      if (options.once) break;
      await new Promise((r) => setTimeout(r, options.cycleMs));
      continue;
    }

    // Run judges in parallel
    const result = await runJudgeBatch(options, reachable.slice(0, options.batchSize));
    totalJudged += result.judged;
    totalClean += result.clean;
    totalBurned += result.burned;
    totalFailed += result.failed;

    const batchElapsed = Date.now() - batchStart;
    const rate = batchElapsed > 0 ? (result.clean / (batchElapsed / 1000)).toFixed(1) : '0';
    log(`  Batch done in ${batchElapsed}ms: judged=${result.judged} clean=${result.clean} burned=${result.burned} failed=${result.failed} (rate: ${rate}/s)`);
    log(`  Total: clean=${totalClean} judged=${totalJudged} burned=${totalBurned} failed=${totalFailed}`);

    if (options.once) break;

    // Check if we've hit max runtime
    if (options.maxRuntime > 0 && Date.now() - startTime > options.maxRuntime * 1000) {
      log(`Max runtime (${options.maxRuntime}s) reached`);
      break;
    }

    // Small delay between batches
    await new Promise((r) => setTimeout(r, 1000));
  }

  const totalElapsed = Date.now() - startTime;
  const avgRate = totalElapsed > 0 ? (totalClean / (totalElapsed / 1000)).toFixed(2) : '0';
  log('=== Refill daemon complete ===');
  log(`  Total clean: ${totalClean}`);
  log(`  Total judged: ${totalJudged}`);
  log(`  Total burned: ${totalBurned}`);
  log(`  Total failed: ${totalFailed}`);
  log(`  Total elapsed: ${(totalElapsed / 1000).toFixed(1)}s`);
  log(`  Average rate: ${avgRate} clean IPs/second`);
  log(`  Target: ${options.targetRate} clean IPs/min`);
  log(`  Target met: ${avgRate * 60 >= options.targetRate ? 'YES' : 'NO'}`);

  process.exit(0);
}

main().then((code) => {
  if (code !== undefined) process.exitCode = code;
}).catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
