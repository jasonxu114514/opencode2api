import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  EXIT_GROUP_NAME,
  buildMihomoConfig,
  buildPoolEntry,
  classifySubscription,
  decodeBase64Text,
  extractSubscriptionCandidates,
  extractUrls,
  filterMihomoUriList,
  isSafeRemoteUrl,
  normalizeHttpUrl,
  redactUrl,
  sanitizeName,
  shouldScrape,
  DEFAULT_SCRAPE_INTERVAL_MS,
} from './lib.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const readme = fixture('readme-sample.md');
const uriSample = fixture('uri-sample.txt');
const readmeBase = 'https://mirror.example.net/free-nodes/';

test('extractUrls keeps absolute URLs and drops fragments and duplicates', () => {
  const urls = extractUrls(
    'See [one](https://one.example.com/path). Also <https://two.example.com/x> and https://two.example.com/x#frag',
  );
  assert.deepEqual(urls, ['https://one.example.com/path', 'https://two.example.com/x']);
});

test('extractSubscriptionCandidates skips images, badges, repo pages, and Telegram links', () => {
  const candidates = extractSubscriptionCandidates(readme, readmeBase);
  const joined = candidates.join('\n').toLowerCase();

  assert.ok(
    candidates.includes(
      'https://raw.githubusercontent.com/example-user/free-nodes/main/clash.yaml',
    ),
  );
  assert.ok(candidates.includes('https://mirror.example.net/files/mihomo.yaml'));
  assert.ok(
    candidates.includes('https://gist.githubusercontent.com/example-user/abc123/raw/v2ray.txt'),
  );
  assert.ok(candidates.some((url) => url.includes('sub.example.com/api/v1/client/subscribe')));
  assert.ok(candidates.includes('https://example.org/config/base64.txt'));

  assert.ok(!joined.includes('shields.io'));
  assert.ok(!joined.includes('badgen.net'));
  assert.ok(!joined.includes('preview.jpg'));
  assert.ok(!joined.includes('t.me'));
  assert.ok(!joined.includes('nodes.html'));
  assert.ok(!candidates.some((url) => url.startsWith('https://github.com/')));
  assert.ok(!candidates.includes('https://github.com/example-user/free-nodes'));
});

test('Clash YAML classifies with the two top-level proxies', () => {
  const result = classifySubscription(fixture('clash-sample.yaml'));
  assert.deepEqual(result, { kind: 'clash', proxyCount: 2, encoded: false });
});

test('raw URI list classifies with three unique proxies', () => {
  const result = classifySubscription(uriSample);
  assert.deepEqual(result, { kind: 'uri-list', proxyCount: 3, encoded: false });
});

test('base64 URI list is decoded once and reported as encoded', () => {
  const body = Buffer.from(uriSample, 'utf8').toString('base64');
  assert.ok(decodeBase64Text(body).includes('vless://'));
  const result = classifySubscription(body);
  assert.deepEqual(result, { kind: 'uri-list', proxyCount: 3, encoded: true });
});

test('HTML responses are rejected', () => {
  const body =
    '<!doctype html><html><body><a href="https://raw.githubusercontent.com/u/r/main/sub.txt">x</a></body></html>';
  assert.deepEqual(classifySubscription(body), { kind: 'html', proxyCount: 0, encoded: false });
});

test('SSRF guard rejects private, loopback, and non-http targets', () => {
  const blocked = [
    'http://127.0.0.1:7890/pool',
    'https://localhost/sub',
    'http://10.1.2.3/',
    'http://172.16.0.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://100.64.0.1/',
    'http://224.0.0.1/',
    'http://[::1]/',
    'http://[fc00::1]/',
    'http://[fe80::1]/',
    'file:///etc/passwd',
  ];
  for (const url of blocked) {
    assert.equal(isSafeRemoteUrl(url), false);
  }

  assert.equal(
    isSafeRemoteUrl('https://raw.githubusercontent.com/example-user/free-nodes/main/clash.yaml'),
    true,
  );
  assert.equal(isSafeRemoteUrl('https://sub.example.com/api/v1/client/subscribe'), true);
});

