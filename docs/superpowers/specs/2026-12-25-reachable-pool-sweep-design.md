# Reachable Pool + Bootstrap Bulk Sweep + Refetch Lane — Design

Worktree: `feat/egress-observability`. Date: 2026-12-25.
Basis: user request (one-time heavy pass over the historical config inventory
into a separate reachable pool, on-demand heavy re-trigger when supply is low,
and a light steady-state pool loop serving a hard target of **500 RPM
sustained** on OpenCode free tier and internet-available free proxies) +
measured findings V5, V39, V50–V52 and the 2026-12-23 unified supply loop
design.

Supersedes the 2026-12-23 anti-goal *"Do not re-fetch or re-screen the entire
5M supply each cycle."* The heavy inventory pass is a **one-time bootstrap +
on-demand trigger** (never a scheduled hourly/daily task); steady-state keeps
the reachable/clean pool alive with light refresh, promotion, and refetch
lanes.

---

## 1. Intent and why

Today the pipeline only screens **new** supply bytes (stream tail), and fresh
supply is nearly dry: proxy lists and Telegram append 0 fresh, typical fetch
cycles append 0–264 fresh (occasional hot-slice bursts), and 95.5% of fresh
configs are dead. Old configs already in `supply.txt` are never re-tested
automatically, even though free proxies flap and can revive. Meanwhile the
judge spends a 4 s exit-IP probe on every raw candidate and only ~0.74% reach
the quota oracle.

The user wants:

1. **One-time bootstrap ("merge") pass**: after the design is built, walk the
   whole historical inventory (4.25M configs) in small batches, liveness-test
   everything, and save everything alive into a separate **reachable pool**.
   This is a heavy one-time job, **not** a recurring hourly/daily scan.
2. Keep a **light steady-state loop** from then on: feed quota testing/serving
   from the live pool, refresh live entries on TTL, and use fresh supply when
   available.
3. Keep a **manual/automatic on-demand bulk trigger**: re-run the heavy pass
   over the whole inventory only when live/clean supply runs low (with
   guardrails and cooldown), never on a schedule.
4. Use **all three lanes** (A: one-time/on-demand bulk sweep, B: two-tier TTL
   reachable pool + quota promoter, C: subscription re-fetch stream) together.
5. Reach a **hard target of 500 RPM sustained** (30,000 requests/hour) on the
   OpenCode free tier and anything available on the internet.

**What the pile actually contains:** 4.25M proxy *configs*, not 4.25M distinct
IPs. ~4.5% of configs are reachable and only ~0.4% resolve to a distinct live
exit IP (~18.7k distinct exits across the whole pile at 0.44%; many configs
collapse to the same exit IP). Nothing loadable is thrown away permanently:
unsupported/poison lines are the only hard drop (mihomo cannot load them);
every other candidate keeps a retry path (§5.9).

**500 stable IPs vs 500 RPM:** 500 resident clean IPs support only `500 × K`
req/h, where `K` is the requests one clean exit can serve per quota window
(~1 h). 500 IPs reach 500 RPM only if `K ≥ 60`; at the observed K≈3 shared-IP
yield they give ~25 RPM. Required resident clean exits are
`R = ceil(30,000 / K)` — see §6.0. The 500 RPM target is non-negotiable; the
gates size the required workstreams (serving capacity, discovery, screening
concurrency), they do not decide whether to pursue it.

---

## 2. Goals / non-goals / anti-goals

**Goals**
- G1: A persistent `reachable-pool` of unique live exit IPs (URI + backups +
  liveness/quota metadata), populated by liveness-only testing (no quota
  calls).
- G2: Three intake lanes feed the same pool:
  - A — resumable **on-demand bulk sweep** of `supply.txt` (one-time bootstrap
    + low-pool trigger; never a scheduled steady-state scan);
  - B — reachable TTL refresh + quota promoter (turn live entries into clean
    exits via the existing quota judge);
  - C — subscription re-fetch lane that liveness-screens re-fetched known
    snapshot lines with a cooldown, bypassing the append-only hash dedupe.
- G3: Fresh-tail screening and all existing re-test paths keep working
  unchanged; scheduling priority preserved.
- G4: Crash-safe cursors/state; restart resumes mid-bulk-pass and mid-refetch.
- G5: Explicit capacity model with measured gates toward the 500 RPM hard
  target (non-negotiable; gates size workstreams, not pursuit); no unmeasured
  scaling claims.
- G6: Heavy bulk scanning is decoupled from steady-state operation: one-time
  bootstrap pass + manual/automatic on-demand re-trigger (thresholds/cooldown/
  resource guardrails), never a scheduled hourly/daily rescan.

**Non-goals**
- No redesign of the serving router/broker or error contract (503 when no
  clean exit remains stays). Only the pool it consumes is produced here, and
  the capacity section states the serving-side dependencies this target
  creates.
- No change to quota-judge semantics, anonymous template, or burn policy.
- No external database server and no new dependencies. The reachable pool may
  use Node's built-in `node:sqlite` (`DatabaseSync`, verified present in Node
  v26.15.1); cursors/queues stay in the existing JSON state file.
- No weakening of liveness/quota checks (liveness-only mode never marks clean).

**Anti-goals**
- Never spend quota in a liveness-only bulk sweep or refresh.
- Never place retry/recheck/burnQueue behind fresh supply (the 1,930-entry
  burnQueue starvation regression documented at `harvester.mjs:1012-1016`).
- Never run the heavy bulk sweep as a periodic steady-state task, and never let
  it (or the refetch lane) starve fresh screening, retries, or pin health.
  Steady-state loop excludes bulk scanning when no request is active; an
  auto-triggered bulk request gets a bounded batch-slot share (1 bulk batch
  per 3 completed higher-priority batches, never preempting an in-flight
  batch) and never runs ahead of P0/P1 (bootstrap/forced `--full` may use all
  capacity when serving is idle).
- Never grow files/indexes without bound (rotation/cooldowns/backpressure).
- Never declare an exit "clean" from a liveness probe; only a quota 200 does.

