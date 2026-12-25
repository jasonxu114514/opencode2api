import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MODEL,
  DEFAULT_SCAN_LIMIT,
  DEFAULT_TTLS,
  MAX_SCAN_CONCURRENCY,
  MAX_SCAN_LIMIT,
  POOL_VERSION,
  SCAN_MODELS,
  buildPoolEntry,
  classifyNativeResult,
  createPool,
  isEntryExpired,
  isValidIp,
  mergePoolEntries,
  mergePoolEntry,
  normalizePool,
  parseArgs,
  parseExitIp,
  parseNativeResponse,
  parseScanArgs,
  selectCleanEntries,
  cleanEntryCount,
  needsValidation,
  validationTarget,
  selectScanCandidates,
  summarizeScanResults,
  scanExitCode,
  ttlForStatus,
} from './lib.mjs';
import { probeNative, runNative } from './judge.mjs';

const completion = (text) =>
  JSON.stringify({
    object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: text } }],
  });
const sse = (text) =>
  [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text } }] })}`,
    '',
    'data: [DONE]',
    '',
  ].join('\n');
const nativeResult = (overrides = {}) => ({
  status: 200,
  body: completion('OK'),
  contentType: 'application/json',
  timedOut: false,
  overflow: false,
  networkError: null,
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
  version: POOL_VERSION,
  updatedAt: new Date(now).toISOString(),
  nodes: Object.fromEntries(entries.map((entry) => [`${entry.ip}|${entry.model}`, entry])),
});

const lcg = (seed) => () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

test('parseNativeResponse accepts collapsed completions and forwarded SSE', () => {
  assert.equal(parseNativeResponse(completion('OK'), 'application/json').text, 'OK');
  assert.equal(parseNativeResponse(sse('OK'), 'text/event-stream').text, 'OK');
  assert.equal(parseNativeResponse(sse('OK'), '').text, 'OK');
  assert.equal(parseNativeResponse(completion('O'), '').chunks, 1);

  const malformed = parseNativeResponse('{"broken":', 'application/json');
  assert.equal(malformed.text, '');
  assert.equal(malformed.malformed, 1);

  const brokenChunks = [
    'data: {"choices":[{"delta":{"content":"O"}}]}',
    'data: {broken}',
    '',
  ].join('\n');
  const parsed = parseNativeResponse(brokenChunks, 'text/event-stream');
  assert.equal(parsed.text, 'O');
  assert.equal(parsed.malformed, 1);
  assert.equal(parsed.sse, true);
});

test('clean requires native HTTP 200 with non-empty assistant text', () => {
  assert.equal(classifyNativeResult(nativeResult()).status, 'clean');
  assert.equal(classifyNativeResult(nativeResult({ body: completion('') })).status, 'unknown');
  assert.equal(classifyNativeResult(nativeResult({ body: completion('   ') })).status, 'unknown');
  assert.equal(classifyNativeResult(nativeResult({ body: sse('OK') })).status, 'clean');
  assert.equal(classifyNativeResult(nativeResult({ body: 'OK\n' })).status, 'unknown');
  assert.equal(classifyNativeResult(nativeResult({ body: '' })).status, 'unknown');
  assert.equal(classifyNativeResult(nativeResult({ status: 201 })).status, 'unknown');
  assert.equal(
    classifyNativeResult(nativeResult({ timedOut: true })).status,
    'unknown',
  );
});

test('native 429 and quota/usage markers are burned; other failures stay unknown', () => {
  assert.equal(
    classifyNativeResult(
      nativeResult({ status: 429, body: '{"error":{"message":"Free usage limit reached"}}' }),
    ).status,
    'burned',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ status: 429, body: 'too many requests' })).status,
    'burned',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ status: 429, body: '' })).status,
    'burned',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ status: 502, body: 'upstream request failed' })).status,
    'unknown',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ status: 401, body: 'unauthorized' })).status,
    'unknown',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ networkError: new Error('ECONNRESET') })).status,
    'unknown',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ overflow: true, body: completion('OK') })).status,
    'unknown',
  );
  assert.equal(
    classifyNativeResult(nativeResult({ status: null, body: '' })).status,
    'unknown',
  );
});

test('native HTTP fixture verifies X-Native-Proxy, auth, and 429 classification', async () => {
  const seen = [];
  let mode = 'ok';
  const server = http.createServer((request, response) => {
    if (request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    let raw = '';
    request.on('data', (chunk) => {
      raw += chunk;
    });
    request.on('end', () => {
      seen.push({
        path: request.url,
        proxy: request.headers['x-native-proxy'],
        authorization: request.headers.authorization,
        body: JSON.parse(raw),
      });
      if (mode === '429') {
        response.writeHead(429, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Free usage limit reached' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(completion('OK'));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const native = `http://127.0.0.1:${server.address().port}`;
  const options = {
    native,
    proxy: 'http://127.0.0.1:17892',
    proxyAuth: 'user:pass',
    apiKey: 'fixture-key',
    model: DEFAULT_MODEL,
    timeoutMs: 5_000,
  };

  try {
    assert.equal((await probeNative(options)).status, 'ok');

    const clean = await runNative(options);
    assert.equal(clean.status, 200);
    assert.equal(classifyNativeResult(clean).status, 'clean');
    assert.equal(seen[0].path, '/v1/chat/completions');
    assert.equal(seen[0].proxy, 'http://user:pass@127.0.0.1:17892');
    assert.equal(seen[0].authorization, 'Bearer fixture-key');
    assert.equal(seen[0].body.stream, false);
    assert.equal(seen[0].body.messages[0].content, 'Reply exactly: OK');

    mode = '429';
    const burned = await runNative(options);
    assert.equal(burned.status, 429);
    assert.equal(classifyNativeResult(burned).status, 'burned');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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

test('pool merge preserves unexpired entries, replaces by IP and model, and prunes expired ones', () => {
  const now = Date.UTC(2026, 0, 1);
  const cleanIp = '203.0.113.7';
  const expiredIp = '203.0.113.8';
  const unknownIp = '203.0.113.9';
  const key = (ip, model = DEFAULT_MODEL) => `${ip}|${model}`;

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
    version: 2,
    updatedAt: new Date(now - 500).toISOString(),
    nodes: {
      [key(cleanIp)]: { ...clean, secret: 'DO NOT KEEP' },
      [key(expiredIp)]: expired,
      [key(unknownIp)]: unknown,
    },
  };

  const merged = mergePoolEntry(existing, replacement, now);
  assert.equal(merged.version, POOL_VERSION);
  assert.equal(merged.updatedAt, new Date(now).toISOString());
  assert.equal(merged.nodes[key(cleanIp)].status, 'burned');
  assert.equal(merged.nodes[key(cleanIp)].node, 'new burned node');
  assert.equal(merged.nodes[key(unknownIp)].status, 'unknown');
  assert.equal(merged.nodes[key(expiredIp)], undefined);
  assert.equal(JSON.stringify(merged).includes('DO NOT KEEP'), false);
  assert.deepEqual(Object.keys(merged.nodes), [key(cleanIp), key(unknownIp)].sort());
});

