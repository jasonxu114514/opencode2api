#!/usr/bin/env node
// refill-loop.mjs — continuous background refill for the clean-exit IP pool.
//
// Spawns providers/opencode/clean-exit/scan.mjs repeatedly to keep
// clean-exit.json stocked with usable exit IPs during load testing.
// Skips a scan batch when the pool already meets the active-IP target
// (needsValidation), so refill only runs when IPs are actually needed.
//
// Usage:
//   node egress-core/refill-loop.mjs [options]
//
// Options:
//   --out <path>            pool JSON path (default: ./clean-exit.json)
//   --native <url>          native-free broker URL
//   --controller <url>      mihomo controller URL
//   --proxy <url>           mihomo mixed-port proxy URL
//   --secret <str>          mihomo controller secret (required)
//   --proxy-auth <str>      proxy auth user:pass
//   --active-ips <n>        target active IPs (default: 200)
//   --limit <n>             candidates per scan batch (default: 100)
//   --interval <ms>         sleep between batches (default: 5000)
//   --timeout-ms <n>        per-judge timeout (default: 30000)
//   --once                  run a single batch then exit
//   --concurrency <n>       scan concurrency (default: 1)

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import {
  cleanEntryCount,
  needsValidation,
  validationTarget,
  normalizePool,
} from '../providers/opencode/clean-exit/lib.mjs';

const SCAN = new URL('../providers/opencode/clean-exit/scan.mjs', import.meta.url).pathname;
const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_ACTIVE_IPS = 200;
const DEFAULT_LIMIT = 100;
const DEFAULT_TIMEOUT_MS = 30_000;

function nowIso() { return new Date().toISOString(); }
function log(...args) { console.log(`[${nowIso()}]`, ...args); }

function parseArgs(argv, env) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  const options = {
    out: env.CLEAN_EXIT_POOL ?? './clean-exit.json',
    native: env.NATIVE_FREE_URL ?? '',
    controller: env.MIHOMO_CONTROLLER ?? '',
    proxy: env.MIHOMO_PROXY ?? '',
    secret: env.MIHOMO_SECRET ?? '',
    proxyAuth: env.CLEAN_EXIT_PROXY_AUTH ?? '',
    activeIPs: DEFAULT_ACTIVE_IPS,
    limit: DEFAULT_LIMIT,
    intervalMs: DEFAULT_INTERVAL_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    concurrency: 1,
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
      case '--out': options.out = value; break;
      case '--native': options.native = value; break;
      case '--controller': options.controller = value; break;
      case '--proxy': options.proxy = value; break;
      case '--secret': options.secret = value; break;
      case '--proxy-auth': options.proxyAuth = value; break;
      case '--active-ips': options.activeIPs = Number(value); break;
      case '--limit': options.limit = Number(value); break;
      case '--interval': options.intervalMs = Number(value); break;
      case '--timeout-ms': options.timeoutMs = Number(value); break;
      case '--concurrency': options.concurrency = Number(value); break;
      default: throw new Error(`unknown option: ${name}`);
    }
  }
  return options;
}

async function readPoolCleanCount(outPath) {
  try {
    const text = await readFile(outPath, 'utf8');
    const pool = normalizePool(JSON.parse(text), Date.now());
    return cleanEntryCount(pool, Date.now());
  } catch {
    return 0;
  }
}

async function runScanBatch(options) {
  const args = [
    SCAN,
    '--native', options.native,
    '--controller', options.controller,
    '--proxy', options.proxy,
    '--secret', options.secret,
    '--proxy-auth', options.proxyAuth,
    '--out', options.out,
    '--active-ips', String(options.activeIPs),
    '--limit', String(options.limit),
    '--concurrency', String(options.concurrency),
    '--order', 'random',
    '--timeout-ms', String(options.timeoutMs),
  ];

  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('close', (code) => {
      let summary = null;
      try {
        const lines = stdout.trim().split(/\n/).filter(Boolean);
        const last = lines[lines.length - 1] || '';
        summary = JSON.parse(last);
      } catch { /* ignore parse errors */ }
      resolve({ code, summary, stderr: stderr.trim() });
    });
    child.on('error', (err) => {
      resolve({ code: null, summary: null, stderr: err.message });
    });
  });
}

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

  log('refill-loop starting',
    `out=${options.out}`,
    `activeIPs=${options.activeIPs}`,
    `limit=${options.limit}`,
    `interval=${options.intervalMs}ms`,
    `timeout=${options.timeoutMs}ms`);

  let batch = 0;

  while (true) {
    batch += 1;

    // Skip scan if pool already meets the active-IP target.
    const cleanCount = await readPoolCleanCount(options.out);
    const target = validationTarget(options.activeIPs, 10);
    if (!needsValidation(cleanCount, options.activeIPs, 10)) {
      log(`batch #${batch}: pool has ${cleanCount} clean (target ${target}), skipping`);
      if (options.once) return 0;
      await new Promise((r) => setTimeout(r, options.intervalMs));
      continue;
    }

    log(`batch #${batch}: pool has ${cleanCount} clean (target ${target}), scanning...`);
    const start = Date.now();
    const { code, summary, stderr } = await runScanBatch(options);
    const elapsed = Date.now() - start;

    if (summary) {
      log(`batch #${batch} done in ${elapsed}ms: judged=${summary.judged} clean=${summary.clean} burned=${summary.burned} failed=${summary.failed} selected=${summary.selected}`);
    } else {
      const tail = (stderr || '').split(/\n/).slice(-2).join(' | ');
      log(`batch #${batch} failed in ${elapsed}ms (code=${code}): ${tail}`);
    }

    // Re-read pool to report current clean count.
    const after = await readPoolCleanCount(options.out);
    const delta = after - cleanCount;
    log(`batch #${batch}: pool clean now ${after} (${delta >= 0 ? '+' : ''}${delta})`);

    if (options.once) return 0;
    await new Promise((r) => setTimeout(r, options.intervalMs));
  }
}

main().then((code) => {
  if (code !== undefined) process.exitCode = code;
}).catch((err) => {
  console.error(`fatal: ${err.message}`);
  process.exit(1);
});
