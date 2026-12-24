# Clean-IP Egress — Verified Findings, Open Hypotheses, and the Road to 120 Clean IPs/hour

_Last updated: 2026-12-24 ~03:00 UTC. Sources: `egress-supply-loop` logs/state, code on
`feat/egress-observability`._

## How this document is maintained (READ FIRST)

- **Section 1 — VERIFIED.** Every item here was reproduced with a measurement or a
  code-level test, with the evidence recorded. Safe to build on and to use in
  operational decisions.
- **Section 2 — UNVERIFIED.** Hypotheses, one-off observations and untested fixes.
  Each item lists a concrete **test** and a **pass criterion**. **Nothing in
  Section 2 may be used in any important path, budget, or decision until its test
  passes; when it passes, move the item to Section 1 together with the evidence.**
  If a test fails, rewrite or delete the item — do not "kind of" rely on it.

---

## 1. VERIFIED findings

### V1 — "Dead" verdicts are genuinely unusable proxies, not a 4 s timeout artifact
- Funnel `dead` = exit-IP probe (`curl -s -m 4 -x socks5h://127.0.0.1:<slot> https://api64.ipify.org`) returned no IP.
- **Test:** 250 random already-screened dead configs, loaded into a separate mihomo
  (own DNS), 8 parallel SOCKS lanes, **10 s** timeout → **0/250 returned an IP**.
- Failure breakdown: 125 connect-fail (curl E7), 93 TLS error (E35), 32 timeout (E28).
  95 % upper bound on a missed slow-live share ≈ 1.2 %.
- Only 26 `non-IP response` empty bodies in the whole log vs >320 k curl failures.

### V2 — Throne TUN fetch fails at burst concurrency; direct fetch does not have that limit
- Same 150 links through `curl --interface 172.19.0.1`:
  | concurrency / timeout | alive links | configs |
  |---|---|---|
  | 64 / 4 s | **0 / 150** | 0 |
  | 8 / 8 s | 93 / 150 | 1762 |
  | 24 / 8 s | 91 / 150 | 1718 |
  | 32 / 8 s | 93 / 150 | 1762 |
- Strings `tuic: too many open streams` exist in both `/usr/bin/mihomo` and
  `/opt/Throne/ThroneCore`.
- With `--fetch-iface` removed (direct internet), 5000-link slices gave:
  | links | alive | dead | configs | fresh appended |
  |---|---|---|---|---|
  | 2500 | 2483 | 17 | 19,241 | 302 (slice already known) |
  | 2500 | 2073 | 427 | 3,025,134 | 221,594 |
  | 5000 | 3192 | 1808 | 310,237 | 52,467 |
  | 5000 | 3076 | 1924 | 217,585 | 98,532 |

### V3 — Per-claim full provider-file parse was the throughput bottleneck
- Before (`ensureNodesInProvider` read + parsed the ~3.5 MB provider file for every
  candidate): 2.1–3.1 k verdicts/min, node CPU ~114 %, ~55 verdicts/s.
- After fast-path (skip parse when loaded-node cache covers the node; refresh cache
  once after each batch reload): 10,000-config batch in **42–43 s** (238/s ≈
  **14.3 k verdicts/min**), 12,430 verdicts in a 60 s window, node CPU ≈35 %.
  Gain: 3–4×.

### V4 — `claim()` 4 s wait deadline equals the 4 s probe timeout → spurious claim errors
- With 1536 slots / 41 pinned: claimErr 1964/19,181 (10.2 %), 2960/93,474.
- After wait deadline 4000 → **15000 ms** and `workers = maxWorkers − pinnedSlots.size`:
  claimErr 19/8,027 (0.24 %). (A later run still showed 624/59k — see U9.)

### V5 — Single harvester process plateaus at ~230 verdicts/s; more slots do not help
- 1024 slots: 238/s (10k in 42 s). 1536 slots: 207/s (9331 in 45 s), 231/s (9933 in
  43 s), 224/s (8080 in 36 s). Reverted to 1024 slots.

### V6 — Clean exits die within minutes; pins need explicit persistence across restarts
- Pin-health release times after clean: 43 s, 71 s, ~2 min, ~11–12 min. The 41 pins
  restored at 01:15 were **all dead by 01:17:24**.
- `state.pins` + parallel `restorePins()` verified: `restored 45/47` and
  `restored 41/42 pinned clean exits after restart` in ~5 s.
- Without persistence, a restart prunes slot-proxied pool entries (by design).

### V7 — Serial pin-health retries + pre-stamped timer starved the screening loop (fixed)
- Check retried each failing pin serially (1.5 s + 12 s ≈ 13.5 s/pin) and stamped
  `lastPinHealth` *before* the check; once a check took >30 s the loop re-entered it
  forever while pins were dying (no batch ran for 3+ min). Fixed: parallel retries,
  stamp after the check completes.

### V8 — Node v26.15.1: `process.exit()` hangs while a TLS fetch is pending; SIGKILL works
- Repro: `node -e 'fetch("https://example.com").then(...); setTimeout(()=>process.exit(0),1500)'`
  prints the exit trace and never terminates (8 s timeout). Same with
  `process.reallyExit(0)` and with a pre-scheduled `SIGKILL` timer.
  `process.kill(process.pid,"SIGKILL")` terminates immediately (rc 137, ~1 s).
- Real effect: `fetch-subscriptions` printed `done:` at 01:36:22 and stayed alive
  (0 % CPU, `epoll_wait`) until killed 13 min later; `scrape` sat idle after writing
  its report for ~7 min. Both starve the supply loop.
- Fix (verified): both CLIs SIGKILL themselves after `main`; `supply-loop` treats
  `SIGKILL` + summary line (`done:` / `free-egress:`) as a clean exit. Mixed 60-link
  test now exits in 9 s.

### V9 — systemd-resolved EMFILE outage kills all probes
- Journal at 23:52:56: 3,014 × `Failed to enumerate /run/systemd/resolve.hook/ contents: Too many open files`;
  DNS queries timed out; fetch returned `0 alive / 1500 dead`; curl failed with
  `Resolving timed out after ...`.
- `systemctl restart systemd-resolved` restored DNS (getent/dig NOERROR).

### V10 — Public UDP-53 DNS is intermittently blocked here; direct HTTP is intermittently slow
- 01:20–01:33: `dig @1.1.1.1`, `@8.8.8.8`, `@9.9.9.9`, `@192.168.1.1` → timeouts.
  02:11: `@1.1.1.1` and `@127.0.0.53` answer in 160–300 ms.
- Direct `curl` to raw.githubusercontent.com: 200 at 5.9 s (01:24), 000 at 8 s (02:04).
- During the DNS outage (01:09–01:39): funnel showed **quota = 0 over 90 k+ screened**
  (all false-dead from DNS failure); the moment DNS worked again (01:39), a batch gave
  37 distinct exit IPs and 11 clean in 3 s.
- Current mihomo DNS: `enable: true`, `nameserver: [127.0.0.53, 1.1.1.1, 8.8.8.8]`.

### V11 — Clean yield is content-dependent (measured windows)
| window | verdicts | distinct exit IPs | clean | burned | clean / 1k |
|---|---|---|---|---|---|
| 22:09–23:35 (86 min) | 178,200 | 210 (168 new) | 10 | 174 (83 %) | 0.056 |
| 00:33–01:00 (27 min) | 226,485 | 94 | 49 | 45 | 0.216 |
| 01:35–02:13 (38 min) | 59,272 | 89 | 16 | 73 | 0.27 |

Hourly clean verdicts (all day, log): 17h 17 · 18h 1 · 19h 0 · 20h 0 · 21h 1 ·
22h 16 · 23h 4 · 00h **62** · 01h 22 · 02h 3 (to 02:13). **Total 126.**
Batches can be 100 % dead (e.g. 58,556 dead before a burst of 37 exit IPs / 11 clean).

### V12 — IPv6 exits are real and detectable only via dual-stack echo
- `api.ipify.org` has A only; `api64.ipify.org` has A + AAAA. With api64:
  **64 / 210** distinct exit IPs since 22:09 were IPv6 (was invisible before).
- Clean IPv6 examples: `2a01:4f8:1c16:bd53::1`, `2a09:bac5:ed:3a5a::5d0:26`,
  `2a12:bec4:1d41:d315::1`, `2a05:d016:…`, `2600:1f18:…`, `2001:41d0:…`.

### V13 — Quota reset is NOT proven; burn-requeue yielded 0 cleans
- Re-tested due burned entries (20:00 153, 20:10 154, 22:35 1, later batches): all dead.
- `89.125.48.28` was clean twice (22:08:02 and 23:34:52) but **never had a 429
  (burned) verdict** — this does not demonstrate a 429→200 reset.

### V14 — Discovery (one working run)
- 300 subscriptions / 50 repos attempted: **164 valid providers**, 49 repos, 45
  readmes, 64 errors (subscription stage); `links.txt` 58,200 → 58,202 (**+2 new**).
- The follow-up boosted run (150 repos / 1000 subs) ran during the DNS outage:
  **0 providers** (`search: fetch failed`, readme timeouts).

### V15 — Recovery-pass abort rule (fixed + synthetic verification)
- Old rule aborted only when `aliveCount === 0 AND transientCount ≥ 50 % of completed`.
  Non-transient failures (`http404/http403/http200-empty` — the normal answer of dead
  subscription links) disabled the abort, so a 5,000-link recovery pass at c=12 could
  grind ~2 h (observed: 9.5 min silent stall).