test('pool normalization drops malformed pools, mismatched keys, and bad entries', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.deepEqual(normalizePool(null, now), createPool(now));
  assert.deepEqual(normalizePool({ version: 3, nodes: {} }, now), createPool(now));
  assert.deepEqual(normalizePool({ version: 2, nodes: [] }, now), createPool(now));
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
    version: 2,
    updatedAt: new Date(now).toISOString(),
    nodes: {
      [`203.0.113.7|${DEFAULT_MODEL}`]: { ...good, ip: '203.0.113.8' },
      [`203.0.113.9|${DEFAULT_MODEL}`]: { ...good, ip: '203.0.113.9', status: 'not-a-status' },
      [`203.0.113.10|${DEFAULT_MODEL}`]: { ...good, ip: '203.0.113.10', ttlMs: -5 },
      [`203.0.113.11|${DEFAULT_MODEL}`]: {
        ...good,
        ip: '203.0.113.11',
        model: 'muse-ember-1.1-free',
      },
    },
  };
  assert.deepEqual(normalizePool(mismatched, now).nodes, {});
});

test('pool v2 round trip keeps ip|model keys and canonical entries', () => {
  const now = Date.UTC(2026, 0, 1);
  const fresh = createPool(now);
  assert.equal(fresh.version, POOL_VERSION);
  assert.equal(fresh.version, 2);

  const deepseek = entryFor(now, {
    ip: '203.0.113.20',
    node: 'node A',
    model: DEFAULT_MODEL,
  });
  const muse = entryFor(now, {
    ip: '203.0.113.20',
    node: 'node A',
    model: 'muse-ember-1.1-free',
  });
  const merged = mergePoolEntries(fresh, [deepseek, muse], now);
  assert.equal(merged.version, 2);
  assert.deepEqual(Object.keys(merged.nodes), [
    `203.0.113.20|${DEFAULT_MODEL}`,
    '203.0.113.20|muse-ember-1.1-free',
  ].sort());
  assert.deepEqual(merged.nodes[`203.0.113.20|${DEFAULT_MODEL}`], deepseek);
  assert.deepEqual(merged.nodes['203.0.113.20|muse-ember-1.1-free'], muse);

  const serialized = JSON.parse(JSON.stringify(merged));
  const normalized = normalizePool(serialized, now);
  assert.deepEqual(normalized, merged);
  assert.deepEqual(normalizePool(merged, now), merged);
});

