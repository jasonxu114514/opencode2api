# Unified Supply Loop — Design (v2)

Worktree: `feat/egress-observability`. Date: 2026-12-23.
Basis: user request (continuous harvester, 10K batches, unified supply, GitHub
auto-discovery) + existing `HARVESTER-DESIGN.md` (v1, built) and
`USER-NOTES-EGRESS-DESIGN.txt`. v2 resolves a builder-review pass (9 findings)
and removes internal inconsistencies from v1.

---

## 1. Intent and why

Serve a constant 500 RPM with zero tolerated downtime. The clean-IP pool burns
~600–750 exits/hour, so the harvester must be a **continuous producer**, not a
one-shot job over a static file. Today the pieces exist but are wired as
one-shot, separate paths:

- `discovery/scrape.mjs` discovers GitHub subscription links but emits
  `mihomo.yaml`/`providers/`, not a feedable link list.
- `fetch-subscriptions.mjs` fetches a *fixed* links file → configs, once, and
  **truncates** its `--out` (it does not append) and slices links from index 0
  only (no offset/skip).
- `subscription-pipeline.mjs` runs fetch→harvest once (`--continuous` only
  re-harvests the same already-fetched file; it never re-fetches or re-discovers).
- Manual VPN-proxy supply (`/tmp/vpn-proxies.txt`, 11,178 configs) is a separate
  path from subscription supply, and lives in `/tmp` (wiped on reboot).

The user wants **one continuous loop** that: discovers/tops-up links from GitHub,
fetches them into config files, folds in the manual VPN-proxy supply, and screens
everything in **batches that finish fast** (~10K at a time) so clean IPs reach the
broker pool quickly. Target scale: ~5M configs over time.

## 2. Goals / non-goals / anti-goals

**Goals**
- One continuous supply loop: discover → fetch → append to supply → batch-screen
  → merge clean exits.
- Unified supply: subscription-derived configs AND the manual VPN-proxy file feed
  the same stream and the same pool. No "manual vs. sub" split.
- Batch processing that **completes**: each ~10K batch is fully screened and its
  clean IPs merged to the broker before the loop moves on (fast feedback, fast
  clean-IP delivery, resumable).
- GitHub auto-discovery tops up the link list continuously (repos rot; links die).
- Reuse every existing piece; keep each independently runnable/testable.

**Non-goals**
- Not rewriting the judge/listener/auto-scale machinery (already built, §9 of
  HARVESTER-DESIGN.md).
- Not changing the broker or the quota model (egress-scoped, `Bearer public`).
- Not building a database yet (v1 design defers Postgres; this loop is file-based
  and builds on the existing cursor/state files).

**Anti-goals**
- Do not re-fetch or re-screen the entire 5M supply each cycle (that is the
  current pain). Batches must be bounded and resumable.
- Do not block the loop on a single dead/slow subscription link.
- Do not spawn N processes per batch; one loop, bounded concurrency.
- Do not re-screen a config that was already screened (durable hash log).

## 3. Constraints (verified)

- mihomo rejects an entire provider refresh (503) on any single unparseable URI →
  the harvester already batch-splits/bisects around malformed configs.
- Quota is egress-scoped (per exit IP), not account-wide
  (`internal/warp/pool.go:148`, `internal/config/config.go:91`).
- Subscriptions are the richer source. Aliveness is cited two ways in the repo:
  `fetch-subscriptions.mjs` header says ~30% alive / ~9 configs each;
  `HARVESTER-DESIGN.md` §9 says ~48% alive. Both are samples; treat ~30–48% as the
  planning band and measure the real rate on the first full cycle. (Not
  load-bearing for v1 tuning; revisit once the loop runs.)
- Existing building blocks (all in `egress-core/`): `discovery/scrape.mjs`
  (+`sources.mjs` seeds, `lib.mjs`), `fetch-subscriptions.mjs`,
  `subscription-pipeline.mjs`, `harvester.mjs` (`--continuous`, waves, persisted
  cursor+burned state via `--state-file`), `harvest-ingest.mjs` (dedupe by
  config hash), `harvest-judge.mjs`, `listener-manager.mjs`, `auto-scale.mjs`.