---

## 3. Constraints (verified)

Unified live snapshot at **2026-12-25T00:16:08Z** (elapsed 2.645 h since the
21:37:41Z harvester restart) unless noted:

- **Inventory**: `supply.txt` = 4,246,068 lines / 933,036,815 B (889.8 MiB),
  append-only, at EOF (`harvester offset 930,796,979`, 99.8% consumed);
  `links.txt` = 61,565 lines, 49,992 non-ovpn subscription URLs; manual seed
  11,178 lines. Fresh appends since restart: 168,681 = **63.8k/h** (from
  `appends.jsonl`; bursts and idle cycles average to this).
- **Hash logs** (`hash-log.mjs`, rotation at `orderLen > maxEntries`, keeps
  `floor(maxEntries * 0.9)`; `KEEP_RATIO = 0.9` line 24, rotation lines
  124–125):
  - `appended.hashes.bin`: max 5,000,000 (`supply-loop.mjs:339`), 32,234,696 B
    = 4,029,337 digests (30.74 MiB).
  - `screened-hashes.bin`: max 2,000,000 (`harvester.mjs:116`), 15,665,544 B
    = 1,958,193 digests (14.94 MiB). At rotation, 200,001 oldest digests drop
    (2,000,001 → 1,800,000).
- **Funnel** (`harvester.log` 00:16:08Z): screened 163,013 → dead 155,695
  (95.5%), duplicate exit IP 6,088, claimErr 21, quota stage 1,209, distinct
  exit IPs 589, clean 35, burned 1,124; pins 51 clean (max 1,024); burnQueue
  486; burned map 476. `harvest-pool.json` 51 clean; `clean-exit.json` 51
  clean + 22 stale `unknown` entries from Dec 22.
- **Rates** (small-sample, noisy; planning bands in §6):
  - live configs `(duplicateIp + quota) / screened` = 4.48%;
  - unique live exit IPs = 589 / 163,013 = 0.36% of screened (~223/h over
    2.645 h);
  - quota probes per distinct exit = 1,209 / 589 = 2.05 (earlier snapshot
    1.74); clean per quota probe = 35/1,209 = 2.9%; clean per distinct exit =
    35/589 = 5.9% (earlier 18/571 = 3.2%);
  - clean arrival = 35 / 2.645 h = **13.2/h** (earlier 8.7/h; Poisson noise
    from tiny counts);
  - 9,999 fresh configs judged in 45.0 s = **222 candidates/s** with 985
    workers (`1024 − 39 pins` at that time; formula `harvester.mjs:826`,
    claimErr note `:824-825`). **V5:** a single harvester process plateaus at
    ~230 verdicts/s (1,024 slots: 238/s; 1,536 slots: 207–231/s). More
    workers/slots in one process do not raise the plateau; >1,024
    concurrent workers requires multiple processes / more slots.
- **Quota behavior**:
  - V50 benchmark: each clean exit served ~2–3 requests before 429 on shared
    public IPs (31 exits served 90 OKs with 57 internal 429 reroutes).
  - V51: a 429-burned exit recycles after `Retry-After` (~1 h) while its
    clean-exit entry is inside its 6 h TTL (`ttlMs = 6h`, `harvester.mjs:594`).
  - V52: home IP gave 40 requests then 429 with `Retry-After: 3855` (~64 min);
    anonymous and credential modes share the same IP bucket.
  - Reset timing varies: V49 observed 429 → 200 recovery in 25–30 min; V52
    observed 64–72 min refuse windows. The true per-IP allowance and reset
    model (fixed window vs Retry-After from exhaustion) are unmeasured.
- **Old-inventory yield is likely worse than fresh**: V39 re-tested 2,000
  random dead configs → only 4 exit IPs, 0 clean; a 47k-fresh burst → 19 exit
  IPs → 17 burned, 0 clean. The planning ratios from fresh supply are an
  upper bound for the historical pile until calibrated (§6 Gate 1).
- **Existing mechanisms to reuse**:
  - `harvest-judge.mjs`: exit-IP probe (4 s; 6 s for recheck/burn), exit-IP
    TTL dedupe map (Map<ip, expiry> lines 141–162; burned Retry-After or 1 h
    lines 211–216), one broker quota call `POST /v1/chat/completions`
    (`stream:false`, `X-Native-Proxy`, 200+content=clean, 429=burned,
    else unknown).
  - `harvester.mjs` stream loop (order at 987–1111): pin health (30 s) → DNS
    guard → `retry.txt` (hash-skipped, append/truncate) → `recheck.txt`
    (destructive: read then `rmSync` before judging, no writer in
    `egress-core`, no due timer, not hash-skipped; `harvester.mjs:1047-1086`)
    → due `burnQueue` (in-memory + `state.burnQueue`; `:1088-1109`) → fresh
    tail.
  - `listener-manager.mjs`: 2,048 listeners on ports 26000–28047; pins share
    slots with screening; `claim()` waits up to 15 s (`listener-manager.mjs:321`).
  - `supply-loop.mjs`: discovery/telegram/proxy-list/fetch/append + spawned
    harvester. Live systemd unit `/etc/systemd/system/supply-loop.service`
    ExecStart: `--slots 2048 --port-base 26000 --max-pins 1024 --batch-size
    10000 --batch-load-cap 4000 --max-workers 1024 --discovery-max-repos 1900
    --discovery-search-repos 800 --discovery-max-subs 9000
    --discovery-concurrency 64 --discovery-search-pages 1
    --discovery-interval 900000 --link-slice 4000 --fetch-concurrency 64
    --fetch-timeout 8000 --cycle-interval 10000 --hot-interval 120000
    --telegram-interval 120000 --telegram-concurrency 12`.
  - State file is `~/.local/state/egress-supply-loop/harvester-state.json`
    (keys: cursor, waveOffset, burned, offset, burnQueue, pins, updatedAt),
    not inside `egress-core/`.
  - Serving-side files referenced only as constraints: router
    `buffer_size: 4096` (`native-free/router.config.json`); broker
    `--max-concurrency 64` (systemd unit); clean pool
    `~/.local/state/native-free/clean-exit.json`.
  - Node builtins only in `egress-core`; Node v26.15.1 has `node:sqlite`.

