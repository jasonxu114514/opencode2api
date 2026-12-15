#!/usr/bin/env node
// Judge one mihomo exit with the official OpenCode client.
//
// The only oracle accepted here is /usr/bin/opencode: a clean result requires
// exit code 0 and a non-empty `text` event in its JSON output. Proxy
// reachability, the mihomo node's own health check, and the verified exit IP
// are necessary preconditions but are never enough on their own.
//
// Node ESM, builtins only. The only project import is ./lib.mjs.

import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import tls from 'node:tls';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

import {
  DEFAULT_MODEL,
  GROUP_NAME,
  OFFICIAL_OPENCODE_BIN,
  UsageError,
  buildPoolEntry,
  classifyOpencodeResult,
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
const CONTROLLER_TIMEOUT_MS = 10_000;
const SETTLE_MS = 300;

const HELP = `Usage: node tools/clean-exit/judge.mjs --node <name> [options]

Judge one mihomo exit using only the official OpenCode client. The tool selects
the node in the ofm-outlet group, verifies the exit IP through the local mihomo
proxy, runs the official client through that same proxy, and records the verdict
in a reusable JSON pool.

Required:
  --node <name>            exact node name from the ofm-outlet group
  --secret <secret>        mihomo controller secret (or MIHOMO_SECRET)

Options:
  --model <model>          official client model
                           (default: ${DEFAULT_MODEL})
  --controller <url>       mihomo controller
                           (default: http://127.0.0.1:17893)
  --proxy <url>            mihomo mixed HTTP proxy
                           (default: http://127.0.0.1:17892)
  --proxy-auth <user:pass> proxy credentials (or CLEAN_EXIT_PROXY_AUTH)
  --out <path>             pool file (default: ./clean-exit.json)
  --timeout-ms <n>         official client timeout in ms
                           (default: 180000, range 1000..900000)
  --clean-ttl-ms <n>       clean entry TTL (default: 21600000 = 6 h)
  --burned-ttl-ms <n>      burned entry TTL (default: 172800000 = 48 h)
  --unknown-ttl-ms <n>     unknown entry TTL (default: 900000 = 15 min)
  -h, --help               show this help and exit without any network I/O

Environment:
  MIHOMO_SECRET            alternative to --secret
  CLEAN_EXIT_PROXY_AUTH    alternative to --proxy-auth

Verdicts:
  clean    /usr/bin/opencode exited 0 and emitted a non-empty text event
  burned   its output reported 429 or "Free usage limit"
  unknown  anything else (timeout, non-zero exit, no text event, ...)

The pool is written atomically with mode 0600 and never contains the controller
secret or proxy credentials. Expired entries are pruned on every merge; burned
entries get a longer TTL than clean entries. Exit status is 0 when a verdict was
recorded, 2 for usage/validation errors, and 1 for operational failures.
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

function officialEnv(options) {
  const proxy = proxyUrlForEnv(options.proxy, options.proxyAuth);
  const env = { ...process.env };
  delete env.ALL_PROXY;
  delete env.all_proxy;
  delete env.MIHOMO_SECRET;
  delete env.CLEAN_EXIT_PROXY_AUTH;
  env.HTTP_PROXY = proxy;
  env.HTTPS_PROXY = proxy;
  env.http_proxy = proxy;
  env.https_proxy = proxy;
  env.NO_PROXY = '127.0.0.1,localhost,::1';
  env.no_proxy = env.NO_PROXY;
  env.OPENCODE_DISABLE_AUTOUPDATE = '1';
  env.CI = '1';
  return env;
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

function runOfficial(options) {
  const args = [
    'run',
    '--model',
    options.model,
    '--auto',
    '--thinking',
    '--format',
    'json',
    PROMPT,
  ];

  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(OFFICIAL_OPENCODE_BIN, args, {
        cwd: process.cwd(),
        env: officialEnv(options),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolvePromise({
        code: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        overflow: false,
        spawnError: error,
      });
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
      resolvePromise({
        code,
        stdout,
        stderr,
        timedOut,
        overflow,
        spawnError,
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
        if (stdoutBytes > MAX_CAPTURE_BYTES) {
          overflow = true;
          terminate();
          return;
        }
        stdout += stdoutDecoder.write(chunk);
      } else {
        stderrBytes += chunk.length;
        if (stderrBytes > MAX_CAPTURE_BYTES) {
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
    }, options.timeoutMs);

    child.stdout?.on('data', (chunk) => capture(chunk, 'stdout'));
    child.stderr?.on('data', (chunk) => capture(chunk, 'stderr'));
    child.once('error', (error) => {
      spawnError = error;
      finish(null);
    });
    child.once('close', (code) => finish(code));
  });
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
  await access(OFFICIAL_OPENCODE_BIN, constants.X_OK).catch(() => {
    throw new Error(`official client is not executable: ${OFFICIAL_OPENCODE_BIN}`);
  });

  await selectNode(options);
  const ip = await resolveExitIp(options);

  const run = await runOfficial(options);
  const verdict = classifyOpencodeResult(run);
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