test('mihomo config emits a load-balance group using every provider', () => {
  const providers = [
    {
      name: 'alpha',
      url: 'https://raw.githubusercontent.com/example-user/free-nodes/main/clash.yaml',
      path: './providers/alpha.yaml',
    },
    {
      name: 'beta',
      url: 'https://gist.githubusercontent.com/example-user/abc123/raw/v2ray.txt',
      path: './providers/beta.txt',
    },
  ];
  const yaml = buildMihomoConfig({
    providers,
    mixedPort: 7891,
    authentication: 'demo:demo-pass',
    groupName: EXIT_GROUP_NAME,
    bindAddress: '172.21.0.1',
  });

  assert.ok(yaml.includes('bind-address: "172.21.0.1"'));
  assert.ok(yaml.includes('type: load-balance'));
  assert.ok(yaml.includes('strategy: round-robin'));
  assert.ok(yaml.includes('use: ["alpha", "beta"]'));
  assert.ok(yaml.includes('mixed-port: 7891'));
  assert.ok(yaml.includes('authentication:'));
  assert.ok(yaml.includes('expected-status: 204'));
  assert.ok(yaml.includes('- "MATCH,egress-pool"'));

  for (const provider of providers) {
    assert.ok(yaml.includes(`url: ${JSON.stringify(provider.url)}`));
    assert.ok(yaml.includes(`${JSON.stringify(provider.name)}:`));
  }
});

test('pool entry always points at the local pool with encoded auth', () => {
  const withAuth = buildPoolEntry({ mixedPort: 7890, authentication: 'alice:p@ss' });
  assert.equal(withAuth, 'http://alice:p%40ss@127.0.0.1:7890#pool\n');
  assert.ok(withAuth.includes('#pool'));

  assert.equal(buildPoolEntry({ mixedPort: 7890 }), 'http://127.0.0.1:7890#pool\n');
  assert.equal(
    buildPoolEntry({ mixedPort: 7890, authentication: 'free:secret', host: '172.21.0.1' }),
    'http://free:secret@172.21.0.1:7890#pool\n',
  );
});

test('obsolete ss ciphers are filtered from materialized providers', () => {
  const raw = [
    'ss://Y2hhY2hhMjAtcG9seTEzMDU6cGFzcw==@1.2.3.4:443#bad',
    'ss://Y2hhY2hhMjAtaWV0Zi1wb2x5MTMwNTpwYXNz@1.2.3.6:443#@telegram-channel',
    'ss://YWVzLTI1Ni1nY206cGFzcw==@1.2.3.5:443#good',
    'vless://00000000-0000-0000-0000-000000000000@example.com:443#kept',
  ].join('\n');
  const filtered = filterMihomoUriList(raw);
  assert.ok(filtered.includes('1.2.3.5'));
  assert.ok(filtered.includes('vless://'));
  assert.ok(!filtered.includes('1.2.3.4'));
  assert.ok(!filtered.includes('1.2.3.6'));
});

test('utility helpers normalize, redact, decode, and sanitize deterministically', () => {
  assert.equal(
    redactUrl('https://user:secret@example.com:8443/private/sub?token=abc#frag'),
    'https://example.com:8443/…',
  );
  assert.equal(normalizeHttpUrl('https://example.com/a).'), 'https://example.com/a');
  assert.equal(
    normalizeHttpUrl('/files/clash.yaml', 'https://mirror.example.net/sub/'),
    'https://mirror.example.net/files/clash.yaml',
  );
  assert.equal(normalizeHttpUrl('not a url'), null);
  assert.equal(decodeBase64Text('vless://fixture'), '');
  assert.equal(sanitizeName('My Provider!'), 'my-provider');
  assert.equal(sanitizeName('Already_ok-1'), 'already_ok-1');
});

test('on-demand scrape gate uses report freshness and provider count', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  const fresh = new Date(now - 60_000).toISOString();
  const stale = new Date(now - DEFAULT_SCRAPE_INTERVAL_MS - 1).toISOString();
  const report = { timestamp: fresh, providers: [{ name: 'p0' }, { name: 'p1' }] };

  assert.equal(shouldScrape(report, { now }), false);
  assert.equal(shouldScrape({ ...report, providers: [] }, { now }), true);
  assert.equal(shouldScrape({ ...report, timestamp: stale }, { now }), true);
  assert.equal(shouldScrape(null, { now }), true);
  assert.equal(shouldScrape({ timestamp: 'bad', providers: [{}] }, { now }), true);
  assert.equal(
    shouldScrape({ ...report, providers: [{ name: 'p0' }] }, { now, minProviders: 2 }),
    true,
  );
  assert.equal(
    shouldScrape({ ...report, timestamp: stale }, { now, minIntervalMs: 0 }),
    true,
  );
  assert.equal(
    shouldScrape(
      { ...report, timestamp: new Date(now).toISOString(), providers: [{ name: 'p0' }] },
      { now, minProviders: 0, minIntervalMs: 1 },
    ),
    false,
  );
  assert.throws(() => shouldScrape(report, { now, minIntervalMs: -1 }), /minIntervalMs/);
  assert.throws(() => shouldScrape(report, { now, minProviders: -1 }), /minProviders/);
});