- Link seed exists: `great-proxy/harvest/discovered-20261217/subscriptions.txt`
  (58,123 links). Manual supply: `/tmp/vpn-proxies.txt` (11,178 configs, `/tmp` —
  must be relocated to a persistent path; see §5.3).
- **Port safety:** the user's vpntest/deploy owns 52000–56702. `harvester.mjs`
  defaults `portBase: 52000` and `listener-manager.mjs` defaults
  `DEFAULT_PORT_BASE = 52000` — **inside the user's range**. The loop MUST pass
  `--port-base 56800` explicitly (funnel.mjs/measure-1k.mjs already default to
  56800). Do not rely on the harvester default.
- `fetch-subscriptions.mjs` specifics that shape the design: `main()` does
  `links.slice(0, args.limit)` (head slice only, no offset) and
  `fs.writeFileSync(args.out, ...)` (truncate). `fetchLink` is single-attempt,
  8s timeout, no retry.
- `scrape.mjs` writes `mihomo.yaml`/`pool.proxies`/`report.json`/`providers/`;
  `report.json` stores only **redacted** hosts, so a separate process cannot
  recover URLs from it. `--if-needed` skips network work when the report is fresh
  with ≥`--min-providers` (default 1) valid providers; `--max-subs` defaults to 40.

## 4. Approaches considered

**A. Additive orchestrator (chosen).** A new `supply-loop.mjs` sequences the
existing pieces in a loop and adds three small things: (1) a streaming batch mode
in the harvester (tail-by-offset + screened-hash log), (2) a `--emit-links`
option inside `scrape.mjs`, (3) link-cursor + append logic in the loop. Every
existing module stays independently runnable/testable; the loop is thin glue.
Low risk, fastest to build, easiest to reason about.

**B. Fuse fetch+discovery into `harvester.mjs` as built-in stages.** Fewer
processes, but entangles network fetch/discovery with screening, makes each piece
harder to run/test alone, and risks the harvester's resume state. Rejected.

**C. Rewrite the pipeline around a database (Postgres) from the start.** The v1
HARVESTER-DESIGN.md already defers Postgres; the user wants speed-to-working now.
Rejected for v1 (can be a later swap-in).

Chosen: **A**, per user.

## 5. The design

### 5.1 New piece: `egress-core/supply-loop.mjs` (the orchestrator)

A long-running process with **two independent rhythms**:

- **Producer rhythm (the loop):** discover/top-up links → fetch a bounded slice →
  append new configs to the single growing supply file. Runs on a
  `--cycle-interval` (default ~10m); discovery re-runs on its own slower interval
  (default 6h) inside the loop.
- **Consumer rhythm (the harvester):** spawned **once** as a long-running child
  that tails the supply file and screens in batches. The loop does **not await**
  the harvester per cycle — it keeps fetching/appending while the harvester runs.
  When the harvester catches up (no new configs), it **idles** (waits for file
  growth), it does not exit and does not wrap.

```
┌──────────────────────────────────────────────────────────────────┐
│ PRODUCER LOOP (every ~10m)              CONSUMER (spawned once)   │
│                                                                  │
│ 1. DISCOVER  scrape --if-needed --emit-links → links.txt (top-up)│
│ 2. FETCH     fetch-subscriptions (link slice) → snapshot.txt     │
│ 3. APPEND    snapshot.txt → supply.txt (dedup vs appended set)   │
│                                          ┌──────────────────────┐│
│ 4. REPEAT    (sleep cycle-interval)      │ harvester tails      ││
│                                          │ supply.txt, screens  ││
│                                          │ 10K/batch, merges    ││
│                                          │ clean, idles if empty││
│                                          └──────────────────────┘│
└──────────────────────────────────────────────────────────────────┘
```

