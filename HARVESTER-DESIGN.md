# Egress Harvester Design Spec (v1 — for approval, not yet implemented)

Worktree: `feat/egress-observability`. Basis: `USER-NOTES-EGRESS-DESIGN.txt`
(user notes verbatim + fact-checked answers). This spec turns those notes into
a concrete, implementable design. **Nothing here is built yet.**

---

## 0. Goal (from user)

Serve a **constant 500 RPM** with **zero tolerated downtime/throttling**:
- Keep **1000 clean IPs ready** (latency buffer, ~3× min) so a session never
  waits to scrape a fresh node (low TTFT).
- **Each session ID maps to a different node**; rotate node on quota-out.
- The harvester is a **continuous producer**, not backfill-on-empty:
  `harvest_rate >= burn_rate × headroom_factor` (headroom > 1, worst case).
- Buffer depth (1K–3K) is a **TTFT/latency** concern, NOT a throughput fix.

Burn math: [ARITHMETIC] 500 RPM = 30,000 req/hour. At the observed ~40–50 req/IP
before per-IP 429 (500 RPM run: ~450 attempts / 11 exits ≈ 41), that is
~600–750 exits burned/hour. A 1K–3K buffer covers only ~1.3–5 h of that. So the
system must **out-produce** burn continuously; looping recycled (TTL-returned)
IPs is a supplement, never the primary source.

---

## 1. User decisions locked for this spec

| # | Decision | Choice |
|---|----------|--------|
| Q1 | Per-candidate judge endpoint | **Per-judge mihomo instance** (full isolation, Throne-forced per judge) |
| Q2 | Exit-IP / state store | **PostgreSQL** (true multi-writer, millions of configs/keys) |
| Q3 | Config dedupe | **Exact config hash** (drop identical configs regardless of name) |
| Q4 | Pool depth | **min 1000 / stockpile 3000** |
| Q5 | Process | **Spec first**, approve, then implement |
| Q6 | Headroom factor | **2×** burn rate (~1200 clean IPs/hour) |
| Q7 | Concurrent judge cap | **64** per-judge mihomos (RAM/headroom check required) |
| Q8 | Feed sources | **Both** — existing egress-provider.yaml (15,761) now + GitHub feed ingestion next |
| Q9 | Session distinctness | **Strict** — every concurrent session gets a unique node (≥500 distinct clean ready) |
| Q10 | Auto-scale | **Watermark-driven** — harvest/judge concurrency scales to ~0 at idle, ramps fast on demand, hysteresis around the pool watermark (see §3.9) |
| Q11 | Throne VPN + RAM model | **One Throne VPN (host throne-tun), constant-RAM listener model** — single host-netns mihomo with N listener ports (each a distinct node/exit-IP), NOT N×M per-candidate netns mihomos. User: "constant MB ram usage seams way cleaner that N*M" and "we must use one throne VPN." |

> **Q11 supersedes Q1/Q7's per-candidate-netns judge.** The harvest judge also
> uses the listener model (one host-netns mihomo, routing-mark 8227, listener per
> candidate) instead of per-candidate netns mihomos. Rationale: (a) constant RAM
> (~350MB for thousands of listeners) vs N×60MB growing; (b) only ONE stable
> Throne VPN exists (host throne-tun) and the whole system must egress through
> it; (c) the netns path's `verifyThroneEgress` is broken (checks a host-only
> iface from inside the netns) and its egress was actually fine — the listener
> model's Throne egress is already proven (broker uses it). Listeners do NOT
> fight over a port: each listener owns a distinct port (proof: vpntest/deploy
> runs 2,702 listeners on ports 52000–52999 in one 351MB mihomo).

---

## 2. Current state (verified facts this shape the design)

- `egress-pool` mihomo group holds **15,761** nodes; `egress-provider.yaml` is
  22,528 lines. Supply is not the constraint.