---

## 4. Approaches

**A. Full bulk inventory sweep (bootstrap + on-demand).** Walk `supply.txt` in
10k batches, liveness-only, write survivors to the reachable pool. Resumable
offset. Run once at bootstrap and re-run only on demand (manual or low-pool
trigger), not on a schedule. Pros: catches revived old configs, simple. Cons:
re-probes ~95% dead configs; single-process plateau makes the one-time 4.25M
pass ~5.3 h at ~222/s; heavy on resources; alone gives no live-pool TTL or
quota conversion.

**B. Two-tier TTL pool + quota promoter.** Keep liveness-verified entries in a
pool keyed by exit IP; refresh them on a TTL; promote quota-eligible entries
through the existing judge. Pros: effort goes to live proxies; pool stays
warm; turns live exits into clean exits efficiently. Cons: needs a seed
source and a sweep to discover revived exits.

**C. Refetch lane.** Pipe re-fetched subscription snapshots into a
liveness-only queue with a per-digest cooldown, bypassing append-only dedupe.
Pros: catches configs that reappear in active subscriptions faster than a
bulk sweep. Cons: snapshots are 200k–750k lines each and mostly overlap;
must be cooldown-gated so inflow stays bounded.

**Chosen: A + B + C together (user selection).** One reachable pool, three
intake lanes plus the existing fresh tail:
- A discovers revived/old live exits across the full accumulated inventory in
  the one-time bootstrap pass (and later only when triggered).
- B keeps live exits fresh and converts quota-eligible ones to clean exits.
- C gives recently-fetched/reappearing configs a higher-priority liveness path
  than the bulk sweep.
- Fresh stream (full judge) remains the primary new-config path.

Why not single approaches: C misses configs whose source link disappeared; A
alone wastes effort re-probing dead configs and does not keep a live pool; B
has no seed without A/C.

---

## 5. The design

### 5.1 Components and files

| Piece | Change |
|---|---|
| `egress-core/reachable-pool.mjs` (new module) | SQLite-backed store (`reachable-pool.sqlite`, built-in `node:sqlite`) keyed by exit IP; transactional batch upserts; due-selection via indexed `nextLiveCheckAt` / `nextQuotaCheckAt`; backups cap 3; TTL helpers. Pure module for unit tests. SQLite avoids rewriting a 50–150 MB JSON blob per batch at the pool sizes §6 requires. |
| `egress-core/harvest-judge.mjs` | Add a liveness-only path: exit-IP probe + `livenessSeenIps` dedupe + latency; **no quotaJudge call**. Full judge unchanged; quota path accepts `allowSeenExit` for promoter entries. |
| `egress-core/harvester.mjs` | Scheduler priority, new lanes (reachable refresh, quota promoter, refetch), on-demand bulk mode controller, liveness-only verdicts, reachable-pool upserts, extended state, worker-count fix. |
| `egress-core/bulk-sweep.mjs` (new CLI) | Manual trigger/status/cancel/once for the heavy pass: writes/reads `<state-dir>/bulk-sweep.request` and progress; `once` runs the pass directly during bootstrap when the harvester is stopped. |
| `egress-core/supply-loop.mjs` + `fetch-subscriptions.mjs` | Feed Lane C: known (non-appended) fetched lines through a `refetch-seen` hash-log and append unseen lines to `refetch-feed.txt` (bounded; §5.5). |
| `~/.local/state/egress-supply-loop/harvester-state.json` (existing) | Add `bulk: {offset, pass, passStartedAt, lastCompletedAt, lastTriggerAt, lastTriggerReason, active}`, `refetch: {offset}`, `reachable: {lastRefreshAt}`. Single-writer atomic persistence. |
| `~/.local/state/egress-supply-loop/reachable-pool.sqlite` | New reachable pool store (§5.2). |

Defaults chosen by the author (builder may tune):

- Bulk batch: 10,000 lines; refetch drain batch: 2,000–10,000; refresh batch:
  1,000–2,000; promoter batch: 64–256 with capped concurrency (≤16 in-flight
  quota calls default).
- Reachable liveness TTL: 30–60 min (configurable).
- Max configs per exit IP: 3 (primary + 2 backups).
- Refetch seen-log maxEntries: ~1,000,000 (rotation to 900k).
- 4 s liveness probe for bulk sweeps initially; keep 6 s for rechecks/burn.
- Bulk trigger defaults: `--bulk-auto` on; `cleanLowWater` = 25% of target
  clean pins (minimum 50), sustained `lowForMs` = 5 min with no due promoter
  work; `poolFloor` = 100 live exits (or 2× hourly clean demand once K is
  measured); `bulkCooldownMs` = 7 days; auto-triggered batch-slot interleave
  `--bulk-share 0.25` (1 bulk batch per 3 completed higher-priority batches,
  never preempting an in-flight batch); manual `--force` bypasses cooldown and
  `--full` bypasses the interleave cap (continuous bulk whenever P0/P1 are
  idle); auto-triggered bulk never depends on "idle slots".
- `cleanRepromoteBackoffMs`: 1 h after clean-entry expiry/eviction (§5.2).

### 5.2 Reachable pool store

SQLite table (logical record fields; column names may be adjusted):

```sql
CREATE TABLE nodes (
  exit_ip TEXT PRIMARY KEY,
  primary_uri TEXT NOT NULL,
  primary_digest TEXT NOT NULL,
  primary_protocol TEXT,
  primary_node TEXT,
  backups_json TEXT NOT NULL DEFAULT '[]',      -- max 2 backups
  first_seen_at TEXT,
  last_live_at TEXT,
  last_live_latency_ms INTEGER,
  last_source TEXT,                              -- fresh|bulk|refetch|refresh
  last_quota_verdict TEXT,                       -- clean|burned|unknown
  last_quota_at TEXT,
  retry_after_sec INTEGER,
  burned_until TEXT,
  next_live_check_at TEXT,
  next_quota_check_at TEXT
);
CREATE INDEX idx_nodes_next_live ON nodes(next_live_check_at);
CREATE INDEX idx_nodes_next_quota ON nodes(next_quota_check_at);
```