- **Discover/top-up (step 1):** run `discovery/scrape.mjs --if-needed
  --emit-links links.txt` on the discovery interval. `--emit-links` is a new
  additive option **inside scrape.mjs** (a separate emitter cannot work: the
  report stores only redacted hosts). It appends newly-validated links to
  `links.txt`, deduped. The 58K `subscriptions.txt` seeds `links.txt` on first run.
- **Fetch (step 2):** the **loop owns the link cursor** (not the fetcher). The
  loop reads `links.txt`, takes the next un-fetched slice (tracking a cursor +
  per-link last-fetched timestamp in `loop.json`), writes that slice to a temp
  links file, and runs `fetch-subscriptions.mjs --links <slice> --out snapshot.txt`.
  This sidesteps the fetcher's head-slice/truncate behavior without changing the
  fetcher. Dead links are retried on a later cycle (cursor + cooldown), so no link
  is starved. (Optional additive: a 2× retry inside `fetchLink`; not required.)
- **Append (step 3):** append `snapshot.txt` to the single growing `supply.txt`,
  skipping configs whose hash is already in the appended set (the loop keeps this
  set in memory + persists it, cheap since it only guards appends).
- **Consumer:** `harvester.mjs --stream-source supply.txt --batch-size 10000
  --port-base 56800 --merge-pool clean-exit.json --state-file <state>` spawned
  once as a detached/background child. See §5.2. **The loop owns the child:** it
  monitors the harvester process and restarts it on crash (the `--state-file`
  makes restart resume-safe: offset + screened-hash log + burned all persist).
  A crashed harvester that nothing restarts would silently stop production.
- **Repeat (step 4):** sleep `--cycle-interval`, loop.

State lives in a persistent `--state-dir` (default
`~/.local/state/egress-supply-loop`, matching the native-free convention — NOT
`/tmp`, which is wiped on reboot): `links.txt`, `supply.txt`,
`vpn-proxies-seed.txt` (copy of the manual supply), `loop.json` (link cursor,
per-link last-fetched, appended-hash set, last-discovery ts, cycle count), and
the harvester `--state-file` (offset + screened-hash log path + burned).

### 5.2 Harvester change: streaming batch mode over a growing supply

**Correction to the current-state description.** `--continuous` already advances
through the supply: `advanceWave()`/`loadWave()` (harvester.mjs:487-510) walk
`waveOffset` across `allCandidates` in `--batch-load-cap` slices (default 4000),
and `persist()` + `mergeCleanInto()` run **every tick** (harvester.mjs:478), so
clean exits are already flushed to the broker continuously, not only at a batch
boundary. The real gap is **not** batch completion — it is that the supply is
snapshotted once at startup (`ingestSources` over a fixed file), so configs
appended later (new fetches) are never picked up without a restart.

Two existing mechanisms must NOT be leaned on for cross-batch dedupe:
- `seenExitIps` is keyed by **exit IP**, not config hash (harvester.mjs:309-320);
  it collapses same-exit configs, not same-config re-screens.
- `harvest-ingest.mjs` dedupes **within one call** (a per-call seen set); it does
  not persist across ingests.

**The change — tail the supply by offset + a persisted screened-hash log:**

- `--stream-source <file>`: instead of ingesting the whole file once, the
  harvester tracks a **byte offset** into the supply file and reads only the
  newly-appended region each pass. It never re-reads or re-ingests the full
  5M-line file per batch.
- **Screened-hash log (durable cross-batch dedupe):** every screened config's
  hash is recorded. Storage shape (my call, for 5M scale): an **open-addressed
  in-memory table of `BigUint64Array`** (linear probing, load factor ≤ 0.7, so a
  5M-entry table is an 8M-slot × 8B = **64MB** ArrayBuffer) plus **8MB occupancy
  bytes** and a **40MB `BigUint64Array` insertion-order log** (for rotation +
  persistence) — **~112MB of buffers, ~320MB RSS measured at 5M entries** — NOT a
  JS `Set` of Buffers/BigInts (~400–600MB of per-entry object overhead) and NOT
  hex strings (~300MB+). The table is persisted to a **binary file of 8-byte
  digests** (5M × 8B = 40MB on disk) and reloaded at startup. The log is
  **rotated by count** (keep the most recent N, default 2M; amortized trim to
  0.9·N) so it cannot grow unbounded. Before screening a candidate, probe the
  table; skip if present. This is distinct from the per-call ingest dedupe and
  the exit-IP seen set.
