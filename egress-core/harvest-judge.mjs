#!/usr/bin/env node
// Harvest judge — per-candidate screening through listener slots.
//
// For each candidate (from harvest-ingest), through its claimed listener slot:
//   1. TCP/HTTP reachability (CONNECT to an IP-echo host).
//   2. EXIT-IP PROBE: read the real exit IP (Cloudflare/ipify) — VPNs are
//      tunnels so input IP != exit IP. Same-exit-IP configs collapse (Q: a
//      duplicate exit IP adds nothing).
//   3. QUOTA JUDGE: one real inference through the listener. Verdict:
//        200 + text -> clean (keep listener, register in serving pool)
//        429/quota  -> burned (release listener; record exit_ip + retry_after)
//        transport  -> unknown (release listener; retry later)
//
// Builtins only. The listener manager provides claim/release + the port to dial.
//
// Usage (library):
//   import { createHarvestJudge } from "./harvest-judge.mjs";
//   const judge = createHarvestJudge({ listenerManager, model, brokerUrl });
//   const verdict = await judge.judge({ uri, name });



const DEFAULT_MODEL = "deepseek-v4.1-flash-free";
// Dual-stack echo (A + AAAA): a proxy with IPv6 outbound prefers IPv6 and
// reports an IPv6 exit; IPv4-only exits still report IPv4. api.ipify.org is
// A-only and would make IPv6-exit proxies look dead.
const IP_ECHO_URL = "https://api64.ipify.org";
// Tried only when the primary echo answers with a non-IP body (e.g. an
// ipify rate-limit/HTML page). All echoes share the probe deadline, and curl
// failures (unreachable/slow proxy) return immediately without fallback, so
// dead proxies cost no extra time.
const IP_ECHO_FALLBACKS = ["https://www.cloudflare.com/cdn-cgi/trace", "https://icanhazip.com"];
const NATIVE_PROBE_TIMEOUT_MS = 20_000;
// Dead free proxies stall the SOCKS probe until this cap; live ones usually
// respond in <4s, but some slow-but-live probes were measured at ~4.9s. 6s
// rejects dead proxies ~1.7x faster than 10s while not rejecting those
// slow-live configs (5s sat right on the boundary and could drop them).
const IP_PROBE_TIMEOUT_MS = 4_000;
// Short re-test window for an IP whose quota probe was inconclusive (timeout /
// fetch error). A definitive clean/burned uses the full pool TTL instead.
const UNKNOWN_SEEN_TTL_MS = 5 * 60 * 1000;
const PROMPT = "Reply exactly: OK";

function socksUrlFor(port) {
  return `socks5h://127.0.0.1:${port}`;
}



function extractExitIp(body) {
  const text = String(body || "").trim();
  const isV4 = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s);
  const isV6 = (s) => s.includes(":") && /^[0-9a-fA-F:]+$/.test(s);
  if (isV4(text) || isV6(text)) return text;
  // Cloudflare cdn-cgi/trace: one `key=value` per line, including `ip=...`.
  const m = text.match(/^ip=([0-9a-fA-F:.]+)$/m);
  if (m && (isV4(m[1]) || isV6(m[1]))) return m[1];
  return null;
}

// Read the real exit IP through a socks listener. Uses ASYNC execFile so many
// workers probe concurrently (a synchronous curl would block the event loop and
// serialize all probes, starving the pool).
async function probeExitIp(port, timeoutMs = IP_PROBE_TIMEOUT_MS) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const run = promisify(execFile);
  const deadline = Date.now() + timeoutMs;
  let lastErr = "probe timeout";
  for (const url of [IP_ECHO_URL, ...IP_ECHO_FALLBACKS]) {
    const remain = deadline - Date.now();
    if (remain < 700) break;
    try {
      const { stdout } = await run(
        "curl",
        ["-s", "-m", String(Math.ceil(remain / 1000)), "-x", socksUrlFor(port), url],
        { timeout: remain + 1500, encoding: "utf8" },
      );
      const ip = extractExitIp(stdout);
      if (ip) return { ok: true, ip };
      lastErr = `non-IP response: ${String(stdout).trim().slice(0, 60)}`;
    } catch (e) {
      return { ok: false, error: String(e?.message || e) };
    }
  }
  return { ok: false, error: lastErr };
}

