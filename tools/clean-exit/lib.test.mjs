import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MODEL,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_TTLS,
  MAX_SCAN_CONCURRENCY,
  MAX_SCAN_LIMIT,
  OFFICIAL_OPENCODE_BIN,
  buildPoolEntry,
  classifyOpencodeResult,
  createPool,
  isEntryExpired,
  isValidIp,
  mergePoolEntries,
  mergePoolEntry,
  normalizePool,
  parseArgs,
  parseExitIp,
  parseOpencodeJsonLines,
  parseScanArgs,
  selectCleanEntries,
  cleanEntryCount,
  needsValidation,
  validationTarget,
  selectScanCandidates,
  summarizeScanResults,
  ttlForStatus,
} from './lib.mjs';

const textEvent = (text) => JSON.stringify({ type: 'text', part: { type: 'text', text } });
const result = (overrides = {}) => ({
  code: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  overflow: false,
  spawnError: null,
  ...overrides,
});
const JUDGE = fileURLToPath(new URL('./judge.mjs', import.meta.url));
const SCAN = fileURLToPath(new URL('./scan.mjs', import.meta.url));

const entryFor = (now, overrides = {}) =>
  buildPoolEntry({
    ip: '203.0.113.1',
    node: 'node | 1',
    status: 'clean',
    model: DEFAULT_MODEL,
    verifiedAt: now - 1_000,
    ttlMs: 60_000,
    ...overrides,
  });

const poolFor = (now, entries) => ({
  version: 1,
  updatedAt: new Date(now).toISOString(),
  nodes: Object.fromEntries(entries.map((entry) => [entry.ip, entry])),
});

const lcg = (seed) => () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

test('parseOpencodeJsonLines extracts only official text events and reports malformed JSON', () => {
  const stdout = [
    JSON.stringify({ type: 'step_start', part: { type: 'step-start' } }),
    textEvent('O'),
    textEvent('K'),
    JSON.stringify({ type: 'reasoning', part: { type: 'reasoning', text: 'IGNORED' } }),
    'plain log line',
    '{"broken":',
    textEvent(''),
  ].join('\n');

  const parsed = parseOpencodeJsonLines(stdout);
  assert.equal(parsed.text, 'OK');
  assert.equal(parsed.events.length, 5);
  assert.equal(parsed.malformed.length, 1);
  assert.match(parsed.malformed[0].error, /JSON/i);
});

test('clean requires an official text event, exit 0, and non-empty text', () => {
  assert.equal(classifyOpencodeResult(result({ stdout: textEvent('OK') })).status, 'clean');
  assert.equal(classifyOpencodeResult(result({ stdout: textEvent('') })).status, 'unknown');
  assert.equal(classifyOpencodeResult(result({ stdout: textEvent('   ') })).status, 'unknown');
  assert.equal(classifyOpencodeResult(result({ stdout: 'OK\n' })).status, 'unknown');
  assert.equal(classifyOpencodeResult(result({ stderr: 'OK\n' })).status, 'unknown');
  assert.equal(
    classifyOpencodeResult(result({ code: 1, stdout: textEvent('OK') })).status,
    'unknown',
  );
  assert.equal(
    classifyOpencodeResult(result({ code: 0, stdout: textEvent('OK'), timedOut: true })).status,
    'unknown',
  );
});

test('official-only acceptance rejects non-official shapes even when a body says OK', () => {
  const nonOfficial = [
    JSON.stringify({ type: 'tool', part: { text: 'OK' } }),
    JSON.stringify({ type: 'text', part: { type: 'reasoning', text: 'OK' } }),
    JSON.stringify({ type: 'text', text: 'OK' }),
    JSON.stringify({ result: 'OK' }),
    '50.7.95.228 is reachable',
  ];
  for (const stdout of nonOfficial) {
    assert.equal(classifyOpencodeResult(result({ stdout })).status, 'unknown', stdout);
  }
  assert.equal(OFFICIAL_OPENCODE_BIN, '/usr/bin/opencode');
  assert.equal(parseArgs(['--node', 'n', '--secret', 's']).opencodeBin, undefined);
});