- Fixed: abort when `aliveCount === 0` after `max(2*c, 24)` completions regardless of
  failure kind, plus a wall-clock cap (`--recovery-max-ms`, default 120 s).
  Synthetic mixed test (30 unreachable + 30 http-200-empty): aborted at 35/60 after
  ~5.8 s, exit in 9 s.

### V16 — V15 confirmed on real production fetch cycles (02:48–02:59)
- Real cycles: `pass 1 aborted early after 143/5000 links [err=143]` → 15 s backoff →
  `recovery pass: 5000 unfetched/transient-failed links at concurrency 12` →
  **`recovery pass aborted early after 35/5000 links`** → `done:`.
  Whole cycle ≈ 2 min (was: 9.5 min stall and would have ground for hours).

### V17 — DNS watchdog verified live (SIGSTOP test)
- Added in `supply-loop.mjs`: every 30 s `dig @127.0.0.53 example.com`; if the local
  stub fails → `systemctl restart systemd-resolved` (the process runs as root).
- Test: `kill -STOP $(pidof systemd-resolved)` at 03:30:14 → log
  `dns-watchdog: local stub DNS dead (publicOk=true) — restarting systemd-resolved`
  (03:30:39.914) → `after systemd-resolved restart localOk=true` (03:30:41.080);
  resolved pid changed 3990384 → 4020911; `dig @127.0.0.53` answers again.

### V18 — Fetch fallback chain verified live (direct → tunnel → skip+backoff)
- Observed during the outage: `fetch: exit=0 fetched=0` →
  `fetch: direct path returned 0 — retrying slice via 172.19.0.1 (c<=8)` →
  `fetch(fallback): exit=0 fetched=0` →
  `fetch: both paths returned 0 — slice skipped (cursor advanced), backing off 60000ms`
  → sleep 60 s → next slice. One failed slice now costs ~4 min (direct abort ~82 s +
  fallback ~96 s + 60 s backoff) and never stalls or repeats the same slice.

### V19 — Remaining `claimErr` explained (was U9)
- Since 01:35, 624 claim errors — **all** `node cand-… not present in provider egress
  after refresh (group gN)` (mihomo silently drops individual configs it cannot parse
  after accepting a provider reload). No more `no free slot` errors (V4 fix holds).
  Rate ≈ 0.3–1 % of a batch.

### V20 — IPv6 vs IPv4 clean share (was U6)
- Verdict counts across the whole log: clean v4 91 / v6 35; burned v4 510 / v6 130.
  Clean share of (clean+burned): **v4 15.1 %, v6 21.2 %** — IPv6 exits are ~1.4×
  more likely clean; 27.8 % of clean verdicts are IPv6.

### V21 — Quota-unknown retry does convert unknowns (was U10)
- 273 quota-unknown verdicts on 188 distinct exit IPs. Later verdicts on the same
  IPs: **25 clean** (and 469 burned) → retrying unknown-quota exits recovers cleans.

### V22 — Quota does NOT reset at retry-after for a long-lived burned exit (was U2)
- `cand-95747c5ca602246c` exit `57.129.132.223`: burned 23:44:31 → burned 00:53:35
  (+69 min) → burned 02:08:37 (+75 min) → burned 03:22:32 → never clean across 3
  refuse windows while the proxy stayed alive. (n=1 exit, consistent with U2 being
  "reset not observed"; do not rely on burn-requeue for clean supply.)

### V23 — Fetch failure histograms: `err` / `http404` / `http200-empty`, no 429 seen (was U13, partial)
- Every `done:` histogram observed shows only `err` (timeouts), `http404`,
  `http200-empty` classes; `http429` never appeared. Raising fetch concurrency is not
  blocked by 429 throttling but is untested during healthy windows.

### V24 — Released/stale pins do not become clean again (was U12, negative)
- 74 `pin health: released dead pin` events; 0 of those candidate names later got a
  clean verdict. `seenExitIps.delete` on release has not yet re-discovered anything.

### V25 — Discovery is direct-first with tunnel fallback (after iface-only regression)
- Re-adding `--fetch-iface` for the fetch fallback had made `scrape.mjs` tunnel-only
  (it passed `--iface`). Observed: iface discovery failed (23:5x: 55 curl errors;
  03:17: readmes 0, providers 0), while direct discovery worked at 00:34 (164
  providers, 45 readmes).
- Fixed (`a6f03ed`): discovery runs direct first; retries via `--iface` only when
  direct yields 0 providers. Verified live: `discovery: scrape exit=0 providers=0`
  → `discovery: direct path produced 0 providers — retrying via 172.19.0.1` →
  `discovery(fallback): …` (both failed during the current outage, as expected).

---

## 2. UNVERIFIED — test before use

Rules: each item lists **Test** and **Pass criterion**. Untested items must not be
used for capacity planning or automated decisions.

### U1 — (promoted to V16 — real production cycles confirm the recovery abort)

### U2 — Quota resets after `retry-after` (~65–70 min) — EVIDENCE AGAINST in V22
- **Test:** keep a burned (429) candidate whose proxy is still alive at `readyAt`
  (or take a currently clean exit, exhaust it, re-probe at `first + retryAfter + 60 s`).
- **Pass:** clean verdict at/after readyAt from a previously 429'd exit IP.

### U3 — Clean-share differences are caused by content/provider, not luck
- **Test:** tabulate `clean` and `distinct exit IPs` per supply slice (append batch)
  over ≥200 k verdicts.
- **Pass:** explain the 0.056 vs 0.27 /1k difference by slice/provider identity.

### U4 — mihomo own DNS cache (enable:true) prevents systemd-resolved EMFILE at 14 k/min
- **Test:** run at full throughput 30+ min with `nameserver: [127.0.0.53, …]`; watch
  resolved fd count and journal EMFILE count.
- **Pass:** 0 EMFILE lines and fd count stable.

### U5 — Boosted discovery (150 repos / 1000 subs) adds meaningful new links — direct-first fixed (V25); still needs a healthy-network run
- **Test:** run `scrape.mjs` when network healthy; compare added links vs baseline +2.
- **Pass:** reproducible every 30 min, and added links yield configs that are fresh.

### U6 — IPv6 vs IPv4 clean rate — resolved in V20
- **Test:** aggregate clean/burned by address family over ≥300 alive exit IPs.
- **Pass:** family clean rates with confidence intervals (is IPv6 worth prioritising?).

### U7 — Multi-process scale-out beyond ~230 verdicts/s
- **Test:** second harvester process (separate ports ≥ 59000, own slots) on the same
  supply; measure aggregate verdicts/s and CPU.
- **Pass:** aggregate ≥ 1.5× without CPU saturation.

### U8 — Cause of direct-network flakiness (ISP vs host load vs our own probe load)
- **Test:** direct curl success rate at fixed cadence with harvester stopped vs running.
- **Pass:** attribute flakiness (if it disappears when we stop → self-inflicted load).

### U9 — Source of remaining `claimErr` — resolved in V19
- **Test:** log the error strings of `stage=claim` verdicts in a batch.
- **Pass:** classify and reduce to < 0.1 %.

### U10 — Quota-unknown retry converts unknowns — resolved in V21
- **Test:** count quota-unknown verdicts and outcomes of their retries over 1 h.
- **Pass:** or drop the feature if it yields nothing.

### U11 — Slow-live share below 1.2 %
- **Test:** repeat V1 with ≥ 1,500 samples at 10 s.
- **Pass:** bound < 0.2 % (if a small tail exists, evaluate a 6 s bulk timeout).

### U12 — Released exit IPs re-discoverable — negative result in V24
- **Test:** watch whether a released exit IP is ever re-probed and turns clean again.
- **Pass:** at least one documented rediscovery (or remove the mechanism).

### U13 — Raising fetch concurrency 48 → 64 helps — partial in V23
- **Test:** read the `[http429=… err=…]` histogram from `done:` lines during bad cycles.
- **Pass:** if errors are `err`/timeouts (not 429) and CPU allows, test 64 for a window.
- **Fail:** if `http429` dominates → do NOT raise; back off or lower.

### U14 — Exact failure mode inside Throne TUN is the TUIC stream limit
- **Empirical fact (V2)** is proven (concurrency-dependent failures through the TUN).
  The specific attribution to TUIC stream caps rests on the user-reported Throne log
  (`too many open streams`) + the binary string. Treat as working theory only.

---

## 3. Reaching 120 clean IPs/hour — plan from verified facts only

### 3.1 The arithmetic
- Goal: 120 clean/h = 2/min.
- Verified peak single-process throughput: 238 verdicts/s = **14.3 k/min = 858 k/h** (V3, V5).
- Verified clean yields per 1 k screened: **0.056** (22:09 window), **0.216** (00:33–01:00),
  **0.27** (01:35–02:13) (V11).
- Required yield at peak throughput: `120 / 858 k = 0.14 per 1 k`.
  → **Within the 0.216–0.27 measured windows; not within 0.056.**
- Required throughput at 0.216 /1k: `120 / 0.000216 = 555 k verdicts/h = 9.3 k/min`
  (65 % of peak).
- Fresh config input: measured +506,363 fresh in 45 min (~**675 k/h**) during 00:33–01:18
  (V2/V14 fetch logs) — above the 555 k/h requirement, below the 858 k/h peak.
