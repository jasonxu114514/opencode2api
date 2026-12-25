import fs from "node:fs";
import { classifyLiveConfig } from "./lib.mjs";

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST_PORT_PATTERN = /^(?:\[[0-9a-fA-F:]+\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3}):(\d{1,5})$/;
const ALLOWED_PLAIN_SCHEMES = new Set(["http", "https", "socks", "socks5", "socks5h"]);

export const BUILTIN_GITHUB_REPOS = Object.freeze([
  "EEvanescence/4Diana",
  "NiREvil/vless",
  "freefq/free",
  "aiboboxx/v2rayfree",
  "mfuu/v2ray",
  "ermaozi/get_subscribe",
  "peasoft/NoMoreWalls",
  "ripaojiedian/freenode",
  "anaer/Sub",
  "barry-flynn/free-proxy",
  "barry-far/V2ray-Config",
  "igareck/vpn-configs-for-russia",
  "epodonios/v2ray-configs",
  "mahdibland/V2RayAggregator",
  "yebekhe/TVC",
  "Epodonios/v2ray-configs",
  "TheSpeedX/PROXY-List",
  "monosans/proxy-list",
  "proxifly/free-proxy-list",
  "vakhov/fresh-proxy-list",
]);

export const BUILTIN_SUBSCRIPTION_URLS = Object.freeze([
  "https://raw.githubusercontent.com/EEvanescence/4Diana/main/AllConfigsSub.txt",
  "https://raw.githubusercontent.com/barry-far/V2ray-Config/main/All_Configs_Sub.txt",
  "https://raw.githubusercontent.com/epodonios/v2ray-configs/main/All_Configs_Sub.txt",
  "https://raw.githubusercontent.com/mahdibland/V2RayAggregator/master/sub/sub_merge.txt",
  "https://raw.githubusercontent.com/peasoft/NoMoreWalls/master/list.txt",
  "https://raw.githubusercontent.com/ermaozi/get_subscribe/main/subscribe/v2ray.txt",
  "https://raw.githubusercontent.com/aiboboxx/v2rayfree/main/v2",
  "https://raw.githubusercontent.com/mfuu/v2ray/master/v2ray",
  "https://raw.githubusercontent.com/freefq/free/master/v2",
  "https://raw.githubusercontent.com/anaer/Sub/main/clash.yaml",
  "https://raw.githubusercontent.com/NiREvil/vless/main/sub/SSTime",
  "https://raw.githubusercontent.com/igareck/vpn-configs-for-russia/main/BLACK_VLESS_RUS.txt",
]);

export const BUILTIN_PROXY_LIST_URLS = Object.freeze([
  {
    url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    scheme: "http",
  },
  {
    url: "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt",
    scheme: "socks5",
  },
  {
    url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    scheme: "http",
  },
  {
    url: "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt",
    scheme: "socks5",
  },
  {
    url: "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
    scheme: "http",
  },
  {
    url: "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt",
    scheme: "socks5",
  },
  {
    url: "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt",
    scheme: "http",
  },
  {
    url: "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt",
    scheme: "socks5",
  },
]);

export function parsePlainProxyLines(text, defaultScheme = "http") {
  if (typeof text !== "string") throw new TypeError("proxy list text must be a string");
  const scheme = String(defaultScheme || "http").trim().toLowerCase();
  if (!ALLOWED_PLAIN_SCHEMES.has(scheme)) {
    throw new TypeError(`unsupported plain proxy scheme: ${scheme}`);
  }
  const uris = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;
    let candidate = null;
    if (line.includes("://")) {
      const classified = classifyLiveConfig(line);
      if (classified.ok) candidate = line;
    } else {
      const match = HOST_PORT_PATTERN.exec(line);
      if (match) {
        const port = Number.parseInt(match[1], 10);
        if (port >= 1 && port <= 65535) {
          candidate = `${scheme}://${line}`;
        }
      }
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      uris.push(candidate);
    }
  }
  return uris;
}

export function classifySeedLine(rawLine) {
  if (typeof rawLine !== "string") return null;
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;
  if (/^https?:\/\//i.test(line)) {
    try {
      const parsed = new URL(line);
      parsed.hash = "";
      return { kind: "url", value: parsed.toString() };
    } catch {
      return null;
    }
  }
  if (REPO_PATTERN.test(line)) {
    return { kind: "repo", value: line };
  }
  return null;
}

export function loadSeedFiles(files) {
  if (!Array.isArray(files)) throw new TypeError("files must be an array of paths");
  const repos = [];
  const urls = [];
  const seenRepos = new Set();
  const seenUrls = new Set();
  let invalid = 0;

  for (const file of files) {
    if (typeof file !== "string" || !file.trim()) {
      throw new TypeError("seed file path must be a non-empty string");
    }
    const text = fs.readFileSync(file, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const entry = classifySeedLine(trimmed);
      if (!entry) {
        invalid += 1;
        continue;
      }
      if (entry.kind === "repo") {
        const key = entry.value.toLowerCase();
        if (!seenRepos.has(key)) {
          seenRepos.add(key);
          repos.push(entry.value);
        }
      } else if (!seenUrls.has(entry.value)) {
        seenUrls.add(entry.value);
        urls.push(entry.value);
      }
    }
  }
  return { repos, urls, invalid };
}

export function buildSeedManifest(options = {}) {
  const { includeBuiltins = true, seedFiles = [] } = options;
  const repos = [];
  const urls = [];
  const seenRepos = new Set();
  const seenUrls = new Set();

  const addRepo = (repo) => {
    const key = repo.toLowerCase();
    if (!seenRepos.has(key)) {
      seenRepos.add(key);
      repos.push(repo);
    }
  };
  const addUrl = (url) => {
    if (!seenUrls.has(url)) {
      seenUrls.add(url);
      urls.push(url);
    }
  };

  if (seedFiles.length > 0) {
    const loaded = loadSeedFiles(seedFiles);
    for (const repo of loaded.repos) addRepo(repo);
    for (const url of loaded.urls) addUrl(url);
  }

  if (includeBuiltins) {
    for (const repo of BUILTIN_GITHUB_REPOS) addRepo(repo);
    for (const url of BUILTIN_SUBSCRIPTION_URLS) addUrl(url);
    for (const entry of BUILTIN_PROXY_LIST_URLS) addUrl(entry.url);
  }

  return {
    repos,
    urls,
    total: repos.length + urls.length,
    lines: [...repos, ...urls],
  };
}