- Judge path is **race-bound**: `judge.mjs:210-214 selectNode()` PUTs ONE global
  `egress-pool` selector. Concurrent judges overwrite each other → verdicts
  attributed to wrong nodes (`scan.mjs:644-648` warns this). This is why
  concurrency>1 "corrupts". The only pre-quota datapoint (batch #1, ~14 clean
  IPs/min) ran under the `--concurrency 8` restart; no concurrency-1 fill rate
  is measured (that log was overwritten).
- `preFilterConnect` (`scan.mjs:54`) takes **no node arg** and probes the single
  globally-selected exit once per pair (`scan.mjs:655-657`). It cannot cull dead
  candidates per-candidate today.
- `validateNativeProxy` (`main.go:3059-3074`) accepts only
  http/https/socks5/socks5h. Raw vless/vmess/hy2/trojan endpoints are NOT
  acceptable as `X-Native-Proxy`. The per-candidate path must be a **local proxy
  endpoint**.
- Broker already reads a per-node proxy: `poolNode.Proxy` (`main.go:590`,
  `main.go:2899-2901 transportFor`). But `lib.mjs canonicalEntry` **strips** the
  `proxy` field, so the pool never carries it.
- `candidate-mihomo.mjs` already builds a per-candidate mihomo in its own netns
  with its own `mixedPort` (`:144`) + host veth (`:135-136`, `:171-177`). This is
  the building block for Q1.
- Throne first-hop is confirmed: `ip rule 9001 fwmark 0x2023 → table 2022 →
  throne-tun`; mihomo `routing-mark: 8227`. Candidate egress uses the Throne
  (non-ISP) IP. **Dead-rate per candidate is UNMEASURED** (pre-filter is
  global, see above).
- Pool TTLs (`lib.mjs DEFAULT_TTLS`): clean 6h, burned 1h, unknown 15min.
  `burnQuotaLease` (`main.go:2641-2653`) burns for `max(node TTL, retryAfter)`.
- Quota is **per-IP** (user correction), not a shared credential ceiling.

---

## 3. Architecture

Five stages, each independently scalable. Data flows left→right; the database is
the single source of truth for config identity, exit-IP memory, and verdicts.

```
  ┌──────────┐   ┌──────────┐   ┌──────────────┐   ┌──────────────┐   ┌─────────┐
  │ INGEST   │→ │ DEDUPE   │→ │ TCP SCREEN   │→ │ EXIT-IP PROBE │→ │ QUOTA   │
  │ (feeds)  │   │ (hash)   │   │ (per-cand)   │   │ (Cloudflare)  │   │ (judge) │
  └──────────┘   └──────────┘   └──────────────┘   └──────────────┘   └─────────┘
       │              │               │                    │                 │
       └──────────────┴───────►  DATABASE (configs, exit_ips, verdicts, pool) ◄┘
                                        ▲
                                READY POOL (1K–3K clean, session→node map)
                                        ▲
                                  BROKER (500 RPM, session pin, rotate on 429)
```

### 3.1 INGEST
- Pull subscription feeds (target ~10K GitHub free-VPN/proxy links; each yields
  many configs, up to ~1M total).
- Normalize each config to a canonical URI; emit `{config_hash, uri, node_name,
  source}`.
- **New module:** `providers/opencode/clean-exit/ingest.mjs`.

### 3.2 DEDUPE (exact hash — Q3)
- `config_hash = sha256(canonical_uri)`. Drop any config whose hash already
  exists in DB, regardless of node name.
- This is the cheap first filter; it runs before any network I/O.
- Near-duplicates (same server, diff port/uuid) are NOT merged here; the
  exit-IP stage (3.4) collapses same-exit-IP configs later.

### 3.3 TCP SCREEN (per-candidate — fixes the global-pre-filter bug)
- Each candidate is judged through its **own listener** on the shared host-netns
  serving mihomo (Q11: listener model, NOT per-candidate netns). The judge dials
  `127.0.0.1:<candidate-listener-port>`; TCP CONNECT to `api.ipify.org:443`
  through that listener, in parallel across candidates.