- Therefore 120/h is reachable **if** the pipeline runs continuously (≥ 9.3 k/min,
  ideally ~14 k/min) on fresh supply with yield ≥ 0.14 /1k. Every ingredient has been
  demonstrated; **continuity is what is missing.**

### 3.2 What blocked continuous operation (all verified)
| blocker | evidence | status |
|---|---|---|
| DNS outages (resolved EMFILE; public UDP-53 blocked; resolved slow via Throne) | V9, V10: quota=0 over 90 k+ verdicts; fetch 0 alive | mihomo DNS now cached, local stub first; still flaky externally |
| Fetch child hang (Node `process.exit` bug; keep-alive sockets) | V8: 13 min + 7 min stalls | fixed with SIGKILL + summary-as-success |
| Recovery pass grinding dead slices | V15: 9.5 min stall | fixed (abort rule + 120 s cap); real-world confirm pending (U1) |
| Supply EOF → harvester idle | supply 412.2 MB consumed by 01:38; screened 0 for 30+ min | fetch failure in outage; loop restarted `cursor 0→5000` at 02:01 |
| Harvested cleans die in minutes | V6: pins dead in 43 s – 12 min | pins persist across restart; clean *rate* unaffected |

### 3.3 Step plan (each step has a pass gate; do not skip gates)
1. **Deploy the stall fixes (done):** recovery abort rule + `--recovery-max-ms` (V15),
   SIGKILL-exit + supply-loop success handling (V8), worker count = free slots and 15 s
   claim wait (V4), parallel pin health (V7). **Gate:** a healthy-network 30-min run
   with zero fetch cycles > 120 s; else inspect U1/U8.
2. **Guarantee fresh-supply buffer:** keep ≥ 100 k fresh lines (~2–3 h of screening)
   queued in `supply.txt` at all times; trigger fetch by backlog, not just by timer.
   **Gate:** over 30 min, `appendedTotal` grows ≥ 300 k while harvester never idles
   (screening rate stays ≥ 9 k/min). If not: enable/verify discovery (U5), raise
   link-slice, or add link sources.
3. **Guard against false-dead DNS windows:** add a watchdog — if a batch yields
   `quota = 0` and > 90 % dead, verify DNS (`dig @127.0.0.53`, `@1.1.1.1`) before
   consuming more supply; pause/advance-less rather than burning it. **Gate:** no
   10 k+ all-dead stretch without an explicit DNS alarm in the log.
4. **Measure a full hour:** run 60 continuous minutes; record screened, yield, cleans.
   **Gate:** ≥ 120 cleans in the hour, with screened ≥ 555 k (≥ 9.3 k/min).
5. **If yield < 0.14 /1k in step 4:** work on U3 (which slices yield), U5 (discovery),
   U2 (reset) before adding hardware; only then scale out (U7).

---

## Addendum (04:46 UTC) — V26–V30: marked direct path, DNS-over-TCP, post-switch yield

### V26 — "Network down" root cause: nft `inet sing-box` hijacks all unmarked traffic into Throne, whose path flaps
- `nft list table inet sing-box`: unmarked new TCP → `redirect to :38965` (ThroneCore); unmarked UDP/ICMP → nfqueue 100 (ThroneCore); mark `0x2023` → table 2022 → throne-tun; **mark `0x2024/0x2025` → returns early → main → eth0 direct**.
- Same-socket comparison 04:24–04:26: `0x2024` TCP OK to 1.1.1.1:443 and to Throne proxy server 91.107.148.78:45961 in every sample; marked full HTTPS = 200 in 0.4–0.5 s (example.com, raw.githubusercontent.com); unmarked + `curl -x 2080` + `curl` direct fail together in 30–60 s windows. Failure = Throne's outbound session, not ISP/link/router; DNS also rides on Throne (resolved upstream 172.19.0.2).

### V27 — Direct DNS-over-TCP works; local forwarder 127.0.0.1:5053 + resolved config
- Marked direct path: UDP/53 timeout, DoT 853 reset, DoH 443 wrong-version/reset, router DNS timeout; **TCP/53 to 1.1.1.1 / 8.8.8.8 / 9.9.9.9 = OK 0.08–0.16 s**.
- `egress-core/dns_tcp_fwd.py` (UDP 127.0.0.1:5053 → TCP/53 marked 0x2024), supervised service `dns-fwd`; `dig @127.0.0.1 -p 5053 example.com` NOERROR. systemd-resolved drop-in `/etc/systemd/resolved.conf.d/60-local-dnstcp-fwd.conf` (`DNS=127.0.0.1:5053`, `Domains=~.`) → `dig @127.0.0.53`/`getent` work while Throne is down.

### V28 — SO_MARK LD_PRELOAD shim → marked fetch works end-to-end
- `egress-core/so-mark.c` → `/home/gfardad/.local/state/egress-supply-loop/so-mark.so`; `fetch-subscriptions --mark 0x2024 --mark-shim <so>` runs curl under LD_PRELOAD; marked curl `--resolve` = 200 in 0.37 s while plain curl fails.
- Live (04:44): `done: 3670 alive / 1330 dead links, 3,047,359 unique configs` → +2,973 fresh appended; next cycle 23,560 fetched → +60 fresh. supply-loop primary fetch = marked (`--fetch-mark` default 0x2024); proxy 2080 / iface remain fallbacks.

### V29 — Harvester mihomo switched to routing-mark 0x2024 (8228) + DNS 127.0.0.1:5053
- Config verified in live `harvester/mihomo.yaml` (`routing-mark: 8228`, nameserver
  `127.0.0.1:5053` first). The routing-mark change is proven by the socket/mark tests
  in V26 (mark 0x2024 → main→eth0; HTTPS 200 vs unmarked timeout), NOT by a yield delta.
- Confound noted: the post-restart funnel `3,002 screened → 66 exits → 27 clean, 29 burned`
  (pool clean 27) happened right after a new 2,973-config slice was appended at 04:44 —
  and the pre-switch funnel at 04:33 already showed `quota=26 → 23 distinct exit IPs
  (19 burned, 0 clean)`, i.e. probes worked before the switch too (via Throne when up).
  Do not attribute the 27-clean burst to the routing-mark change; it is content-driven.

### V30 — resolved EMFILE stable after LimitNOFILE=65536; fwd-aware watchdog
- Drop-in `limits.conf` = 65536; EMFILE lines since the 04:17 restart: **0** (earlier 3,014 at 23:52, 715 at 04:10–11). Watchdog restarts resolved only if stub dead && forwarder (5053) answers; otherwise logs "upstream unreachable — not restarting".

### U-list statuses after this round
- U4 → addressed (V30); U8 → resolved (V26, Throne path not ISP); U14 → resolved (V26); U5 (discovery boost), U7 (multi-process), U11 (1500-sample slow-live) still open.


### V31 — DNS forwarder hardened: systemd unit + resolved FallbackDNS + watchdog start
- `dns-tcp-fwd` is now a systemd unit (`/etc/systemd/system/dns-tcp-fwd.service`,
  `Restart=always`, `RestartSec=1`), enabled; the OMP supervised `dns-fwd` service was
  stopped. Verified: `kill -9` of the unit's main pid → systemd restarted it
  (pid 1704039 → 1704392, is-active=active) and `dig @127.0.0.1 -p 5053` answered.
- resolved drop-in now: `DNS=127.0.0.1:5053`, `FallbackDNS=172.19.0.2`, `Domains=~.`
  (resolvectl: Global DNS 127.0.0.1:5053, Fallback 172.19.0.2).
- supply-loop watchdog: when stub AND forwarder are dead it runs
  `systemctl start dns-tcp-fwd` (unit self-restarts) and does not restart resolved.

---

## Addendum (13:03 UTC) — reboot recovery, URL-vmess claim bug, broker/systemd; path to 120 clean/h (V32–V34)

### V32 — Host reboot 12:06 UTC: OMP services dead, systemd dns-tcp-fwd survived; URL-style vmess `uriWithFragment` bug
- Reboot killed the OMP-supervised supply-loop (down ~6.5 h after 05:37; service record stale). `dns-tcp-fwd` (systemd) survived. Supply 600.7 MB, offset 523.8 MB; links cursor wrapped, fetch fresh ≈ 0 (dedupe exhausted: appendedTotal 1.93M; 183k–3.0M fetched/configs → 2–168 fresh).
- Resumed harvester stuck at offset 526,454,378: 100% claim errors `node cand-… not present in provider egress after refresh`. Root cause: `uriWithFragment()` (listener-manager.mjs) stripped the `#fragment` from URL-style `vmess://uuid@host:port?…` URIs (its `vmess://` branch assumed base64-JSON and returned `uri.slice(0,h)` in catch). mihomo names URL-style vmess from the fragment; stripped → garbage names ('', -01…), provider had 0 `cand-` names → every claim failed after 4 s poll, and each failure appended+PUT-refreshed the provider (11.7k-line file, ~3 verdicts/s).
- Fix (`6502860`): URL-style branch now returns `vmess://<body>#<nodeName>`. Verified with a throwaway mihomo: provider lists `cand-testurl1` for URL-style vmess with `#cand-testurl1`. After restart: `stream provider batch-load: 9410/9410 accepted`; provider 9433/9433 `cand-`; claims OK (0 claim errors in next batches).
- Note: that 22.5k-config URL-vmess block (offset 526.4–529.0 MB) is 100% dead (6720 screened, 0 live) — the supply tail starts with 22.5k url-vmess, 159k b64-vmess, 44k vless, 40k trojan (267k lines, 82 MB backlog).