Rules:
- Deduped by exit IP (the quota unit). Backup URIs for the same exit IP are
  capped at 3 total (primary + 2 backups).
- **Every full-judge verdict with an exit IP feeds the pool** (P1/P2/P3, fresh
  and retry alike) via one shared upsert: clean/burned/unknown write
  `last_quota_*`, `burned_until`, `next_quota_check_at`, timestamps, and
  backup URIs. Clean pins therefore also exist in the reachable pool; while
  the clean pool entry is valid, quota eligibility is suspended (no promoter
  work).
- A liveness pass updates `last_live_at`, latency, source, and refreshes
  `next_live_check_at`. If the primary URI fails, try backups sequentially (at
  most 2 extra probes, only on primary failure) and promote the first live
  backup; remove the entry only when all configs for the exit IP fail (the
  URIs remain in `supply.txt` for future bulk passes/refetch).
- `next_quota_check_at` transitions:
  - never quota-tested → now (eligible for promoter);
  - burned → `burned_until` (`Retry-After` seconds, default 1 h);
  - unknown quota error → now + 90 s (matching existing quota-unknown retry);
  - clean, while the clean entry (`clean-exit.json`/`harvest-pool.json`) is
    valid → no promoter work; recycling after a serving-side 429 within the
    6 h clean TTL is **passive** (router/broker re-admission) — do not
    re-probe;
  - clean entry expired or evicted → `now + cleanRepromoteBackoffMs` (default
    1 h), then the promoter re-validates with one quota call (one OK).
- Atomic per-batch transactions; no full-file rewrite per batch. Memory: do
  not materialize 50–150k rows in one JSON object; query due rows by index and
  keep only bounded TTL maps in memory.

### 5.3 Judge modes and dedupe maps

Two distinct seen maps, so pool knowledge never blocks its own quota test:

- **`quotaSeenIps`** — quota gate for the full judge, seeded only from clean
  pool entries (6 h) and the burned map (`Retry-After`/1 h); short in-flight
  reservation while `quotaJudge` runs. It is **not** seeded from the reachable
  pool.
- **`livenessSeenIps`** — collapse map for liveness passes, seeded from
  reachable-pool `last_live_at + TTL` plus in-flight reservations; used only
  by the liveness-only judge and never consulted by the quota gate.

Modes:
- **Full judge** (existing, unchanged): exit-IP probe → `quotaSeenIps`
  dedupe/reserve → broker quota call → clean / burned / unknown → pin clean
  slot, merge `clean-exit.json`, upsert reachable pool.
- **Promoter quota pass (P3)**: for a reachable-pool entry whose
  `next_quota_check_at <= now`, claim a slot and run the quota path with
  `allowSeenExit` for that entry (the entry is already past its own
  burn/timer checks). The promoter reserves the IP in `quotaSeenIps` (short
  TTL) while in flight and writes clean/burned/unknown back to the pool and
  burn map. Promoter concurrency is capped (default ≤16 in-flight; batch
  64–256) so it cannot monopolize worker slots or broker concurrency ahead of
  fresh supply.
- **Liveness-only judge** (new): claim slot → exit-IP probe (`api64.ipify.org`
  and fallbacks; latency measured) → `livenessSeenIps` dedupe/reserve →
  verdict `live` / `duplicate-ip` / `dead`, with `exitIp` and `latencyMs`.
  Releases the slot; **never** calls `/v1/chat/completions`; never marks clean.
- Duplicate exit IP (liveness): add the URI as a backup in the reachable pool
  (cap 3) instead of dropping it.

### 5.4 Scheduler priority (preserves existing re-test order)

Batch selection checks in this order; each batch is bounded (10k default) and
the loop re-checks from P0 after every batch:

- **P0** pin health check (30 s) and DNS guard (existing). Never preempted.
- **P1** due `retry.txt` → `recheck.txt` → `burnQueue` — **ahead of fresh
  supply** (same order as today; `harvester.mjs:1012-1016`). Never preempted
  by lower priorities.
- **P2** fresh stream batch (tail `supply.txt`, full judge; existing).
- **P3** reachable quota promoter: entries with `next_quota_check_at <= now`
  (full judge, capped concurrency). If clean pin count is below target, P3
  may run ahead of P2, but at most one promoter batch per 4 fresh batches
  (configurable) so P3 never starves fresh supply.
- **P4** reachable liveness refresh: entries with `next_live_check_at <= now`
  (liveness-only).
- **P5** refetch lane: `refetch-feed.txt` lines (liveness-only, cooldown-gated).

**Bulk sweep (on-demand only; not part of the steady-state P0–P5 priority
list):** runs only while a bulk request is active (§5.6). To guarantee an
auto-triggered bulk pass makes progress even when P2–P5 queues are
continuously non-empty, the scheduler interleaves **one bulk batch after every
3 completed higher-priority (P2–P5) batches** (`--bulk-share 0.25`; batching
is sequential, so it never preempts an in-flight batch). P0 pin health/DNS
and P1 due retry/recheck/burnQueue checks still run first at every batch
boundary; a P1-only batch does not count toward the 3. A manual/bootstrap
`--full` run bypasses the interleave cap and runs bulk batches whenever P0/P1
are idle. There is no scheduled/recurring full-inventory scan when no request
is active.

