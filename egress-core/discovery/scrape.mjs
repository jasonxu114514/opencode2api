#!/usr/bin/env node
// Discover public free-proxy subscriptions on GitHub and emit a mihomo
// load-balance config plus a one-line pool.proxies file.
//
// Node ESM, builtins only. The only project import is ./lib.mjs.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
// Interface/source-IP bind or local proxy for curl-based fetches (see
// fetchText). Set by --iface / --proxy. With --proxy, curl hands the hostname
// to the proxy (e.g. Throne mixed port 127.0.0.1:2080) so discovery does not
// depend on this host's flaky DNS/routing.
let SCRAPE_IFACE = '';
let SCRAPE_PROXY = '';
import {
  BUILTIN_GITHUB_REPOS,
  BUILTIN_SUBSCRIPTION_URLS,
} from '../sources.mjs';
import {
  buildMihomoConfig,
  buildPoolEntry,
  classifySubscription,
  extractSubscriptionCandidates,
  filterMihomoUriList,
  isSafeRemoteUrl,
  normalizeHttpUrl,
  redactUrl,
  shouldScrape,
} from './lib.mjs';

const HELP = `Usage: node egress-core/discovery/scrape.mjs [options]

Discover public free-VPN/free-proxy subscription links on GitHub, validate
them, and write a mihomo load-balance config plus a pool.proxies file.

Options:
  --out <dir>          output directory (default: ./free-egress-out)
  --seeds <file>       extra seeds: one GitHub "owner/repo" or http(s) URL per line
  --no-search          skip the GitHub repository search API (built-in seeds still run)
  --if-needed          skip all network work when the prior report is fresh and has
                       at least --min-providers valid providers
  --min-interval-ms <n> minimum age before re-scraping (default: 21600000 = 6 h)
  --min-providers <n>  minimum valid providers before a fresh report is reused (default: 1)
  --max-repos <n>      maximum GitHub repos whose README is scanned (default: 20)
  --max-subs <n>       maximum subscription URLs fetched (default: 40)
  --emit-configs <f>   write all validated proxy URIs (materialized uri-lists) to file f for the supply-loop
  --search-pages <n>   GitHub search pages per query, 100 repos each (default: 2)
  --search-repos <n>   max repos taken from GitHub search, given priority over seeds (default: 200; 0 disables)
  --concurrency <n>    parallel fetches (default: 8)
  --timeout-ms <n>     per-request timeout in milliseconds (default: 15000)
  --mixed-port <n>     mihomo mixed-port (default: 7890)
  --bind-address <ip>  mihomo bind address (default: 127.0.0.1)
  --proxy-host <host>  host callers use to reach mihomo (default: 127.0.0.1)
  --allow-lan          allow the bind address to serve non-loopback clients
  --user <name>        proxy username for mihomo (default: free)
  --password <value>   proxy password (default: random 16-byte base64url)
  -h, --help           show this help and exit without touching the network

Outputs (directory mode 0700, files mode 0600):
  mihomo.yaml             proxy-providers + load-balance group
  pool.proxies            http://[user:pass@]127.0.0.1:<port>#pool
  report.json             counts, redacted provider hosts, non-secret errors
  providers/              mihomo provider cache directory

Environment:
  GITHUB_TOKEN         optional; raises GitHub search/API rate limits.

Exit status: 0 when at least one valid provider is written, 1 otherwise.
`;

const BUILTIN_REPOS = [...BUILTIN_GITHUB_REPOS];

const BUILTIN_DIRECT_URLS = [...BUILTIN_SUBSCRIPTION_URLS];