test('two models for the same exit IP coexist and replace independently', () => {
  const now = Date.UTC(2026, 0, 1);
  const ip = '203.0.113.30';
  const deepseekKey = `${ip}|${DEFAULT_MODEL}`;
  const museKey = `${ip}|muse-ember-1.1-free`;
  const deepseek = entryFor(now, {
    ip,
    node: 'shared node',
    model: DEFAULT_MODEL,
    status: 'clean',
  });
  const muse = entryFor(now, {
    ip,
    node: 'shared node',
    model: 'muse-ember-1.1-free',
    status: 'clean',
  });

  let pool = mergePoolEntries(createPool(now), [deepseek, muse], now);
  assert.deepEqual(Object.keys(pool.nodes), [deepseekKey, museKey].sort());

  pool = mergePoolEntry(
    pool,
    entryFor(now, {
      ip,
      node: 'shared node',
      model: DEFAULT_MODEL,
      status: 'burned',
      ttlMs: ttlForStatus('burned'),
    }),
    now,
  );
  assert.equal(pool.nodes[deepseekKey].status, 'burned');
  assert.equal(pool.nodes[museKey].status, 'clean');
  assert.equal(pool.nodes[museKey].node, 'shared node');

  pool = mergePoolEntry(
    pool,
    entryFor(now, {
      ip,
      node: 'shared node',
      model: DEFAULT_MODEL,
      status: 'clean',
      verifiedAt: now - 100_000,
      ttlMs: 1_000,
    }),
    now,
  );
  assert.equal(pool.nodes[deepseekKey], undefined);
  assert.equal(pool.nodes[museKey].status, 'clean');
});

test('selectScanCandidates scopes pool coverage by model', () => {
  const now = Date.UTC(2026, 0, 1);
  const group = ['Alpha | 1', 'Beta | 2', 'Gamma | 3'];
  const pool = poolFor(now, [
    entryFor(now, {
      ip: '203.0.113.1',
      node: group[0],
      model: DEFAULT_MODEL,
      status: 'clean',
    }),
    entryFor(now, {
      ip: '203.0.113.2',
      node: group[1],
      model: 'muse-ember-1.1-free',
      status: 'burned',
      ttlMs: ttlForStatus('burned'),
    }),
  ]);

  const deepseek = selectScanCandidates({
    groupNodes: group,
    pool,
    model: DEFAULT_MODEL,
    now,
  });
  assert.deepEqual(deepseek.candidates, [group[1], group[2]]);
  assert.equal(deepseek.stats.coveredTotal, 1);

  const muse = selectScanCandidates({
    groupNodes: group,
    pool,
    model: 'muse-ember-1.1-free',
    now,
  });
  assert.deepEqual(muse.candidates, [group[0], group[2]]);
  assert.equal(muse.stats.coveredTotal, 1);

  const unscoped = selectScanCandidates({ groupNodes: group, pool, now });
  assert.deepEqual(unscoped.candidates, [group[2]]);
  assert.equal(unscoped.stats.coveredTotal, 2);

  const other = selectScanCandidates({
    groupNodes: group,
    pool,
    model: 'another-model',
    now,
  });
  assert.deepEqual(other.candidates, group);

  const ipPool = poolFor(now, [
    entryFor(now, {
      ip: '203.0.113.50',
      node: 'Node Named Elsewhere',
      model: DEFAULT_MODEL,
      status: 'clean',
    }),
  ]);
  assert.deepEqual(
    selectScanCandidates({
      groupNodes: ['203.0.113.50', 'Node Named Elsewhere'],
      pool: ipPool,
      model: DEFAULT_MODEL,
      now,
    }).candidates,
    [],
  );
  assert.deepEqual(
    selectScanCandidates({
      groupNodes: ['203.0.113.50'],
      pool: ipPool,
      model: 'muse-ember-1.1-free',
      now,
    }).candidates,
    ['203.0.113.50'],
  );

  const expiredPool = poolFor(now, [
    entryFor(now, {
      ip: '203.0.113.60',
      node: group[0],
      model: DEFAULT_MODEL,
      status: 'clean',
      verifiedAt: now - 100_000,
      ttlMs: 1_000,
    }),
  ]);
  assert.deepEqual(
    selectScanCandidates({
      groupNodes: group,
      pool: expiredPool,
      model: DEFAULT_MODEL,
      now,
    }).candidates,
    group,
  );

  assert.throws(
    () => selectScanCandidates({ groupNodes: group, pool, model: 'bad model', now }),
    /model/,
  );
});