Worker-count fix required: replace
`Math.max(1, Math.min(maxWorkers - pinnedSlots.size, acceptedBatch.length))`
(`harvester.mjs:826`) with
`Math.max(1, Math.min(maxWorkers, args.slots - pinnedSlots.size, acceptedBatch.length))`
(in stream scope the slot count is `args.slots`; `maxWorkers` is already
clamped by `args.slots` at `harvester.mjs:774`). With the current unit
(`--max-workers 1024 --max-pins 1024 --slots 2048`), screening workers must
remain `args.slots − pins` rather than `maxWorkers − pins`, otherwise
screening drops to ~0 as pins fill. Whether to raise `maxWorkers` above 1,024
requires the concurrency benchmark (§6), and V5's single-process plateau
(~230 verdicts/s) means >1,024 workers requires more slots/listeners and/or
multiple processes.

### 5.5 Lane C — refetch feed

- In `supply-loop.mjs`, after each fetch runs `appendFresh`, take the lines
  that were **already known** (not newly appended by `appendFresh` in this
  fetch; new lines are handled once by the P2 fresh stream and are not
  duplicated into Lane C; newly appended configs are not added to
  `refetch-seen` so they become eligible on a later re-fetch). Filter with
  `isSupportedConfigLine`, digest, and check a dedicated `refetch-seen.bin`
  hash-log (`maxEntries` ~1M). Unseen lines are appended to
  `refetch-feed.txt` and added to `refetch-seen` at enqueue time; after
  `refetch-seen` rotates (~1M enqueues), old known configs become eligible
  again.
- The harvester skips a refetch line without probing when its digest matches
  an active reachable-pool primary/backup whose `last_live_at` is within the
  liveness TTL.
- `refetch-feed.txt` is bounded: supply-loop enforces a size/line cap
  (backpressure: skip enqueueing when the file is above cap); the harvester
  tails it by `refetch.offset` and resets the offset if the file shrinks
  (same semantics as `supply-tail.mjs`). Rotation/compaction keeps recent
  unread lines.
- Harvester drains it in liveness-only mode at P5; survivors upsert into the
  reachable pool. New configs still go through `appendFresh → supply.txt →
  fresh stream` (P2). No quota calls in this lane.

### 5.6 Lane A — bulk inventory sweep (bootstrap + on-demand)

**Not a periodic steady-state task.** The heavy pass runs:

- **Once at bootstrap** after this design is implemented, to merge the 4.25M
  configs into the reachable pool (`bulk-sweep.mjs once`, or request the
  running harvester); and
- **On demand** via `egress-core/bulk-sweep.mjs request [--force] [--full]`
  (manual) or automatically when live/clean supply runs low.

Mechanics:
- Reads `supply.txt` from `state.bulk.offset` in 10k-line batches, skipping
  blank/invalid lines (`normalizeConfigLine`/`isSupportedConfigLine`), runs
  liveness-only judging, and upserts survivors into the reachable pool. No
  hash-log dependency (it intentionally revisits old configs).
- Offset advances only after the batch's reachable-pool updates and state are
  persisted (crash-safe; restart re-reads the in-flight batch). At EOF:
  record `last_completed_at`, increment `pass`, leave offset at EOF; the next
  request starts a new pass at offset 0. No automatic wraparound.
- `livenessSeenIps` TTL is 30–60 min, so across a ~5.3 h pass the same live
  exit IP can be re-probed 5–10 times; metrics must distinguish unique exits
  from duplicate probes (repeated probes of the same IP within the TTL
  collapse as `duplicate-ip`).
- Manual control: `bulk-sweep.mjs request [--force] [--full] [--reason ...]`
  writes `<state-dir>/bulk-sweep.request` (JSON `{requestedAt, reason, force,
  full}`); `status` prints progress/ETA/state; `cancel` sets a stop flag. If
  the harvester is stopped (bootstrap before serving starts), `bulk-sweep.mjs
  once` runs the same pass directly using the same listener/judge modules.
  The running harvester picks up a request at batch boundaries and clears it
  when done.

**Trigger policy (auto)** — evaluated by the harvester at batch boundaries:
- enabled by `--bulk-auto` (default on);
- condition: clean pins below `cleanLowWater` (default 25% of target clean
  pins, minimum 50) sustained for `lowForMs` (default 5 min) with no due
  promoter entries, **or** reachable live-pool size below `poolFloor`
  (default 100 live exits, or 2× hourly clean demand once K is measured);
- cooldown: no auto-trigger within `bulkCooldownMs` (default 7 days) of
  `lastCompletedAt`; a manual `--force` bypasses the cooldown;
- one bulk pass at a time (request is idempotent);
- resource guardrails: auto-triggered requests are **batch-slot interleaved**:
  one bulk batch per 3 completed higher-priority (P2–P5) batches
  (`--bulk-share 0.25`), never preempting an in-flight batch and never
  counting a P1-only retry batch toward the three. P0/P1 checks still run at
  every batch boundary. Manual/bootstrap `--full` bypasses the interleave cap
  (runs whenever P0/P1 are idle). No dependency on "idle slots".

**Scheduling:** bulk batches are not part of the steady-state P0–P5 priority
list (§5.4), but an active auto-triggered request gets the bounded 1-per-3
batch-slot share above, so low-pool triggers make guaranteed progress without
starving fresh supply, refresh, promoter, retries, or pin health.

### 5.7 Persistence and crash safety

- Existing atomic tmp+rename writes for JSON pools/state; SQLite transactions
  for the reachable pool.
- **Required commit order** (existing code writes `savePool → saveState →
  mergeCleanInto → hashLog.persist`; the design requires the new store before
  cursor advance): commit the batch's `harvest-pool.json` +
  `reachable-pool.sqlite` transaction + `clean-exit.json` merge **before**
  advancing `bulk.offset` / `refetch.offset` / `committedOffset` in
  `harvester-state.json`; hash-log persistence last. Clean results survive a
  crash via `harvest-pool.json` even if `clean-exit.json` is stale.
- In-memory dedupe seeding (matching §5.3):
  - `quotaSeenIps`: clean pool entries (`verifiedAt + ttlMs`) + burned map.
    **Not** seeded from the reachable pool.
  - `livenessSeenIps`: reachable pool `last_live_at + liveness TTL` + in-flight
    reservations.