### V33 — Throughput restored: --max-workers 64→1024; systemd units (Restart=always) for supply-loop + broker
- With `--max-workers 64` (my restart cmd) batches crawled ~11 verdicts/s (64 workers / 4 s probe timeout). With `--max-workers 1024` (slots 1024): 10k batch in 42–50 s → **180–240 verdicts/s = 650–850k screened/h**.
- New systemd units (all enabled, Restart=always): `supply-loop.service` (HOME=/home/gfardad, worktree, --slots 1024 --port-base 57000 --batch-size 10000 --max-workers 1024); `native-free-broker.service` (127.0.0.1:18790, controller 18893, secret from runtime.json, clean-pool, credential-db, --max-concurrency 64 — binary rejects 100 and has no --rate-rpm flag); `native-free-broker-mihomo.service` (was disabled; enabled). Kill -9 test on supply-loop: main pid changed, NRestarts=1, harvester restored 22 pins and resumed at committed offset (no skipped batch).
- After reboot the native-free broker (quota oracle) was down → all quota-stage verdicts `fetch failed` (clean=0). Once `native-free-broker.service` started at ~12:57: clean/burned verdicts resumed (funnel at 13:02:37: screened 161,304 → dead 159,072, dup 392, claimErr 385, quota 1,455, distinct exit IPs 462, **clean 19, burned 52**; clean 33 % of classified; clean 0.12/1k screened so far; burnQueue 1,930 retries at 90 s, 2 tries).

### V34 — Reaching 120 clean/h: math & levers (from measured numbers, 13:02)
- Measured capacity: ~700k screened/h (10k/42–50 s, 1024 workers/slots). Dead ≈ 98.6–99%; live quota reached ≈ 1.5–1.6/1k in steady state; distinct exits 462/161k = 2.9/1k (this supply richer in live exits than the 04:56 window).
- Yield measured: 04:56 window 34/119,373 = 0.285 clean/1k + quota-unknown retry convert ~13 % (V21); 12:49–13:02 window 19/161k = 0.12/1k (broker was down for the first 7 min; burnQueue retries still pending).
- Arithmetic: 120/h at 0.285/1k needs 421k screened/h (≈7k/min) → fits in 700k/h capacity (60 %). At 0.12/1k it needs 1.0M/h (above single process) → raise yield or double throughput.
- Bottlenecks & levers, in order:
  1. **Fresh content supply (binding):** fetch list exhausted (fresh ≈ 0–50 per 0.18–3 M fetched). Need new links: discovery (maxRepos 50→150+, maxSubs 300→1000, interval 6 h→1 h, extra seeds); current 46,665 links re-walk yields nothing new. Current backlog 267k lines (~82 MB, 20–22 min at 200/s) then fresh must come from discovery.
  2. **Screening throughput:** keep `--max-workers 1024`; if yield <0.18/1k add multi-process (U7) to exceed 1.4M/h.
  3. **Yield:** quota-unknown retry already 90 s×2 (1,930 queued) — fine as long as broker stays up; IPv6 share 21.2 % vs 15.1 % clean (V20); skip fully-dead slices by source (url-vmess block: 22.5k screened → 0 live; drop that source/link via appends.jsonl × funnel offset attribution).
  4. **Availability:** all four units now systemd + enabled/always-restart (previous outage 05:37–12:16 = 0/h).

---

## Addendum (13:36 UTC) — PR #209, retry interleaving, massive discovery expansion (V35)

### V35 — PR + source expansion to feed 120 clean/h
- PR: https://github.com/jasonxu114514/opencode2api/pull/209 (fork GFardad/opencode2api → upstream main, branch `feat/egress-observability`, 116 commits). `node --test egress-core`: 134/141 pass; 7 pre-existing failures (6 pool-scaler tests + 1 seam guard) unrelated to the branch tip's fixes.
- Advisory fixes (commit `dde37ef`):
  - `harvester.mjs` stream loop: retry-queue and due burn-queue batches now run BEFORE the fresh read each iteration (previously both sat after `continue`s and only executed at supply EOF → 1,930-entry burnQueue starved while the tail was non-empty). Verified: `burn-requeue batch: N due exit(s)` now appears between fresh batches (13:33:45, 13:34:58).
  - `discovery/scrape.mjs`: GitHub repo search now `per_page=100` + pagination (`--search-pages`, default 2), 22 broad queries, sorted by recently updated, and returns partial results when rate-limited (HTTP 403/429 no longer drops found repos). `--seeds` wired from supply-loop (`--discovery-seeds`, default `$stateDir/discovery-seeds.txt` or repo `egress-core/discovery/seeds.txt`).
  - `supply-loop.mjs`: after discovery appends links, fetch cursor jumps to the first new link (`e753d14`); systemd `supply-loop.service` flags raised: `--discovery-max-repos 900 --discovery-max-subs 8000 --discovery-concurrency 32 --discovery-search-pages 1 --discovery-interval 1800000 --link-slice 4000 --fetch-concurrency 32 --fetch-timeout 8000 --cycle-interval 60000` (+ `--slots 1024 --max-workers 1024`).
- Source expansion:
  - GitHub search (1346 repos found, 1047 active since 2026-11-20) → filtered seeds file with **490 active repos** (`egress-core/discovery/seeds.txt`, also copied to state dir).
  - First big scrape (600 repos, 4000-sub cap, concurrency 32): 561 READMEs → **7,483 candidate subscription URLs** → 4000 attempted → **1,536 valid providers** (vs 384 before), **1,090,360 proxies** reported (top providers 29,325 / 17,947 / 17,922 / 17,116), links.txt 58,238 → 58,887 lines (+649 new unique subscription links; skipped 3,483 candidates → next run with max-subs 8000 covers them).
  - Search API hit HTTP 403 (unauthenticated rate limit) after ~10 requests — rate-limit-tolerant path now keeps the partial set.
- Fresh flow resumed: slice 23k–27k re-fetch: 279,211 configs → **+9,330 fresh** (funnel: screened 9,324 → clean 9, burned 5, quota 16, exit IPs 16); new-links slice (649 links): 97,133 configs → **+9,637 fresh** (funnel: screened 9,612 → clean 0, burned 15, quota 25, exit IPs 24). Combined clean ≈ 0.48/1k, burned 1.06/1k, quota ≈ 2.1/1k; yield varies strongly by source slice.
- Throughput: fetch 4,000-link slice ≈ 73 s; walk of 47,314 links ≈ 12 slices ≈ 25–30 min. **RETRACTED by V36:** the 9,330 / 9,637 fresh slices were outliers; steady slices yield 0–1.8k fresh → ~30–90k fresh/h, ≈ 20–40 clean/h, NOT 110/h. 120 clean/h sustained is NOT yet proven.

### V36 — 120/h verdict: NOT proven sustained (V35 projection retracted); fresh-rate measurement & gap
- Question: did we prove 120 clean/h? **No.** Proven pieces: screening capacity 650–850k/h (10k batch / 42–50 s at 1024 workers/slots); burst clean rate (140 valid clean verdicts in 28 min, 04:42–05:10 ≈ 300/h; 9 clean in 39 s from one fresh slice); fresh-slice yield 0.3–0.96 clean/1k (small samples). NOT proven: sustained 120/h.
- Measured since the 13:26Z fixes:
  - Clean verdicts: hour 13 (13:00–13:41) = **26 cleans ≈ 38/h**; since 13:26 restart: 10 clean / 25 burned / 21 quota-unknown / 15 claimErr / 20,212 exit-ip dead (~10 clean/15 min ≈ 40/h).
  - Fresh appends per slice (appends.jsonl): 13:31:30 slice 23000→27000: 279,211 fetched → **+9,330**; 13:34:42 27000→31000: 279,211 → 0; 13:34:58 new-links (649 links): 97,133 → **+9,637**; 13:38:50 0→4000: 300,954 → **+1,813**. The two ~9.5k slices are outliers; regular slices ≈ 0–1.8k → sustained fresh ≈ 30–90k/h, not 230k/h.
  - Arithmetic: 120/h ÷ 0.48 clean/1k = **250k fresh/h** required. Observed ~40/h ⇒ ~3× fresh shortfall.
- Actions to close gap (commit `a4cfd13`): seeds = ALL 1,047 active repos (was 490); unit: `--discovery-max-repos 1100 --discovery-max-subs 12000 --discovery-concurrency 64 --fetch-concurrency 48 --cycle-interval 30000`; next discovery due ~13:59:53Z (last 13:29:53) validating up to 12,000 candidate subs (first pass skipped 3,483 of 7,483).
- Pending measurement: fresh total over one full 12-slice pass (appends.jsonl) after the discovery refresh; target ≥250k fresh/h sustained + clean ≥120/h over a 60-min window before claiming 120/h.

---

## Addendum (14:12 UTC) — 250k fresh/h: measured pass, discovery config-ingest, fixes (V37)