const SEARCH_QUERIES = [
  'free vpn config',
  'free proxy subscription',
  'free node subscription',
  'v2ray subscription',
  'v2ray configs',
  'free v2ray',
  'vless',
  'vmess',
  'vless configs',
  'vmess configs',
  'xray configs',
  'clash subscription',
  'clash config',
  'sing-box config',
  'shadowsocks subscription',
  'hysteria2 config',
  'v2ray aggregator',
  'free nodes daily',
  'topic:v2ray',
  'topic:vless',
  'topic:vmess',
  'topic:clash-subscription',
  '免费节点',
  'v2ray 节点',
  '免费 v2ray',
  'clash 订阅',
  '节点订阅',
  'бесплатные ноды',
  'v2ray подписка',
  'vless подписка',
  'کانفیگ v2ray',
  'v2ray رایگان',
  'فیلترشکن رایگان',
  'free vless',
  'vless nodes',
  'free clash subscription',
  'clash meta config',
  'sing-box subscription',
  'xray vless config',
  'hysteria2 nodes',
  'tuic config',
  'v2ray configs daily',
  'free proxy nodes',
  'freenode',
  'v2ray sub link',
];

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const UA = 'egress-discovery/1.0';

class UsageError extends Error { }

function parsePositiveInt(name, raw, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!/^\d+$/.test(String(raw))) throw new UsageError(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function parseArgs(argv) {
  const opts = {
    out: './free-egress-out',
    seeds: '',
    noSearch: false,
    ifNeeded: false,
    minIntervalMs: 6 * 60 * 60 * 1000,
    minProviders: 1,
    maxRepos: 20,
    maxSubs: 40,
    searchPages: 2,
    searchRepos: 200,
    searchRotation: -1,
    concurrency: 8,
    timeoutMs: 15000,
    mixedPort: 7890,
    bindAddress: '127.0.0.1',
    proxyHost: '127.0.0.1',
    allowLan: false,
    user: 'free',
    password: '',
    emitLinks: '',
    emitConfigs: '',
    iface: '',
    proxy: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    let arg = argv[i];
    let inline;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) {
      inline = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    const takeValue = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined) throw new UsageError(`missing value for ${arg}`);
      i += 1;
      return next;
    };
    const noValue = () => {
      if (inline !== undefined) throw new UsageError(`${arg} does not take a value`);
    };

    switch (arg) {
      case '--out':
        opts.out = takeValue();
        break;
      case '--seeds':
        opts.seeds = takeValue();
        break;
      case '--emit-links':
        opts.emitLinks = takeValue();
        break;
      case '--emit-configs':
        opts.emitConfigs = takeValue();
        break;
      case '--iface':
        opts.iface = takeValue();
        break;
      case '--proxy':
        opts.proxy = takeValue();
        break;
      case '--no-search':
        noValue();
        opts.noSearch = true;
        break;
      case '--if-needed':
        noValue();
        opts.ifNeeded = true;
        break;
      case '--min-interval-ms':
        opts.minIntervalMs = parsePositiveInt('--min-interval-ms', takeValue(), { min: 0, max: 30 * 24 * 60 * 60 * 1000 });
        break;
      case '--min-providers':
        opts.minProviders = parsePositiveInt('--min-providers', takeValue(), { min: 0, max: 10000 });
        break;
      case '--max-repos':
        opts.maxRepos = parsePositiveInt('--max-repos', takeValue(), { min: 0 });
        break;
      case '--max-subs':
        opts.maxSubs = parsePositiveInt('--max-subs', takeValue(), { min: 0 });
        break;
      case '--search-pages':
        opts.searchPages = parsePositiveInt('--search-pages', takeValue(), { min: 1, max: 10 });
        break;
      case '--search-repos':
        opts.searchRepos = parsePositiveInt('--search-repos', takeValue(), { min: 0, max: 5000 });
        break;
      case '--search-rotation':
        opts.searchRotation = parsePositiveInt('--search-rotation', takeValue(), { min: 0, max: 100000 });
        break;
      case '--concurrency':
        opts.concurrency = parsePositiveInt('--concurrency', takeValue(), { min: 1, max: 64 });
        break;
      case '--timeout-ms':
        opts.timeoutMs = parsePositiveInt('--timeout-ms', takeValue(), { min: 100, max: 600000 });
        break;
      case '--mixed-port':
        opts.mixedPort = parsePositiveInt('--mixed-port', takeValue(), { min: 1, max: 65535 });
        break;
      case '--bind-address':
        opts.bindAddress = takeValue();
        break;
      case '--proxy-host':
        opts.proxyHost = takeValue();
        break;
      case '--allow-lan':
        noValue();
        opts.allowLan = true;
        break;
      case '--user':
        opts.user = takeValue();
        break;
      case '--password':
        opts.password = takeValue();
        break;
      default:
        throw new UsageError(arg.startsWith('-') ? `unknown option ${arg}` : `unexpected argument ${arg}`);
    }
  }

  if (!opts.out.trim()) throw new UsageError('--out must not be empty');
  if (!opts.bindAddress.trim()) throw new UsageError('--bind-address must not be empty');
  if (!opts.proxyHost.trim()) throw new UsageError('--proxy-host must not be empty');
  if (!opts.user) throw new UsageError('--user must not be empty');
  if (opts.password === '') opts.password = randomBytes(16).toString('base64url');
  return opts;
}