- Culls unreachable candidates before any quota spend.
- **Requires:** per-candidate listener provisioning (3.6) and a per-candidate
  pre-filter that dials that listener (replaces today's global `preFilterConnect`,
  which probes the single shared exit and cannot cull).
- NOTE: TCP screen + exit-IP probe + quota judge all run through the SAME
  candidate listener (3.5). When the candidate is judged clean, its listener is
  KEPT (it becomes a serving listener); when burned/unknown, the listener is
  released. This is the HARVEST path — it converges into the serving pool (3.7a).

### 3.4 EXIT-IP PROBE (measure real exit IP, before quota)
- Through the candidate's endpoint, request a Cloudflare/ipify-style echo to read
  the **real exit IP** (VPNs are tunnels; input IP ≠ exit IP).
- Record `exit_ip` with a **1h TTL** in the DB `exit_ips` table.
- **Same-exit-IP collapse:** if `exit_ip` already present (any class), the config
  adds nothing → drop it (do not spend quota on a duplicate exit IP).

### 3.5 QUOTA JUDGE — HARVEST PATH (listener model — Q11)
- **One shared host-netns mihomo, one listener per candidate:** the candidate is
  registered as a proxy + listener port on the single serving mihomo (Q11), and
  the judge dials `127.0.0.1:<port>`. NO per-candidate netns mihomo (that path's
  `verifyThroneEgress` is broken and it costs N×60MB; the listener model is
  ~constant RAM and its Throne egress is already proven via the broker).
- Reuse the SAME listener for TCP screen (3.3) → exit-IP probe (3.4) → quota
  judge. Send ONE real inference through it. Verdict:
  - `200 + text` → **clean** (KEEP the listener; register node into the serving
    pool with its `exit_ip` + `listener_port`).
  - `429/quota` → **burned** (RELEASE the listener; record `exit_ip` +
    `retry_after`; do-not-reuse until TTL; harvester moves to a FRESH candidate
    immediately — never blocks).
  - transport fail → **unknown** (RELEASE the listener; 15min TTL, retry later).
- Because each candidate has its OWN listener (not a shared global selector),
  there is **no selector race**; concurrency scales with the auto-scale controller
  (3.9), capped by `MAX_WORKERS` (start 64, cheap to raise under listener model).
- **Convergence:** a clean candidate's listener IS its serving endpoint — harvest
  and serving share the same mihomo + listener table. No separate tear-down.

### 3.6 Listener manager — pre-provisioned slot pool (Q11 enabler, VERIFIED)
mihomo `listeners` are **static config** (defined in `mihomo.yaml`), so adding/
removing a listener requires a mihomo **restart**. But the **node behind a
listener is switchable live**, and the **proxy provider is refreshable live** —
all verified on mihomo 1.19.35 (broker controller 127.0.0.1:18893):

| Action | Endpoint | Restart? | Verified |
|--------|----------|----------|----------|
| Assign node to a slot | `PUT /proxies/g<i> {name}` | No | ✅ 204 |
| Refresh proxy provider (add nodes) | `PUT /providers/proxies/egress` | No | ✅ 204, 15761 nodes |
| Full config reload | `PATCH /configs?force=true` | No | ✅ 204 |
| Add/remove listeners (resize pool) | rewrite `mihomo.yaml` + restart | **Yes** | (vpntest pattern) |

**Design — fixed slot pool (proven by vpntest `build_fleets.py:407-430`,
`sweep_pool.py:45-120`):**
- Pre-provision **N slots**: listener `l<i>` (socks port `P+i`) bound to select
  group `g<i>` (`type: select`, `use: [egress]`). One mihomo, `routing-mark: 8227`
  (Throne-forced via host `ip rule 9001 → table 2022 → throne-tun`, the single
  Throne VPN, Q11).
- **Claim a slot for a candidate:** (1) ensure its node is in the provider file,
  `PUT /providers/proxies/egress` to load it live; (2) `PUT /proxies/g<i> {node}`
  to bind slot i to that node; (3) dial `127.0.0.1:P<i>`.