### V37 — Fresh rate measurement & levers to reach/sustain 250k fresh/h
- Measured full pass over usable links (13:31:30–14:00:38Z, 29.1 min, 12 slices, 47,314 links): **174,471 fresh** → **≈360k fresh/h** (bursty: slice 32k–36k alone yielded 99,542 fresh = 57 %; slices: 9,330 / 0 / 9,637 / 1,813 / 169 / 17,217 / 414 / 8,217 / 8 / 10,636 / 99,542 / 10,161 / 0 / 1,175 / 6,152). Including the discovery cycle at 14:11: **195,143 fresh in 40.2 min ≈ 291k fresh/h**.
- Discovery run #2 (14:01–14:11Z, 1,047 seeds, 1,100 repos, 12,000-sub cap, conc 64): **3,195 valid providers** (was 1,536), **+743 new links** (usable 47,314 → 48,057), `links.txt` grew again. First test of `--emit-configs` ingest (new): 501,982 materialized validated configs → **8,197 fresh** appended directly (`appends.jsonl` linkCursor="discovery") + new-links slice fetch (743 links → 64,742 configs) → **12,475 fresh** = 20,672 fresh in 15 s. Next discovery has `--timeout-ms 8000` (previous scrape blocked the producer loop ~10 min).
- Restart-skip bug fixed twice: (a) `linkCursor` committed only after fetch/append (`6a5a4a7`); (b) non-zero/killed fetch no longer reads a stale snapshot or advances cursor — slice retries instead (`052c734` + follow-up).
- Levers to SUSTAIN ≥250k fresh/h:
  1. Walk speed: fetch conc 48→64, link-slice 4000→8000, cycle 30 s→10 s → shorter pass → fresh/h scales with pass frequency.
  2. Discovery cadence & scope: 30-min runs now inject materialized configs (+~8k fresh after 2.1M dedupe) plus new links (+743 → +12.5k fresh first pass); raising discovery freq (15 min) & async discovery (non-blocking) doubles this.
  3. Link universe growth: 3,195 providers now; more active repos/seeds (1,047) and optional GitHub token (unauth search 403s after ~10 req/min) or code search.
  4. Hot-lane fetch of high-churn top aggregators (the 32k–36k slice produced 99.5k fresh = big-update sources) every 5–10 min instead of full pass (~30 min).
  5. Telegram channel mining: t.me is blocked on the direct path but reachable via Throne proxy `127.0.0.1:2080`; links.txt already has 35 t.me channel URLs, sample pages carry 40–56 config URIs each — a continuous independent source.
- Clean yield caveat: funnel 13:50:59–14:11:00: screened 121,152 → clean 28, burned 81, quota 118, 112 distinct exit IPs → 0.23 clean/1k (~84 clean/h at that yield; the fresh slice 32k–36k is large but dead-heavy). 250k fresh/h at 0.48 clean/1k ⇒ ~120 clean/h, but current mixed-content yield must hold ≥0.48/1k.

### V38 — Combined verdicts: hot-lane + Telegram + discovery ingest live; bottleneck is clean yield
- Live combined stack (commit `85f6f06`, unit restarted 14:28:36Z): walk + hot-lane (`--hot-interval 120000 --hot-slices 6`, ranks 4000-link slices by appends.jsonl fresh yield and re-fetches top slices), Telegram miner (`egress-core/telegram-mine.mjs`, 40 channels via proxy 2080, every 5 min), discovery materialized-config ingest (`--emit-configs`, 3195 providers, 1047 seeds, 12000 subs, 8s timeout), fetch conc 64, cycle 10s, 1024 workers/slots, retry/burn interleave, cursor fixes live.
- Verdicts: hot-lane PASS — first hot re-fetch (slice 28k–32k) 767,400 configs fetched → **+24,961 fresh** in 60 s; walk slice 32k–36k gave +47,263 fresh. Telegram PASS — 40 channels → 27 pages → 518 supported configs → **+124 fresh** in 7.5 s. Discovery ingest PASS — 501,982 materialized configs → +8,197 fresh, +743 links. Fresh since 14:00: **105,818 in ~32 min ≈ 198k/h** (bursty). Cursor-fix live since 14:28:36 restart.
- CLEAN YIELD FAIL (the remaining blocker): hour 14 = 22 clean in 32 min (~41/h); funnel 14:28:36–14:31:42: screened 34,930 → 9 exit IPs tested → **9 burned, 0 clean**; 14:12–14:22: 4 clean vs 226 burned (2% clean share). Diagnosis: burned-IP saturation — fresh configs surface exit IPs that are already quota-exhausted globally (dead-heavy big slices: 32k–36k 99.5k fresh → 10 clean / 89.8k screened = 0.11/1k; 40k–44k ~0; vs 23k–27k 9/9.3k = 0.97/1k, 45k historical 7.8/1k).
- Next: hot-lane ranked by clean-per-1k (funnel-offset × appends mapping) instead of fresh; quarantine zero-clean slices (32k–36k, 40k–44k); measure Telegram batch yield; target ≥0.48 clean/1k at ≥250k fresh/h.

### V39 — Stability push: recheck experiment, source expansion, honest 120/h status
- Recheck queue added to harvester (re-test dead configs bypassing hashLog, 6s probe; `<harvestDir>/recheck.txt`; commit f953f9c after fixing a missing `path` import). Experiment: 2,000 random "dead" configs re-tested → confirmed 1,995: **dead 1,971 (98.6%), dup 20, 4 exit IPs (4 burned, 0 clean)**. Dead pool revival ≈ 0.2% exits, 0 clean ⇒ rechecking the 1.98M dead log is NOT a clean-IP source.
- Source expansion: multilingual GitHub search queries + per-30-min rotation (`963d2ef`: 19→45 queries incl. zh/ru/fa, unauth search ~10 req/run); Telegram channels snowball-crawled 40→83, poll every 2 min (`--telegram-interval 120000 --telegram-concurrency 12`). Telegram polls: 705 configs / 0 fresh (unchanged pages); discovery run 14:56 exit=1 (old instance) then lastDiscovery=14:56:50; fresh from discovery/telegram ≈ 0 (universe saturated).
- Live fresh/clean (14:50–15:09Z): walk slice 28k–32k burst +47,206 fresh at 15:06 → screened 22,002 → dead 21,679, dup 304, 19 exit IPs → **17 burned, 0 clean** (dead-heavy). Earlier hot-lane small fresh (684 screened) had yielded 9 clean / 16 burned. Hour totals: 13h 45 clean, 14h 43 clean, 15h 8 clean (first 9 min). Current rate ≈ **45–60 clean/h**; stable 120/h **NOT achieved**.
- Combined blocker: source saturation (2.25M seen configs; discovery materialized 726k → 252 fresh) + burned-IP saturation on big aggregator bursts (fresh bursts are dead/burned-heavy) vs high-yield tiny hot-lane refreshes (~200 fresh/refetch).
- Next options to actually reach 120/h: (a) more high-yield source streams (larger Telegram graph / new code-search with token / new daily feeds), (b) screen hot-lane slices with clean-yield ranking + skip zero-clean walk slices, (c) relax dead classification & recheck at scale only if revival proves >2%, (d) horizontal fresh hunting: second discovery loop on a different network/proxy path.

### V40 — Fix: rotated search results were dropped by seed-first repo slicing
- Advisory finding confirmed: `scrape.mjs` appended search-found repos AFTER seeds (1,047 + 20 builtins), then `repos = repoList.slice(0, maxRepos)` with `--discovery-max-repos 1100` → only ~33 search repos survived (the tail). Rotated multilingual queries were effectively inert.
- Fix (`a2040b2`): search-found repos are now collected FIRST with their own budget (`--search-repos`, default 200; supply-loop `--discovery-search-repos`), then seeds/builtins fill the remaining `--max-repos`; report adds `counts.searchRepos`. Unit: `--discovery-max-repos 1900 --discovery-search-repos 800` (8 rotated queries × 100 per run before the unauth 10-req/min 403; 800 search repos + 1,067 seeds/builtins = 1,867 ≤ 1,900), so every discovery run exercises 8 new rotated multilingual queries and validates their README candidates first (search repos come before seeds in candidate order).
- Verified with a scratch scrape (`--max-repos 60 --search-repos 40 --search-pages 1 --max-subs 2`): report `counts.searchRepos = 40` (previously 0 when seeds already filled max-repos), 2 providers / 18,034 proxies. Service restarted 15:16Z with the new unit; next discovery ~15:26:50Z will run with rotated queries + search priority.

### V41 — Search-priority + per-run rotation verified; 120/h still not stable
- Search-priority fix works: discovery runs now report `searchRepos` 550 (15:34) and 472 (16:05); valid providers **4,015** / **3,959** (vs 3,270 before), totalProxyCount ~1.74–2.09M, +570 new links at 15:34 (their first fetch yielded **+6,523 fresh**) and +15 links at 16:05.
- Per-run rotation (`--search-rotation`, loop.discoveryRuns counter; 8 queries/run) + `--discovery-interval 900000` + `--discovery-max-subs 13000` deployed (`b6e650a`, `4aa0735`). Run 16:05: 12,264 candidates attempted (0 skipped), 3,959 valid, **+3,264 fresh** materialized configs (vs 252/577 in earlier runs — rotation surfaced new providers).
- Discovery runtime 7.5 min (15:58:22→16:05:56) at 13k subs / 8s timeout / concurrency 64 — blocks the producer loop ~50% at 15-min cadence; should cut max-subs/timeout or run async.
- Fresh/clean: slice 28k–32k walk burst at 15:58 gave **+36,863 fresh** → funnel 36,885 screened: dead 36,426, dup 408, quota 45, exits 37 → **clean 10, burned 28** (0.27 clean/1k). Slice-yield now: slice 4000=6.48 clean/1k, 0=2.6, 16000=1.02, 8000=0.98, 40000=0.79, 44000=0.70, 32000=0.5, 28000=0.10 (dead-heavy though big fresh producer).
- Clean totals: hour 13=45, 14=43, 15=46, hour 16 first 6 min=7 (≈70/h pace, small sample). **Stable 120/h NOT achieved yet** (~45–70/h).
- Gap: need ~2.5×. Levers: bound discovery runtime (<3 min) or async; concentrate harvester on clean-ranked hot slices + skip 0.1/1k dead-heavy walk bursts; add fresh sources (more rotated search runs without blocking, code search with token, bigger Telegram graph).