// One real inference through a listener slot (quota oracle). Returns verdict.
async function quotaJudge(port, model, brokerUrl, timeoutMs = NATIVE_PROBE_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${brokerUrl.replace(/\/$/, "")}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The broker dials the candidate's listener via X-Native-Proxy.
        "x-native-proxy": socksUrlFor(port),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: PROMPT }],
        stream: false,
      }),
      redirect: "error",
      signal: controller.signal,
    });
    const text = await res.text();
    if (res.status === 200) {
      try {
        const j = JSON.parse(text);
        const content = j?.choices?.[0]?.message?.content ?? "";
        if (String(content).trim().length > 0) return { ok: true, verdict: "clean", status: 200 };
        return { ok: false, verdict: "unknown", status: 200, error: "empty content" };
      } catch {
        return { ok: false, verdict: "unknown", status: 200, error: "unparseable body" };
      }
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get("retry-after") ?? null;
      return { ok: false, verdict: "burned", status: 429, retryAfter };
    }
    return { ok: false, verdict: "unknown", status: res.status, error: text.slice(0, 120) };
  } catch (e) {
    return { ok: false, verdict: "unknown", status: null, error: String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

export function createHarvestJudge(options = {}) {
  const lm = options.listenerManager;
  if (!lm) throw new Error("listenerManager is required");
  const model = options.model ?? DEFAULT_MODEL;
  const brokerUrl = options.brokerUrl ?? "http://127.0.0.1:18790";
  // seenExitIps may be a Set (legacy) or a Map<ip, expiresAtMs> (TTL-aware).
  // A TTL map lets an exit IP age out so a wrapped continuous run can re-test
  // it after its pool TTL lapses (quota can recover; a stale "seen" must not
  // block re-detection forever).
  const seenExitIps = options.seenExitIps ?? new Map();
  const seenTtlMs = options.seenTtlMs ?? 6 * 60 * 60 * 1000;
  // When true, a CLEAN verdict pins its listener slot (not released) and the
  // verdict carries slotPort so the caller can register a servable proxy URL.
  const keepCleanSlots = options.keepCleanSlots === true;

  function isSeen(ip) {
    if (seenExitIps instanceof Map) {
      const exp = seenExitIps.get(ip);
      if (exp === undefined) return false;
      if (Date.now() >= exp) {
        seenExitIps.delete(ip); // aged out -> no longer seen
        return false;
      }
      return true;
    }
    return seenExitIps.has(ip);
  }
  function markSeen(ip, ttlMs = seenTtlMs) {
    if (seenExitIps instanceof Map) seenExitIps.set(ip, Date.now() + ttlMs);
    else seenExitIps.add(ip);
  }
  // Purge only EXPIRED entries on a cursor wrap. A blanket clear would wipe
  // clean/burned IPs whose TTL has not lapsed, forcing the wrapped pass to
  // re-judge them — and each quotaJudge is a real inference that consumes that
  // IP's free quota. Expired entries are already treated as unseen by isSeen,
  // so this is just memory hygiene; live TTLs are preserved.
  function resetSeen() {
    if (seenExitIps instanceof Map) {
      const now = Date.now();
      for (const [ip, exp] of seenExitIps) {
        if (now >= exp) seenExitIps.delete(ip);
      }
    }
  }

  if (!lm || typeof lm.claim !== "function") {
    throw new Error("listenerManager.claim is required");
  }
  // Judge one candidate through a freshly claimed slot. Returns a verdict record.
  async function judge({ uri, name, probeTimeoutMs }) {
    let slot = null;
    let keepSlot = false;
    try {
      slot = await lm.claim({ nodeName: name, nodeNames: [name], urisByName: { [name]: uri } });
      // 1+2. exit-IP probe (also proves reachability).
      const ip = await probeExitIp(slot.port, probeTimeoutMs ?? IP_PROBE_TIMEOUT_MS);
      if (!ip.ok) {
        return { name, verdict: "unknown", stage: "exit-ip", error: ip.error, slot: slot.index };
      }
      // Same-exit-IP collapse: a duplicate exit IP adds nothing to the pool.
      // TTL-aware: an aged-out IP is re-testable (quota can recover).
      if (isSeen(ip.ip)) {
        return { name, verdict: "duplicate-ip", stage: "exit-ip", exitIp: ip.ip, slot: slot.index };
      }
      // RESERVE the IP synchronously (short TTL) BEFORE awaiting quotaJudge.
      // With many concurrent workers, configs sharing one exit IP would all
      // pass isSeen before any quotaJudge completes, running ~N quota
      // evaluations per IP and wasting the per-IP free quota. Reserving first
      // collapses same-IP configs to a single probe; the verdict then
      // overwrites with the right TTL (full for clean/burned, short for
      // unknown) or clears it on unknown so the IP is re-testable soon.
      markSeen(ip.ip, UNKNOWN_SEEN_TTL_MS);
      // 3. quota judge.
      const q = await quotaJudge(slot.port, model, brokerUrl);
      if (q.verdict === "unknown") {
        // Transient error: drop the reservation so the IP is re-tested soon.
        if (seenExitIps instanceof Map && seenExitIps.get(ip.ip) !== undefined) {
          seenExitIps.delete(ip.ip);
        }
      } else if (q.verdict === "burned") {
        // Burned (429): the exit IP becomes re-testable when its refuse window
        // elapses (retryAfter seconds or default 1h) — not after the 6h clean
        // TTL — so the harvester's burn-requeue loop can re-test it.
        const refuseMs = q.retryAfter ? Number(q.retryAfter) * 1000 : 60 * 60 * 1000;
        markSeen(ip.ip, Number.isFinite(refuseMs) && refuseMs > 0 ? refuseMs : 60 * 60 * 1000);
      } else {
        markSeen(ip.ip, seenTtlMs);
      }
      if (q.verdict === "clean" && keepCleanSlots) keepSlot = true;
      return {
        name,
        verdict: q.verdict,
        stage: "quota",
        exitIp: ip.ip,
        status: q.status,
        retryAfter: q.retryAfter ?? null,
        error: q.error ?? null,
        slot: slot.index,
        slotPort: keepSlot ? slot.port : null,
      };
    } catch (e) {
      return { name, verdict: "unknown", stage: "claim", error: String(e?.message || e) };
    } finally {
      // A pinned clean slot stays bound (its listener keeps serving that node).
      if (slot && !keepSlot) {
        try {
          await lm.release(slot);
        } catch {
          // best effort
        }
      }
    }
  }

  // Judge a batch with bounded concurrency.
  async function judgeBatch(candidates, { concurrency = 8, onVerdict } = {}) {
    const results = [];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
      while (cursor < candidates.length) {
        const at = cursor++;
        const v = await judge(candidates[at]);
        results[at] = v;
        if (onVerdict) onVerdict(v);
      }
    });
    await Promise.all(workers);
    return results;
  }

  return { judge, judgeBatch, probeExitIp, quotaJudge, resetSeen };
}