- **Release a slot:** rebind `g<i>` to a placeholder / leave for reuse. No restart.
- **Resize (N changes):** rewrite `mihomo.yaml` listeners + restart mihomo ONCE.
  This is the ONLY restart, and the auto-scale controller (3.9) batches resizes.
- **No restart per candidate** → in-flight sessions stay alive during normal
  harvest/serving.

- **Fix required:** stop stripping `proxy` in `lib.mjs canonicalEntry` so the
  DB/pool can carry each candidate's `uri` + measured `exit_ip` + `slot` (for
  serving registration).
- `candidate-mihomo.mjs` (per-candidate netns) is **retired** for both harvest
  and serving; its `verifyThroneEgress` bug is moot under the listener model.

### 3.7a SERVING PATH — mihomo `listeners` model (NEW, replaces per-node netns)
**Problem solved:** the broker dials `lease.node.Proxy` per request
(`main.go:2375, 2899 transportFor`). Keeping 500–3000 live per-node netns mihomos
is INFEASIBLE: ~60MB each = ~30GB @500, 60–180GB @1K–3K vs ~12GB free; and
`candidate-mihomo.mjs:123` caps idx < 254 (subnet scheme).

**Solution (verified on this box):** mihomo `listeners` — ONE long-lived mihomo
process exposing N listeners, each a socks/http port bound to a specific proxy
(node or per-node group). The broker dials `127.0.0.1:<port>` per node; mihomo
routes that listener's traffic through the bound node, Throne-forced via
`routing-mark`. N distinct dialable endpoints in ~60–350MB TOTAL.

**Proof (existing on this host):** `/home/gfardad/vpntest/deploy/mihomo.yaml`
runs ONE mihomo (pid 1423, RSS **351MB**) with **2,702 `listeners`** (ports
52000+), each `proxy: gN` bound to a distinct select group over **5,404 proxies**.
Controller `127.0.0.1:55460`. mihomo 1.19.35 supports `listeners` (multi inbound,
each with own `proxy`), `dialer-proxy` (chaining), and `routing-mark`.

**Serving mihomo requirements:**
- Long-lived (one process, or a small shard set), `routing-mark: 8227` (0x2023)
  so all listener egress is Throne-forced (the deploy example lacks this — must
  be added).
- Each clean node from the harvest is registered as a proxy + a listener port
  (or a per-node single-member group) via the mihomo controller / config reload.
- Port budget: 1000–3000 listeners = 1000–3000 local ports (e.g. 52000–55000).
  Verify `net.ipv4.ip_local_port_range` / ephemeral range does not collide.
- RAM budget: ~350MB for 2702 listeners (measured); 3000 listeners ≈ ~400MB.
  Fits easily. This is the key win vs 30–180GB for per-node netns.
- The broker's `lease.node.Proxy` becomes `http://127.0.0.1:<listener_port>` (or
  `socks5://...`), which `validateNativeProxy` already accepts.

**Why this also fixes Q7/Q9 tension:** Q9 (500+ distinct concurrent nodes) no
longer needs 500+ live mihomos — it needs 500+ listeners in the serving mihomo.
Q7 (64 concurrent mihomos) applies ONLY to the harvest/judge path.

### 3.7 READY POOL + session→node map (broker side)
- Hold **1000 clean** ready; harvest to **3000** (Q4). "Ready" = the node is
  registered as a live listener in the serving mihomo (3.7a) and unexpired.
- **Session-ID mapping (user Q5):** the coding harness sends an OpenAI-compatible
  request with a session identifier (`X-Session-Id` / `session_id` / body
  `session_id`). The broker maps that INBOUND session ID to:
    1. a **distinct clean node** (strict: every concurrent session gets a unique
       node — Q9), resolved to that node's serving listener port, and
    2. an **OpenCode session ID** (a different, still-valid OpenCode session id —
       NOT the inbound one).
  This lets the broker prefill the new part and compute cache-miss rate against
  the mapped OpenCode session, keeping each inbound session's cache separated.