### V42 — runNode SIGKILL heuristic fixed (fatal no longer looks like success; stdout captured)
- Advisory confirmed: `runNode()` captured stderr only and `/done: |free-egress: /.test(tail)` matched `free-egress: fatal: opts is not defined` → resolved 0 (`discovery: scrape exit=0 providers=4015` from stale report) and supply-loop still advanced `lastDiscovery` + `discoveryRuns` (wasting a 15-min slot and a rotation range). Also a clean scrape with empty stderr (success summary goes to stdout) resolved 1.
- Fix (`d27d64b`): capture BOTH streams; `fatal = /fatal:/i` in either; SIGKILL accepted only when `!fatal` and stdout matches `^free-egress: \d+ providers, ` or `"skipped":true` (or stderr matches `done: N alive / M dead links`); log stdout summary on success, both tails on failure. Discovery: fallback via proxy/iface also on non-zero exit; on failure keep rotation slot (don't increment `discoveryRuns`) and retry in 2 min (`lastDiscovery = now - interval + 120000`).
- Unit `--discovery-max-subs` reduced 13000 → 9000 to shorten scrape blocking.
- Verified live on the `--if-needed` skip path (stdout JSON captured & recognized): journal `scrape.mjs: {"out":...,"skipped":true,...}` + `discovery: scrape exit=0 providers=3959`. Real success/failure paths will log the stdout summary / both tails on the next full run (~16:29Z; report from 16:05:54 must age past the 15-min min-interval).

### V43 — Zero-clean walk skip with cooldown re-probe; atomic scrape writes; discovery stdout summary verified live
- `supply-loop.mjs`: walk skips slices flagged zero-clean in `slice-yield.json` (`screened ≥ 3000 && clean == 0 && burned ≥ 3`) with a **cooldown** (`--slice-recheck-ms`, default 90 min): `loop.sliceRecheckAt[sliceStart]` is stamped when skipped or fetched, a slice is re-probed once after the cooldown, and if every slice is zero-clean the oldest marker is re-probed so the walk never stalls. Fixes the frozen-stats exclusion trap (a skipped slice produces no appends, so its stats would otherwise never refresh).
- `discovery/scrape.mjs`: `emit-links` (links.txt), `emit-configs` (configs.txt) and `report.json` now use `writePrivateFileAtomic` (same-dir temp + `rename`) so a concurrent reader can never see a truncated/partial file — prerequisite for async discovery (not yet implemented).
- Verified live at 16:37Z: new `runNode` heuristic logged the scrape **stdout** summary — `scrape.mjs: free-egress: 3688 providers, 1318434 proxies (5312 rejected)` → `discovery: scrape exit=0 providers=3688`; discovery: repos 1329 (searchRepos 435), candidates 14,437, attempted 9,000 (5,437 skipped by max-subs cap), valid 3,688, **+685 links** (usable 48,656→49,341), **+9,692 fresh** materialized configs, new-links slice 685 links → 33,166 fetched → **+9,286 fresh** in 8 s. Then walk resumed at cursor 0 (no zero-clean slice reached yet in this pass; skip logic will fire on slices 20000/24000).

### V44 — Public SOCKS5/HTTP proxy lists: viable new IP population (3.75 clean/1k); combined deployment
- Pilot A (TheSpeedX + monosans socks5/http, 2,400 proxies re-tested): 2,179 dead (90.8%), 3 dup, **218 live exits (9.1%)**, quota reached 218 → **9 clean, 105 burned, ~104 quota-unknown** ⇒ **3.75 clean/1k** (vs 0.1–0.9/1k for v2ray slices). KEPT.
- Pilot B (proxifly `all` socks5/http, 10,000 proxies): 10,008 dead (97.4%), 169 exits (1.7%) → **0 clean**, 79 burned ⇒ EXCLUDED.
- Deployment (`e84f579`): `harvest-ingest` allowlist adds `socks5`/`http` (14/14 tests pass; fixture updated); new `egress-core/proxy-lists.mjs` fetches 6 list URLs (TheSpeedX socks5/http, monosans socks5/http, vakhov socks5/http) → 5,734 unique proxies; supply-loop runs it every 10 min (`--proxy-lists-interval`) and appends digest-deduped proxies (`proxylists: exit=0 2008 fresh of 5734`). Discovery materialized-config ingest gated OFF by default (`--discovery-config-ingest` to enable; 0 clean/13.8k verdict). Hot-lane alternates clean-yield and fresh-churn rankings (`hotMode`; verified `fetch [hot-fresh]: … cursor 0`).
- Live after restart 17:27:51Z: fresh since 17:27 = **34,959** in 4.6 min (proxylists 2,008 + hot:0 9,671 + slice 8k–12k 23,280); funnel screened 20,445 → exits 67 → **clean 9, burned 28** (0.44 clean/1k); pool clean **42** (up from 38); hour 17 = 28 clean in first 32 min (~52/h pace). Still not 120/h; proxy lists + churn alternation are the newest levers.

### V45 — Fresh-churn hot lane cooldown (no re-pick of just-fetched slice); walk zero-clean skip verified live
- Advisory confirmed: `computeFreshHotStarts` ranked by last-2h fresh sum without excluding recently fetched slices → log showed `fetch [hot]: cursor 0` (17:27:58, +9,671 fresh) then `fetch [hot-fresh]: cursor 0` again at 17:31:22 (same slice 3.4 min later).
- Fix (`68367b2`): `computeFreshHotStarts` tracks each slice's latest fresh-append timestamp and filters slices with `now - lastTs < --fresh-churn-cooldown-ms` (default 10 min); if no eligible slices remain it returns [] and the caller falls back to the clean-yield ranking.
- Verified by replay on live appends (17:36Z): eligible fresh-churn order = 28000 (70,382 fresh, 68 min), 4000 (15,428, 11.3 min), 48656 (9,286, 57.5 min), 48071 (6,523, 120 min), 40000 (691, 24 min); recently fetched 8000 (1.2 min), 0 (3.6 min), 16000 (0.3 min), 12000 (2.6 min), 44000 (9.8 min) excluded. Next hot-fresh selection rotates to slice 28000 (or next eligible after its walk fetch at 17:37:46).
- Walk zero-clean skip also fired live: `fetch: skipped 1 zero-clean slice(s) (cooldown 90m)` then `fetch: 4000 links from cursor 24000 -> 28000` (slice 20000 marked in `loop.sliceRecheckAt`, 90-min re-probe armed).

### V46 — Fresh-churn cooldown also stamps zero-fresh fetches
- Advisory confirmed: `computeFreshHotStarts` only updated `lastTs` for rows with `fresh > 0`; a churn refetch returning 0 fresh (e.g. hot:12000 fresh 0 at 17:40:18, walk 36000 fresh 0 at 17:43:13) didn't start its cooldown and could be re-picked next hot-fresh turn.
- Fix (`69faae5`): record `lastTs` for every appends row with numeric `sliceStart` before the fresh filter; only fresh>0 rows contribute to `byStart` (2h sum).
- Replay on live appends (17:46Z) with fix: slice 12000 (zero-fresh fetch 7.9 min ago) → cooldown; slice 28000 (77,534 fresh 9.2 min ago) → cooldown (eligible after 10 min); eligible order: 8000 (12.8m), 4000 (22.9m), 0 (15.2m), 16000 (11.9m), 24000 (10.6m), 44000 (21.4m), 40000 (35.6m). Service restarted 17:48:31Z (discovery re-run started).

### V47 — Wiring the clean-exit pool into the native-free router (local OpenAI-compatible endpoint)
- **Gap found:** `native-free-broker.service` (the router at 127.0.0.1:18790; OMP `free-pool` provider) ran a Dec-16 binary (`~/.cache/museprobe-src/native-free`) built before the v2 clean pool / per-node `proxy` support. With the harvester's pool (`clean-exit.json` entries carry `proxy: socks5h://127.0.0.1:<slot>` bound to harvester mihomo listeners), `/healthz` showed `status=degraded, pool_ok=false, clean_nodes=0` — the router could not see the clean exits; only the harvester's per-request `X-Native-Proxy` judge path worked.
- **Wiring shipped:**
  - Rebuilt `providers/opencode/native-free` from current source → `/home/gfardad/.local/bin/native-free`; raised `--max-attempts` validation cap 20→64 (`07e434c`) and set the service to `--max-attempts 48` (harvester pins ≤48 clean exits).
  - Unit `/etc/systemd/system/native-free-broker.service`: `--listen 127.0.0.1:18790 --clean-pool /home/gfardad/.local/state/native-free/clean-exit.json --credential-db /home/gfardad/.local/share/opencode/opencode.db --body-template <repo>/providers/opencode/native-free/official-body.json --model deepseek-v4.1-flash-free --max-concurrency 64 --max-attempts 48 --state-file /home/gfardad/.local/state/native-free/broker-state.json --timeout 180s`. Controller/secret removed from argv (per-node proxy mode needs no global selector; no secret in `ps`).
  - Router path per request: `candidateNodesLocked` re-reads `clean-exit.json` on every lease acquire; in proxy mode (`node.Proxy != ""`) `acquireLeaseForLocked` picks the **least-refs clean exit** among rotated candidates (no global `ofm-outlet` selector lock), dials it via a per-node `httpx.BunTransport` through its `socks5h://127.0.0.1:57xxx` slot, pins the client session to that exit for 1h, rotates on 429/failure, and persists `quotaUntil` burns in `broker-state.json` (v2).
  - Local OpenAI-compatible endpoint: `http://127.0.0.1:18790/v1` — `GET /v1/models` (`deepseek-v4.1-flash-free`, `muse-ember-1.1-free`), `POST /v1/chat/completions` (SSE `text/event-stream` pass-through for `stream:true`; collapsed `chat.completion` JSON for `stream:false`), `GET /healthz`, `GET /metrics`; response headers `X-Native-Node`, `X-Native-Exit-IP`, `X-Request-Id`.
- **Verified:**
  - Broker active after restart; `/healthz` → `status=ok, ready=true, pool_ok=true, clean_nodes=44, clean_nodes_by_model{deepseek=44,muse=0}` (was `degraded, pool_ok=false, clean_nodes=0`).
  - Four clean slot proxies resolve their pool exit IP via ip-echo: 57020→103.237.103.102, 57021→2001:41d0:342:1300::, 57022→2600:1f16:12b4:5300:54ae:1543:1ef4:1961, 57023→216.106.178.233.
  - Harvester quota-oracle path (`X-Native-Proxy`) still works through the rebuilt broker: verdicts/burned and funnel counters continue (funnel quota 863→891, burned 738→760 across 20:07–20:17).
  - **Router now walks the whole pool:** one pool-routed request (no `X-Native-Proxy`) attempted **41 distinct clean exits** (`attempt=1..41`, 72.3 s), each answering `429 FreeUsageLimitError`, burning them into `broker-state.json` (43 `quotaUntil` entries until ~02:04Z) and then returning the upstream 429. `/metrics`: `requests_total=43, upstream_quota_exhausted_total=73, node_rotations_total=42` right after the walk.
  - Slot-proxy streaming itself was proven earlier via the judge-style `X-Native-Proxy` path: slot 57048 at 19:50:32Z → HTTP 200 `text/event-stream`, 16 SSE chunks + `data: [DONE]`, `reasoning_content` + `content`; second request on same exit 200 (19:50:34Z).
- **Capacity reality (not a wiring fault):** every clean exit in the pool was quota-exhausted at 20:04–20:05Z (incl. the two cleans verified 20:00:30/20:01:34Z); afterwards 0 clean verdicts through 20:20Z (funnel clean=55 flat; ~28 quota probes all 429; fresh supply append 1–3 per fetch). Clean pool shrank 44→39 as `pin health` released dead pins. A systemd transient watcher (`wired-watch`, logs `/run/wired-watch.log`) is polling `clean-exit.json` to fire one router request the moment a new clean exit lands, to capture a pool-routed streaming 200.

### V48 — Router (:8795, OpenAI/Gemini-compatible) wired to the harvester's live clean-exit pool
- **Router found:** `providers/opencode/server.mjs` (`OpenCodeRouterServer`, listen 127.0.0.1:8795, OMP `oc2api` provider with `apiKey: asd`) existed only as ignored/untracked files in the egress-slots worktree; its old `cli.mjs serve` stack needed its own 5-stage pipeline + netns slots + managed broker (dead/never ran). It picks exits via an `admission` (`servingPool` ExitFlow + `SessionAffinityManager`) and calls `providerUrl` with `X-Native-Proxy: <exit.proxyUrl>`.
- **Wiring shipped (`d0fb74b`):** copied router modules into `providers/opencode/` (`server.mjs`, `admission.mjs`, `affinity.mjs`, `adapter.mjs`, `gemini.mjs` + tests) and added:
  - `live-pool-admission.mjs` (`LivePoolAdmission`): mirrors **every** clean entry with a `proxy` from the harvester's `clean-exit.json` into an ExitFlow serving pool (buffer 64 > harvester's ≤48 pinned slots); resyncs every 1s + on acquire/status; tracks add/remove/rebind (slot change), TTL refresh, dedupe by IP/model; `report(exhausted)` removes + burns exit for `Retry-After` (fallback 1h) persisted in `router-state.json`; `rate-limited` cools in place; `ok` counts success.
  - `router.mjs` launcher: builds `LivePoolAdmission` + `OpenCodeRouterServer` (provider_url → rebuilt native-free broker `http://127.0.0.1:18790/v1/chat/completions`, api_key `asd`, max_attempts 12, acquire timeout 15s, request timeout 240s) with `/healthz`, `/status` and optional status file; no netns/slots/managed broker.
  - `live-pool-admission.test.mjs`: 7 tests (filtering/dedupe, mirror add/remove/rebind, exhausted burn + persisted reload + re-admit, rate-limit cooldown recovery, full router failover/stream/SSE/auth/healthz integration). Full router test set: 26 pass.