test('429 and Free usage limit are burned; other failures stay unknown', () => {
  assert.equal(
    classifyOpencodeResult(result({ code: 1, stderr: 'Error: Free usage limit reached' })).status,
    'burned',
  );
  assert.equal(
    classifyOpencodeResult(result({ code: 1, stdout: 'HTTP 429 Too Many Requests' })).status,
    'burned',
  );
  assert.equal(
    classifyOpencodeResult(result({ code: 1, stderr: 'status code: 429' })).status,
    'burned',
  );
  assert.equal(
    classifyOpencodeResult(result({ code: 1, stderr: 'Model unavailable: deepseek' })).status,
    'unknown',
  );
  assert.equal(classifyOpencodeResult(result({ code: null })).status, 'unknown');
  assert.equal(classifyOpencodeResult(result({ timedOut: true })).status, 'unknown');
  assert.equal(
    classifyOpencodeResult(result({ overflow: true, stdout: textEvent('OK') })).status,
    'unknown',
  );
  assert.equal(
    classifyOpencodeResult(result({ spawnError: new Error('ENOENT') })).status,
    'unknown',
  );
  assert.equal(
    classifyOpencodeResult(result({ timedOut: true, stderr: 'Free usage limit reached' })).status,
    'burned',
  );
});

test('IP validation accepts literal IPv4/IPv6 and rejects annotation or multi-line output', () => {
  for (const ip of ['203.0.113.5', '50.7.95.228', '2001:db8::1', '::1']) {
    assert.equal(isValidIp(ip), true, ip);
  }
  for (const value of [
    '',
    ' ',
    '203.0.113.5\n',
    ' 203.0.113.5',
    '203.0.113.5 extra',
    '203.0.113.5\n10.0.0.1',
    '999.0.0.1',
    '1.2.3',
    'localhost',
    '<html>',
    null,
    123,
  ]) {
    assert.equal(isValidIp(value), false, String(value));
  }

  assert.equal(parseExitIp(' 50.7.95.228\n'), '50.7.95.228');
  assert.equal(parseExitIp('2001:db8::1'), '2001:db8::1');
  assert.equal(parseExitIp('50.7.95.228\nextra'), '');
  assert.equal(parseExitIp('not-an-ip'), '');
});

test('TTL maths is deterministic and burned TTL is longer than clean TTL', () => {
  const now = Date.UTC(2026, 0, 1);
  const clean = buildPoolEntry({
    ip: '203.0.113.7',
    node: 'Example | SE | VLESS | 1',
    status: 'clean',
    model: DEFAULT_MODEL,
    verifiedAt: now,
    ttlMs: 60_000,
  });

  assert.equal(isEntryExpired(clean, now + 59_999), false);
  assert.equal(isEntryExpired(clean, now + 60_000), true);
  assert.equal(isEntryExpired({ ...clean, verifiedAt: 'not-a-date' }, now), true);
  assert.equal(isEntryExpired({ ...clean, ttlMs: -1 }, now), true);
  assert.equal(isEntryExpired(null, now), true);

  assert.equal(ttlForStatus('clean'), DEFAULT_TTLS.clean);
  assert.equal(ttlForStatus('burned'), DEFAULT_TTLS.burned);
  assert.ok(ttlForStatus('burned') > ttlForStatus('clean'));
  assert.ok(ttlForStatus('burned') > ttlForStatus('unknown'));
  assert.equal(ttlForStatus('clean', { cleanTtlMs: 1 }), 1);
  assert.throws(() => ttlForStatus('bogus'), /invalid status/);
});

