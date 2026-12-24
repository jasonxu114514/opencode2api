#!/usr/bin/env node
// Mine free proxy config URIs from public Telegram channel preview pages
// (https://t.me/s/<channel>). Telegram is blocked on this host's direct path,
// so fetches go through the local proxy (Throne mixed port 127.0.0.1:2080 by
// default), which resolves hostnames proxy-side.
//
// Builtins only. Output: one normalized config URI per line (deduped),
// filtered to the same allowlist the harvester accepts.
//
// Usage:
//   node egress-core/telegram-mine.mjs --channels telegram-channels.txt \
//        --out telegram-configs.txt [--proxy http://127.0.0.1:2080] \
//        [--concurrency 8] [--timeout-ms 8000]

import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { normalizeConfigLine, isSupportedConfigLine } from "./harvest-ingest.mjs";

const execFileP = promisify(execFile);

function parseArgs(argv) {
  const args = {
    channels: "",
    out: "",
    proxy: "http://127.0.0.1:2080",
    concurrency: 8,
    timeoutMs: 8000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--channels") args.channels = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--proxy") args.proxy = argv[++i];
    else if (a === "--concurrency") args.concurrency = Number(argv[++i]);
    else if (a === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
    else throw new Error("unknown arg " + a);
  }
  if (!args.channels) throw new Error("--channels is required");
  if (!args.out) throw new Error("--out is required");
  return args;
}

function unescapeHtml(s) {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)); } catch { return ""; }
    })
    .replace(/&#(\d+);/g, (_, d) => {
      try { return String.fromCodePoint(Number(d)); } catch { return ""; }
    });
}

const URI_RE = /(?:vless|vmess|trojan|hysteria2|hy2):\/\/[^\s"'<>\\]+/g;

function extractUris(text, out) {
  let m;
  URI_RE.lastIndex = 0;
  while ((m = URI_RE.exec(text)) !== null) {
    let u = m[0].replace(/[)\]},.;]+$/, "");
    if (u.length < 20) continue;
    out.add(u);
  }
}

function extractFromHtml(html, out) {
  const un = unescapeHtml(html);
  // 1) plain URIs in post text / <code> blocks
  extractUris(un, out);
  // 2) base64 subscription blobs pasted in posts
  const b64re = /[A-Za-z0-9+/]{60,}={0,2}/g;
  let m;
  while ((m = b64re.exec(un)) !== null) {
    const tok = m[0];
    try {
      const dec = Buffer.from(tok, "base64").toString("utf8");
      if (dec.includes("://")) extractUris(dec, out);
    } catch { /* ignore */ }
  }
}

function parseChannel(raw) {
  const s = raw.trim();
  if (!s || s.startsWith("#")) return "";
  const m = s.match(/(?:https?:\/\/)?(?:t\.me|telegram\.me)\/(?:s\/)?(@?[A-Za-z0-9_]{3,64})/i);
  const handle = (m ? m[1] : s).replace(/^@/, "");
  if (!/^[A-Za-z0-9_]{3,64}$/.test(handle)) return "";
  if (["proxy", "s", "joinchat", "share", "iv"].includes(handle.toLowerCase())) return "";
  return handle;
}

async function fetchChannel(handle, proxy, timeoutMs) {
  const secs = Math.max(2, Math.ceil(timeoutMs / 1000));
  const argv = [
    "-s", "-m", String(secs), "-A", "Mozilla/5.0 (X11; Linux x86_64)",
    ...(proxy ? ["-x", proxy] : []),
    `https://t.me/s/${handle}`,
  ];
  const { stdout } = await execFileP("curl", argv, {
    timeout: timeoutMs + 2500,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout || "";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rawChannels = fs.readFileSync(args.channels, "utf8").split(/\r?\n/);
  const channels = [...new Set(rawChannels.map(parseChannel).filter(Boolean))];
  const uris = new Set();
  let fetched = 0;
  let idx = 0;
  const workers = Array.from(
    { length: Math.max(1, Math.min(args.concurrency, channels.length)) },
    async () => {
      while (idx < channels.length) {
        const ch = channels[idx++];
        try {
          const html = await fetchChannel(ch, args.proxy, args.timeoutMs);
          if (html) {
            fetched++;
            extractFromHtml(html, uris);
          }
        } catch { /* dead/blocked channel */ }
      }
    }
  );
  await Promise.all(workers);
  // Normalize + apply the harvester allowlist; dedupe again post-normalize.
  const lines = new Set();
  for (const u of uris) {
    const line = normalizeConfigLine(u);
    if (!line) continue;
    if (!isSupportedConfigLine(line)) continue;
    lines.add(line);
  }
  const out = [...lines];
  fs.writeFileSync(args.out, out.join("\n") + (out.length ? "\n" : ""));
  console.error(
    `telegram: ${channels.length} channels, ${fetched} pages fetched, ${uris.size} raw URIs, ${out.length} supported configs -> ${args.out}`
  );
  process.exit(0);
}

main().catch((e) => {
  console.error("telegram-mine fatal:", String(e?.stack || e));
  process.exit(1);
});