- `--batch-size N` (default 10000) is the **screening batch**: screen up to N
  newly-read candidates, then `persist()` (flush pool + merge clean exits —
  already runs every tick, so this is a natural checkpoint), advance the offset,
  and read the next region. Each batch *completes* (verdicts persisted) before the
  next.
- **Relationship to `--batch-load-cap` (4000):** `--batch-load-cap` remains the
  **mihomo provider-load** slice (how many URIs are loaded into the provider at
  once, bisected around malformed lines). A 10000-candidate screening batch is
  loaded into the provider in ceil(10000/4000)=3 provider waves **within the
  batch** — the batch sub-loads waves; it does not replace the wave machinery.
  The two caps are independent: load-cap bounds provider size, batch-size bounds
  the judge checkpoint interval. Keep load-cap ≤ batch-size.
- **Exhaustion behavior (differs from `--continuous`):** when the supply is
  exhausted, stream mode **idles** — it waits for the file to grow (polls the
  offset) instead of wrapping to wave 0 and calling `judge.resetSeen()`. Wrapping
  + resetSeen re-screens everything and wastes quota; that is wrong for a growing
  supply. Idle-until-new-data is the continuous-producer behavior the user asked
  for ("never wait" applies to quota resets, not to waiting on the producer).
- Reuse existing `loadState`/`saveState`, extended with `offset` and a
  `screenedLogPath`; reuse `persist()`.

### 5.3 Unified supply file + dedupe

- **One growing supply file** (`supply.txt`), not a per-cycle union. The loop
  appends to it: (a) the manual VPN-proxy configs **once at startup**, and (b)
  each fetch snapshot as it arrives. The harvester tails this single file.
- **Manual supply is a standing seed appended once**, not re-included every cycle.
  Because it is appended once and the screened-hash log prevents re-screening, the
  11,178 manual configs are screened exactly once. (Re-adding them every cycle
  would be pure waste; the hash log already makes re-adds no-ops, but appending
  once is cleaner.)
- **`supply.txt` is strictly append-only.** The loop only ever appends (fetch
  snapshots); it never truncates, rewrites, or rotates the file in place. The
  harvester's byte offset is only meaningful under this invariant — any rewrite
  would invalidate it and either re-screen or skip configs. If rotation is ever
  needed, it must be coordinated: stop-the-world, archive, reset offset to 0.
- **Persistent path (my call):** `/tmp/vpn-proxies.txt` is wiped on reboot, which
  would silently drop the manual seed mid-loop. The loop copies the manual supply
  to a persistent path at startup (`<state-dir>/vpn-proxies-seed.txt`, or a
  configured `--manual-supply` path) and warns if the source is missing. The
  supply file itself also lives in the persistent state dir, not `/tmp`.
- Dedupe is by config hash: the loop's append-set guards appends, and the
  harvester's screened-hash log guards screening. A manual config that also appears
  in a subscription is screened once.

### 5.4 Naming / versioning / process model (my calls)

- Orchestrator: `egress-core/supply-loop.mjs` (new). Everything else keeps its name.
- Scrape adapter: `--emit-links <file>` option **inside** `scrape.mjs` (additive).
  A separate emitter process cannot recover URLs from `report.json` (redacted).
- Harvester flags: `--stream-source <file>`, `--batch-size N`.
- **Relationship to `subscription-pipeline.mjs`:** `supply-loop.mjs` **supersedes**
  it for the continuous path. `subscription-pipeline.mjs` is kept for one-shot
  rich-source runs (it already has a reusable spawn pattern); the two coexist, with
  the loop as the long-running producer.
- **Process model:** the harvester is spawned once as a long-running child; the
  loop does not await it. The harvester idles on empty supply; the loop keeps
  producing. (Alternative — harvester exits per batch and is re-spawned — was
  rejected: it loses the in-memory screened set and listener state each restart.)