- Existing signal handling flushes state before exit.

### 5.8 Metrics

- Periodic log line extending `funnel`: `reachable=size`, `dueRefresh`,
  `dueQuota`, bulk state/offset/pass and last trigger reason, refetch backlog,
  lane verdict counters (`bulkLive/Dead/Dup`, `refetchLive/Dead`,
  `promotedClean/Burned`), unique exits vs duplicate probe counts, bulk yield
  per 1k lines (live unique exits and clean per screened).
- Key rates to report: sustained config inflow (fresh appends/h + refetch
  feed/h + bulk/h), unique live exits/h, reachable pool size/age histogram,
  quota→clean yield (per probe and per distinct exit), clean arrival/h, bulk
  throughput (configs/s), claimErr rate, broker concurrency used by promoter.

### 5.9 No-trash candidate lifecycle / retry ladder

No loadable candidate or live exit is permanently discarded; every non-clean
state has an explicit retry path:

| Event | Action | Retry path |
|---|---|---|
| New config appended | P2 fresh stream, full judge | — |
| Liveness passes | upsert exit IP; backups stored | refresh at `next_live_check_at` |
| Quota 200 (clean) | clean pool + reachable pool; quota eligibility suspended | passive router/broker re-admit within 6 h TTL; after expiry/eviction promoter re-probes after 1 h backoff |
| 429 burned | stays in reachable pool; `burned_until` = Retry-After or 1 h | promoter / `burnQueue` re-test after window |
| Quota unknown/timeout | stays in pool; `next_quota_check_at` = now + 90 s | `burnQueue` retry (≤2 tries) |
| Duplicate exit IP | URI added as backup (cap 3) | available if primary fails |
| Primary liveness fails | try backups sequentially (≤2) | promote first live backup |
| All configs for exit IP fail liveness | removed from active reachable pool only; URIs remain in `supply.txt` | next bulk pass (if/when triggered) + refetch lane re-test it; never permanently trashed |
| Front of refetch-seen window | re-fetched known config enqueued when unseen | `refetch-seen` rotates (~1M) so old configs re-enter |
| Bulk pass EOF | record `last_completed_at`; pass++; next request starts at offset 0 | no automatic wraparound; re-run only via manual/auto trigger |
| Unsupported/poison line | dropped at ingest (mihomo cannot load) | only re-evaluated if the scheme/parser allowlist expands |

---

## 6. Capacity model for the 500 RPM hard target

Demand **D = 30,000 requests/hour** (500 RPM). Definitions:
- `K` = served requests per clean exit per quota window (~1 h);
- `q` = clean per distinct live exit (planning band **3.2%**; snapshot 35/589
  = 5.9% and 18/571 = 3.2% earlier, Poisson CI wide ~2–6%);
- `l` = unique live exits per screened config (planning band **0.44%**;
  snapshot 589/163,013 = 0.36%);
- quota probes per distinct exit ≈ **1.74–2.05** observed; `q_probe` ≈ 2.9%
  snapshot (planning 1.8–3.2%);
- current sustained config inflow **63.8k/h** (fresh appends; supply at EOF);
  peak single-process judge rate ~**222–238/s ≈ 800k/h** (V5 plateau ~230/s);
- entire inventory is a **finite stock**: 4,246,068 lines at `l=0.44%` →
  ~18.7k unique live exits (upper bound), at `q=3.2%` → ~598 cleans →
  ~1,794 served requests at K=3 (+~598 positive-probe OKs). That is **~3.6
  minutes** of 500 RPM accumulated once over the one-time ~5.3 h bootstrap
  bulk pass — not recurring supply. Re-scans collapse the same exit IPs; V39
  indicates old inventory yield is far lower than fresh (2,000 dead rechecked
  → 4 exit IPs, 0 clean).

### 6.0 What "500 stable IPs" means for 500 RPM

500 RPM = 30,000 req/h. A clean exit serves `K` requests per quota window
(~1 h), so 500 resident clean IPs support `500 × K` req/h:

| K (req/clean exit/h) | Throughput from 500 clean IPs | RPM |
|---|---|---|
| 3 (shared public) | 1,500/h | 25 |
| 40 (home IP) | 20,000/h | 333 |
| 60 | 30,000/h | 500 |
| 200 (tier max hypothesis) | 100,000/h | 1,667 |

So **500 resident clean IPs** is a useful interim target (today: 51 clean
pins, cap 1,024) but reaches 500 RPM only if `K ≥ 60`. Required resident clean
exits for 500 RPM are `R = ceil(30,000 / K)`: 10,000 (K=3), 3,750 (K=8),
3,000 (K=10), 750 (K=40), 150 (K=200). Gate 0a measures K; until then, both
the 500-IP target and the R-based target are tracked.

### 6.1 Requirement table (planning bands; recompute after Gates 0/1)

`R = D/K` resident quota-live clean exits; TTL-only fresh = `R/6h`; churn
fresh ≈ `R/2h` (conservative: V51's ~2 h mean survival included old 48-pin
eviction; dead-only hazard + 6 h TTL suggests ~3 h mean without cap
evictions); unique exits/h = fresh/q; probes/h = unique × 1.9; configs/h =
unique/l. "Pool stock S" = unique live pool entries needed to supply the
fresh-clean rate at q.

| K (req/clean exit/h) | R resident | Fresh cleans/h TTL / churn | Unique exits/h needed TTL / churn | Quota probes/h TTL / churn | Configs/h TTL / churn | Pool stock S (distinct exits) TTL / churn |
|---|---|---|---|---|---|---|
| 3 (shared public, V50) | 10,000 | 1,667 / 5,000 | 52,083 / 156,250 | 90k–104k / 271k–312k | 11.8M / 35.5M | 52k / 156k |
| 8–10 (unmeasured hypothesis) | 3,000–3,750 | 500–625 / 1,500–1,875 | 15.6k–19.5k / 47k–59k | 27k–39k / 81k–117k | 3.55M–4.44M / 10.65M–13.32M | 15.6k–19.5k / 47k–59k |
| 40 (one home IP, V52) | 750 | 125 / 375 | 3,906 / 11,719 | 6.8k–7.4k / 20.3k–22.3k | 0.89M / 2.66M | 3.9k / 11.7k |
| 200 (unmeasured tier max) | 150 | 25 / 75 | 781 / 2,344 | 1.36k–1.5k / 4.1k–4.5k | 178k / 533k | 0.78k / 2.34k |