- **Deployed:** `opencode-router.service` (enabled, active) → `/usr/bin/node .../providers/opencode/router.mjs --config /home/gfardad/.local/state/native-free/router.config.json`; config `listen 127.0.0.1:8795`, `clean_pool_file .../clean-exit.json`, `provider_url http://127.0.0.1:18790/v1/chat/completions`.
- **Verified live:**
  - `/healthz` → 200 `{"ok":true,"cleanExits":38,...}` (38 clean pool entries mirrored); `/v1/models` with `Bearer asd` returns broker model list; without key → 401.
  - Streaming request via router: HTTP 200 `text/event-stream`, `X-Egress-IP: 2001:41d0:342:1300::`, `X-Session-ID`, 9 SSE chunks + `[DONE]`, usage `billing_source:"free"`.
  - 5 distinct conversations → 5 distinct clean exit IPs (2600:1f14:…, 2603:c020:…, 2600:1f16:…, 216.106.182.141, 2600:1f11:…), all 200; affinity `uniqueIpAssignments: 11/11`.
  - Failover live: 15 requests → 15 ok, 5 upstream 429s answered `exhausted` (ips 172.235.182.106, 20.98.234.24, 2a05:d012:…, …) → router retried another exit and succeeded (`retriesTotal: 5`, `burning: 5`). One streaming request took 7.4s with 5 retries then streamed 200 via `X-Egress-IP: 38.64.138.110`.
  - Broker journal confirms router requests traverse the harvester slot proxies (`chat request completed ... node=socks5h://127.0.0.1:57029/57022/57028/57038`).

### V49 — Free quota returns (supersedes V22 “no reset”); broker quota burn now honors Retry-After
- All 41 clean exits 429'd at 20:04–20:05Z; by 20:29–20:35Z clean exits again returned 200 (router served 11 distinct exits), and new clean verdicts resumed (20:29:15, 20:31:25, 20:34:36Z). V22's single-exit "no reset at retry-after" no longer holds; per-IP quota is recoverable.
- **Broker fix (`d2e4cd8`):** `burnQuotaLease` now burns a quota-429 exit for the upstream `Retry-After` (floor 10m, never beyond the clean TTL) instead of `max(TTL=6h, Retry-After)`. New test `TestQuotaBurnHonorsRetryAfterWithinTTL`; native-free tests all pass.
- Cleared stale 6h `broker-state.json` (all 43 entries had been 6h burns; backup kept) and rebuilt/restarted broker. Direct 18790 pool request then rotated past 34 exhausted exits (`burned: 34`, new state entries 21:39–21:54Z ≈ Retry-After 1h) and streamed HTTP 200 via `X-Native-Exit-IP: 38.91.100.42`, `X-Native-Node: cand-ffdb85bcbd174986` (10 chunks + [DONE]).
- Independent live capture: a watcher fired at 20:29:17Z on the fresh clean verdict `cand-a66ff508f1fe7582` (slot 57004, exit 38.114.121.13) → direct 18790 request HTTP 200 streaming 3570 bytes + [DONE] with `X-Native-Exit-IP: 38.114.121.13` — full harvester→pool→broker→slot→opencode.ai→SSE chain proven.
- **Local endpoints now wired:** `http://127.0.0.1:8795/v1` (opencode router, auth `Bearer asd`, OpenAI + Gemini routes, uses all live clean exits with per-session distinct-IP affinity + failover) and `http://127.0.0.1:18790/v1` (native-free free-pool broker, no local auth, uses the same clean pool directly). Both read the harvester's live `clean-exit.json`; old 8790/8795-serve stack retired.