### 5.5 Testing (TDD — tests first for the changed module)

No existing test file covers `harvester.mjs` or `subscription-pipeline.mjs`
(only `fetch-subscriptions.test.mjs` covers `normalizeSubscriptionBody`). The
streaming batch mode is the core correctness risk, so it lands **test-first**:
- screened-hash log: append/lookup/rotate; never re-screen a hash.
- tail-by-offset: reads only newly-appended region; correct across appends.
- batch boundary: `persist()` + merge fires per batch; offset advances.
- exhaustion: idles (no wrap, no resetSeen) until the file grows.
- loop: link cursor advances; dead links retried; append-set dedupes.

## 6. Data flow

```mermaid
flowchart LR
  GH[GitHub repos/search] -->|scrape --if-needed --emit-links| L[links.txt]
  SEED[58K subscriptions.txt seed] --> L
  L -->|loop slices links, fetch-subscriptions| SNAP[snapshot.txt]
  MAN[manual vpn-proxies seed, persistent] -->|appended once| U[supply.txt]
  SNAP -->|appended per cycle| U
  U -->|harvester --stream-source, tails by offset| S[screen 10K batches]
  S -->|clean exits| P[clean-exit.json broker pool]
  S -->|state: offset + screened-hash log + burned| ST[(state-dir)]
  ST -->|resume| S
```

## 7. What's left to the builder

- Exact binary layout of the screened-hash log (8-byte digest is the pick; rotation
  count default 2M) — builder may tune.
- Link-cursor + cooldown mechanics in `loop.json` — builder's call within the
  constraint that no link is starved and dead links are retried.
- Concurrency knob defaults (slots, fetch concurrency, cycle-interval) — tune at
  runtime; 56800 port base is fixed (port safety).
- Postgres swap-in for the seen/burned/pool/screened state — deferred, not v1.

## 8. Out of scope (v1)

- Database backend (Postgres).
- Broker/session→node mapping changes.
- WireGuard/IPv6 work (separately blocked, see session notes).
---

## 9. Implementation status & proof (2026-12-23)

Built and proven:

