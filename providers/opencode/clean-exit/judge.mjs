#!/usr/bin/env node
// Judge one mihomo exit with the native-free broker.
//
// The oracle is a real native inference request sent through the candidate
// proxy: HTTP 200 with non-empty assistant text is clean, 429/quota is burned,
// and a transport failure is unknown. Proxy reachability and the verified exit
// IP are necessary preconditions but never enough on their own.
//
// Node ESM, builtins only. The only project import is ./lib.mjs.

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import tls from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

import {
  DEFAULT_MODEL,
  GROUP_NAME,
  UsageError,
  buildPoolEntry,
  classifyNativeResult,
  createPool,
  mergePoolEntry,
  normalizePool,
  parseArgs,
  parseExitIp,
  ttlForStatus,
} from './lib.mjs';

const PROMPT = 'Reply exactly: OK';
const IP_URL = 'https://api.ipify.org';
const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const MAX_IP_RESPONSE_BYTES = 8 * 1024;
const MAX_HEALTH_BYTES = 64 * 1024;
const CONTROLLER_TIMEOUT_MS = 10_000;
const NATIVE_PROBE_TIMEOUT_MS = 5_000;
const SETTLE_MS = 300;

const HELP = `Usage: node providers/opencode/clean-exit/judge.mjs --node <name> --native <url> [options]

Judge one mihomo exit through the native-free broker. The tool selects the node
in the egress-pool group, verifies the exit IP through the local mihomo proxy,
then asks the broker for one real inference through that same proxy using
X-Native-Proxy, and records the verdict in a reusable JSON pool.

Required:
  --node <name>            exact node name from the egress-pool group
  --secret <secret>        mihomo controller secret (or MIHOMO_SECRET)
  --native <url>           native-free broker base URL (or NATIVE_FREE_URL)

Options:
  --model <model>          native model id (default: ${DEFAULT_MODEL})
  --controller <url>       mihomo controller
                           (default: http://127.0.0.1:17893)
  --proxy <url>            mihomo mixed HTTP proxy
                           (default: http://127.0.0.1:17892)
  --proxy-auth <user:pass> proxy credentials (or CLEAN_EXIT_PROXY_AUTH)
  --api-key <key>          native broker bearer key (or NATIVE_FREE_API_KEY)
  --out <path>             pool file (default: ./clean-exit.json)
  --timeout-ms <n>         native request timeout in ms
                           (default: 180000, range 1000..900000)
  --clean-ttl-ms <n>       clean entry TTL (default: 21600000 = 6 h)
  --burned-ttl-ms <n>      burned entry TTL (default: 172800000 = 48 h)
  --unknown-ttl-ms <n>     unknown entry TTL (default: 900000 = 15 min)
  -h, --help               show this help and exit without any network I/O

Environment:
  MIHOMO_SECRET            alternative to --secret
  CLEAN_EXIT_PROXY_AUTH    alternative to --proxy-auth
  NATIVE_FREE_URL          alternative to --native
  NATIVE_FREE_API_KEY      alternative to --api-key

Verdicts:
  clean    native broker returned HTTP 200 with non-empty assistant text
  burned   native broker returned HTTP 429 or a quota/usage-limit marker
  unknown  anything else (timeout, transport failure, other status, ...)

The broker must be started with a working credential and X-Native-Proxy support.
The pool is written atomically with mode 0600 and never contains the controller
secret or proxy credentials. Expired entries are pruned on every merge; burned
entries get a longer TTL than clean entries. Exit status is 0 when a verdict was
recorded, 2 for usage/validation errors, and 1 for operational failures.
`;

function redact(value, options) {
  let text = String(value?.message || value || 'error');
  const secrets = [
    options?.secret,
    options?.proxyAuth,
    options?.apiKey,
    options?.proxy ? proxyUrlForEnv(options.proxy, options.proxyAuth) : '',
  ];
  for (const secret of secrets) {
    // A one- or two-character secret would otherwise rewrite every matching
    // letter in the message. Real controller/proxy keys are far longer.
    if (typeof secret === 'string' && secret.length >= 4) {
      text = text.split(secret).join('[redacted]');
    }
  }
  return text;
}

function hostForSocket(url) {
  const host = url.hostname;
  if (host.startsWith('[') && host.endsWith(']')) return host.slice(1, -1);
  return host;
}

function proxyAuthorization(auth) {
  if (!auth) return '';
  const credentials = auth.includes(':') ? auth : `${auth}:`;
  return `Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`;
}

function proxyUrlForEnv(base, auth) {
  const url = new URL(base);
  if (auth) {
    const colon = auth.indexOf(':');
    url.username = colon === -1 ? auth : auth.slice(0, colon);
    url.password = colon === -1 ? '' : auth.slice(colon + 1);
  }
  return url.href.replace(/\/$/, '');
}

function nativeProxy(options) {
  return proxyUrlForEnv(options.proxy, options.proxyAuth);
}

