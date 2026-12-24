#!/usr/bin/env node
// Fetch public SOCKS5/HTTP proxy lists (ip:port or scheme://ip:port), normalize
// to mihomo-loadable URIs (`socks5://ip:port`, `http://ip:port`), dedupe, and
// write one URI per line.
//
// Pilot verdicts (2026-12-24):
//   TheSpeedX + monosans socks5/http (2,400 proxies): 218 live exits, 9 clean
//     (3.75 clean/1k, 4.1% of exits)  => KEPT
//   proxifly "all" (10,000 proxies): 169 exits, 0 clean, 79 burned => EXCLUDED
//
// Builtins only. Usage:
//   node egress-core/proxy-lists.mjs --out proxy-configs.txt \
//        [--mark 0x2024] [--mark-shim so-mark.so] [--timeout-ms 12000]

import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

const DEFAULT_SOURCES = [
  { url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies_anonymous/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies_anonymous/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/roosterkid/openproxylist/main/HTTPS_RAW.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/rdavydov/proxy-list/main/proxies/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/rdavydov/proxy-list/main/proxies/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/mmpx12/proxy-list/master/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/Anonym0usWork1221/Free-Proxies/main/proxy_files/socks5_proxies.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/Anonym0usWork1221/Free-Proxies/main/proxy_files/http_proxies.txt", scheme: "http" },
  { url: "https://raw.githubusercontent.com/officialputuid/KangProxy/KangProxy/socks5/socks5.txt", scheme: "socks5" },
  { url: "https://raw.githubusercontent.com/officialputuid/KangProxy/KangProxy/http/http.txt", scheme: "http" },
  { url: "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=10000&country=all&ssl=all&anonymity=all", scheme: "socks5" },
  { url: "https://api.proxyscrape.com/v2/?request=displayproxies&protocol=http&timeout=10000&country=all&ssl=all&anonymity=all", scheme: "http" },
];

function parseArgs(argv) {
  const args = {
    out: "",
    mark: 0x2024,
    markShim: "",
    timeoutMs: 12000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--out") args.out = argv[++i];
    else if (a === "--mark") args.mark = Number(argv[++i]);
    else if (a === "--mark-shim") args.markShim = argv[++i];
    else if (a === "--timeout-ms") args.timeoutMs = Number(argv[++i]);
    else throw new Error("unknown arg " + a);
  }
  if (!args.out) throw new Error("--out is required");
  return args;
}

const HOST_PORT_RE = /^(?:[A-Za-z0-9.\-]+|\[[0-9a-fA-F:]+\]):\d{1,5}$/;

function normalizeLine(raw, defaultScheme) {
  const line = String(raw ?? "").trim();
  if (!line || line.startsWith("#")) return "";
  let scheme = defaultScheme;
  let addr = line;
  const m = line.match(/^(socks5|socks4|socks5h|http|https):\/\/([^\s#]+)/i);
  if (m) {
    scheme = m[1].toLowerCase();
    addr = m[2];
    if (scheme === "https") scheme = "http";
    if (scheme === "socks5h") scheme = "socks5";
    if (scheme === "socks4") return "";
  } else if (!HOST_PORT_RE.test(line)) {
    return "";
  }
  // Strip userinfo? Keep auth form (user:pass@host:port) if present; validate host:port tail.
  const at = addr.lastIndexOf("@");
  const hostPort = at >= 0 ? addr.slice(at + 1) : addr;
  if (!HOST_PORT_RE.test(hostPort)) return "";
  return `${scheme}://${addr}`;
}

async function fetchText(url, args) {
  const secs = Math.max(2, Math.ceil(args.timeoutMs / 1000));
  const env = { ...process.env };
  if (args.markShim && fs.existsSync(args.markShim)) {
    env.LD_PRELOAD = args.markShim;
    env.OMP_SO_MARK = String(args.mark);
  }
  const { stdout } = await execFileP(
    "curl",
    ["-s", "-m", String(secs), "-A", "Mozilla/5.0", url],
    { timeout: args.timeoutMs + 2500, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env }
  );
  return stdout || "";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const uris = new Set();
  let rawLines = 0;
  let sourcesOk = 0;
  const fetches = await Promise.all(
    DEFAULT_SOURCES.map(async (src) => {
      try {
        const text = await fetchText(src.url, args);
        return { src, text };
      } catch {
        return { src, text: "" };
      }
    })
  );
  for (const { src, text } of fetches) {
    if (text) sourcesOk++;
    for (const l of text.split(/\r?\n/)) {
      rawLines++;
      const u = normalizeLine(l, src.scheme);
      if (u) uris.add(u);
    }
  }
  const out = [...uris];
  fs.writeFileSync(args.out, out.join("\n") + (out.length ? "\n" : ""));
  console.error(
    `proxy-lists: ${sourcesOk}/${DEFAULT_SOURCES.length} sources, ${rawLines} raw lines, ${out.length} unique proxies -> ${args.out}`
  );
  process.exit(0);
}

main().catch((e) => {
  console.error("proxy-lists fatal:", String(e?.stack || e));
  process.exit(1);
});