| File | Change |
|------|--------|
| `egress-core/hash-log.mjs` (+test) | NEW: open-addressed `BigUint64Array` screened-hash log (parallel occupancy bytes; 64-bit digests; amortized rotation) |
| `egress-core/supply-tail.mjs` (+test) | NEW: byte-offset tailing reader with `{limit}`, partial-line carry, shrink rescan |
| `egress-core/supply-loop.mjs` | NEW: producer orchestrator (discover→fetch→append; spawns/monitors the streaming harvester child) |
| `egress-core/harvester.mjs` | `--stream-source`, `--batch-size`, `--screened-log`, `--screened-max`, `--idle-ms`; stream loop (tail→hash-dedupe→provider bisect→judge→persist/merge; idle when empty, never wrap) |
| `egress-core/listener-manager.mjs` | `uriWithFragment`: do NOT append a `#fragment` to `vmess://` (mihomo 503s the whole provider on fragmented vmess); provider-name parse also understands vmess `ps` |
| `egress-core/harvest-ingest.mjs` | `nodeNameFor`: for `vmess://` use the JSON `ps` field (matches mihomo's proxy name) |
| `egress-core/discovery/scrape.mjs` | `--emit-links <file>`: append validated subscription links, deduped |

### Proof evidence

- **Unit tests:** `node --test egress-core/hash-log.test.mjs egress-core/supply-tail.test.mjs`
  → 17/17 pass (plus harvest-ingest tests: 31/31 total).
- **hash-log at 5M entries:** add 15.3s, persist 0.1s → 38.1MB binary file,
  reload 1.1s, hit-check true, ~321MB RSS (buffers ~186MB incl. transient GC
  copies). Rotation path (3M adds, 2M cap): 10.2s, size bounded ≈2M.
- **Streaming harvester on real configs** (24 real `/tmp/vpn-proxies.txt` configs,
  16 slots, port-base 57000, ctrl 19931, batch 10): 4 batches screened
  (10+10+4+10), real verdicts: dead at exit-ip (curl probe), duplicate-ip,
  burned at quota with real exit IPs (e.g. 72.57.78.170, 163.172.214.188).
  Live tailing proven: appending 10 new configs mid-run → harvester woke and
  read them (`stream batch: 10 fresh of 10 read (offset 8747)`); state persisted
  `offset` + 7 burned IPs; `screened.bin` = 34×8=272 bytes.
- **vmess fix:** 10 vmess configs → before: provider 503 "cannot unmarshal !!str
  vmess" (10/10 dropped); after: 10/10 accepted, 0 claim errors, real exit-ip
  verdicts (all dead in this sample).
- **supply-loop producer e2e:** links.txt seeded 58,123; manual seed 11,178 →
  9,043 fresh appended (hash-dedupe collapsed 2,135 dupes); fetch 6 links →
  1 config → appended 1; second run: cursor 6→12, manual not re-appended,
  append 0 fresh. State dir has supply.txt 9,044 lines, appended.hashes.bin
  9,044×8, loop.json.
- **Full loop e2e (sudo):** supply-loop spawned harvester child; producer cycles
  (cursor 4→8→12); harvester screened batches of 10 with real verdicts
  (dead/burned, real exit IPs).

### Notes / caveats

- **Clean verdicts were not observed** in the proof window: every config that
  reached the quota judge got HTTP 429 (free usage limit) for its exit IP. The
  clean→pool→merge code path is unchanged from the existing harvester.
- **Run as root (or via `sudo -n`):** the listener manager spawns mihomo with
  `sudo -n ...` when not root; a node process with `NoNewPrivs=1` cannot
  `sudo`. Launch the loop/harvester via `sudo -n node ...` (or a root service).
- **Ports:** loop passes `--port-base 57000` and `--harvest-controller
  http://127.0.0.1:19931` to avoid the user's 52000–56702 range and the stale
  funnel mihomo on 56800–56895/19930.

### Hardening (review follow-up, verified)

- **Definitive-verdict hashing + bounded retry.** The stream loop no longer
  hash-adds every freshly-read line. Only configs that were loaded AND reached a
  real probe (stage ≠ `claim`) are marked screened. Load failures (transient
  mihomo 503 or malformed) and claim-stage failures are re-queued to
  `<harvestDir>/retry.txt` and retried up to `MAX_RETRIES=3` attempts, after
  which they are hash-added (`retry-limit (n) — marking screened`). A transient
  controller blip can no longer discard a 10K batch forever.
  Verified: supply with 1 valid + `vless://bad` → `confirmed=1 requeued=1`, then
  retry batch drops → attempt 2 → attempt 3 → `retry-limit (3)`; `screened.bin`
  = 2 digests; `retry.txt` empty.
- **Persist order + signal handler + committed offset.** `persist()` (pool +
  state) now runs BEFORE `hashLog.persist()`; SIGTERM/SIGINT in stream mode
  flushes pool/state + hash log then exits. State persists `committedOffset`
  (advanced only after a batch's screening + hash-add completes), not the tail's
  read offset — so an interrupted in-flight batch is re-read on restart instead
  of being skipped forever. Verified: SIGTERM 2s into batch 1 → state offset 0,
  0 hashes; restart → re-read from offset 0 → `confirmed=10` → next batch.
- **Loop singleton + stray harvester cleanup.** `supply-loop.mjs` writes
  `loop.pid` and refuses to start if another live loop holds the state dir; it
  records `harvester.pid` on spawn, terminates a stray recorded harvester from a
  crashed loop before spawning a new one, and removes both PID files on
  graceful shutdown (after waiting up to 2.5s for the child to flush). Verified:
  second loop exits 1 ("refusing to start: another supply-loop (pid …) holds …");
  SIGTERM removes `loop.pid`; after `kill -9` of the loop, the next start logs
  "terminating stray harvester pid …" and takes over.