Configs/s at TTL / churn: K=3 3,289 / 9,864; K=8–10 986–1,233 / 2,959–3,700;
K=40 247 / 739; K=200 49 / 148.
Compare to actual sustained 63.8k/h and peak 800k/h: the continuous inflow
requirements are **2.9×–8.6× actual** even at K=200 (0.22×–0.67× peak slot
capacity) and **14×–42× actual** at K=40 (1.1×–3.3× peak), and **56×–209×**
(K=8–10) / **186×–556×** (K=3) actual.

### 6.2 Per-K requirements / path to 500 RPM

500 RPM is non-negotiable; each K scenario defines the workstreams required
against today's capacity. "500 clean IPs" yields the §6.0 RPM only.

- **K=3** — requires R=10,000 clean pins (vs 1,024 maxPins), `slots = 11,024`
  (vs 2,048), 1,667–5,000 fresh cleans/h (vs 13.2/h), 11.8M–35.5M configs/h
  (186×–556× today's 63.8k/h inflow); 500 clean IPs give ~25 RPM. Required
  workstreams: serving-pin/slot scaling (11k+), discovery/source scaling,
  multi-process screening (single process plateaus ~230/s). A full-time 222/s
  bulk pass yields only ~113–150 cleans/h if old inventory matched fresh
  yields.
- **K=8–10** — requires R=3,000–3,750 clean pins, `slots = 4,024–4,774`,
  500–625 fresh cleans/h (TTL), 3.55M–13.3M configs/h (56×–209× today);
  500 clean IPs give ~67–83 RPM. Same workstreams as K=3 at smaller scale.
- **K=40** — R=750 fits current maxPins; `slots = 1,774` fits 2,048; needs
  0.89M–2.66M configs/h (14×–42× today) and 125–375 fresh cleans/h. 500 clean
  IPs give ~333 RPM; 750 clean IPs give 500 RPM. A full-time 222/s bulk pass
  is ~450 RPM TTL / ~150 RPM churn upper bound, so new discovery flow is
  still required.
- **K=200** — R=150 and `slots = 1,174` fit today's pins/slots/broker; needs
  178–533k configs/h (2.9×–8.6× today) and 25–75 fresh cleans/h, plus Gate 0a
  confirmation of K=200. 500 clean IPs would allow ~1,667 RPM (pool can be
  smaller).
- **No scenario is satisfied by today's sustained 63.8k/h inflow.** Closing
  that gap — new unique-exit supply (discovery + refetch + on-demand bulk)
  and, for K≤10, serving/screening scale-out — is the core of the 500 RPM
  program, not an optional follow-up.

### 6.3 Serving, pin, and broker constraints (dependencies, outside this design's code scope)

- Slots required = `R + 1,024` screening workers: K=3 11,024; K=8–10
  4,024–4,774; K=40 1,774; K=200 1,174 (current 2,048).
- `maxPins` must be ≥ R; router `buffer_size: 4096` is below R=10,000 at K=3.
- Broker `--max-concurrency 64`: serving at 500 RPM needs ~37 average
  concurrent attempts (8.33 req/s × 1.656 attempts/success × 2.67 s mean;
  p95 5–7 s spikes exceed 64), plus promoter probes: at K=3 125–375 worker
  slots / 63–189 concurrent broker calls; K=8–10 38–142 workers / 19–71
  calls; K=40 10–28 workers / 5–14 calls; K=200 ~2–8 workers / 0.4–1.1
  probes/s. K≤10 needs a larger/capped probe path and broker-concurrency
  headroom (beyond today's 64).
- Bulk/refresh capacity: a single harvester process plateaus at ~230
  verdicts/s (V5). At 222/s, the one-time 4.25M bootstrap bulk pass ≈ 5.3 h
  full-time (manual `--full` / `once`). Steady state has **no scheduled bulk
  load**: its probe budget goes to fresh stream, reachable refresh (S/TTL),
  promoter, and refetch. When an auto-triggered bulk request is active, it
  interleaves at most 1 bulk batch per 3 higher-priority batches (≈25% of
  batch slots, ≈55/s at the plateau), so pool maintenance/serving continue;
  manual `--force --full` is reserved for bootstrap or low-traffic periods.
  `livenessSeenIps` TTL 30–60 min means a 5.3 h bulk pass re-probes the same
  live exit IPs 5–10 times unless dedupe TTL is aligned to pass length.
- Pool size for K=3–10 is S=15.6k–156k entries, plus liveness refresh load
  S/TTL (18.7k at 30 min = 37k probes/h ≈ 10/s; 52k–156k = 104k–312k/h ≈
  29–87/s), consuming a large share of the ~230/s plateau. This is why the
  pool store must be SQLite, not a rewritten JSON blob.
- Quota probe cost: only positive probes consume quota (one OK per fresh
  clean: +1,667/h TTL or +5,000/h churn at K=3 = +5.6%/+16.7% over 30k
  served; +1.7–6.3% at K=8–10; +0.4–1.3% at K=40; ≤0.25% at K=200). Keep
  clean-origin exits on **passive** router/broker re-admission within the 6 h
  TTL; do not re-probe after serving-side 429s (re-probing adds ~+33% OK cost
  at K=3); promoter re-validates only when a clean entry expires/evicts.
- `R = D/K` is a lower bound: if the reset window adds Retry-After time
  (`(W + RetryAfter)/W`, up to ~2.1× for 60 min + 64 min), R and fresh rates
  scale up accordingly. V49 saw 25–30 min recovery vs V52 64–72 min windows —
  measure both.

### 6.4 Measurement gates

- **Gate 0a (quota model — Phase 0, runs in parallel with core A/B/C
  implementation; does not block building)**: on ≥10 fresh exits (new clean
  verdicts from the live pipeline) plus any unshared egress available (home
  IP, IPv6 exits, newly discovered proxies), send requests sequentially at a
  low rate over ≥2 quota windows until 429; record requests-per-IP,
  `Retry-After`, reset timing, and duty-cycle factor. This sets K and the
  10–60× sizing swing.
- **Gate 0b (concurrency/probe cost)**: benchmark 256/512/1,024 workers at
  fixed slots/pins; add slots/ports or multiple harvester processes to test
  >1,024 workers (single process plateaus ~230/s per V5) and record
  throughput + claimErr (known ~3% at 1,536 workers / 41 pins). Compare
  2 s vs 4 s liveness probe timeouts for false-dead rate.
- **Gate 1 (bulk-pass yield calibration)**: during the bootstrap bulk pass,
  emit unique-live-exits/1k and clean-yield/1k every batch (starting with the
  first 100k lines) and compare against the fresh-supply planning bands (V39
  suggests old yield is much lower). The report informs thresholds/cooldown
  for on-demand re-triggers; the one-time bootstrap pass still completes as
  requested.
- **Gate 2 (pool + scope decision)**: after the one-time bootstrap bulk pass
  (and pool is live), measure pool size, unique live exits/h, clean/h, and
  re-validate §6.1.
  Open the follow-on serving-capacity + discovery-scaling workstreams
  whenever `R > maxPins`, `slots < R + 1,024`, router buffer < R, or broker
  concurrency (serving + promoter) exceeds 64 — required workstreams for the
  hard 500 RPM target, not optional. This A/B/C design delivers the reachable
  pool, bulk sweep, refetch, and promoter — prerequisites for the 500 RPM
  program.
- **Acceptance (serving benchmark, out of scope to implement here)**: sustain
  500 RPM with zero client-visible 503/429 while the pool never exhausts,
  backed by measured K, sustained config inflow ≥ the table requirement,
  measured bulk/fresh clean yields, `R ≤ maxPins`, `slots ≥ R + 1,024`, and
  broker concurrency headroom.

---

## 7. Risks / open questions

- `K` (requests per clean exit per window) and the reset model are unmeasured;
  the capacity table branches 10–60× on it. Gate 0a must run first (in
  parallel with implementation).
- Single-process judge plateau (~230 verdicts/s, V5) and claimErr scaling;
  >1,024 concurrent workers needs more slots/processes.
- Discovery volume: no K scenario is satisfied by today's 63.8k/h sustained
  config inflow; closing the gap is a required workstream of the 500 RPM
  program driven by Gates 1–2.
- Serving capacity (resident clean pin slots, router buffer, broker
  concurrency) is outside this design's code scope; current 2,048 listeners /
  1,024 pins cannot hold R for K≤40.
- Pool size S=15.6k–156k entries at K=3–10; SQLite storage and liveness
  refresh load (29–87 probes/s) consume meaningful probe capacity.
- Old-inventory yield may be far below fresh (V39); the 4.25M pile is a
  finite one-shot stock (~598 cleans at planning q), not recurring supply.
- On-demand bulk trigger tuning: thresholds (`cleanLowWater`, `poolFloor`),
  `lowForMs`, and the 7-day `bulkCooldownMs` must balance "re-run when low"
  against heavy resource use; manual `--force` is the override. Auto-triggered
  bulk is interleaved at 1 batch per 3 higher-priority batches (never
  preempting in-flight work) so it cannot starve serving/refill.
- Storage/IO of refetch feed and bulk progress must stay bounded; file
  rotation/backpressure is builder detail.
- Clean-exit legacy quirks (pin restore re-stamping `verifiedAt` without quota
  re-check; 22 stale unknown entries in `clean-exit.json`) are pre-existing
  and out of scope, but the reachable pool must not inherit them and the 6 h
  recycle clock must align with quota state.

---

## 8. What is left to the builder

- Exact module boundaries/flag names/defaults (`--reachable-pool`,
  `--bulk-batch`, `--bulk-auto`, `--bulk-share`, `--bulk-cooldown-ms`,
  `--clean-low-water`, `--pool-floor`, `--reachable-ttl`, `--refetch-feed`,
  `--clean-repromote-backoff-ms`, etc.), `bulk-sweep.mjs` CLI commands
  (`request/status/cancel/once`), SQLite schema/index/transaction details,
  and test-first implementation.
- Refetch feed rotation/compaction and enqueue cap mechanics.
- Probe-timeout tuning, concurrency benchmark harness (Gate 0b), and
  multi-process/more-slots experiment for >1,024 workers.
- Gate 0a quota-measurement procedure and Gate 1 bulk-pass yield calibration.
- Promoting/demoting rules between reachable pool, clean pool, and burn map
  (must stay consistent with the existing `seenExitIps`/burned TTL logic and
  the two-map split in §5.3).
- Bulk trigger thresholds/cooldown/resource-share tuning, refresh TTL,
  promoter target clean pin count and concurrency caps, and metrics format.

---

## 9. Related documents

- `docs/superpowers/specs/2026-12-23-unified-supply-loop-design.md` — current
  stream supply loop (this design supersedes its "no full re-scan" anti-goal;
  note its §3 is stale for current ports/flags — cite the live systemd unit).
- `docs/EGRESS-CLEAN-IP-FINDINGS.md` — V5 (single-process ~230/s plateau),
  V39 (old dead-inventory yield, source saturation), V50 (100 RPM benchmark,
  2–3 req/exit), V51 (steady-state sizing, TTL/churn), V52 (anonymous tier,
  caps removed).
- `docs/diagrams/egress-ip-pipeline.html` — pipeline dataflow diagram.