test('pool merge preserves unexpired entries, replaces by IP, and prunes expired ones', () => {
  const now = Date.UTC(2026, 0, 1);
  const cleanIp = '203.0.113.7';
  const expiredIp = '203.0.113.8';
  const unknownIp = '203.0.113.9';

  const clean = buildPoolEntry({
    ip: cleanIp,
    node: 'old clean node',
    status: 'clean',
    model: DEFAULT_MODEL,
    verifiedAt: now - 1_000,
    ttlMs: 60_000,
  });
  const expired = buildPoolEntry({
    ip: expiredIp,
    node: 'expired node',
    status: 'burned',
    model: DEFAULT_MODEL,
    verifiedAt: now - 100_000,
    ttlMs: 1_000,
  });
  const unknown = buildPoolEntry({
    ip: unknownIp,
    node: 'unknown node',
    status: 'unknown',
    model: DEFAULT_MODEL,
    verifiedAt: now - 1_000,
    ttlMs: 60_000,
  });
  const replacement = buildPoolEntry({
    ip: cleanIp,
    node: 'new burned node',
    status: 'burned',
    model: DEFAULT_MODEL,
    verifiedAt: now,
    ttlMs: ttlForStatus('burned'),
  });

  const existing = {
    version: 1,
    updatedAt: new Date(now - 500).toISOString(),
    nodes: {
      [cleanIp]: { ...clean, secret: 'DO NOT KEEP' },
      [expiredIp]: expired,
      [unknownIp]: unknown,
    },
  };

  const merged = mergePoolEntry(existing, replacement, now);
  assert.equal(merged.version, 1);
  assert.equal(merged.updatedAt, new Date(now).toISOString());
  assert.equal(merged.nodes[cleanIp].status, 'burned');
  assert.equal(merged.nodes[cleanIp].node, 'new burned node');
  assert.equal(merged.nodes[unknownIp].status, 'unknown');
  assert.equal(merged.nodes[expiredIp], undefined);
  assert.equal(JSON.stringify(merged).includes('DO NOT KEEP'), false);
  assert.deepEqual(Object.keys(merged.nodes), [cleanIp, unknownIp].sort());
});

test('pool normalization drops malformed pools, mismatched keys, and bad entries', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.deepEqual(normalizePool(null, now), createPool(now));
  assert.deepEqual(normalizePool({ version: 2, nodes: {} }, now), createPool(now));
  assert.deepEqual(normalizePool({ version: 1, nodes: [] }, now), createPool(now));

  const good = buildPoolEntry({
    ip: '203.0.113.7',
    node: 'node',
    status: 'clean',
    model: DEFAULT_MODEL,
    verifiedAt: now,
    ttlMs: 60_000,
  });
  const mismatched = {
    version: 1,
    updatedAt: new Date(now).toISOString(),
    nodes: {
      '203.0.113.8': { ...good, ip: '203.0.113.7' },
      '203.0.113.9': { ...good, ip: '203.0.113.9', status: 'not-a-status' },
      '203.0.113.10': { ...good, ip: '203.0.113.10', ttlMs: -5 },
    },
  };
  assert.deepEqual(normalizePool(mismatched, now).nodes, {});
});

test('parseArgs uses safe defaults, validates required flags, and supports --flag=value', () => {
  const parsed = parseArgs(['--node', 'node A', '--secret', 's'], {});
  assert.equal(parsed.help, undefined);
  assert.equal(parsed.node, 'node A');
  assert.equal(parsed.model, DEFAULT_MODEL);
  assert.equal(parsed.controller, 'http://127.0.0.1:17893');
  assert.equal(parsed.proxy, 'http://127.0.0.1:17892');
  assert.equal(parsed.out, './clean-exit.json');
  assert.equal(parsed.timeoutMs, 180_000);

  const equals = parseArgs(
    ['--node=n', '--secret=s', '--proxy-auth=user:pass', '--timeout-ms=5000'],
    {},
  );
  assert.equal(equals.node, 'n');
  assert.equal(equals.secret, 's');
  assert.equal(equals.proxyAuth, 'user:pass');
  assert.equal(equals.timeoutMs, 5_000);

  assert.equal(parseArgs(['--node', 'n'], { MIHOMO_SECRET: 'env-secret' }).secret, 'env-secret');
  assert.equal(
    parseArgs(['--node', 'n'], { MIHOMO_SECRET: 's', CLEAN_EXIT_PROXY_AUTH: 'u:p' }).proxyAuth,
    'u:p',
  );

  assert.throws(() => parseArgs(['--secret', 's'], {}), /--node/);
  assert.throws(() => parseArgs(['--node', 'n'], {}), /--secret/);
  assert.throws(() => parseArgs(['--node', 'n', '--secret', 's', '--bogus', 'x'], {}), /unknown/);
  assert.throws(() => parseArgs(['--node', 'n', '--secret', 's', 'extra'], {}), /unexpected/);
  assert.throws(
    () => parseArgs(['--node', 'n', '--secret', 's', '--model', 'bad model'], {}),
    /--model/,
  );
  assert.throws(
    () => parseArgs(['--node', 'n', '--secret', 's', '--controller', 'file:///x'], {}),
    /--controller/,
  );
  assert.throws(
    () => parseArgs(['--node', 'n', '--secret', 's', '--proxy', 'http://127.0.0.1:1/path'], {}),
    /--proxy/,
  );
  assert.throws(
    () =>
      parseArgs(
        [
          '--node',
          'n',
          '--secret',
          's',
          '--clean-ttl-ms',
          '1000',
          '--burned-ttl-ms',
          '500',
        ],
        {},
      ),
    /burned-ttl-ms/,
  );
  assert.deepEqual(parseArgs(['--help'], {}), { help: true });
  assert.deepEqual(parseArgs(['--bogus', '--help'], {}), { help: true });
});