test('legacy v1 pool keyed by ip is read and upgraded to v2', () => {
  const now = Date.UTC(2026, 0, 1);
  const entry = entryFor(now, {
    ip: '203.0.113.7',
    node: 'legacy node',
    model: DEFAULT_MODEL,
  });
  const v1 = {
    version: 1,
    updatedAt: new Date(now - 500).toISOString(),
    nodes: {
      '203.0.113.7': entry,
      '203.0.113.8': { ...entry, ip: '203.0.113.9' },
    },
  };

  const normalized = normalizePool(v1, now);
  assert.equal(normalized.version, 2);
  assert.equal(normalized.updatedAt, v1.updatedAt);
  assert.deepEqual(normalized.nodes, {
    [`203.0.113.7|${DEFAULT_MODEL}`]: entry,
  });

  const merged = mergePoolEntry(
    v1,
    entryFor(now, {
      ip: '203.0.113.7',
      node: 'legacy node',
      model: 'muse-ember-1.1-free',
    }),
    now,
  );
  assert.equal(merged.version, 2);
  assert.deepEqual(Object.keys(merged.nodes), [
    `203.0.113.7|${DEFAULT_MODEL}`,
    '203.0.113.7|muse-ember-1.1-free',
  ].sort());
  assert.equal(merged.nodes[`203.0.113.7|${DEFAULT_MODEL}`].node, 'legacy node');
});