- **On per-IP 429 (rate-limit):** the broker **changes the mapped OpenCode
  session ID AND the node** (→ a different listener port) for that inbound
  session, so the next request bypasses the 429 by moving to a fresh exit +
  fresh OpenCode session. (Existing partial support: `sessionPinTTL=1h`,
  `maxSessionPins` LRU at `main.go:2483`.)
- Ready-pool depth is a TTFT guard; it does NOT solve throughput.

### 3.8 Continuous harvester with headroom (NOTE 5)
- A first-class long-running producer (not refill-on-empty).
- Sizing rule: `harvest_rate >= burn_rate × headroom_factor`. Q6 headroom = **2×**
  → sustain ≥ ~1200 clean IPs/hour produced (burn ≈ 600–750/hour at 500 RPM).
- Recycled (TTL-returned) IPs are a supplement; primary source is fresh harvest.
- Watermark control: when `clean < 1000`, ramp harvester to max parallelism until
  `clean >= 3000`, then throttle to steady-state production rate.

### 3.9 Auto-scale controller (Q10 — watermark-driven, idle scale-to-zero)
User requirement: "auto scales so it doesnt waste resources at idle and it
doesnt be slow [when] it [has] work." The controller drives **concurrency**
(worker + listener count), not just pool size.

**Inputs (sampled every tick, e.g. 5s — reuse `egress-core/monitor.mjs` data):**
- `clean` = ready clean nodes in pool
- `burn_rate` = recent exits consumed/hour (from broker verdicts)
- `inflight` = judges currently running

**Watermarks (Q4):** `LOW = 1000`, `HIGH = 3000`.

**Concurrency control law:**
```
deficit = LOW - clean                      # how far below the floor
# steady_state must PRODUCE >= burn × headroom (per §3.8/Q6), so workers scale
# with burn × headroom, NOT burn / headroom (which would be half the burn and
# drain the pool).
steady_state_workers = ceil(burn_rate_per_hour × headroom_factor / ip_yield_per_worker_per_hour)
if clean >= HIGH:
    target_workers = steady_state_workers   # replace burn at headroom rate
elif clean >= LOW:
    target_workers = steady_state_workers + ramp   # topping up toward HIGH
else:  # clean < LOW
    target_workers = min(MAX_WORKERS, steady_state_workers + deficit * K)  # burst hard
# IDLE scale-to-zero ONLY when the pool is FULL and there is no demand.
# Never stop harvesting when clean == 0 — that is exactly when refill is needed.
if clean >= HIGH and no_demand:
    target_workers = 0                      # IDLE: pool full + no traffic → scale to zero
```
- `MAX_WORKERS` = listener/judge concurrency cap (start 64; listener model makes
  this cheap — raise as needed since RAM is ~constant).
- `K` = burst aggressiveness (how fast to climb when below the floor).
- `steady_state_workers` = `burn_rate × headroom_factor` converted to workers via
  per-worker IP yield (keeps production ≥ burn × headroom; ≈1200 IPs/hour at Q6).

**Hysteresis (avoid oscillation):**
- Scale-UP triggers when `clean < LOW` (or projected `clean - burn_rate×lag < LOW`).
- Scale-DOWN triggers only when `clean > HIGH` sustained for N ticks.
- Never flap between LOW/HIGH: once ramping to HIGH, stay ramped until HIGH reached.

**Idle behavior:** scale to zero ONLY when the broker serves no traffic AND
`clean >= HIGH` (pool full + no demand). Listeners for idle nodes are released;
RAM returns to baseline. No fixed concurrency is ever held at idle. When
`clean < LOW` (pool draining or empty), harvesting MUST run — never scale to zero
while the pool needs refilling.

**Burst behavior:** on a traffic spike (burn_rate jumps), the controller ramps
workers up within one tick (5s) toward `burn_rate × headroom`, so the pool never
drains before harvest catches up. This is the "not slow when it works" guarantee.

**Listener-model fit:** because serving+judging share ONE host-netns mihomo with
per-node listeners (Q11), "scaling workers" = adding/removing listeners + judge
tasks against that one process. RAM stays ~constant (hundreds of MB) whether 10
or 1000 listeners are active — the auto-scale is about *work*, not memory churn.