test('judge --help exits 0 without requiring flags, credentials, or a reachable proxy', () => {
  const run = spawnSync(process.execPath, [JUDGE, '--help'], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      MIHOMO_SECRET: 'help-test-secret',
      CLEAN_EXIT_PROXY_AUTH: 'help-test-auth',
    },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.signal, null);
  assert.match(run.stdout, /--node/);
  assert.match(run.stdout, /--controller/);
  assert.match(run.stdout, /--secret/);
  assert.match(run.stdout, /--out/);
  assert.match(run.stdout, /ofm-outlet/);
  assert.match(run.stdout, /official/i);
  assert.ok(!run.stdout.includes('help-test-secret'));
  assert.ok(!run.stderr.includes('help-test-secret'));
  assert.ok(!run.stdout.includes('help-test-auth'));
  assert.ok(!run.stderr.includes('help-test-auth'));
});

test('scan candidate selection filters fresh clean and spent entries in group order', () => {
  const now = Date.UTC(2026, 0, 1);
  const group = ['Alpha | 1', 'Beta | 2', 'Gamma | 3', 'Delta | 4', 'Epsilon | 5'];
  const pool = poolFor(now, [
    entryFor(now, { ip: '203.0.113.1', node: group[0], status: 'clean' }),
    entryFor(now, {
      ip: '203.0.113.2',
      node: group[1],
      status: 'burned',
      ttlMs: 3_600_000,
    }),
    entryFor(now, { ip: '203.0.113.3', node: group[2], status: 'unknown' }),
    entryFor(now, {
      ip: '203.0.113.4',
      node: group[3],
      status: 'clean',
      verifiedAt: now - 120_000,
    }),
  ]);

  const selected = selectScanCandidates({ groupNodes: group, pool, limit: 1, now });
  assert.deepEqual(selected.candidates, [group[3]]);
  assert.equal(selected.stats.groupTotal, 5);
  assert.equal(selected.stats.groupValid, 5);
  assert.equal(selected.stats.coveredClean, 1);
  assert.equal(selected.stats.coveredBurned, 1);
  assert.equal(selected.stats.coveredUnknown, 1);
  assert.equal(selected.stats.coveredTotal, 3);
  assert.equal(selected.stats.eligible, 2);
  assert.equal(selected.stats.selected, 1);
  assert.equal(selected.stats.limit, 1);
  assert.equal(selected.stats.order, 'first');

  const all = selectScanCandidates({ groupNodes: group, pool, now });
  assert.deepEqual(all.candidates, [group[3], group[4]]);
});

