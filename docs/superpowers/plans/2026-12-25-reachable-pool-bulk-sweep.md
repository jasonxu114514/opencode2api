# Reachable Pool + Bulk Sweep + Refetch Lane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a SQLite-backed reachable exit pool, one-time/on-demand bulk inventory sweep, refetch lane, quota promoter, and light steady-state scheduler to the egress harvester without touching serving-side code.

**Architecture:** New pure modules (`reachable-pool.mjs`, `scheduler-policy.mjs`, `supply-append.mjs`, `pool-ops.mjs`, `harvester-lanes.mjs`) carry all testable logic; `harvester.mjs`, `supply-loop.mjs`, `harvest-judge.mjs`, and `bulk-sweep.mjs` wire them in. The reachable pool is a SQLite database via Node's built-in `node:sqlite`; JSON state remains in `harvester-state.json`. Heavy bulk scanning is a separate on-demand mode (bootstrap once + low-water trigger, 7-day cooldown, guaranteed 1-per-3 batch-slot interleave when auto), never a scheduled steady-state scan.

**Tech Stack:** Node ESM (v26.15.1), built-ins only (`node:test`, `node:assert/strict`, `node:sqlite`, `node:child_process`, `node:fs`), existing mihomo slot manager + judge.

**Spec:** `docs/superpowers/specs/2026-12-25-reachable-pool-sweep-design.md`

## Global Constraints

- Node builtins only; no external packages. `node:sqlite` is allowed and verified present (Node v26.15.1).
- Full judge semantics unchanged: exit-IP probe (4 s; 6 s for recheck/burn/refresh) → quota call via broker `POST /v1/chat/completions` `stream:false` `X-Native-Proxy` → 200+content=clean, 429=burned, else unknown. Liveness-only mode **never** calls the quota broker.
- Two dedupe maps stay separate: `quotaSeenIps` = clean pool (6 h) + burned map (Retry-After/default 1 h) only, **not** seeded from reachable pool; `livenessSeenIps` = reachable-pool `last_live_at + ttl` + in-flight reservations, never consulted by quota gate. Promoter calls use `allowSeenExit: true`.
- Every full-judge verdict with an exit IP upserts the reachable pool (`clean` → `next_quota_check_at = NULL`; `burned` → `burned_until = now + (retryAfterSec>0 ? retryAfterSec*1000 : 3_600_000)`; `unknown` quota-stage → `now + 90_000`). Clean expiry/eviction → `now + cleanRepromoteBackoffMs` (default 3_600_000).
- Scheduler priority: P0 pin health (30 s)/DNS guard → P1 `retry.txt` → `recheck.txt` → due `burnQueue` (ahead of fresh) → P2 fresh stream → P3 promoter (≤16 in-flight, ≤1 ahead-batch per 4 fresh batches) → P4 reachable liveness refresh → P5 refetch feed → on-demand bulk. Auto bulk gets **1 batch per 3 completed P2–P5 batches** (`--bulk-share 0.25`), never preempts an in-flight batch, P1-only batches do not count; `--bulk-full` runs bulk whenever P0/P1 idle; no dependency on "idle slots".
- Bulk trigger defaults: `--bulk-auto` on; clean pins < `Math.max(50, floor(cleanTarget*0.25))` sustained `lowForMs=300_000` with no due promoter work, OR reachable live pool < `poolFloor=100`; cooldown `bulkCooldownMs=604_800_000` (7 d); manual `--force` bypasses cooldown; one bulk pass at a time; bulk batch 10k lines; EOF → `lastCompletedAt=now`, `pass++`, offset stays EOF, no wraparound; next request starts offset 0.
- Refetch lane: only lines **already known** before `appendFresh` (digest present in `appendSet`, not newly appended this snapshot) and not in `refetch-seen` (maxEntries 1_000_000) are appended to `refetch-feed.txt` (cap 64 MiB default); new lines never duplicated; refetch line skipped without probing if digest matches an active reachable config with `last_live_at >= now - reachableTtlMs`.
- Worker budget: `Math.max(1, Math.min(maxWorkers, args.slots - pinnedSlots.size))` (replaces `maxWorkers - pinnedSlots.size` at `harvester.mjs:826`).
- Commit order inside a batch: `harvest-pool.json` + reachable SQLite transaction + `clean-exit.json` merge **before** advancing cursors in `harvester-state.json`; hash-log persist last.
- Times in SQLite are epoch-ms integers. Default reachable liveness TTL 30 min (1_800_000 ms); max 3 configs per exit IP (primary + 2 backups); max backups tried sequentially on primary liveness failure = 2.
- No changes to serving/router/broker code or error codes; no changes to anonymous template.
- Tests run with `node --test egress-core/<file>` from the repo root; full suite `node --test egress-core`.

## Review Focus