function scrubMessage(err) {
  const raw = err && typeof err === 'object' && 'message' in err ? err.message : String(err);
  let text = String(raw ?? '');
  const token = (process.env.GITHUB_TOKEN || '').trim();
  if (token) text = text.split(token).join('[redacted-token]');
  return text
    .replace(/https?:\/\/[^\s"'<>]+/g, (match) => redactUrl(match))
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

async function readCapped(response, limit = MAX_BODY_BYTES) {
  if (!response.body) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > limit) throw new Error(`response exceeds ${limit} bytes`);
    return new TextDecoder('utf-8').decode(buffer);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (; ;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        try {
          await reader.cancel();
        } catch {
          // The connection is already failing; nothing useful to do.
        }
        throw new Error(`response exceeds ${limit} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore: the reader may already be closed after cancellation.
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(merged);
}

// Fetch text with manual redirect handling so every hop is SSRF-checked.
async function fetchText(rawUrl, { timeoutMs, headers = {} } = {}) {
  let current = normalizeHttpUrl(rawUrl);
  if (!current) throw new Error('invalid URL');
  if (!isSafeRemoteUrl(current)) throw new Error('blocked unsafe URL');
  let requestHeaders = { 'user-agent': UA, accept: '*/*', ...headers };

  // Optional interface bind (Throne tunnel IP) or local proxy (e.g. Throne
  // mixed port 2080; curl -x lets the proxy resolve hostnames itself).
  if (SCRAPE_IFACE || SCRAPE_PROXY) {
    const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
    const netArg = SCRAPE_PROXY ? ['-x', SCRAPE_PROXY] : ['--interface', SCRAPE_IFACE];
    const argv = ['-s', '-m', String(secs), '-L', ...netArg];
    for (const [k, v] of Object.entries(requestHeaders)) argv.push('-H', `${k}: ${v}`);
    argv.push('-w', '\n__HTTP__%{http_code}\n__URL__%{url_effective}', current);
    try {
      const { stdout } = await execFileP('curl', argv, {
        timeout: timeoutMs + 2000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'utf8',
      });
      const m = stdout.match(/\n__HTTP__(\d+)\n__URL__(.*)$/);
      const text = m ? stdout.slice(0, m.index) : stdout;
      const status = m ? Number(m[1]) : 0;
      const finalUrl = normalizeHttpUrl(m ? m[2].trim() : current);
      if (!finalUrl) throw new Error('invalid final URL');
      if (!isSafeRemoteUrl(finalUrl)) throw new Error('blocked unsafe final URL');
      if (status < 200 || status >= 300) throw new Error(`HTTP ${status}`);
      return { text, url: finalUrl, contentType: '' };
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error(`timeout after ${timeoutMs}ms`);
      throw error;
    }
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!isSafeRemoteUrl(current)) throw new Error('blocked unsafe URL');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(current, {
        redirect: 'manual',
        signal: controller.signal,
        headers: requestHeaders,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (location) {
          const next = normalizeHttpUrl(location, current);
          if (response.body) {
            try {
              await response.body.cancel();
            } catch {
              // Ignore cancellation errors on redirect bodies.
            }
          }
          if (!next) throw new Error('invalid redirect location');
          if (!isSafeRemoteUrl(next)) throw new Error('blocked unsafe redirect');
          if (new URL(next).origin !== new URL(current).origin) {
            requestHeaders = Object.fromEntries(
              Object.entries(requestHeaders).filter(([key]) => key.toLowerCase() !== 'authorization'),
            );
          }
          current = next;
          continue;
        }
      }

      if (response.status < 200 || response.status >= 300) {
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // Ignore cancellation errors on rejected responses.
          }
        }
        throw new Error(`HTTP ${response.status}`);
      }

      const finalUrl = normalizeHttpUrl(response.url || current);
      if (!finalUrl) throw new Error('invalid final URL');
      if (!isSafeRemoteUrl(finalUrl)) throw new Error('blocked unsafe final URL');

      const contentType = (response.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        if (response.body) {
          try {
            await response.body.cancel();
          } catch {
            // Ignore cancellation errors on rejected responses.
          }
        }
        throw new Error('HTML response');
      }

      const text = await readCapped(response);
      return { text, url: finalUrl, contentType };
    } catch (error) {
      if (error && error.name === 'AbortError') {
        throw new Error(`timeout after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('too many redirects');
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (; ;) {
      const current = index;
      index += 1;
      if (current >= items.length) return;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function repoKey(name) {
  return name.toLowerCase();
}

function addRepo(list, seen, repo) {
  if (!REPO_RE.test(repo)) return false;
  if (repo.split('/').some((part) => part === '.' || part === '..')) return false;
  const key = repoKey(repo);
  if (seen.has(key)) return false;
  seen.add(key);
  list.push(repo);
  return true;
}

function addUrl(list, seen, raw, base = '') {
  const url = normalizeHttpUrl(raw, base);
  if (!url || seen.has(url) || !isSafeRemoteUrl(url)) return false;
  seen.add(url);
  list.push(url);
  return true;
}

async function loadSeedFile(path) {
  const repos = [];
  const urls = [];
  const repoSeen = new Set();
  const urlSeen = new Set();
  let text = '';
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return { repos, urls, error: `cannot read seeds file: ${scrubMessage(error)}` };
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^[-*+]\s+/, '')
      .replace(/\s+#.*$/, '')
      .trim();
    if (!line || line.startsWith('#')) continue;
    const url = normalizeHttpUrl(line);
    if (url) {
      addUrl(urls, urlSeen, url);
    } else {
      addRepo(repos, repoSeen, line);
    }
  }
  return { repos, urls, error: '' };
}

async function searchRepos({ timeoutMs, limit, warn, pages = 2, searchRotationIdx }) {
  // Rotate the query order per 30-min window (or use an explicit per-run
  // rotation index from supply-loop's discoveryRuns counter): unauthenticated
  // GitHub search allows ~10 requests/min, so each discovery run only gets
  // through the first few queries before a 403. Rotation spreads coverage
  // across runs instead of only exercising the first queries forever.
  const allQueries = SEARCH_QUERIES.slice();
  const rot = Number.isFinite(searchRotationIdx) && searchRotationIdx >= 0
    ? searchRotationIdx % allQueries.length
    : Math.floor(Date.now() / (30 * 60 * 1000)) % allQueries.length;
  const queries = allQueries.slice(rot).concat(allQueries.slice(0, rot));
  const found = [];
  const seen = new Set();
  const token = (process.env.GITHUB_TOKEN || '').trim();
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;

  for (const query of queries) {
    if (found.length >= limit) break;
    for (let page = 1; page <= pages; page += 1) {
      if (found.length >= limit) break;
      const endpoint = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=100&page=${page}`;
      try {
        const { text } = await fetchText(endpoint, { timeoutMs, headers });
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          warn('search', endpoint, 'invalid GitHub search JSON');
          break;
        }
        const items = Array.isArray(payload?.items) ? payload.items : [];
        if (items.length === 0) break;
        for (const item of items) {
          const fullName = item && typeof item.full_name === 'string' ? item.full_name : '';
          if (addRepo(found, seen, fullName) && found.length >= limit) break;
        }
        if (items.length < 100) break;
      } catch (error) {
        const message = scrubMessage(error);
        if (/HTTP (401|403|429)/.test(message)) {
          // Rate limited: keep whatever we already found instead of dropping it.
          warn('search', endpoint, `${message}; stopping search`);
          return found;
        }
        warn('search', endpoint, message);
        break;
      }
    }
  }
  return found;
}

async function fetchReadme(repo, timeoutMs) {
  const errors = [];
  for (const branch of ['main', 'master']) {
    const url = `https://raw.githubusercontent.com/${repo}/${branch}/README.md`;
    try {
      const { text, url: finalUrl } = await fetchText(url, { timeoutMs });
      return { repo, url: finalUrl, text, errors };
    } catch (error) {
      const message = scrubMessage(error);
      if (!/HTTP 404/.test(message)) errors.push(message);
    }
  }
  return { repo, url: '', text: '', errors };
}

async function fetchSubscription(url, timeoutMs) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { text, url: finalUrl, contentType } = await fetchText(url, { timeoutMs });
      const result = classifySubscription(text, contentType);
      return { url: finalUrl, result, text };
    } catch (error) {
      lastError = error;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
  throw lastError;
}

function providerHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

async function writePrivateFile(path, content) {
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
}

// Atomic variant for files shared with a concurrent reader (links.txt,
// configs.txt, report.json): write a same-directory temp file then rename, so
// supply-loop's readLines() can never observe a truncated/partial file.
async function writePrivateFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await writeFile(tmp, content, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, filePath);
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP);
    return;
  }

  const opts = parseArgs(argv);
  SCRAPE_IFACE = opts.iface || '';
  SCRAPE_PROXY = opts.proxy || '';
  const outDir = resolve(opts.out);
  const authentication = `${opts.user}:${opts.password}`;
  const errors = [];

  if (opts.ifNeeded) {
    let report = null;
    try {
      report = JSON.parse(await readFile(join(outDir, 'report.json'), 'utf8'));
    } catch (error) {
      if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    if (!shouldScrape(report, { now: Date.now(), minIntervalMs: opts.minIntervalMs, minProviders: opts.minProviders })) {
      process.stdout.write(
        `${JSON.stringify({
          out: outDir,
          skipped: true,
          reason: 'prior report is fresh and has enough providers',
          providers: Array.isArray(report.providers) ? report.providers.length : 0,
          timestamp: report.timestamp,
          minIntervalMs: opts.minIntervalMs,
          minProviders: opts.minProviders,
        })}\n`,
      );
      process.exitCode = 0;
      return;
    }
  }

  const warn = (stage, url, message) => {
    const entry = {
      stage,
      url: url ? redactUrl(url) : '',
      message: scrubMessage(message),
    };
    if (errors.length < 100) errors.push(entry);
    process.stderr.write(`free-egress: ${stage}: ${entry.url || '(no url)'}: ${entry.message}\n`);
  };

  const repoList = [];
  const repoSeen = new Set();
  const directUrls = [];
  const directSeen = new Set();

  // Search-found repos get FIRST priority (own budget --search-repos) so the
  // rotated multilingual queries can surface new repos even when the seed list
  // already fills --max-repos. Seeds/builtins fill the remaining budget.
  let searchFoundCount = 0;
  if (!opts.noSearch && opts.searchRepos > 0) {
    const found = await searchRepos({
      timeoutMs: opts.timeoutMs,
      limit: opts.searchRepos,
      pages: opts.searchPages,
      searchRotationIdx: opts.searchRotation >= 0 ? opts.searchRotation : undefined,
      warn,
    });
    searchFoundCount = found.length;
    for (const repo of found) addRepo(repoList, repoSeen, repo);
  }
  if (opts.seeds) {
    const seeded = await loadSeedFile(opts.seeds);
    if (seeded.error) warn('seeds', '', seeded.error);
    for (const repo of seeded.repos) addRepo(repoList, repoSeen, repo);
    for (const url of seeded.urls) addUrl(directUrls, directSeen, url);
  }
  for (const repo of BUILTIN_REPOS) addRepo(repoList, repoSeen, repo);
  for (const url of BUILTIN_DIRECT_URLS) addUrl(directUrls, directSeen, url);

  const repos = repoList.slice(0, opts.maxRepos);
  const readmes = await mapLimit(repos, opts.concurrency, async (repo) => {
    const readme = await fetchReadme(repo, opts.timeoutMs);
    for (const message of readme.errors) warn('readme', `https://raw.githubusercontent.com/${repo}/`, message);
    if (!readme.text) return { candidates: [], found: false };
    let candidates = [];
    try {
      candidates = extractSubscriptionCandidates(readme.text, readme.url);
    } catch (error) {
      warn('candidates', readme.url, scrubMessage(error));
    }
    return { candidates, found: true };
  });
  const readmeCount = readmes.filter((item) => item.found).length;

  const candidateUrls = [...directUrls];
  const candidateSeen = new Set(candidateUrls);
  for (const readme of readmes) {
    for (const candidate of readme.candidates) addUrl(candidateUrls, candidateSeen, candidate);
  }

  const attempts = candidateUrls.slice(0, opts.maxSubs);
  const fetched = await mapLimit(attempts, opts.concurrency, async (url) => {
    try {
      const { url: finalUrl, result, text } = await fetchSubscription(url, opts.timeoutMs);
      return { url: finalUrl, result, text };
    } catch (error) {
      const message = scrubMessage(error);
      if (errors.length < 100) {
        errors.push({ stage: 'subscription', url: redactUrl(url), message });
      }
      return { url, result: { kind: 'unknown', proxyCount: 0, encoded: false, error: message } };
    }
  });

  const valid = [];
  const validSeen = new Set();
  for (const item of fetched) {
    const kind = item.result?.kind;
    const proxyCount = Number(item.result?.proxyCount) || 0;
    if (!item.url || !item.text || validSeen.has(item.url)) continue;
    if (kind === 'uri-list' && proxyCount > 0) {
      const materialized = filterMihomoUriList(item.text);
      const filteredCount = classifySubscription(materialized).proxyCount;
      if (filteredCount === 0) continue;
      validSeen.add(item.url);
      valid.push({
        url: item.url,
        kind,
        proxyCount: filteredCount,
        type: 'file',
        text: materialized,
      });
    } else if (kind === 'clash' && proxyCount > 0) {
      validSeen.add(item.url);
      valid.push({ url: item.url, kind, proxyCount, type: 'http', text: '' });
    }
    if (valid.length >= opts.maxSubs) break;
  }

  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chmod(outDir, 0o700);
  const providersDir = join(outDir, 'providers');
  await mkdir(providersDir, { recursive: true, mode: 0o700 });
  await chmod(providersDir, 0o700);

  const providers = valid.map((provider, index) => ({
    name: `p${index}`,
    type: provider.type,
    url: provider.type === 'http' ? provider.url : '',
    path: `providers/p${index}.yaml`,
  }));

  for (const [index, provider] of valid.entries()) {
    if (provider.type === 'file') {
      await writePrivateFile(join(providersDir, `p${index}.yaml`), provider.text);
    }
  }

  const rejected = attempts.length - valid.length;
  const report = {
    timestamp: new Date().toISOString(),
    counts: {
      repos: repos.length,
      searchRepos: searchFoundCount,
      readmes: readmeCount,
      candidates: candidateUrls.length,
      attempted: attempts.length,
      valid: valid.length,
      rejected,
      skipped: candidateUrls.length - attempts.length,
    },
    providers: valid.map((provider, index) => ({
      name: `p${index}`,
      type: provider.type,
      host: providerHost(provider.url),
      kind: provider.kind,
      proxyCount: provider.proxyCount,
    })),
    totalProxyCount: valid.reduce((sum, provider) => sum + provider.proxyCount, 0),
    rejectedCount: rejected,
    errors,
  };

  // Additive: append newly-validated subscription links to a growing link list
  // (one per line, deduped) so the supply-loop can consume them. A separate
  // emitter cannot work because report.json stores only redacted hosts, so the
  // links must be captured here, in-process.
  if (opts.emitLinks && valid.length > 0) {
    const emitPath = resolve(opts.emitLinks);
    let existing = '';
    try {
      existing = await readFile(emitPath, 'utf8');
    } catch {
      existing = '';
    }
    const seenLinks = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
    const added = [];
    for (const provider of valid) {
      const link = provider.url;
      if (!link || seenLinks.has(link)) continue;
      seenLinks.add(link);
      added.push(link);
    }
    if (added.length > 0) {
      const sep = existing && !existing.endsWith('\n') ? '\n' : '';
      await writePrivateFileAtomic(emitPath, `${existing}${sep}${added.join('\n')}\n`);
    }
  }

  // Materialize every validated proxy URI list into one config snapshot so the
  // supply-loop can append them straight into supply.txt (digest-deduped).
  // Without this the validated configs are discarded and fresh supply is
  // limited to whatever re-fetching provider links yields later.
  if (opts.emitConfigs && valid.length > 0) {
    const cfgPath = resolve(opts.emitConfigs);
    const seenCfg = new Set();
    const out = [];
    for (const provider of valid) {
      if (provider.type !== 'file' || !provider.text) continue;
      for (const line of provider.text.split(/\r?\n/)) {
        const l = line.trim();
        if (!l || seenCfg.has(l)) continue;
        seenCfg.add(l);
        out.push(l);
      }
    }
    if (out.length > 0) {
      await writePrivateFileAtomic(cfgPath, `${out.join('\n')}\n`);
    }
  }

  const reportPath = join(outDir, 'report.json');
  await writePrivateFileAtomic(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  if (valid.length === 0) {
    process.stderr.write(
      `free-egress: no valid providers after ${attempts.length} attempts; see ${reportPath}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const mihomoYaml = buildMihomoConfig({
    providers,
    mixedPort: opts.mixedPort,
    authentication,
    bindAddress: opts.bindAddress,
    allowLan: opts.allowLan,
  });
  const poolEntryBody = buildPoolEntry({
    mixedPort: opts.mixedPort,
    authentication,
    host: opts.proxyHost,
  });

  await writePrivateFile(join(outDir, 'mihomo.yaml'), mihomoYaml.endsWith('\n') ? mihomoYaml : `${mihomoYaml}\n`);
  await writePrivateFile(
    join(outDir, 'pool.proxies'),
    poolEntryBody.endsWith('\n') ? poolEntryBody : `${poolEntryBody}\n`,
  );

  process.stdout.write(
    `free-egress: ${valid.length} providers, ${report.totalProxyCount} proxies ` +
    `(${rejected} rejected) -> ${outDir}\n`,
  );
  process.exitCode = 0;
}

// Explicit exit: undici keep-alive sockets can keep the event loop alive after
// main() has finished (observed: scrape sat idle after writing its report and
// blocked the supply loop's discovery step). Node v26.15.1: process.exit()
// itself hangs while a TLS fetch is pending (verified), so terminate with
// SIGKILL; supply-loop treats SIGKILL after a summary line as success.
main()
  .then(() => {
    process.kill(process.pid, "SIGKILL");
  })
  .catch((error) => {
    if (error instanceof UsageError) {
      process.stderr.write(`free-egress: ${error.message}\n\n${HELP}`);
    } else {
      process.stderr.write(`free-egress: fatal: ${scrubMessage(error)}\n`);
    }
    process.kill(process.pid, "SIGKILL");
  });