test('parseArgs uses safe defaults, requires the native path, and supports --flag=value', () => {
  const native = 'http://127.0.0.1:18089';
  const parsed = parseArgs(
    ['--node', 'node A', '--secret', 's', '--native', native],
    {},
  );
  assert.equal(parsed.help, undefined);
  assert.equal(parsed.node, 'node A');
  assert.equal(parsed.model, DEFAULT_MODEL);
  assert.equal(parsed.native, native);
  assert.equal(parsed.controller, 'http://127.0.0.1:17893');
  assert.equal(parsed.proxy, 'http://127.0.0.1:17892');
  assert.equal(parsed.out, './clean-exit.json');
  assert.equal(parsed.timeoutMs, 180_000);

  const equals = parseArgs(
    [
      '--node=n',
      '--secret=s',
      '--proxy-auth=user:pass',
      '--native=http://127.0.0.1:18089',
      '--api-key=k',
      '--timeout-ms=5000',
    ],
    {},
  );
  assert.equal(equals.node, 'n');
  assert.equal(equals.secret, 's');
  assert.equal(equals.native, native);
  assert.equal(equals.apiKey, 'k');
  assert.equal(equals.proxyAuth, 'user:pass');
  assert.equal(equals.timeoutMs, 5_000);

  assert.equal(
    parseArgs(['--node', 'n'], {
      MIHOMO_SECRET: 'env-secret',
      NATIVE_FREE_URL: 'http://127.0.0.1:18090',
    }).native,
    'http://127.0.0.1:18090',
  );
  assert.equal(
    parseArgs(['--node', 'n'], {
      MIHOMO_SECRET: 's',
      NATIVE_FREE_URL: native,
      CLEAN_EXIT_PROXY_AUTH: 'u:p',
      NATIVE_FREE_API_KEY: 'env-key',
    }).apiKey,
    'env-key',
  );

  assert.throws(() => parseArgs(['--secret', 's', '--native', native], {}), /--node/);
  assert.throws(() => parseArgs(['--node', 'n', '--native', native], {}), /--secret/);
  assert.throws(
    () => parseArgs(['--node', 'n', '--secret', 's'], {}),
    /--native is required/,
  );
  assert.throws(
    () => parseArgs(['--node', 'n', '--secret', 's', '--native', 'file:///broker'], {}),
    /--native/,
  );
  assert.throws(
    () =>
      parseArgs(
        ['--node', 'n', '--secret', 's', '--native', native, '--bogus', 'x'],
        {},
      ),
    /unknown/,
  );
  assert.throws(
    () =>
      parseArgs(
        ['--node', 'n', '--secret', 's', '--native', native, 'extra'],
        {},
      ),
    /unexpected/,
  );
  assert.throws(
    () =>
      parseArgs(
        ['--node', 'n', '--secret', 's', '--native', native, '--model', 'bad model'],
        {},
      ),
    /--model/,
  );
  assert.throws(
    () =>
      parseArgs(
        [
          '--node',
          'n',
          '--secret',
          's',
          '--native',
          native,
          '--controller',
          'file:///x',
        ],
        {},
      ),
    /--controller/,
  );
  assert.throws(
    () =>
      parseArgs(
        [
          '--node',
          'n',
          '--secret',
          's',
          '--native',
          native,
          '--proxy',
          'http://127.0.0.1:1/path',
        ],
        {},
      ),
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
          '--native',
          native,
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

test('judge and scan reject a missing native path with a clear usage error', () => {
  for (const script of [JUDGE, SCAN]) {
    const cleanEnv = { ...process.env };
    delete cleanEnv.NATIVE_FREE_URL;
    delete cleanEnv.NATIVE_FREE_API_KEY;
    const args =
      script === JUDGE
        ? ['--node', 'n', '--secret', 's']
        : ['--secret', 's'];
    const run = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...cleanEnv,
        HTTP_PROXY: 'http://127.0.0.1:9',
        HTTPS_PROXY: 'http://127.0.0.1:9',
      },
    });
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /--native is required/);
    assert.match(run.stderr, /NATIVE_FREE_URL/);
  }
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
  assert.match(run.stdout, /--native/);
  assert.match(run.stdout, /--out/);
  assert.match(run.stdout, /egress-pool/);
  assert.match(run.stdout, /X-Native-Proxy/);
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
  const key = (ip, model = DEFAULT_MODEL) => `${ip}|${model}`;
  assert.equal(merged.version, POOL_VERSION);
  assert.equal(merged.updatedAt, new Date(now).toISOString());
  assert.equal(merged.nodes[key('203.0.113.10')].status, 'burned');
  assert.equal(merged.nodes[key('203.0.113.10')].node, 'new burned node');
  assert.equal(merged.nodes[key('203.0.113.12')].status, 'unknown');
  assert.equal(merged.nodes[key('203.0.113.13')], undefined);
  assert.equal(merged.nodes[key('203.0.113.11')], undefined);
  assert.deepEqual(Object.keys(merged.nodes), [key('203.0.113.10'), key('203.0.113.12')]);

  assert.equal(base.nodes[key('203.0.113.10')].status, 'clean');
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

test('scanExitCode succeeds when any verdict was stored, fails only when none', () => {
  assert.equal(scanExitCode({ selected: 10, judged: 1, failed: 9 }), 0);
  assert.equal(scanExitCode({ selected: 10, judged: 3, failed: 0 }), 0);
  assert.equal(scanExitCode({ selected: 0, judged: 0, failed: 0 }), 0);
  assert.equal(scanExitCode({ selected: 10, judged: 0, failed: 10 }), 1);
  assert.throws(() => scanExitCode(null), /summary/);
  assert.throws(() => scanExitCode('nope'), /summary/);
});

test('parseScanArgs defaults, repeatable --node, and bounded scan flags', () => {
  const native = 'http://127.0.0.1:18089';
  const env = (overrides = {}) => ({
    MIHOMO_SECRET: 's',
    NATIVE_FREE_URL: native,
    ...overrides,
  });
  const parsed = parseScanArgs([], {
    MIHOMO_SECRET: 'scan-secret',
    NATIVE_FREE_URL: native,
    CLEAN_EXIT_PROXY_AUTH: 'user:pass',
  });
  assert.deepEqual(parsed.nodes, []);
  assert.equal(parsed.model, DEFAULT_MODEL);
  assert.deepEqual(parsed.models, [DEFAULT_MODEL]);
  assert.equal(parsed.secret, 'scan-secret');
  assert.equal(parsed.native, native);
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
      '--native',
      native,
      '--api-key',
      'k',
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
    env(),
  );
  assert.deepEqual(custom.nodes, ['A', 'A', 'B']);
  assert.equal(custom.native, native);
  assert.equal(custom.apiKey, 'k');
  assert.equal(custom.limit, 3);
  assert.equal(custom.concurrency, 2);
  assert.equal(custom.order, 'random');
  assert.equal(custom.timeoutMs, 5_000);
  assert.equal(custom.cleanTtlMs, 1_000);
  assert.equal(custom.burnedTtlMs, 2_000);
  assert.equal(custom.model, DEFAULT_MODEL);
  assert.deepEqual(custom.models, [DEFAULT_MODEL]);

  const all = parseScanArgs(['--model', 'all'], env());
  assert.equal(all.model, 'all');
  assert.deepEqual(all.models, [...SCAN_MODELS]);
  assert.deepEqual(all.models, [DEFAULT_MODEL, 'muse-ember-1.1-free']);

  const single = parseScanArgs(['--model', 'muse-ember-1.1-free'], env());
  assert.equal(single.model, 'muse-ember-1.1-free');
  assert.deepEqual(single.models, ['muse-ember-1.1-free']);

  assert.throws(() => parseScanArgs(['--model', 'bad model'], env()), /--model/);

  assert.throws(() => parseScanArgs([], {}), /--secret/);
  assert.throws(() => parseScanArgs([], { MIHOMO_SECRET: 's' }), /--native is required/);
  assert.throws(
    () => parseScanArgs(['--native', 'file:///x'], env()),
    /--native/,
  );
  assert.throws(() => parseScanArgs(['--limit', '0'], env()), /--limit/);
  assert.throws(
    () => parseScanArgs(['--limit', String(MAX_SCAN_LIMIT + 1)], env()),
    /--limit/,
  );
  assert.throws(
    () => parseScanArgs(['--concurrency', String(MAX_SCAN_CONCURRENCY + 1)], env()),
    /--concurrency/,
  );
  assert.throws(() => parseScanArgs(['--order', 'bogus'], env()), /--order/);
  assert.throws(() => parseScanArgs(['--node', ''], env()), /--node/);
  assert.throws(
    () => parseScanArgs(['--clean-ttl-ms', '2000', '--burned-ttl-ms', '1000'], env()),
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
  assert.match(run.stdout, /--model/);
  assert.match(run.stdout, /"all"/);
  assert.match(run.stdout, /muse-ember-1\.1-free/);
  assert.match(run.stdout, /--out/);
  assert.match(run.stdout, /egress-pool/);
  assert.match(run.stdout, /selector/i);
  assert.match(run.stdout, /--native/);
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
      NATIVE_FREE_URL: 'http://127.0.0.1:18089',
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
    version: 2,
    updatedAt: iso(0),
    nodes: {
      [`1.1.1.1|${DEFAULT_MODEL}`]: {
        ip: '1.1.1.1',
        node: 'clean-valid',
        status: 'clean',
        verifiedAt: iso(-60_000),
        ttlMs: 3600_000,
        model: DEFAULT_MODEL,
      },
      [`2.2.2.2|${DEFAULT_MODEL}`]: {
        ip: '2.2.2.2',
        node: 'clean-expired',
        status: 'clean',
        verifiedAt: iso(-3600_001),
        ttlMs: 3600_000,
        model: DEFAULT_MODEL,
      },
      [`3.3.3.3|${DEFAULT_MODEL}`]: {
        ip: '3.3.3.3',
        node: 'burned-verdict',
        status: 'burned',
        verifiedAt: iso(-60_000),
        ttlMs: 48 * 3600_000,
        model: DEFAULT_MODEL,
      },
      [`4.4.4.4|${DEFAULT_MODEL}`]: {
        ip: '4.4.4.4',
        node: 'unknown-verdict',
        status: 'unknown',
        verifiedAt: iso(-60_000),
        ttlMs: 900_000,
        model: DEFAULT_MODEL,
      },
      [`5.5.5.5|${DEFAULT_MODEL}`]: {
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
  const env = {
    MIHOMO_SECRET: 'if-needed-secret',
    NATIVE_FREE_URL: 'http://127.0.0.1:18089',
  };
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