### V50 — 100 RPM × 5 min benchmark (500 requests) on the wired router (:8795) — NOT sustained
- **Run:** 2026-12-24 20:50:02–20:55:17Z; 500 streaming requests (`deepseek-v4.1-flash-free`, `max_tokens 64`, unique prompt per request → unique conversation/exit), scheduled every 0.6 s (100 RPM) for 299.4 s; wall 314.4 s; raw JSON `/tmp/bench-100rpm-5m.json`.
- **Outcome:** 90×HTTP 200 (18.0%), **0×429**, 410×HTTP 503 (`no verified clean exits available`), 0 network. Successes = requests #0–#89 (scheduled t=0…53.4 s, ~100 RPM held for **~54 s**); first 503 at t=54.0 s. 410 503s all waited the 15 s `acquire_timeout_ms`.
- **Pool consumption:** 36 ready clean exits at start (41 clean in pool, 5 already burned) → 31 distinct exits served the 90 OKs (28 exits ×3 req, 3 exits ×2 req); 44 burned by end, 0 ready. 3 fresh clean verdicts arrived during the run (20:50:49–51Z: 66.163.122.94, 23.154.136.117, 38.64.138.224) and were consumed in the flood; no further replenishment before end.
- **Latency (client):**
  - 200 (n=90): TTFT mean 3099 / p50 2270 / p90 4450 / p95 7041 / max 23606 ms; E2E mean 3317 / p50 2485 / p90 4725 / p95 7198 / max 23616 ms; decode (first→last token) mean 184 / p50 124 / p90 376 / p95 601 / max 1579 ms; 8/90 had TTFT>5 s (reroutes).
  - 429: n=0.
  - non-200 (410×503): mean 15266 / p50 15021 / p90 15041 / p95 15042 / max 26202 ms.
- **Tokens:** 3057 completion tokens total, avg 34.0/ok (25.1 reasoning + 8.9 content; p50 31, max 127). Per-request decode rate mean 227 / p50 242 / p90 300 / p95 366 / max 460 tok/s (n=81); aggregate decode 184 tok/s; wall-clock 9.7 tok/s (314 s) / 10.2 tok/s over 300 s.
- **Inner attempts (broker journal `stream=true` in window):** 149 attempts = 90 completed 200 + **57 internal 429** + 2 internal 502 — all rerouted, 0 surfaced to client. Inner 200 attempt duration mean 2707 / p50 2399 / p90 4334 / p95 5195 / max 7711 ms; inner 429 time-to-429 mean 2341 / p50 1572 / p90 4312 / p95 6377 / max 21813 ms; inner 502 n=2 mean 10399 ms. Router `upstream429` delta 57 ✓, `retriesTotal` 59 = 57+2 ✓. Router status `requestsOk` delta 67 vs 90 client-200 (23 streams where the bench client cancelled at `[DONE]` before router's res.end() → counted failed; client received complete streams incl. usage).
- **Verdict:** cannot sustain 5 min @ 100 RPM today. Limit = clean-exit quota supply: each clean exit yields ~2–3 requests before 429 exhaust; a single 5-min burst needs ~170 quota-live exits (500 exit-uses at 3 req/exit); steady-state sizing (resident vs fresh) is in V51. Router rerouting itself works (all 59 internal failures absorbed); when the pool is empty it returns 503 after 15 s (never 429).


### V51 — Correction: steady-state capacity math distinguishes resident clean exits from fresh verdicts
- **Correction (from review):** V50's "~33 fresh quota-live exits/min" cast the 5-minute burst requirement as a fresh-arrival rate. That is wrong for steady state: an exit that is 429-burned for `Retry-After` (~1h) is re-admitted by both `LivePoolAdmission.sync` and the broker after the burn expires, as long as its clean-exit.json entry is still inside its **6h TTL** (`ttlMs = 6h` in `harvester.mjs:589`). So a clean exit recycles multiple quota windows before expiring.
- **Target for 100 RPM sustained (6000 req/h):**
  - at ~3 served requests / exit / quota window (~1h): **~2,000 resident quota-live clean exits**;
  - with only TTL expiry (6h): fresh replenishment = 2000/6h ≈ **330 fresh cleans/h (5.6/min)** — gap vs current 14 cleans/h is **~24×**, not ~100×.
  - **Proxy churn matters:** since the 17:48Z harvester restart, 69 clean verdicts vs **46 `released dead pin`** + 19 `evicted pin` events (pool 42–44). Mean clean-exit survival ≈ 2h (1/(1/6h + 0.32/h)) ⇒ effective refresh ≈ **~950/h (~16/min, ~70× current)** if churn scales with pool size. `--max-pins 48` (92 total evictions) is also wasting supply when the pool fills.
  - With the token-diet multiplier (e.g. 3→8–10 req/h/exit): **~600–1,000 resident**, fresh ≈ **100–330/h** (TTL-only) or ~300–500/h with current churn — gap ~7–35×.
- **Binding constraints (not the router):**
  1. Resident serving capacity: `maxPins = min(48, slots/4)` = 48 and 1024 total listener slots shared with 1024 screening workers (one listener per pinned clean exit). Need ~2,000 resident pin slots (or ~600–1,000 with diet) + screening slots → dedicated serving slot range / second serving mihomo, raise `--slots`, `--max-pins`, router `buffer_size` (64), broker state/attempt caps.
  2. Fresh clean arrival 330/h TTL-only (24× current 14/h) or ~950/h if proxy churn unchanged; at the V44 proxy-list yield (3.75 clean/1k) that needs ~88k–253k fresh live proxies/h screened — massive; token diet cuts it proportionally.
  3. Proxy survival: dead-pin churn (~2/3 of cleans died before TTL) means replenishment grows with resident count; better proxy sources or faster re-probe of dead pins needed.
  4. Paid key/OAuth fallback remains the only realistic "never 503 at 100 RPM" guarantee.

### V52 — "What is using the free-tier quota?", anonymous mode, caps removed, supply audit
- **Quota audit (why clean exits served only 2–3):**
  - No local process is consuming the public exit quotas: router had 0 client requests (requestsTotal 516 unchanged), broker had 0 `stream=true` completions, docker `opencode2api` container had 0 inference logs in 2h, stablepool picked only its `kilo` lane in the last 3h (0 `opencode`/`native-opencode` picks), `free-lane-provider` idle (spent-ips stale since Dec 17), opencode-autoresearch/health/opencodemons inactive. Harvester only spends 1 probe per exit per ~70 min retry: exit 141.147.61.235 log shows `18:49 burned → 19:59 burned → 21:11 clean`, with no local request after the clean probe; yet 6 min later both anonymous and credential requests got `429 Free usage limit reached`.
  - ⇒ The quota of these **public, shared exit IPs** is consumed outside this host (public proxy lists are shared/farmed), or the per-IP allowance is far below 200/h. A fresh-exit probe watcher (`clean-quota-watch`) is running to count successes right after the next `verdict clean`.
  - Exclusive-ish IP check (home IP, anonymous mode, direct proxy): 10 sequential 200s, then a concurrent-8 burst gave 30 more 200s then 429 with `Retry-After: 3855` (~64 min window) — 40 total before exhaustion in that window. Not 200 unless ~160 were used on the home IP earlier in the hour by other devices (none found locally); reset re-test pending (~22:25Z). Throne exit IP (`2a01:4f8:1c1b:226::1`) 429'd immediately in both modes (shared VPN exit). Anonymous and credential modes share the same IP bucket (credential 429'd immediately after anonymous exhausted).
- **Anonymous tier enabled in production broker:** rebuilt binary, unit now runs `--anonymous --body-template providers/opencode/native-free/official-body-anonymous.json` (Bearer public, UA 1.19.5, 11-tool official body; 8 models in /v1/models); harvester judge calls via X-Native-Proxy still reach upstream (429 verdicts logged) and anonymous template works (home-IP 200s).
- **Mechanical caps removed (`9f24869`):**
  - `harvester.mjs`: hard 48-pin cap removed — default `maxPins = slots - min(maxWorkers, slots-1)` (legacy small-pool fallback only if <48). `supply-loop.mjs` gains `--max-pins` passthrough.
  - `supply-loop.service`: `--slots 1024 --port-base 57000` → **`--slots 2048 --port-base 26000 --max-pins 1024`**. Verified: harvester mihomo bound **2048 listeners** (26000–28047; RSS 106 MB), 46 restored pins rebound to new slot proxies (26000→2001:41d0:342:1300::, 26001→2600:1f16:12b4:5300:54ae:1543:1ef4:1961 verified via ip-echo).
  - Router config `buffer_size` 64 → **4096**; `LivePoolAdmission` reuses parsed clean-exit.json keyed by `mtimeNs:size`; native-free Go `loadCleanPoolCached` caches by mtime+size (no per-request JSON reparse for 1000+ entries).
  - `proxy-lists.mjs`: 6 → **26 sources** (monosans anonymous, hookzof, roosterkid, clarketm, ALIILAPRO, hideip.me, rdavydov, mmpx12, Anonym0usWork1221, KangProxy, proxyscrape v2 …). Live run: 26/26 sources, 33,977 raw lines → **19,211 unique proxies in 5.7 s**. Caveat: supply-loop appended only **36 fresh** of 18,858 unique proxies — the rest already exist in the 3.85M-config supply; the fresh bottleneck is discovery, not list count.
  - Tests: 26 node tests pass; `go test ./providers/opencode/native-free/...` pass. Services active: supply-loop, native-free-broker (anonymous), opencode-router.
- **Observed side bug:** on harvester restart, pin-restore re-stamps restored clean entries with `verifiedAt=now` (fresh 6h TTL) after only an ipify check (no quota re-check) → 2 "ready" restored exits tested immediately were 429/502; router/broker re-burn them on use. Preserve the original verifiedAt (or re-verify) on restore.