1. **Same-exit collisions in liveness batches**: two configs resolving to one exit IP must collapse to one primary + backup entry (cap 3) and never create duplicate primaries or lose configs. Covered in Tasks 1, 6, 7.
2. **Dedupe-map isolation**: an IP seeded in `livenessSeenIps` must still be quota-tested by full judge/promoter; an IP in `quotaSeenIps` must still be liveness-probed by refresh/sweep; `allowSeenExit` must not leak to normal full-judge calls. Covered in Task 3.
3. **Auto-bulk progress**: with P2–P5 queues continuously non-empty, an active auto bulk request must still execute exactly one bulk batch per 3 completed P2–P5 batches (P1-only batches don't count, in-flight batch never preempted); cooldown/force/cancel respected. Covered in Tasks 2 and 5.
4. **Refetch separation**: lines newly appended by `appendFresh` in the same snapshot must not be enqueued into refetch feed; known reappearing lines enqueue once per refetch-seen rotation; active reachable digests skip probing. Covered in Task 4.
5. **Crash-safe commit & idempotency**: re-running a batch after a crash without advancing cursors must not corrupt pool state (idempotent upserts, stable backup cap), and clean entries survive state/clean merge ordering. Covered in Tasks 1 and 8 verification.

---

## File Structure

| File | Responsibility |
|---|---|
| `egress-core/reachable-pool.mjs` (new) | SQLite store for live exit IPs + configs (primary/backups), TTL due queries, quota state transitions |
| `egress-core/scheduler-policy.mjs` (new) | Pure worker-budget, lane choice (P0–P5 + bulk interleave), bulk trigger/cooldown, counters |
| `egress-core/supply-append.mjs` (new) | `appendFresh` (moved), known-line refetch selection + bounded feed append, refetch line filtering/candidate construction |
| `egress-core/bulk-sweep.mjs` (new) | CLI: `request/status/cancel/once`, request/cancel files, once arg builder/spawn guard |
| `egress-core/pool-ops.mjs` (new) | Apply liveness/quota verdicts to pool, backup-promotion helpers, burnQueue scheduling helper |
| `egress-core/harvester-lanes.mjs` (new) | Batch runners: liveness candidates (concurrency), pool refresh with backup promotion, pool quota promotion orchestration |
| `egress-core/harvest-judge.mjs` (modify) | Two dedupe maps, liveness-only mode, `allowSeenExit`, latencyMs, injectable probe/quota fns |
| `egress-core/supply-tail.mjs` (modify) | Add `hasNew()` |
| `egress-core/harvester.mjs` (modify) | Wire pool, judge maps, scheduler, lanes, bulk controller/--bulk-once, persistence order, worker fix, metrics |
| `egress-core/supply-loop.mjs` (modify) | Use `supply-append.mjs`; create refetch-seen log; pass `--refetch-feed` to harvester |
| `egress-core/funnel.mjs`, `measure-1k.mjs` (modify) | Update judge options to `quotaSeenIps`/`livenessSeenIps` |
| `egress-core/quota-model-probe.mjs` (new) | Gate 0a quota-window probe CLI + testable loop |
| `egress-core/bench-harvester.mjs` (new) | Gate 0b bench argument builder + log summarizer |

---

### Task 1: Reachable pool SQLite store

**Files:**
- Create: `egress-core/reachable-pool.mjs`
- Test: `egress-core/reachable-pool.test.mjs`

**Interfaces:**
- Produces: `openReachablePool(dbPath)` returning store `{ upsertLive, promoteConfig, recordQuota, markCleanUnavailable, get, getDueLive, getDueQuota, getLiveSince, findActiveConfigByDigest, remove, size, close }`.
  - `upsertLive({ exitIp, config, latencyMs = 0, at, source, ttlMs })`, `config = { uri, digest, protocol, nodeName }`; inserts node + config (new exit → `next_quota_check_at = at`), existing exit adds unseen digest to configs (cap 3 total: keep primary + 2 newest backups), refreshes `last_live_at`, `last_live_latency_ms`, `last_source`, `next_live_check_at = at + ttlMs`. Returns `{ created, addedConfig }`.
  - `promoteConfig(exitIp, digest, { at, latencyMs = 0, ttlMs })` → sets `primary_digest = digest`, live fields, `next_live_check_at`; returns boolean (false if config missing).
  - `recordQuota(exitIp, verdict, { at, retryAfterSec = null, unknownRetryMs = 90000, defaultBurnMs = 3600000 })` → `clean`: `burned_until = NULL`, `next_quota_check_at = NULL`; `burned`: `burned_until = next_quota_check_at = at + (retryAfterSec > 0 ? retryAfterSec*1000 : defaultBurnMs)`; `unknown`: `burned_until = NULL`, `next_quota_check_at = at + unknownRetryMs`. Returns boolean.
  - `markCleanUnavailable(exitIp, at, backoffMs)` → `next_quota_check_at = at + backoffMs`; returns boolean.
  - `get(exitIp)` → `{ exitIp, primary, backups, configs, firstSeenAt, lastLiveAt, lastLiveLatencyMs, lastSource, lastQuotaVerdict, lastQuotaAt, retryAfterSec, burnedUntil, nextLiveCheckAt, nextQuotaCheckAt }` or null (`primary = {uri,digest,protocol,nodeName}`, `backups` array, `configs` = primary + backups).
  - `getDueLive(at, limit)` / `getDueQuota(at, limit)` → array of entries (same shape) ordered by due timestamp; dueQuota excludes rows with `next_quota_check_at IS NULL` or `burned_until > at`.
  - `getLiveSince(minLiveAt)` → `[{exitIp, lastLiveAt}]` where `last_live_at >= minLiveAt`.
  - `findActiveConfigByDigest(digest, liveAfterMs)` → `{ exitIp, liveAt } | null`.
  - `remove(exitIp)`, `size()`, `close()`.
- Schema (epoch-ms INTEGER timestamps):
  `nodes(exit_ip PK, primary_digest, first_seen_at, last_live_at, last_live_latency_ms, last_source, last_quota_verdict, last_quota_at, retry_after_sec, burned_until, next_live_check_at, next_quota_check_at)` with indexes on both next_* columns; `configs(exit_ip, digest, uri, protocol, node_name, created_at, PK(exit_ip,digest))` + index on digest.

- [ ] **Step 1: Write failing tests** in `egress-core/reachable-pool.test.mjs` covering:
```js
import test from "node:test"; import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { openReachablePool } from "./reachable-pool.mjs";
const cfg = (n) => ({ uri: `vless://h${n}:443`, digest: `d${n}`, protocol: "vless", nodeName: `cand-${n}` });
// new exit -> primary + immediate quota due; re-open persists
// upsert same exit with 3 more digests keeps primary + 2 newest backups (total 3 configs)
// repeating the same upsertLive inputs (crash replay) creates no duplicate configs and leaves primary unchanged
// recordQuota transitions: clean->nextQuota null; burned retryAfter 120->burnedUntil=at+120000; burned null->at+3600000; unknown->at+90000
// markCleanUnavailable -> at+3600000; getDueLive/getDueQuota ordering+limit+burned exclusion
// promoteConfig moves backup to primary; findActiveConfigByDigest finds primary+backup, respects liveAfterMs; remove clears
```
- [ ] **Step 2: Run test** `node --test egress-core/reachable-pool.test.mjs` → FAIL (module missing).
- [ ] **Step 3: Implement** `egress-core/reachable-pool.mjs` using `import { DatabaseSync } from "node:sqlite"`; `CREATE TABLE IF NOT EXISTS`; enable `PRAGMA journal_mode=WAL`; prepared statements; `at`/`ttlMs` integers. `upsertLive` keeps primary_digest unchanged when exit exists; deletes oldest non-primary config when count > 3.
- [ ] **Step 4: Run test** → PASS (plus `node --test egress-core/reachable-pool.test.mjs`).
- [ ] **Step 5: Commit** `git add egress-core/reachable-pool.mjs egress-core/reachable-pool.test.mjs && git commit -m "feat(egress): add SQLite reachable-pool store"`.

---

### Task 2: Scheduler, bulk-slot interleave, trigger policy

**Files:**
- Create: `egress-core/scheduler-policy.mjs`
- Test: `egress-core/scheduler-policy.test.mjs`

**Interfaces:**
- Produces:
  - `computeWorkerBudget({ maxWorkers, slots, pinned })` → `Math.max(1, Math.min(maxWorkers, slots - pinned))`.
  - `chooseLane(state)` where state = `{ retry, recheck, burnDue, bulkActive=false, bulkFull=false, batchSlotsSinceBulk=0, bulkEvery=3, cleanBelowTarget=false, promoterDue=false, promoterAheadBudget=0, fresh=false, refreshDue=false, refetch=false }`; returns `"retry"|"recheck"|"burn"|"promoter"|"bulk"|"fresh"|"refresh"|"refetch"|null` in this order: retry → recheck → burn → (bulkActive && bulkFull → bulk) → (bulkActive && batchSlotsSinceBulk >= bulkEvery → bulk) → (cleanBelowTarget && promoterDue && promoterAheadBudget > 0 → promoter) → fresh → promoterDue → refreshDue → refetch → (bulkActive → bulk) → null.
  - `nextBulkCounter(count, lane)` → `lane === "bulk" ? 0 : ["fresh","promoter","refresh","refetch"].includes(lane) ? count+1 : count`.
  - `bulkEveryFromShare(share = 0.25)` → `Math.max(1, Math.round((1 - share) / share))` (0.25 → 3).
  - `canActivateBulkRequest({ request, lastCompletedAt, now, cooldownMs })` → `Boolean(request) && (request.force === true || lastCompletedAt == null || now - lastCompletedAt >= cooldownMs)`.
  - `evaluateBulkTrigger({ now, pinsClean, cleanTarget, lowSince, lowForMs = 300000, noPromoterDue, poolLive, poolFloor = 100, lastCompletedAt, cooldownMs = 604800000, autoEnabled = true, requestPending = false })` → `{ trigger, reason }` where reason is `"pool-floor" | "clean-low" | null`; returns `{trigger:false,reason:null}` when `requestPending`, `!autoEnabled`, or inside cooldown; pool-floor checked before clean-low; clean-low requires `pinsClean < Math.max(50, Math.floor(cleanTarget * 0.25))`, `noPromoterDue`, `lowSince != null`, `now - lowSince >= lowForMs`.
  - `normalizeHarvesterState(raw)` → fills defaults `{ ..., bulk: {offset:0, pass:0, passStartedAt:null, lastCompletedAt:null, lastTriggerAt:null, lastTriggerReason:null, active:false}, refetch: {offset:0}, reachable: {lastRefreshAt:null} }` preserving existing fields.
- [ ] **Step 1: Write failing tests** covering: worker budget cases (`{1024,2048,1024}→1024`, `{1024,2048,39}→1024`, `{4096,2048,1024}→1024`, `{1024,2048,2048}→1`); `chooseLane` P1 order (retry beats fresh, burn beats fresh); auto bulk interleave: with fresh+refresh+refetch always true, `batchSlotsSinceBulk` 0/1/2 returns non-bulk, 3 returns `"bulk"`, after bulk counter resets to 0; P1-only lane via `nextBulkCounter` leaves count unchanged; `bulkFull` returns `"bulk"` after P1; auto bulk with no P2–P5 returns `"bulk"`; promoter-ahead only with budget>0; trigger: pool-floor fires, clean-low requires sustained lowForMs + noPromoterDue, cooldown blocks, requestPending/autoEnabled false block; `canActivateBulkRequest` force bypass; `normalizeHarvesterState` defaults.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Implement** `egress-core/scheduler-policy.mjs` (pure functions, no imports).
- [ ] **Step 4: Run test** → PASS.
- [ ] **Step 5: Commit** `git add egress-core/scheduler-policy.mjs egress-core/scheduler-policy.test.mjs && git commit -m "feat(egress): scheduler policy with bulk-slot interleave and trigger policy"`.

---

### Task 3: Judge — two dedupe maps, liveness-only mode, `allowSeenExit`

**Files:**
- Modify: `egress-core/harvest-judge.mjs`
- Modify (call sites): `egress-core/funnel.mjs:144-150`, `egress-core/measure-1k.mjs:107-108`, `egress-core/harvester.mjs:399-407`
- Test: `egress-core/harvest-judge.test.mjs` (new)

**Interfaces:**
- Consumes: listenerManager `claim({nodeName,...}) → {index, port}`, `release(slot)`.
- Produces:
  - `probeExitIp(port, timeoutMs = 4000, execFn?)` → `{ ok, ip, latencyMs, error }` (latency measured around curl; existing timeout logic/fallbacks unchanged).
  - `createHarvestJudge({ listenerManager, model = DEFAULT_MODEL, brokerUrl = DEFAULT_BROKER, quotaSeenIps = new Map(), livenessSeenIps = new Map(), seenTtlMs = 6*3600*1000, keepCleanSlots = false, livenessSeenTtlMs = 5*60*1000, probeFn = probeExitIp, quotaFn = quotaJudge })` → `{ judge, judgeBatch, probeExitIp, quotaJudge, resetSeen }`.
  - `judge(candidate, opts = {})` with `opts = { mode = "full", allowSeenExit = false, probeTimeoutMs }`:
    - `mode === "liveness"`: claim → `probeFn(slot.port, probeTimeoutMs ?? IP_PROBE_TIMEOUT_MS)`; fail → `{ name, verdict: "dead", stage: "exit-ip", error, slot: slot.index }`; if `livenessSeenIps` has unexpired entry for `exitIp` → `{ name, verdict: "duplicate-ip", stage: "exit-ip", exitIp, latencyMs, slot: slot.index }`; else set `livenessSeenIps.set(exitIp, now + livenessSeenTtlMs)` → `{ name, verdict: "live", stage: "exit-ip", exitIp, latencyMs, slot: slot.index }`; release slot; never call `quotaFn`.
    - `mode === "full"`: existing flow using `quotaSeenIps`; skip duplicate-ip gate when `allowSeenExit` is true; reserve `quotaSeenIps.set(ip, now + UNKNOWN_SEEN_TTL_MS)` (5 min) before quota; unknown → delete reservation; burned → set TTL `retryAfter>0 ? retryAfter*1000 : 3600*1000`; clean → set `seenTtlMs`; include `latencyMs`; pin slot only when `verdict==="clean" && keepCleanSlots`.
  - `resetSeen()` purges only expired entries of `quotaSeenIps`.
- Update callers to pass `quotaSeenIps: seenExitIps, livenessSeenIps: new Map()` (preserve existing behavior); in `measure-1k.mjs:107` change `const seenExitIps = new Set();` to `const seenExitIps = new Map();` (new judge reserves via `Map.set`; `Set` would throw at runtime); `funnel.mjs` already uses a Map.

- [ ] **Step 1: Write failing tests** in `egress-core/harvest-judge.test.mjs`: fake listenerManager (tracks claimed/released, slot `{index:0, port:1}`), fake probeFn/quotaFn, Maps.
  1. liveness live → `{verdict:"live", exitIp, latencyMs}`, `quotaCalls===0`, slot released; second same IP → `duplicate-ip`; dead probe → `{verdict:"dead", stage:"exit-ip"}`; IP in `quotaSeenIps` still returns live.
  2. full judge: IP in `livenessSeenIps` still calls quotaFn; IP in `quotaSeenIps` → `duplicate-ip` without quota call; `allowSeenExit:true` calls quotaFn even if in `quotaSeenIps`; burned sets `quotaSeenIps` expiry `now + retryAfter*1000`; unknown deletes reservation (immediate retry allowed); clean with `keepCleanSlots:true` does not release slot.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Implement** changes in `harvest-judge.mjs`; update the three call sites.
- [ ] **Step 4: Run** `node --test egress-core/harvest-judge.test.mjs` and `node --test egress-core` → PASS.
- [ ] **Step 5: Commit** `git add egress-core/harvest-judge.mjs egress-core/harvest-judge.test.mjs egress-core/funnel.mjs egress-core/measure-1k.mjs egress-core/harvester.mjs && git commit -m "feat(egress): split quota/liveness dedupe maps and add liveness-only judge"`.

---

### Task 4: Supply append + refetch feed + supply-loop wiring

**Files:**
- Create: `egress-core/supply-append.mjs`
- Modify: `egress-core/supply-loop.mjs` (remove local `appendFresh` at `:215`; import from `supply-append.mjs`; add refetch-seen hash-log + feed path; replace snapshot APPEND block with `recordFetchSnapshot`; pass `--refetch-feed` to harvester)
- Test: `egress-core/supply-append.test.mjs`

**Interfaces:**
- Consumes: `isSupportedConfigLine`, `normalizeConfigLine` from `harvest-ingest.mjs`; `digestOf` from `hash-log.mjs`; `nodeNameFor` from `harvest-ingest.mjs`.
- Produces:
  - `appendFresh(supplyPath, lines, appendSet)` — exact existing semantics from `supply-loop.mjs:215-231` (filter supported, digest, skip `appendSet.has`, add; append; `appendSet.persist()`).
  - `selectKnownUnseen({ lines, appendSet, refetchSeen, normalize = normalizeConfigLine, supported = isSupportedConfigLine, digest = digestOf })` → `[{line, digest}]` for supported lines whose digest is already in `appendSet` and absent from `refetchSeen`; pure (no mutation of refetchSeen); dedupe within batch via local Set.
  - `linesToCandidates(lines, { normalize = normalizeConfigLine, supported = isSupportedConfigLine, digest = digestOf, nameFor = nodeNameFor })` → `{ candidates: [{uri, name, digest, protocol}], skipped }` (`uri` = normalized line, `protocol` = scheme before `://`).
  - `filterRefetchLines({ lines, reachable, liveAfterMs, limit, normalize, supported, digest, nameFor })` → `{ candidates, skipped }`; for each supported line (up to limit), if `reachable.findActiveConfigByDigest(digest, liveAfterMs)` → skipped++; else candidate.
  - `appendRefetchFeed(feedPath, entries, { maxBytes = 64*1024*1024 } = {})` → `{ appended, capped }`; appends only entries that fit under `maxBytes` from current file size (line + `\n`); returns count appended and count capped.
  - `recordFetchSnapshot({ lines, supplyPath, appendSet, refetchSeen, feedPath, maxFeedBytes = 64*1024*1024 })` → select known-unseen **before** `appendFresh`, append fresh to supply, append known entries to feed under cap, add only actually-appended digests to `refetchSeen` and `refetchSeen.persist()`, return `{ fresh, refetchCandidates, refetchAppended, refetchCapped }`.

- [ ] **Step 1: Write failing tests** in `supply-append.test.mjs` using temp files and real `createHashLog` objects:
  - First snapshot with line A (new): `supply` gets A, `fresh=1`, `refetchAppended=0`.
  - Second snapshot with A + new B: A is known → enqueued to feed once; B appended fresh but **not** enqueued.
  - Third snapshot with A again: A already in refetchSeen → not enqueued.
  - Unsupported line ignored. Cap: existing feed near `maxFeedBytes` → capped entries not added to refetchSeen (so a later call can enqueue them).
  - `linesToCandidates` returns protocol/name/digest; `filterRefetchLines` skips digest found by fake `reachable.findActiveConfigByDigest` and respects limit.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Implement** `supply-append.mjs`; in `supply-loop.mjs` create `const refetchSeen = createHashLog({ path: path.join(stateDir, "refetch-seen.bin"), maxEntries: 1_000_000 });` and `refetchFeedPath = path.join(stateDir, "refetch-feed.txt")`; add supply-loop arg `--refetch-feed-max-bytes` (default 64 MiB) and pass only `--refetch-feed` (path) to the harvester in `startHarvester()`; in APPEND block call `const r = recordFetchSnapshot({ lines: snapshotLines, supplyPath, appendSet, refetchSeen, feedPath: refetchFeedPath, maxFeedBytes: args.refetchFeedMaxBytes })`, use `r.fresh` for `appended`/`appendedTotal`/appends.jsonl/log and add log `refetch: enqueued=${r.refetchAppended} capped=${r.refetchCapped}`.
- [ ] **Step 4: Run** `node --test egress-core/supply-append.test.mjs` and `node --check egress-core/supply-loop.mjs` → PASS.
- [ ] **Step 5: Commit** `git add egress-core/supply-append.mjs egress-core/supply-append.test.mjs egress-core/supply-loop.mjs && git commit -m "feat(egress): feed refetch queue from known re-fetched configs"`.

---

### Task 5: Bulk sweep CLI

**Files:**
- Create: `egress-core/bulk-sweep.mjs`
- Test: `egress-core/bulk-sweep.test.mjs`

**Interfaces:**
- Produces:
  - `requestBulk({ stateDir, force = false, full = false, reason = "manual", now = Date.now() })` → merges existing `bulk-sweep.request` JSON (`force ||=`, `full ||=`, `requestedAt = now`, `reason`), atomic write, returns request `{requestedAt, reason, force, full}`.
  - `readBulkRequest(stateDir)`, `clearBulkRequest(stateDir)`.
  - `cancelBulk({ stateDir, now = Date.now() })` → writes `bulk-sweep.cancel` `{requestedAt}`; `isBulkCancelled(stateDir)`; `clearBulkCancel(stateDir)`.
  - `readBulkStatus(stateDir)` → `{ request, cancelled, bulk }` (bulk from `harvester-state.json` `state.bulk`, null if missing).
  - `buildHarvesterArgs({ stateDir, home = process.env.HOME, full = false })` → array beginning `[harvesterPath, "--stream-source", path.join(stateDir,"supply.txt"), "--state-file", path.join(stateDir,"harvester-state.json"), "--out", path.join(stateDir,"harvest-pool.json"), "--merge-pool", path.join(home,".local/state/native-free/clean-exit.json"), "--screened-log", path.join(stateDir,"screened-hashes.bin"), "--harvest-dir", path.join(stateDir,"harvester"), "--harvest-controller", "http://127.0.0.1:19931", "--slots", "2048", "--port-base", "26000", "--max-pins", "1024", "--max-workers", "1024", "--batch-size", "10000", "--batch-load-cap", "4000", "--broker", "http://127.0.0.1:18790", "--model", "deepseek-v4.1-flash-free", "--reachable-pool", path.join(stateDir,"reachable-pool.sqlite"), "--refetch-feed", path.join(stateDir,"refetch-feed.txt"), "--bulk-once", ...(full ? ["--bulk-full"] : [])]` (harvesterPath = path.resolve(dirname, "harvester.mjs")).
  - `spawnOnce({ stateDir, home, full = false, spawnFn = child_process.spawn, pidAliveFn = isAlive, nodeBin = process.execPath })` → if `harvester.pid` exists and alive → `{ spawned:false, reason:"harvester-running" }`; else spawn harvester with `buildHarvesterArgs` (stdio inherit, detached true) → `{ spawned:true, child }`.
  - CLI `main(argv)`: `request [--force] [--full] [--reason R]`, `status`, `cancel`, `once [--full]`, all accept `--state-dir D` (default `~/.local/state/egress-supply-loop`); print JSON to stdout; guarded by `if (import.meta.url === pathToFileURL(process.argv[1]).href)`.
- [ ] **Step 1: Write failing tests**: request creates file; second request merges force/full without losing flags; read/clear; cancel/is/clear; status reads state file's bulk; `buildHarvesterArgs` includes `--bulk-once`, `--reachable-pool`, optional `--bulk-full`; `spawnOnce` refuses when fake pid alive and spawns expected args when dead.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Implement** `bulk-sweep.mjs` (atomic tmp+rename writes; isAlive via `process.kill(pid,0)`).
- [ ] **Step 4: Run test** `node --test egress-core/bulk-sweep.test.mjs` → PASS.
- [ ] **Step 5: Commit** `git add egress-core/bulk-sweep.mjs egress-core/bulk-sweep.test.mjs && git commit -m "feat(egress): add bulk-sweep CLI (request/status/cancel/once)"`.

---

### Task 6: Pool ops + burnQueue scheduling helpers

**Files:**
- Create: `egress-core/pool-ops.mjs`
- Test: `egress-core/pool-ops.test.mjs`

**Interfaces:**
- Consumes: `openReachablePool` (Task 1).
- Produces:
  - `applyLivenessVerdict({ pool, verdict, candidate, at, ttlMs, source })` → for `verdict.verdict === "live" || "duplicate-ip"` with `exitIp`: `pool.upsertLive({ exitIp, config: { uri: candidate.uri, digest: candidate.digest, protocol: candidate.protocol, nodeName: candidate.name }, latencyMs: verdict.latencyMs ?? 0, at, source, ttlMs })`, returns `"upserted"`; otherwise returns `"dead"`.
  - `applyQuotaVerdict({ pool, verdict, at })` → if no `verdict.exitIp` return false; `clean` → `pool.recordQuota(...,"clean",{at})`; `burned` → `recordQuota(...,"burned",{at, retryAfterSec: verdict.retryAfter})`; `unknown` with `stage === "quota"` → `recordQuota(...,"unknown",{at})`; returns boolean.
  - `promoteBackupConfig({ pool, exitIp, digest, at, latencyMs = 0, ttlMs })` → `pool.promoteConfig(exitIp, digest, {at, latencyMs, ttlMs})`.
  - `updateBurnQueue(burnQueue, digest, uri, verdict, at, opts = {})` (`digest` is the burnQueue key, i.e. callers pass `String(candidate.digest)`; `opts = {unknownRetryMs=90000, maxUnknownTries=2, defaultBurnMs=3600000}`) → burned with exitIp sets `{uri, exitIp, readyAt: at + (retryAfter>0?retryAfter*1000:defaultBurnMs)}`; unknown quota-stage with exitIp increments `tries` (max prev/cand 0 + 1), keeps ≤ maxUnknownTries at `readyAt=at+unknownRetryMs`; clean deletes entry; returns entry or null.
- [ ] **Step 1: Write failing tests** with temp SQLite pool: live verdict creates primary; duplicate-ip verdict with same exitIp + new digest adds backup; quota clean/burned/unknown update pool state; updateBurnQueue burned/unknown/clean transitions and retry limits.
- [ ] **Step 2: Run test** → FAIL.
- [ ] **Step 3: Implement** `pool-ops.mjs`.
- [ ] **Step 4: Run test** → PASS.
- [ ] **Step 5: Commit** `git add egress-core/pool-ops.mjs egress-core/pool-ops.test.mjs && git commit -m "feat(egress): pool verdict and burn-queue helpers"`.

---

### Task 7: Harvester lanes + supply-tail `hasNew()`

**Files:**
- Create: `egress-core/harvester-lanes.mjs`
- Modify: `egress-core/supply-tail.mjs` (add `hasNew()`; returns true when `fs.statSync(path).size > pos || carry.length > 0`, false on missing file)
- Test: `egress-core/harvester-lanes.test.mjs`, `egress-core/supply-tail.test.mjs` (append test case)

**Interfaces:**
- Consumes: `pool` store (Task 1), `judge` (Task 3), `applyLivenessVerdict`/`applyQuotaVerdict`/`promoteBackupConfig` (Task 6).
- Produces:
  - `processLivenessCandidates({ candidates, judge, pool, source, at, ttlMs, probeTimeoutMs, concurrency = 1 })` → `{ screened, live, duplicateIp, dead, claimErr }`; runs `judge(candidate, { mode: "liveness", probeTimeoutMs })` with bounded worker loop; live → live++, duplicate-ip → duplicateIp++, dead/unknown-exit-ip → dead++, stage claim error → claimErr++; applies `applyLivenessVerdict` on live/duplicate-ip.
  - `refreshPoolEntries({ entries, judge, pool, at, ttlMs, probeTimeoutMs = 6000, concurrency = 1 })` → `{ refreshed, promoted, removed, claimErr, probes }`; for each due entry tries configs in order primary then backups; on first `live`/`duplicate-ip` verdict: `promoteBackupConfig` (works for primary too, updates live fields), `refreshed++`, `promoted++` if config digest !== entry.primary.digest; if all dead → `pool.remove(exitIp)`, `removed++`; claim error leaves entry untouched, `claimErr++`. Candidate `name` uses config.nodeName; `uri`/`digest`/`protocol` from config.
  - `promoteEntries({ entries, judge, concurrency = 16 })` → `{ results: [{entry, verdict}], claimErr }`; for each entry builds candidate from `entry.primary` (`{uri, name: nodeName, digest, protocol}`), calls `judge(candidate, { mode: "full", allowSeenExit: true })` with bounded concurrency; judge throws/stage claim → claimErr and no result; returns raw verdicts (caller applies pool + pin + burnQueue).
- [ ] **Step 1: Write failing tests** with fake judge `(cand, opts)=>{ calls.push({cand,opts}); return next }`, temp SQLite pool:
  - liveness batch: live upserts primary; second duplicate-ip adds backup; dead doesn't insert; concurrency ≤ limit; judge opts `{mode:"liveness"}`.
  - refresh: primary live refreshes (`refreshed=1`); primary dead + backup live promotes backup (`promoted=1`, primary.digest changed); all dead removes (`removed=1`); claim error keeps entry.
  - promoteEntries calls judge with `{mode:"full", allowSeenExit:true}` and primary candidate; caps concurrency; reports claimErr on throw.
  - supply-tail `hasNew()` true after append, false when consumed/missing; a fresh `createSupplyTail({ path, offset: 0 })` re-reads from the start after the prior tail reached EOF (rewind/re-trigger semantics).
- [ ] **Step 2: Run tests** → FAIL.
- [ ] **Step 3: Implement** `harvester-lanes.mjs` + `hasNew()` in `supply-tail.mjs`.
- [ ] **Step 4: Run tests** `node --test egress-core/harvester-lanes.test.mjs egress-core/supply-tail.test.mjs` → PASS.
- [ ] **Step 5: Commit** `git add egress-core/harvester-lanes.mjs egress-core/harvester-lanes.test.mjs egress-core/supply-tail.mjs egress-core/supply-tail.test.mjs && git commit -m "feat(egress): harvester lane runners and supply-tail hasNew"`.

---

### Task 8: Harvester integration

**Files:**
- Modify: `egress-core/harvester.mjs`

**Interfaces (consumes Tasks 1–7):**
- **Args** (parseArgs defaults): `reachablePool` (default `path.join(path.dirname(stateFile || harvestDir), "reachable-pool.sqlite")`), `refetchFeed` (default dirname/refetch-feed.txt), `reachableTtlMs` 1_800_000, `bulkAuto` true (`--bulk-auto-off` disables), `bulkFull` false, `bulkOnce` false, `bulkShare` 0.25, `bulkCooldownMs` 604_800_000, `cleanTarget` 0 (resolved after maxPins to `maxPins`), `cleanLowWater` 0 (resolved to `Math.max(50, Math.floor(cleanTarget*0.25))`), `poolFloor` 100, `lowForMs` 300_000, `cleanRepromoteBackoffMs` 3_600_000, `refreshBatch` 1_000, `refetchBatch` 5_000, `bulkBatch` 10_000, `promoterBatch` 64.
- **Init** (after judge construction):
  - `const reachable = openReachablePool(args.reachablePool);`
  - `quotaSeenIps`: seed from local clean pool `pool.nodes` (`verifiedAt+ttlMs`) + `state.burned`; `livenessSeenIps`: seed `reachable.getLiveSince(Date.now() - args.reachableTtlMs)` as `exitIp → lastLiveAt + ttlMs`; pass both to `createHarvestJudge` with `livenessSeenTtlMs: args.reachableTtlMs` (replace `seenExitIps` variable usage; pin-health/restore dead release deletes from `quotaSeenIps`).
  - Worker formula uses `computeWorkerBudget({ maxWorkers, slots: args.slots, pinned: pinnedSlots.size })`.
  - `refetchTail = createSupplyTail({ path: args.refetchFeed, offset: state.refetch?.offset || 0 })`; `let bulkTail = null` (created fresh on every bulk pass activation — see choose/bulk lane; never reuse a tail across passes because `createSupplyTail` only rewinds on file shrink).
  - State persistence adds `bulk`, `refetch`, `reachable` via `normalizeHarvesterState`; reorder `persist()`: save `harvest-pool.json` → merge `clean-exit.json` → `saveState` (with offsets) ; hash-log persist stays after persist calls.
- **Full-judge verdicts**: extend `recordVerdict` so any verdict with `verdict.stage === "quota" && verdict.exitIp` calls `applyQuotaVerdict({ pool: reachable, verdict: v, at: now })` after the clean/burned branches (clean also recordQuota handled here). Pin evict/expiry hooks call `reachable.markCleanUnavailable(ip, now, args.cleanRepromoteBackoffMs)`; dead-pin health release/restore failure calls `reachable.remove(ip)`.
- **Main loop (stream mode)** replaces fixed retry→recheck→burn→fresh ladder with scheduler:
  - Each iteration: pin health / DNS guard (P0); compute booleans `retry`, `recheck`, `burnDue` (peek only), `fresh = tail.hasNew()`, `promoterDue = reachable.getDueQuota(now, 1).length > 0`, `refreshDue = reachable.getDueLive(now, 1).length > 0`, `refetch = refetchTail.hasNew()`, `bulkActive` (request file present/active or args.bulkOnce).
  - Track `batchSlotsSinceBulk`, `promoterAheadBudget` (grant +1 per 4 completed fresh batches while clean pins < cleanTarget, consume on promoter-ahead), `cleanLowSince`, `bulkEvery = bulkEveryFromShare(args.bulkShare)`.
  - `chosen = chooseLane({...})`; execute chosen lane:
    - `retry`/`recheck`/`burn`: existing blocks (only consume when chosen).
    - `fresh`: existing `tail.readNew` batch + `screenFresh`.
    - `promoter`: `entries = reachable.getDueQuota(now, args.promoterBatch)`; preload their primary configs with `loadProviderBatched(lm, "egress", lines, [...pinnedLines.values()])` (same helper as `screenFresh`) so `judge.claim` takes the fast path; `const {results, claimErr} = await promoteEntries({entries, judge, concurrency: 16})`; for each `{entry, verdict}`: `recordVerdict({...verdict, name: entry.primary.nodeName})`, `updateBurnQueue(burnQueue, String(entry.primary.digest), entry.primary.uri, verdict, now)`; if clean with `slotPort != null`, set `pinnedLines.set(entry.primary.nodeName, lm.uriWithFragment(entry.primary.uri, entry.primary.nodeName))` (and re-assert the selector binding as `screenFresh` does) so later provider reloads keep the pinned line; clean slot/clean-pool pinning is handled by `recordVerdict` from `v.slot`/`v.slotPort`/`v.name`.
    - `refresh`: `entries = reachable.getDueLive(now, args.refreshBatch)`; `await refreshPoolEntries({entries, judge, pool: reachable, at: now, ttlMs: args.reachableTtlMs, probeTimeoutMs: 6000, concurrency: ...})`; update `state.reachable.lastRefreshAt`.
    - `refetch`: `lines = refetchTail.readNew({limit: args.refetchBatch})`; `{candidates} = filterRefetchLines({lines, reachable, liveAfterMs: now - args.reachableTtlMs, limit: args.refetchBatch})`; `await processLivenessCandidates({candidates, judge, pool: reachable, source: "refetch", at: now, ttlMs: args.reachableTtlMs, concurrency: ...})`; `state.refetch.offset = refetchTail.offset`.
    - `bulk`: read request file; activate if `canActivateBulkRequest` (manual request) or `args.bulkOnce`; on activation (state.bulk.active false → true) set `state.bulk.active = true, state.bulk.offset = 0, state.bulk.passStartedAt = now, bulkTail = createSupplyTail({ path: args.streamSource, offset: 0 })` — **always recreate `bulkTail` from offset 0 on every pass activation** (and for `--bulk-once`), so a second/re-triggered pass reads the file from the start instead of reusing an EOF-positioned tail; process `lines = bulkTail.readNew({limit: args.bulkBatch})` via `linesToCandidates` + `processLivenessCandidates(... source:"bulk")`; log `bulk batch result: confirmed=${screened} requeued=${claimErr}` (Gate 0b parser accepts `bulk batch result:`); `state.bulk.offset = bulkTail.offset`; if cancel flag → clear request/cancel, `active=false`; if `!bulkTail.hasNew()` → EOF: `lastCompletedAt=now`, `pass++`, `active=false`, `bulkTail=null`, `clearBulkRequest`, `clearBulkCancel`, log completion.
    - `null`: persist, sleep idleMs (still run auto-trigger check before sleep).
  - Auto trigger: when !bulkActive and !bulkOnce: update `cleanLowSince`; call `evaluateBulkTrigger({now, pinsClean: countClean(pool), cleanTarget, lowSince: cleanLowSince, lowForMs, noPromoterDue: !promoterDue, poolLive: reachable.size(), poolFloor, lastCompletedAt: state.bulk.lastCompletedAt, cooldownMs: args.bulkCooldownMs, autoEnabled: args.bulkAuto, requestPending: false})`; if trigger → `requestBulk({stateDir: path.dirname(args.stateFile), reason, now})`, update `lastTriggerAt/lastTriggerReason`.
  - Update `batchSlotsSinceBulk = nextBulkCounter(batchSlotsSinceBulk, chosen)` after each executed lane; persist after each batch.
  - Extend `logFunnel()` line: `reachable=${reachable.size()} dueLive=${...} dueQuota=${...} bulk=${state.bulk.active?`on@${state.bulk.offset}`:"off"} refetch=${refetchTail.offset}` + lane counters.
  - `--bulk-once`: after init, set `state.bulk.active=true`, offset 0, `bulkFull=true`, loop only bulk lane until EOF then `persist()`, `reachable.close()`, exit 0.
  - Add `--bulk-full` behavior via `bulkFull` in chooseLane state.
  - Ensure `reachable.close()` on shutdown/signal.

- [ ] **Step 1: No new unit test** (wiring only; logic covered by Tasks 1–7). Run static checks before editing to record baseline: `node --check egress-core/harvester.mjs`.
- [ ] **Step 2: Implement** wiring in `harvester.mjs` exactly per Interfaces. Update `recordVerdict`/`screenFresh`/`persist`/`releaseExpiredPins`/pin evict/health hooks and args parser. Add imports from new modules.
- [ ] **Step 3: Run** `node --check egress-core/harvester.mjs` and `node --test egress-core` → PASS.
- [ ] **Step 4: Smoke static grep**: confirm `computeWorkerBudget`, `chooseLane`, `applyQuotaVerdict`, `evaluateBulkTrigger`, `bulkOnce`, `refetchFeed`, `reachable` appear in harvester; confirm `maxWorkers - pinnedSlots.size` no longer present.
- [ ] **Step 5: Commit** `git add egress-core/harvester.mjs && git commit -m "feat(egress): wire reachable pool, scheduler, lanes, and bulk mode into harvester"`.

---

### Task 9: Gate 0a/0b measurement tools

**Files:**
- Create: `egress-core/quota-model-probe.mjs`
- Create: `egress-core/bench-harvester.mjs`
- Test: `egress-core/quota-model-probe.test.mjs`, `egress-core/bench-harvester.test.mjs`

**Interfaces:**
- `quota-model-probe.mjs`:
  - `runQuotaProbe({ send, now = Date.now, sleep = (ms) => new Promise(r => setTimeout(r, ms)), maxRequests = 500, maxWaitMs = 7_200_000, pollMs = 30_000 })` → sequential `send(n)` returns `{status, retryAfterSec?}`; on first non-200 (429) record `okCount`, `retryAfterSec`, `first429At = now()`; then poll `send` every `pollMs` (cap `maxWaitMs`) until 200 → `{okCount, first429At, retryAfterSec, resetAfterMs, totalRequests, exhausted:true}`; if all `maxRequests` are 200 → `{okCount:maxRequests, exhausted:false}`.
  - CLI flags `--broker http://127.0.0.1:18790 --proxy socks5h://127.0.0.1:<port> --model deepseek-v4.1-flash-free --max-requests 500 --poll-ms 30000 --max-wait-ms 7200000 --json`; `send` POSTs broker `/v1/chat/completions` with `X-Native-Proxy: <proxy>`, `stream:false`, prompt `"Reply exactly: OK"`; prints JSON result.
- `bench-harvester.mjs`:
  - `buildBenchArgs({ stateDir, workers = 1024, slots = 2048, pins = 0, probeTimeoutMs = 4000, supplySample, full = true })` → same base args as `buildHarvesterArgs` plus `--max-workers`, `--slots`, `--max-pins`, `--bulk-once` (no `--bulk-full` unless full) and `--stream-source supplySample`, plus `--idle-ms 500`.
  - `parseHarvesterLog(text)` → `{ screened, dead, dupIp, quota, claimErr, batches: [{ms, confirmed}] }` from `funnel:` and `(?:stream|bulk) batch result:` lines (accepts both stream and bulk batch result lines); `summarizeBench({screened, claimErr, elapsedMs})` → `{ ratePerSec, claimErrRate }`.
  - CLI `--workers --slots --pins --probe-timeout-ms --supply-sample --state-dir --json`.
- [ ] **Step 1: Write failing tests**: quota probe with fake `send` sequence `[200,200,429(retryAfter 60), 200]` and fake clock/sleep (advance by sleep ms) → `okCount=2, retryAfterSec=60, exhausted=true, resetAfterMs=...`; no-429 path; bench arg builder includes worker/slot/pin flags and `--bulk-once`; log parser + summarize rate/claimErrRate.
- [ ] **Step 2: Run tests** → FAIL.
- [ ] **Step 3: Implement** both scripts.
- [ ] **Step 4: Run tests** → PASS.
- [ ] **Step 5: Commit** `git add egress-core/quota-model-probe.mjs egress-core/bench-harvester.mjs egress-core/quota-model-probe.test.mjs egress-core/bench-harvester.test.mjs && git commit -m "feat(egress): add Gate 0a/0b measurement tools"`.

---

## Final Verification (run after all tasks)

- `node --test egress-core` — all unit tests pass.
- `node --check egress-core/harvester.mjs egress-core/supply-loop.mjs egress-core/bulk-sweep.mjs egress-core/harvest-judge.mjs` — no syntax errors.
- Smoke CLI (temp dir): `node egress-core/bulk-sweep.mjs request --force --full --state-dir /tmp/egress-smoke && node egress-core/bulk-sweep.mjs status --state-dir /tmp/egress-smoke && node egress-core/bulk-sweep.mjs cancel --state-dir /tmp/egress-smoke` — prints request JSON, status with request+cancelled, cancel JSON.
- Runbook after deploy (operator, not tests):
  1. **Gate 0a**: `node egress-core/quota-model-probe.mjs --proxy socks5h://127.0.0.1:<fresh-clean-slot> --json` on ≥10 fresh clean pins; record K / Retry-After / reset timing.
  2. **One-time bootstrap**: `bulk-sweep.mjs request --force --full` (running harvester) or `bulk-sweep.mjs once --full` (harvester stopped); wait for `lastCompletedAt`; check `reachable-pool.sqlite` size & bulk yield logs.
  3. **Gate 1**: inspect first 100k-line bulk yield log (unique exits/1k, clean/1k) before trusting §6 ratios for old inventory.
  4. **Gate 0b**: use `bench-harvester.mjs` on a sampled supply with workers 256/512/1024 and slots/ports or multi-process runs for >1024; record throughput and claimErr.
  5. **Steady-state check**: with `--bulk-auto` on and no request active, confirm no `bulk` batches run in `harvester.log`; only P0–P5 lanes run; `bulk-sweep.mjs status` shows request null / bulk inactive.