export async function probeNative(options) {
  const endpoint = controllerEndpoint(options.native, '/healthz');
  let response;
  try {
    response = await fetch(endpoint, {
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(NATIVE_PROBE_TIMEOUT_MS, options.timeoutMs)),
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
  if (text.length > MAX_HEALTH_BYTES) {
    throw new Error(`native broker ${options.native} /healthz response was too large`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    Array.isArray(payload) ||
    (payload.status !== 'ok' && payload.status !== 'degraded')
  ) {
    throw new Error(
      `native broker ${options.native} did not return a native-free health payload`,
    );
  }
  return payload;
}

function controllerEndpoint(base, path) {
  const root = base.endsWith('/') ? base : `${base}/`;
  return new URL(path.replace(/^\//, ''), root).toString();
}

async function controllerRequest(options, path, init = {}) {
  const headers = { authorization: `Bearer ${options.secret}` };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(controllerEndpoint(options.controller, path), {
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    redirect: 'error',
    signal: AbortSignal.timeout(CONTROLLER_TIMEOUT_MS),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`mihomo controller ${init.method || 'GET'} ${path} returned HTTP ${response.status}`);
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`mihomo controller ${init.method || 'GET'} ${path} returned invalid JSON`);
  }
}

async function selectNode(options) {
  const group = await controllerRequest(options, `/proxies/${GROUP_NAME}`);
  if (!group || !Array.isArray(group.all) || group.all.length === 0) {
    throw new Error(`mihomo group ${GROUP_NAME} is missing or has no nodes`);
  }
  if (!group.all.includes(options.node)) {
    throw new Error(`node is not in mihomo group ${GROUP_NAME}`);
  }

  await controllerRequest(options, `/proxies/${GROUP_NAME}`, {
    method: 'PUT',
    body: JSON.stringify({ name: options.node }),
  });

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await controllerRequest(options, `/proxies/${GROUP_NAME}`);
    if (current?.now === options.node) {
      await delay(SETTLE_MS);
      return;
    }
    await delay(100);
  }
  throw new Error(`mihomo did not select the requested node in ${GROUP_NAME}`);
}

function openProxyTunnel(proxy, targetHost, targetPort, authHeader, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    const request = http.request({
      host: hostForSocket(proxy),
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: {
        host: `${targetHost}:${targetPort}`,
        ...(authHeader ? { 'proxy-authorization': authHeader } : {}),
      },
      agent: false,
      timeout: timeoutMs,
    });

    request.once('connect', (response, socket) => {
      request.setTimeout(0);
      if (response.statusCode !== 200) {
        socket.destroy();
        finish(rejectPromise, new Error(`proxy CONNECT returned HTTP ${response.statusCode}`));
        return;
      }
      finish(resolvePromise, socket);
    });
    request.once('timeout', () => request.destroy(new Error('proxy CONNECT timed out')));
    request.once('error', (error) => finish(rejectPromise, error));
    request.end();
  });
}

async function tlsHandshake(socket, host, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let tlsSocket;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        tlsSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      rejectPromise(new Error('TLS handshake timed out'));
    }, timeoutMs);

    const done = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        try {
          tlsSocket?.destroy();
        } catch {
          // ignore
        }
        rejectPromise(error);
      } else {
        resolvePromise(tlsSocket);
      }
    };

    try {
      tlsSocket = tls.connect({
        socket,
        servername: host,
        ALPNProtocols: ['http/1.1'],
      });
    } catch (error) {
      done(error);
      return;
    }
    tlsSocket.once('secureConnect', () => done());
    tlsSocket.once('error', done);
  });
}

function readSocket(socket, timeoutMs, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };

    const timer = setTimeout(() => finish(new Error('exit IP response timed out')), timeoutMs);
    socket.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        finish(new Error('exit IP response was too large'));
        return;
      }
      chunks.push(chunk);
    });
    socket.once('end', () => finish(null, Buffer.concat(chunks, total)));
    socket.once('close', () => finish(null, Buffer.concat(chunks, total)));
    socket.once('error', (error) => finish(error));
  });
}

function decodeChunked(body) {
  const parts = [];
  let offset = 0;
  while (offset < body.length) {
    const lineEnd = body.indexOf('\r\n', offset);
    if (lineEnd === -1) throw new Error('invalid chunked response');
    const token = body.subarray(offset, lineEnd).toString('latin1').split(';', 1)[0].trim();
    const size = Number.parseInt(token, 16);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid chunk size');
    offset = lineEnd + 2;
    if (size === 0) break;
    if (offset + size > body.length) throw new Error('truncated chunked response');
    parts.push(body.subarray(offset, offset + size));
    offset += size + 2;
  }
  return Buffer.concat(parts);
}

function parseHttpResponse(buffer) {
  const headerEnd = buffer.indexOf('\r\n\r\n');
  if (headerEnd === -1) throw new Error('exit IP response had no HTTP headers');
  const lines = buffer.subarray(0, headerEnd).toString('latin1').split('\r\n');
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(lines[0] || '');
  if (!match) throw new Error('exit IP response had an invalid status line');

  const headers = Object.create(null);
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = headers[name] === undefined ? value : `${headers[name]}, ${value}`;
  }

  let body = buffer.subarray(headerEnd + 4);
  if (/\bchunked\b/i.test(headers['transfer-encoding'] || '')) body = decodeChunked(body);
  if (/\bgzip\b/i.test(headers['content-encoding'] || '')) {
    body = gunzipSync(body, { maxOutputLength: MAX_IP_RESPONSE_BYTES });
  }
  return { status: Number(match[1]), body: body.toString('utf8') };
}

