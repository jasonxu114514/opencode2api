#!/usr/bin/env node
// Replenish the clean-exit pool in bounded batches.
//
// The scanner reads the mihomo egress-pool group through the controller, skips
// nodes that already have an unexpired pool entry, selects a bounded candidate
// list, and serialises judges by default because the mihomo selector is global
// state. Each judgement is delegated to ./judge.mjs, which asks the already
// running native-free broker for one real inference through the candidate.

import { spawn } from 'node:child_process';
import { open, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_MODEL,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_TTLS,
  DEFAULT_TIMEOUT_MS,
  GROUP_NAME,
  MAX_SCAN_CONCURRENCY,
  MAX_SCAN_LIMIT,
  POOL_VERSION,
  SCAN_MODELS,
  SCAN_ORDERS,
  STATUSES,
  UsageError,
  createPool,
  cleanEntryCount,
  mergePoolEntries,
  needsValidation,
  normalizePool,
  parseExitIp,
  parseScanArgs,
  selectScanCandidates,
  summarizeScanResults,
  scanExitCode,
} from './lib.mjs';
import { createConnection as netCreateConnection } from 'node:net';

const JUDGE = fileURLToPath(new URL('./judge.mjs', import.meta.url));
const CONTROLLER_TIMEOUT_MS = 10_000;
const MAX_GROUP_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_JUDGE_CAPTURE_BYTES = 256 * 1024;
const JUDGE_MARGIN_MS = 90_000;
const NATIVE_PROBE_TIMEOUT_MS = 5_000;
const STATUS_SET = new Set(STATUSES);

// Quick pre-filter: test if a candidate node can establish a TCP connection
// through the mihomo proxy before running the expensive full judge pipeline.
// Returns true if the proxy accepts a CONNECT to the target within timeoutMs.
async function preFilterConnect(options, targetHost = 'api.ipify.org', targetPort = 443, timeoutMs = 3000) {
  const proxy = new URL(options.proxy);
  const host = proxy.hostname;
  const port = Number(proxy.port) || 80;
  const authHeader = options.proxyAuth ? { 'proxy-authorization': options.proxyAuth } : {};

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolvePromise(value);
    };

    const socket = netCreateConnection({ host, port, timeout: timeoutMs });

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
        // Wait briefly for the proxy to respond
        socket.setTimeout(timeoutMs);
        const buf = [];
        socket.on('data', (chunk) => buf.push(chunk));
        socket.once('end', () => finish(true));
        socket.once('close', () => finish(true));
        socket.once('error', () => finish(false));
        socket.once('timeout', () => finish(false));
        setTimeout(() => { if (!settled) finish(true); }, 1500);
      });
    });

    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

const HELP = `Usage: node providers/opencode/clean-exit/scan.mjs [options]

Replenish the clean-exit pool in bounded batches. The scanner reads the
${GROUP_NAME} group from the mihomo controller, skips nodes that already have an
unexpired pool entry (fresh clean or spent/burned), selects up to --limit
candidates, and judges each one with providers/opencode/clean-exit/judge.mjs, which asks the
native-free broker for one real inference through the candidate. Verified
entries are merged into --out atomically.

Required:
  --secret <secret>        mihomo controller secret (or MIHOMO_SECRET)
  --native <url>           native-free broker base URL (or NATIVE_FREE_URL)

Options:
  --controller <url>       mihomo controller (default: http://127.0.0.1:17893)
  --proxy <url>            mihomo mixed HTTP proxy (default: http://127.0.0.1:17892)
  --proxy-auth <user:pass> proxy credentials (or CLEAN_EXIT_PROXY_AUTH)
  --node <name>            restrict the scan to this node; repeatable
  --limit <n>              maximum candidates per run
                           (default: ${DEFAULT_SCAN_LIMIT}, range 1..${MAX_SCAN_LIMIT})
  --concurrency <n>        judges in flight (default: 1, range 1..${MAX_SCAN_CONCURRENCY})
  --order <first|random>   candidate order (default: first)
  --if-needed              skip all controller/network work unless the pool is
                           below the 10x active-IP validation target
  --active-ips <n>         exits actively carrying traffic (default: 1)
  --validation-factor <n>  margin over active IPs (default: 10, range 1..100)
  --model <model>          native model id, or "all" for each of
                           ${SCAN_MODELS.join(', ')}
                           (default: ${DEFAULT_MODEL})
  --api-key <key>          native broker bearer key (or NATIVE_FREE_API_KEY)
  --out <path>             pool file (default: ./clean-exit.json)
  --timeout-ms <n>         per-judge native request timeout
                           (default: ${DEFAULT_TIMEOUT_MS}, range 1000..900000)
  --clean-ttl-ms <n>       clean entry TTL (default: ${DEFAULT_TTLS.clean} = 6 h)
  --burned-ttl-ms <n>      burned entry TTL (default: ${DEFAULT_TTLS.burned} = 48 h)
  -h, --help               show this help and exit without any network I/O

Selector safety:
  The egress-pool choice is global mihomo state. Keep --concurrency 1 (the
  default) so each judge selects and measures one node at a time. Values above
  1 race the selector: a judge may measure another candidate's exit IP, so a
  verdict can be attributed to the wrong node. Never run this scanner beside a
  rotator, the native broker, or another judge.

Pool:
  Candidates are filtered against unexpired entries in --out for the scanned
  model (entries are keyed by exit IP and model): fresh clean entries stay
  usable and burned/unknown entries count as spent. Each judge sends
  X-Native-Proxy to the native broker, writes a private temporary pool, and the
  scanner merges the verified entry into --out with a same-directory atomic
  rename and mode 0600. Secrets are never printed or stored.

Exit status: 0 when at least one selected candidate produced a stored verdict
(including a run with no candidates), 2 for usage errors, 1 when the controller,
pool, or every judge failed to produce a stored verdict. Unreachable candidates
are expected against public egress nodes and do not fail the run.
`;