**Implementation (BUILT + VERIFIED, `egress-core/auto-scale.mjs`):** pure module,
no I/O. `createAutoScaler({low,high,headroom,maxWorkers,k,ramp,yieldPerWorkerPerHour,
scaleDownSustainTicks,idleScaleToZero}).tick({clean,burnRatePerHour,demand})` returns
`{target, reason, steady, deficit}`. Verified control law:
- idle + pool full + no demand → **target 0** (scale to zero). ✅
- serving + pool full → steady-state replacement. ✅
- below floor → burst proportional to deficit (capped at maxWorkers). ✅
- hysteresis holds the previous target on recovery (no flapping). ✅
- `projectedClean(clean, burnRate, seconds)` for predictive scale-up. ✅

**CALIBRATION NEEDED:** `yieldPerWorkerPerHour` (default 20) is a placeholder —
it sets `steady = burn × headroom / yield`. At burn=650/hr, headroom=2, yield=20 →
steady=65 (hits the 64 cap). The real per-worker clean-IP yield MUST be measured
from actual harvest throughput (clean IPs produced per worker-hour) before the
steady-state sizing is meaningful. Until then, steady-state saturates the cap,
which is safe (over-produces) but not minimal. Calibrate after the harvest
pipeline runs at scale.

---

## 4. Database (Q2) — schema sketch

Rationale: millions of configs + multiple keys + multi-writer → a real DB. Q2
locked: **PostgreSQL** (true multi-writer across concurrent judges/harvester).

Tables:
- `configs(config_hash PK, uri, node_name, source, first_seen, last_seen)`
- `exit_ips(exit_ip PK, first_seen, last_seen, ttl_expires, class)` — class ∈
  {ready, in_use, burned_retry, refused}. Unified memory of ALL exit IPs so a new
  config with a covered exit IP is dropped.
- `verdicts(config_hash, exit_ip, status, retry_after, judged_at)` — clean /
  burned / unknown.
- `pool(node_name PK, uri, exit_ip, listener_port, model, status, expires_at)` —
  the ready pool the broker reads. `listener_port` is the serving mihomo listener
  (3.7a) the broker dials for this node; `status` ∈ {ready, in_use, burned}.
  NOTE: there is NO per-node `proxy_url` to a live mihomo — serving is via the
  shared serving-mihomo listener port, not a transient harvest endpoint.
- `session_pins(inbound_session_id PK, node_name, listener_port, opencode_session_id, expires_at)` —
  inbound session → (distinct node + listener port + mapped OpenCode session id).
  On per-IP 429 the broker updates `node_name`/`listener_port`/`opencode_session_id`.

Indexes: `exit_ips(ttl_expires)`, `pool(status, expires_at)`,
`verdicts(config_hash)`, `session_pins(node_name)`.

---

## 5. Retry_after semantics (user note)

`retry_after` is **"do not re-try this IP"**, not "wait." With 15K+ candidates
there is always another IP. The harvester marks the burned `exit_ip`
do-not-reuse-until `TTL` in `exit_ips` and immediately pulls a fresh candidate.
The broker's `burnQuotaLease` burn duration (`max(TTL, retryAfter)`) is separate
from the harvester's refusal window; the unified `exit_ips` table enforces the
refusal independently.

---

## 6. Files to create / change (when approved)