async function httpsGetViaProxy(proxyUrl, targetUrl, authHeader, timeoutMs, maxBytes) {
  const proxy = new URL(proxyUrl);
  const target = new URL(targetUrl);
  if (target.protocol !== 'https:') throw new Error('exit IP check requires HTTPS');

  const tunnel = await openProxyTunnel(
    proxy,
    target.hostname,
    Number(target.port) || 443,
    authHeader,
    timeoutMs,
  );
  const secure = await tlsHandshake(tunnel, target.hostname, timeoutMs);
  const path = `${target.pathname || '/'}${target.search}`;
  secure.write(
    [
      `GET ${path} HTTP/1.1`,
      `Host: ${target.host}`,
      'User-Agent: clean-exit/1',
      'Accept: text/plain',
      'Accept-Encoding: identity',
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  );

  const raw = await readSocket(secure, timeoutMs, maxBytes);
  return parseHttpResponse(raw);
}

async function resolveExitIp(options) {
  const timeoutMs = Math.max(1_000, Math.min(15_000, options.timeoutMs));
  const response = await httpsGetViaProxy(
    options.proxy,
    IP_URL,
    proxyAuthorization(options.proxyAuth),
    timeoutMs,
    MAX_IP_RESPONSE_BYTES,
  );
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`exit IP check returned HTTP ${response.status}`);
  }
  const ip = parseExitIp(response.body);
  if (!ip) throw new Error('exit IP check did not return a valid IP address');
  return ip;
}

function readResponseLimited(response, timeoutMs) {
  return new Promise((resolvePromise) => {
    let total = 0;
    let settled = false;
    let reader = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        reader?.releaseLock();
      } catch {
        // the reader is mid-read or already released
      }
      resolvePromise(value);
    };
    const timer = setTimeout(() => {
      try {
        reader?.cancel().catch(() => {});
      } catch {
        // ignore
      }
      finish({ timedOut: true, overflow: false, text: '' });
    }, Math.max(1, timeoutMs));

    const body = response.body;
    if (!body) {
      finish({ timedOut: false, overflow: false, text: '' });
      return;
    }
    reader = body.getReader();
    const decoder = new TextDecoder();
    let text = '';

    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.length;
          if (total > MAX_CAPTURE_BYTES) {
            await reader.cancel().catch(() => { });
            finish({ timedOut: false, overflow: true, text: '' });
            return;
          }
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        finish({ timedOut: false, overflow: false, text });
      } catch (error) {
        if (settled) return;
        const timedOut = error?.name === 'AbortError' || error?.name === 'TimeoutError';
        finish({ timedOut, overflow: false, text, error });
      }
    };
    pump();
  });
}

export async function runNative(options) {
  const endpoint = controllerEndpoint(options.native, '/v1/chat/completions');
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-native-proxy': nativeProxy(options),
  };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  const payload = JSON.stringify({
    model: options.model,
    messages: [{ role: 'user', content: PROMPT }],
    stream: false,
  });

  const controller = new AbortController();
  const deadline = Date.now() + options.timeoutMs;
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const timedOut =
      controller.signal.aborted ||
      error?.name === 'AbortError' ||
      error?.name === 'TimeoutError';
    return {
      status: null,
      contentType: '',
      body: '',
      timedOut,
      overflow: false,
      networkError: timedOut ? null : error,
    };
  }

  const contentType = response.headers.get('content-type') || '';
  const read = await readResponseLimited(response, deadline - Date.now());
  clearTimeout(timer);
  return {
    status: response.status,
    contentType,
    body: read.text,
    timedOut: read.timedOut,
    overflow: read.overflow,
    networkError: null,
  };
}

async function readPool(path, now) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return createPool(now);
    throw error;
  }

  try {
    return normalizePool(JSON.parse(text), now);
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.error(`warning: ${path} is not valid JSON; starting a fresh pool`);
      return createPool(now);
    }
    throw error;
  }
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

async function judge(options) {
  await probeNative(options);

  await selectNode(options);
  const ip = await resolveExitIp(options);

  const run = await runNative(options);
  const verdict = classifyNativeResult(run);
  const now = Date.now();
  const ttlMs = ttlForStatus(verdict.status, options);
  const entry = buildPoolEntry({
    ip,
    node: options.node,
    status: verdict.status,
    verifiedAt: now,
    ttlMs,
    model: options.model,
  });

  const outPath = resolve(options.out);
  const existing = await readPool(outPath, now);
  const merged = mergePoolEntry(existing, entry, now);
  await writePoolAtomic(outPath, merged);

  process.stdout.write(
    `${JSON.stringify({
      status: verdict.status,
      ip,
      node: options.node,
      model: options.model,
      out: outPath,
      reason: verdict.reason,
    })}\n`,
  );
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let options;
  try {
    options = parseArgs(argv, env);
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
    await judge(options);
    return 0;
  } catch (error) {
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