test('scan selection dedupes repeated nodes, validates membership, and orders deterministically', () => {
  const now = Date.UTC(2026, 0, 1);
  const group = ['A', 'B', 'A', '', null, 'C'];

  const first = selectScanCandidates({ groupNodes: group, now, limit: 2 });
  assert.deepEqual(first.candidates, ['A', 'B']);
  assert.equal(first.stats.groupMalformed, 2);
  assert.equal(first.stats.groupDuplicates, 1);
  assert.equal(first.stats.groupValid, 3);
  assert.equal(first.stats.eligible, 3);
  assert.equal(first.stats.selected, 2);

  const explicit = selectScanCandidates({
    groupNodes: ['A', 'B', 'C'],
    nodes: ['C', 'C', 'A'],
    now,
    limit: 5,
  });
  assert.deepEqual(explicit.candidates, ['C', 'A']);
  assert.equal(explicit.stats.explicit, true);
  assert.equal(explicit.stats.requestedTotal, 3);
  assert.equal(explicit.stats.requestedValid, 2);
  assert.equal(explicit.stats.requestedDuplicates, 1);

  assert.throws(
    () => selectScanCandidates({ groupNodes: ['A'], nodes: ['Z'], now }),
    /not in mihomo group/,
  );
  assert.throws(
    () => selectScanCandidates({ groupNodes: ['A'], nodes: [''], now }),
    /--node/,
  );
  assert.throws(
    () => selectScanCandidates({ groupNodes: ['A'], now, order: 'bogus' }),
    /order/,
  );
  assert.throws(
    () => selectScanCandidates({ groupNodes: ['A'], now, limit: 0 }),
    /limit/,
  );
  assert.throws(
    () => selectScanCandidates({ groupNodes: ['A'], now, limit: MAX_SCAN_LIMIT + 1 }),
    /limit/,
  );
  assert.throws(
    () => selectScanCandidates({ groupNodes: 'A', now }),
    /groupNodes/,
  );

  const randomA = selectScanCandidates({
    groupNodes: ['A', 'B', 'C', 'D'],
    now,
    order: 'random',
    rng: lcg(7),
  });
  const randomB = selectScanCandidates({
    groupNodes: ['A', 'B', 'C', 'D'],
    now,
    order: 'random',
    rng: lcg(7),
  });
  assert.deepEqual(randomA.candidates, randomB.candidates);
  assert.deepEqual([...randomA.candidates].sort(), ['A', 'B', 'C', 'D']);
  assert.equal(randomA.stats.order, 'random');
});

test('mergePoolEntries applies several verdicts, prunes expired entries, and sorts IP keys', () => {
  const now = Date.UTC(2026, 0, 1);
  const existing = entryFor(now, { ip: '203.0.113.10', node: 'old node', status: 'clean' });
  const expiring = entryFor(now, {
    ip: '203.0.113.13',
    node: 'expiring node',
    status: 'clean',
  });
  const alreadyExpired = entryFor(now, {
    ip: '203.0.113.11',
    node: 'old burned node',
    status: 'burned',
    verifiedAt: now - 100_000,
    ttlMs: 1_000,
  });
  const base = poolFor(now, [existing, expiring, alreadyExpired]);

  const replacement = entryFor(now, {
    ip: '203.0.113.10',
    node: 'new burned node',
    status: 'burned',
    ttlMs: ttlForStatus('burned'),
  });
  const addition = entryFor(now, {
    ip: '203.0.113.12',
    node: 'unknown node',
    status: 'unknown',
  });
  const expiredRewrite = entryFor(now, {
    ip: '203.0.113.13',
    node: 'expiring node',
    status: 'clean',
    verifiedAt: now - 100_000,
    ttlMs: 1_000,
  });

  const merged = mergePoolEntries(base, [replacement, addition, expiredRewrite], now);
  assert.equal(merged.version, 1);
  assert.equal(merged.updatedAt, new Date(now).toISOString());
  assert.equal(merged.nodes['203.0.113.10'].status, 'burned');
  assert.equal(merged.nodes['203.0.113.10'].node, 'new burned node');
  assert.equal(merged.nodes['203.0.113.12'].status, 'unknown');
  assert.equal(merged.nodes['203.0.113.13'], undefined);
  assert.equal(merged.nodes['203.0.113.11'], undefined);
  assert.deepEqual(Object.keys(merged.nodes), ['203.0.113.10', '203.0.113.12']);

  assert.equal(base.nodes['203.0.113.10'].status, 'clean');
  assert.throws(() => mergePoolEntries(base, [replacement, null], now), /invalid pool entry/);
  assert.throws(() => mergePoolEntries(base, 'not-an-array', now), /entries/);
});