| File | Action |
|------|--------|
| `providers/opencode/clean-exit/ingest.mjs` | NEW — feed ingestion + canonicalize + hash |
| `providers/opencode/clean-exit/dedupe.mjs` | NEW — exact-hash dedupe vs DB |
| `providers/opencode/clean-exit/exitip.mjs` | NEW — per-candidate exit-IP probe |
| `providers/opencode/clean-exit/db.mjs` | NEW — Postgres schema + access (Q2) |
| `providers/opencode/clean-exit/harvester.mjs` | NEW — continuous producer w/ headroom + watermark |
| `providers/opencode/clean-exit/scan.mjs` | CHANGE — per-candidate TCP screen; drop global pre-filter |
| `providers/opencode/clean-exit/judge.mjs` | CHANGE — drive per-judge mihomo (Q1), no global selector |
| `providers/opencode/clean-exit/lib.mjs` | CHANGE — stop stripping `proxy` in `canonicalEntry` |
| `egress-core/candidate-mihomo.mjs` | REUSE — per-candidate mihomo provisioning |
| `providers/opencode/native-free/main.go` | CHANGE — inbound-session-ID → (node + OpenCode session-ID) map; rotate both on per-IP 429 (§3.7) |
| `egress-core/refill-loop.mjs` | REPLACE — superseded by `harvester.mjs` |

---

## 7. Resolved decisions (user answered 2026-12-22)

All five original open questions are resolved (see §1 table Q1–Q9):
- **DB engine:** PostgreSQL (Q2).
- **Headroom factor:** 2× burn rate (Q6).
- **Concurrent judge cap:** 64 per-judge mihomos (Q7) — RAM/headroom check still
  required before enabling.
- **Feed sources:** both existing `egress-provider.yaml` (15,761) and GitHub feed
  ingestion (Q8).
- **Session distinctness:** strict — every concurrent session gets a unique node
  (Q9), with inbound-session-ID → (node + OpenCode session-ID) mapping and
  rotate-both-on-429 (§3.7).

### Remaining implementation-time checks (not design decisions)
1. **RAM/headroom for 64 concurrent mihomos** — benchmark before enabling Q7.
2. **GitHub feed list** — need the ~10K subscription links or a discovery source.
3. **Postgres provisioning** — install/run/migrate on this box (or a host).

---

## 8. Non-goals (this spec)

- Not changing the broker's core routing beyond session→node rotation.
- Not implementing yet — approval required first (Q5).
- Not assuming a shared-credential quota ceiling (quota is per-IP).

---

## 9. Implementation status (updated 2026-12-23)

The spec above is now **built and running**. What exists in `egress-core/`:

| File | Role |
|------|------|
| `harvest-ingest.mjs` | INGEST + dedupe (exact config hash) + scheme allowlist (vless/vmess/trojan/hysteria2/hy2) + mihomo-poisonous filter |
| `listener-manager.mjs` | Slot-pool over a single host-netns mihomo (claim/release/resize, batch-split provider load) |
| `harvest-judge.mjs` | Per-candidate screen: exit-IP probe → same-IP collapse → quota judge |
| `auto-scale.mjs` | Watermark-driven concurrency, idle scale-to-zero |
| `harvester.mjs` | Orchestrator: ingest → listener-manager → judge → auto-scale loop; `--continuous`, `--merge-pool`, persisted cursor + burned-IP state |
| `fetch-subscriptions.mjs` | Subscription-link fetcher (plain-text/base64/clash-yaml → deduped URIs) |
| `subscription-pipeline.mjs` | Fetch subscriptions → harvest them (rich source path) |
| `monitor.mjs` | 5-second egress debugger (see §10) |

### Key verified facts
- **Quota is egress-scoped (per exit IP), not account-wide.** Repo proof:
  `internal/warp/pool.go:148`, `internal/config/config.go:91`. The remedy for a
  burned exit is harvesting a fresh one, not waiting or subscribing.
- **The broker is anonymous-only** (`Bearer public`); no account credential is
  used to reach opencode.
- **mihomo rejects the ENTIRE provider refresh (503) on any single unparseable
  URI**, so the harvester batch-splits (bisect) around malformed configs instead
  of letting one bad line kill the batch.
- **~99% of static-harvest configs are dead** at the exit-IP probe; **~48% of
  subscription links are alive** (~9 configs each), making subscriptions the
  richer source.

## 10. Harvester monitor

`egress-core/monitor.mjs` is the live debugger. It samples every 5s (default)
and prints a human-readable OVERVIEW plus a full JSON record.

```sh
# Live overview on stdout + JSONL record:
node egress-core/monitor.mjs --interval 5000 --out /tmp/egress-monitor.jsonl

# One-shot sample:
node egress-core/monitor.mjs --once
```

