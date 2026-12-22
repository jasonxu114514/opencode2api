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
- Each candidate gets its **own local proxy endpoint** (Q1: per-judge mihomo, or
  a lightweight per-candidate proxy for the cheap screen). TCP CONNECT to
  `api.ipify.org:443` **through that candidate's own endpoint**, in parallel.
- Culls unreachable candidates before any quota spend.
- **Requires:** per-candidate endpoint provisioning (3.6) and a per-candidate
  pre-filter that dials that endpoint (replaces today's global `preFilterConnect`).

### 3.4 EXIT-IP PROBE (measure real exit IP, before quota)
- Through the candidate's endpoint, request a Cloudflare/ipify-style echo to read
  the **real exit IP** (VPNs are tunnels; input IP ≠ exit IP).
- Record `exit_ip` with a **1h TTL** in the DB `exit_ips` table.
- **Same-exit-IP collapse:** if `exit_ip` already present (any class), the config
  adds nothing → drop it (do not spend quota on a duplicate exit IP).

### 3.5 QUOTA JUDGE (per-judge mihomo — Q1)
- **One mihomo per candidate, reused across all stages:** provision the
  candidate's mihomo ONCE (netns + veth + Throne mark via `candidate-mihomo.mjs`)
  and reuse the SAME instance for TCP screen (3.3) → exit-IP probe (3.4) → quota
  judge (3.5), then tear it down. We do NOT spin three separate mihomos.
- Send ONE real inference through that instance. Verdict:
  - `200 + text` → **clean** (add to ready pool, bind session-eligible).
  - `429/quota` → **burned** (record `exit_ip` + `retry_after`; do-not-reuse until
    TTL; harvester moves to a FRESH candidate immediately — never blocks).
  - transport fail → **unknown** (15min TTL, retry later).
- Because each judge has its own mihomo, there is **no global selector and no
  race**; concurrency scales with available CPU/RAM. Q7 caps concurrent judges at
  **64** (RAM/headroom must be checked before raising).

### 3.6 Per-candidate endpoint provisioning (the Q1 enabler)
- Reuse `candidate-mihomo.mjs` to spin a per-candidate mihomo with its own
  `mixedPort` bound reachable by the judge.
- **Fix required:** stop stripping `proxy` in `lib.mjs canonicalEntry` so the
  pool/DB can carry each candidate's local proxy URL for the broker/judge.
- Isolation: each judge mihomo egresses Throne-forced in its own namespace
  (matches the double-VPN mandate).

### 3.7 READY POOL + session→node map (broker side)
- Hold **1000 clean** ready; harvest to **3000** (Q4).
- **Session-ID mapping (user Q5):** the coding harness sends an OpenAI-compatible
  request with a session identifier (`X-Session-Id` / `session_id` / body
  `session_id`). The broker maps that INBOUND session ID to:
    1. a **distinct clean node** (strict: every concurrent session gets a unique
       node — Q9), and
    2. an **OpenCode session ID** (a different, still-valid OpenCode session id —
       NOT the inbound one).
  This lets the broker prefill the new part and compute cache-miss rate against
  the mapped OpenCode session, keeping each inbound session's cache separated.
- **On per-IP 429 (rate-limit):** the broker **changes the mapped OpenCode
  session ID AND the node** for that inbound session, so the next request bypasses
  the 429 by moving to a fresh node + fresh OpenCode session. (Existing partial
  support: `sessionPinTTL=1h`, `maxSessionPins` LRU at `main.go:2483`.)
- Ready-pool depth is a TTFT guard; it does NOT solve throughput.

### 3.8 Continuous harvester with headroom (NOTE 5)
- A first-class long-running producer (not refill-on-empty).
- Sizing rule: `harvest_rate >= burn_rate × headroom_factor`. Q6 headroom = **2×**
  → sustain ≥ ~1200 clean IPs/hour produced (burn ≈ 600–750/hour at 500 RPM).
- Recycled (TTL-returned) IPs are a supplement; primary source is fresh harvest.
- Watermark control: when `clean < 1000`, ramp harvester to max parallelism until
  `clean >= 3000`, then throttle to steady-state production rate.

---

## 4. Database (Q2) — schema sketch

Rationale: millions of configs + multiple keys + multi-writer → a real DB, not a
JSON file. SQLite (WAL, single-file, multi-reader/serialized-writer) is the
boring default; Postgres if true multi-writer concurrency across hosts is needed.
**Decision needed:** SQLite vs Postgres (see open questions).

Tables:
- `configs(config_hash PK, uri, node_name, source, first_seen, last_seen)`
- `exit_ips(exit_ip PK, first_seen, last_seen, ttl_expires, class)` — class ∈
  {ready, in_use, burned_retry, refused}. Unified memory of ALL exit IPs so a new
  config with a covered exit IP is dropped.
- `verdicts(config_hash, exit_ip, status, retry_after, judged_at)` — clean /
  burned / unknown.
- `pool(status, node_name, exit_ip, proxy_url, model, expires_at)` — the ready
  pool projection (clean, unexpired) the broker reads.
- `session_pins(session_id PK, node_name, expires_at)` — session→node map.

Indexes: `exit_ips(ttl_expires)`, `pool(status, expires_at)`,
`verdicts(config_hash)`.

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