test('scan summary counts verdicts, failures, and elapsed time', () => {
  const results = [
    { node: 'a', status: 'clean' },
    { node: 'b', status: 'burned' },
    { node: 'c', status: 'unknown' },
    { node: 'd', failed: true, error: 'judge exited 1' },
    { node: 'e' },
  ];
  assert.deepEqual(summarizeScanResults(results, { startedAt: 1_000, finishedAt: 2_500 }), {
    selected: 5,
    judged: 3,
    clean: 1,
    burned: 1,
    unknown: 1,
    failed: 2,
    durationMs: 1_500,
  });
  assert.equal(summarizeScanResults([], { startedAt: 1_000, finishedAt: 2_500 }).selected, 0);
  assert.equal(summarizeScanResults([], {}).durationMs, 0);
  assert.throws(() => summarizeScanResults(null), /results/);
});

test('parseScanArgs defaults, repeatable --node, and bounded scan flags', () => {
  const parsed = parseScanArgs([], {
    MIHOMO_SECRET: 'scan-secret',
    CLEAN_EXIT_PROXY_AUTH: 'user:pass',
  });
  assert.deepEqual(parsed.nodes, []);
  assert.equal(parsed.secret, 'scan-secret');
  assert.equal(parsed.proxyAuth, 'user:pass');
  assert.equal(parsed.limit, DEFAULT_SCAN_LIMIT);
  assert.equal(parsed.concurrency, 1);
  assert.equal(parsed.order, 'first');
  assert.equal(parsed.out, './clean-exit.json');
  assert.equal(parsed.timeoutMs, 180_000);

  const custom = parseScanArgs(
    [
      '--node',
      'A',
      '--node=A',
      '--node',
      'B',
      '--limit',
      '3',
      '--concurrency',
      '2',
      '--order',
      'random',
      '--timeout-ms=5000',
      '--clean-ttl-ms',
      '1000',
      '--burned-ttl-ms',
      '2000',
    ],
    { MIHOMO_SECRET: 's' },
  );
  assert.deepEqual(custom.nodes, ['A', 'A', 'B']);
  assert.equal(custom.limit, 3);
  assert.equal(custom.concurrency, 2);
  assert.equal(custom.order, 'random');
  assert.equal(custom.timeoutMs, 5_000);
  assert.equal(custom.cleanTtlMs, 1_000);
  assert.equal(custom.burnedTtlMs, 2_000);

  assert.throws(() => parseScanArgs([], {}), /--secret/);
  assert.throws(() => parseScanArgs(['--limit', '0'], { MIHOMO_SECRET: 's' }), /--limit/);
  assert.throws(
    () => parseScanArgs(['--limit', String(MAX_SCAN_LIMIT + 1)], { MIHOMO_SECRET: 's' }),
    /--limit/,
  );
  assert.throws(
    () =>
      parseScanArgs(['--concurrency', String(MAX_SCAN_CONCURRENCY + 1)], {
        MIHOMO_SECRET: 's',
      }),
    /--concurrency/,
  );
  assert.throws(
    () => parseScanArgs(['--order', 'bogus'], { MIHOMO_SECRET: 's' }),
    /--order/,
  );
  assert.throws(
    () => parseScanArgs(['--node', ''], { MIHOMO_SECRET: 's' }),
    /--node/,
  );
  assert.throws(
    () =>
      parseScanArgs(['--clean-ttl-ms', '2000', '--burned-ttl-ms', '1000'], {
        MIHOMO_SECRET: 's',
      }),
    /burned-ttl-ms/,
  );
  assert.deepEqual(parseScanArgs(['--help', '--bogus'], {}), { help: true });
});

test('scan --help exits 0 without network I/O or secrets', () => {
  const run = spawnSync(process.execPath, [SCAN, '--help'], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      MIHOMO_SECRET: 'scan-help-secret',
      CLEAN_EXIT_PROXY_AUTH: 'scan-help-auth',
    },
  });

  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.signal, null);
  assert.match(run.stdout, /--limit/);
  assert.match(run.stdout, /--concurrency/);
  assert.match(run.stdout, /--order/);
  assert.match(run.stdout, /--out/);
  assert.match(run.stdout, /ofm-outlet/);
  assert.match(run.stdout, /selector/i);
  assert.match(run.stdout, /official/i);
  assert.ok(!run.stdout.includes('scan-help-secret'));
  assert.ok(!run.stderr.includes('scan-help-secret'));
  assert.ok(!run.stdout.includes('scan-help-auth'));
  assert.ok(!run.stderr.includes('scan-help-auth'));
});