function redact(value, options) {
  let text = String(value?.message || value || 'error');
  for (const secret of [options?.secret, options?.proxyAuth]) {
    if (typeof secret === 'string' && secret) {
      text = text.split(secret).join('[redacted]');
    }
  }
  return text;
}

function shorten(value, max = 400) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function controllerEndpoint(base, path) {
  const root = base.endsWith('/') ? base : `${base}/`;
  return new URL(path.replace(/^\//, ''), root).toString();
}

async function probeNative(options) {
  let response;
  try {
    response = await fetch(controllerEndpoint(options.native, '/healthz'), {
      redirect: 'error',
      signal: AbortSignal.timeout(NATIVE_PROBE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `native broker is not reachable at ${options.native}: ${error?.message || error}. ` +
      'Start providers/opencode/native-free or pass the correct --native URL.',
    );
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(
      `native broker ${options.native} /healthz returned HTTP ${response.status}`,
    );
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(
      `native broker ${options.native} did not return a native-free health payload`,
    );
  }
  return payload;
}

async function readGroup(options) {
  const response = await fetch(
    controllerEndpoint(options.controller, `/proxies/${GROUP_NAME}`),
    {
      headers: { authorization: `Bearer ${options.secret}` },
      redirect: 'error',
      signal: AbortSignal.timeout(CONTROLLER_TIMEOUT_MS),
    },
  );

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `mihomo controller GET /proxies/${GROUP_NAME} returned HTTP ${response.status}`,
    );
  }
  if (text.length > MAX_GROUP_RESPONSE_BYTES) {
    throw new Error(`mihomo group ${GROUP_NAME} response was too large`);
  }

  let group;
  try {
    group = JSON.parse(text);
  } catch {
    throw new Error(`mihomo controller GET /proxies/${GROUP_NAME} returned invalid JSON`);
  }
  if (
    !group ||
    typeof group !== 'object' ||
    Array.isArray(group) ||
    !Array.isArray(group.all) ||
    group.all.length === 0
  ) {
    throw new Error(`mihomo group ${GROUP_NAME} is missing or has no nodes`);
  }
  return group.all;
}

async function readPool(path, now) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return createPool(now);
    throw error;
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not valid JSON; refusing to overwrite the pool`);
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    (raw.version !== 1 && raw.version !== POOL_VERSION)
  ) {
    throw new Error(
      `${path} is not a version 1 or ${POOL_VERSION} pool; refusing to overwrite it`,
    );
  }
  return normalizePool(raw, now);
}

async function writePoolAtomic(path, pool) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  const temporary = join(
    directory,
    `.${basename(path)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  let handle;
  try {
    handle = await open(temporary, 'wx', 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(`${JSON.stringify(pool, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporary, path);
  } catch (error) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore
      }
    }
    try {
      await unlink(temporary);
    } catch {
      // ignore
    }
    throw error;
  }
}

function tempPoolPath(outPath) {
  return join(
    dirname(outPath),
    `.${basename(outPath)}.scan-${process.pid}-${randomBytes(6).toString('hex')}.json`,
  );
}

function parseJudgeSummary(stdout) {
  const lines = String(stdout ?? '').split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      return null;
    }
  }
  return null;
}

function judgeEnv(options) {
  const env = { ...process.env };
  delete env.MIHOMO_SECRET;
  delete env.CLEAN_EXIT_PROXY_AUTH;
  delete env.NATIVE_FREE_URL;
  delete env.NATIVE_FREE_API_KEY;
  env.MIHOMO_SECRET = options.secret;
  env.NATIVE_FREE_URL = options.native;
  if (options.proxyAuth) env.CLEAN_EXIT_PROXY_AUTH = options.proxyAuth;
  if (options.apiKey) env.NATIVE_FREE_API_KEY = options.apiKey;
  return env;
}

function runJudge(options, node, model, tempOut) {
  const args = [
    JUDGE,
    '--node',
    node,
    '--model',
    model,
    '--controller',
    options.controller,
    '--proxy',
    options.proxy,
    '--native',
    options.native,
    '--out',
    tempOut,
    '--timeout-ms',
    String(options.timeoutMs),
    '--clean-ttl-ms',
    String(options.cleanTtlMs),
    '--burned-ttl-ms',
    String(options.burnedTtlMs),
  ];
  if (options.apiKey) args.push('--api-key', options.apiKey);

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: process.cwd(),
        env: judgeEnv(options),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({ ok: false, error: `could not start judge: ${error?.message || error}` });
      return;
    }

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let overflow = false;
    let spawnError = null;
    let settled = false;
    let killTimer = null;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();

      if (spawnError) {
        resolvePromise({
          ok: false,
          error: `could not start judge: ${spawnError?.message || spawnError}`,
        });
        return;
      }
      if (timedOut) {
        resolvePromise({ ok: false, error: 'judge timed out' });
        return;
      }
      if (overflow) {
        resolvePromise({ ok: false, error: 'judge output exceeded the capture limit' });
        return;
      }
      if (code !== 0) {
        const detail = shorten(stderr.split(/\r?\n/).filter(Boolean).pop() || '');
        resolvePromise({
          ok: false,
          error: `judge exited with code ${code}${detail ? `: ${detail}` : ''}`,
        });
        return;
      }

      const summary = parseJudgeSummary(stdout);
      if (!summary) {
        resolvePromise({ ok: false, error: 'judge printed no JSON summary' });
        return;
      }
      if (!STATUS_SET.has(summary.status)) {
        resolvePromise({ ok: false, error: 'judge summary has an invalid status' });
        return;
      }
      if (summary.node !== node) {
        resolvePromise({ ok: false, error: 'judge summary node did not match the candidate' });
        return;
      }
      if (summary.model !== model) {
        resolvePromise({ ok: false, error: 'judge summary model did not match the candidate' });
        return;
      }
      const ip = parseExitIp(summary.ip);
      if (!ip) {
        resolvePromise({ ok: false, error: 'judge summary has an invalid exit IP' });
        return;
      }
      resolvePromise({
        ok: true,
        node,
        model,
        status: summary.status,
        ip,
        reason: typeof summary.reason === 'string' ? summary.reason : '',
      });
    };

    const terminate = () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      if (!killTimer) {
        killTimer = setTimeout(() => finish(null), 5_000);
      }
    };

    const capture = (chunk, stream) => {
      if (settled) return;
      if (stream === 'stdout') {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_JUDGE_CAPTURE_BYTES) {
          overflow = true;
          terminate();
          return;
        }
        stdout += stdoutDecoder.write(chunk);
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_JUDGE_CAPTURE_BYTES) {
          overflow = true;
          terminate();
          return;
        }
        stderr += stderrDecoder.write(chunk);
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs + JUDGE_MARGIN_MS);

    child.stdout?.on('data', (chunk) => capture(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => capture(chunk, 'stderr'));
    child.once('error', (error) => {
      spawnError = error;
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });
}

async function readJudgeEntry(tempOut, run, now) {
  let text;
  try {
    text = await readFile(tempOut, 'utf8');
  } catch (error) {
    throw new Error(`judge did not write a pool entry: ${error?.message || error}`);
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('judge wrote an unreadable pool entry');
  }

  const pool = normalizePool(raw, now);
  const entry = Object.values(pool.nodes).find(
    (item) => item.ip === run.ip && item.node === run.node && item.model === run.model,
  );
  if (!entry) throw new Error('judge pool entry did not match its summary');
  return entry;
}

function createPoolWriter(outPath) {
  let chain = Promise.resolve();
  return (entries) => {
    const task = chain.then(async () => {
      const now = Date.now();
      const current = await readPool(outPath, now);
      const merged = mergePoolEntries(current, entries, now);
      await writePoolAtomic(outPath, merged);
    });
    chain = task.catch(() => { });
    return task;
  };
}

async function judgeCandidate(options, node, model, writePool) {
  const tempOut = tempPoolPath(options.out);
  try {
    const run = await runJudge(options, node, model, tempOut);
    if (!run.ok) {
      return { node, model, failed: true, error: redact(run.error, options) };
    }

    const entry = await readJudgeEntry(tempOut, run, Date.now());
    await writePool([entry]);

    const result = { node, model, status: run.status, ip: run.ip };
    if (run.reason) result.reason = run.reason;
    return result;
  } catch (error) {
    return { node, model, failed: true, error: redact(error, options) };
  } finally {
    await unlink(tempOut).catch(() => { });
  }
}

async function runWorkers(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const runners = [];
  const count = Math.min(concurrency, items.length);
  for (let index = 0; index < count; index += 1) {
    runners.push(
      (async () => {
        while (true) {
          const at = next;
          next += 1;
          if (at >= items.length) return;
          results[at] = await worker(items[at], at);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

async function scan(options) {
  if (options.ifNeeded) {
    const outPath = resolve(options.out);
    const existing = await readPool(outPath, Date.now());
    const clean = cleanEntryCount(existing);
    if (!needsValidation(clean, options.activeIPs, options.validationFactor)) {
      const report = {
        out: outPath,
        skipped: true,
        reason: 'clean pool meets the active-IP validation target',
        clean,
        activeIPs: options.activeIPs,
        validationFactor: options.validationFactor,
        target: options.activeIPs * options.validationFactor,
      };
      process.stdout.write(`${JSON.stringify(report)}\n`);
      return 0;
    }
  }

  await probeNative(options);

  const outPath = resolve(options.out);
  const startedAt = Date.now();
  const existing = await readPool(outPath, startedAt);
  const groupNodes = await readGroup(options);

  const models =
    Array.isArray(options.models) && options.models.length > 0
      ? options.models
      : options.model === 'all'
        ? [...SCAN_MODELS]
        : [options.model];

  const selections = {};
  const pairs = [];
  const seenPairs = new Set();
  for (const model of models) {
    const selection = selectScanCandidates({
      groupNodes,
      pool: existing,
      nodes: options.nodes,
      model,
      limit: options.limit,
      now: startedAt,
      order: options.order,
    });
    if (selection.stats.groupValid === 0) {
      throw new Error(`mihomo group ${GROUP_NAME} has no valid node names`);
    }
    selections[model] = selection.stats;
    for (const node of selection.candidates) {
      const pairKey = `${node}\u0000${model}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      pairs.push({ node, model });
    }
  }

  if (options.concurrency > 1) {
    console.error(
      'warning: --concurrency > 1 races the global egress-pool selector; ' +
      'verdicts may be attributed to the wrong node.',
    );
  }

  // Pre-filter: skip candidates that can't establish a TCP connection through
  // the proxy before running the expensive full judge pipeline.
  // TCP CONNECT does not touch the shared mihomo pool selector (unlike
  // judge.mjs's selectNode()), so all candidates can be tested in parallel.
  const preFilterResults = await Promise.allSettled(
    pairs.map((pair) => preFilterConnect(options, 'api.ipify.org', 443, 3000))
  );
  const preFiltered = pairs.filter(
    (_, i) =>
      preFilterResults[i].status === 'fulfilled' && preFilterResults[i].value === true
  );
  console.error(
    `pre-filter: ${preFiltered.length}/${pairs.length} candidates reachable`
  );
  const writePool = createPoolWriter(outPath);
  const results = await runWorkers(preFiltered, options.concurrency, ({ node, model }) =>
    judgeCandidate(options, node, model, writePool),
  );
  const finishedAt = Date.now();
  const summary = summarizeScanResults(results, { startedAt, finishedAt });

  const report = {
    out: outPath,
    order: options.order,
    concurrency: options.concurrency,
    models,
    selection: models.length === 1 ? selections[models[0]] : selections,
    selections,
    ...summary,
    results,
  };
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return scanExitCode(summary);
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseScanArgs(argv, env);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      console.error('Try --help.');
      return 2;
    }
    throw error;
  }

  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  try {
    return await scan(options);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      console.error('Try --help.');
      return 2;
    }
    console.error(`error: ${redact(error, options)}`);
    return 1;
  }
}

const entryPoint = process.argv[1];
if (entryPoint && pathToFileURL(resolve(entryPoint)).href === import.meta.url) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`error: ${error?.message || error}`);
      process.exitCode = 1;
    },
  );
}