### What it samples each tick
| Collector | Source | Fields |
|-----------|--------|--------|
| `cleanExit` | clean-exit pool JSON | `clean`, `total`, `dead`, file age |
| `judgment` | judgment-status.json | warm-pool counts (liveness/quota/router) |
| `slots` | listener CLI | running/total slots |
| `broker` | broker `/healthz` + `/v1/models` | reachable, model count |
| `processes` | `pgrep` | mihomo count, native-free count |
| `system` | `/proc/loadavg`, `/proc/meminfo` | load1, memAvailableKb |

### Overview block (stdout)
```
=== EGRESS OVERVIEW <ts> (seq N) ===
clean-exit : <clean>/<total> clean, <dead> dead (file age Ns)
judgment   : <total> total (liveness=..., quota=..., router=...)
slots      : <running>/<total> running
broker     : UP (N models) | DOWN | unknown
processes  : mihomo=N native-free=N
system     : load1=N memAvailKB=N
errors     : <collector: error>; ... | none
```

### Reading the monitor for harvester health
- **`clean-exit` count rising** → the harvester is producing clean exits faster
  than they burn. Target: keep `clean` above the broker's `--rate-rpm` demand.
- **`clean-exit` file age** growing → the harvester stalled or the broker is not
  merging; check the harvester log.
- **`broker: DOWN`** → the engine is not serving; restart it (anonymous mode).
- **`mihomo=N`** → each harvester run owns one mihomo; N should match the number
  of active harvester processes (plus the broker's).
- **`errors`** non-empty → a collector failed; the listed collector tells you
  which subsystem is unhealthy.

### Harvester run log (companion to the monitor)
The harvester logs a funnel per tick to its log file:
```
ingest: total=N duplicates=N unsupported(ss)=N unique=N
provider batch-load: N/N accepted (N malformed dropped; wave capped at N of N)
screening N loadable candidates
tick: clean=N target=N cursor=N/N (reason)
verdict clean|burned|unknown <name> exit=<ip> stage=<stage> [err=...]
saved pool: clean=N total=N cleanThisRun=N
merged N clean exits into broker pool <path>
```
The `stage=` field is the funnel: `claim` (bind failed), `exit-ip` (dead proxy or
duplicate IP), `quota` (reached the upstream judge). A healthy run has most
candidates at `exit-ip` (dead) and a small tail at `quota` (live), with `clean`
verdicts merging into the broker pool.

## 11. Running the harvester (operations)

### Static harvest (the 1.9M-config pool)
```sh
sudo node egress-core/harvester.mjs \
  --source /home/gfardad/projects/great-proxy/harvest/discovered-20261217/configs.txt \
  --continuous --slots 256 --max-workers 256 --batch-load-cap 4000 \
  --broker http://127.0.0.1:18790 \
  --out /tmp/harvest-pool.json \
  --merge-pool /home/gfardad/.local/state/native-free/clean-exit.json \
  --state-file /tmp/harvest-state.json
```

### Subscription harvest (richer source)
```sh
node egress-core/subscription-pipeline.mjs \
  --links /home/gfardad/projects/great-proxy/harvest/discovered-20261217/subscriptions.txt \
  --link-limit 2000 --slots 256 \
  --broker http://127.0.0.1:18790 \
  --merge-pool /home/gfardad/.local/state/native-free/clean-exit.json \
  --continuous
```

### Notes
- The harvester runs its OWN mihomo (controller `127.0.0.1:19930`, listener ports
  `56800+`) — it does NOT touch the broker's mihomo or any user mihomo instance.
- `--merge-pool` writes clean exits straight into the broker's live
  `clean-exit.json`; the broker reloads on mtime change (no restart).
- Burned exit IPs persist in `--state-file` so a restart does not re-judge them
  (each re-judge is a real inference that wastes that IP's free quota).
- Port safety: never use listener ports `52000-56702` (vpntest) or the broker's
  controller/proxy ports.