test('scan rejects unknown flags with exit 2 before any network I/O', () => {
  const run = spawnSync(process.execPath, [SCAN, '--bogus=x'], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      MIHOMO_SECRET: 'scan-arg-secret',
    },
  });

  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /unknown option/);
  assert.ok(!run.stderr.includes('scan-arg-secret'));
});

test('validated clean selection rejects unvalidated and expired entries', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();
  const pool = {
    version: 1,
    updatedAt: iso(0),
    nodes: {
      '1.1.1.1': {
        ip: '1.1.1.1',
        node: 'clean-valid',
        status: 'clean',
        verifiedAt: iso(-60_000),
        ttlMs: 3600_000,
        model: DEFAULT_MODEL,
      },
      '2.2.2.2': {
        ip: '2.2.2.2',
        node: 'clean-expired',
        status: 'clean',
        verifiedAt: iso(-3600_001),
        ttlMs: 3600_000,
        model: DEFAULT_MODEL,
      },
      '3.3.3.3': {
        ip: '3.3.3.3',
        node: 'burned-verdict',
        status: 'burned',
        verifiedAt: iso(-60_000),
        ttlMs: 48 * 3600_000,
        model: DEFAULT_MODEL,
      },
      '4.4.4.4': {
        ip: '4.4.4.4',
        node: 'unknown-verdict',
        status: 'unknown',
        verifiedAt: iso(-60_000),
        ttlMs: 900_000,
        model: DEFAULT_MODEL,
      },
      '5.5.5.5': {
        ip: '5.5.5.5',
        node: 'clean-malformed',
        status: 'clean',
        verifiedAt: 'not-a-timestamp',
        ttlMs: 3600_000,
        model: DEFAULT_MODEL,
      },
    },
  };

  const clean = selectCleanEntries(pool, now);
  assert.deepEqual(clean.map((entry) => entry.ip), ['1.1.1.1']);
  assert.equal(cleanEntryCount(pool, now), 1);
  assert.equal(cleanEntryCount(createPool(now), now), 0);
});

test('10x active-IP threshold drives on-demand validation', () => {
  assert.equal(validationTarget(4), 40);
  assert.equal(validationTarget(4, 5), 20);
  assert.equal(validationTarget(0), 0);
  assert.equal(needsValidation(39, 4), true);
  assert.equal(needsValidation(40, 4), false);
  assert.equal(needsValidation(0, 0), false);
  assert.equal(needsValidation(9, 1), true);
  assert.equal(needsValidation(10, 1), false);
  assert.throws(() => validationTarget(-1), /between 0/);
  assert.throws(() => validationTarget(1.5), /between 0/);
  assert.throws(() => validationTarget(4, 0), /factor/);
  assert.throws(() => needsValidation(-1, 4), /cleanCount/);
});

test('scan parser accepts the if-needed gate without swallowing the next flag', () => {
  const env = { MIHOMO_SECRET: 'if-needed-secret' };
  const defaults = parseScanArgs(['--node', 'n1'], env);
  assert.equal(defaults.ifNeeded, false);
  assert.equal(defaults.activeIPs, 1);
  assert.equal(defaults.validationFactor, 10);

  const gated = parseScanArgs(
    ['--node', 'n1', '--if-needed', '--active-ips', '4', '--validation-factor', '10', '--limit', '2'],
    env,
  );
  assert.equal(gated.ifNeeded, true);
  assert.equal(gated.activeIPs, 4);
  assert.equal(gated.validationFactor, 10);
  assert.equal(gated.limit, 2);

  assert.throws(() => parseScanArgs(['--if-needed=1'], env), /does not take a value/);
  assert.throws(() => parseScanArgs(['--active-ips', '0'], env), /between 1/);
  assert.throws(() => parseScanArgs(['--validation-factor', '101'], env), /between 1/);
});
