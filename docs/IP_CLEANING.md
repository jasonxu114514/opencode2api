# IP Cleaning & Pool Recovery Mechanisms

## Overview

Two worktrees share the clean-exit pool contract. `clean-exit.json` is written by the judge (egress-slots) and consumed by the broker (native-free-500rpm). IPs enter the pool as "clean", get "burned" on quota/429, and recover via TTL expiry + cooldown decay. The current bottleneck: **burned TTL = 48 hours**, so once an IP burns, it's locked for 2 days — the pool drains faster than it refills.

---

## Worktree 1: egress-slots — The Judge Side (writes clean-exit.json)

### File: `providers/opencode/clean-exit/lib.mjs`

**TTL defaults** (lines 25-29):
```javascript
export const DEFAULT_TTLS = Object.freeze({
  clean: 6 * 60 * 60 * 1000,    // 6 hours
  burned: 48 * 60 * 60 * 1000,  // 48 hours  ← LOCKED FOR 2 DAYS
  unknown: 15 * 60 * 1000,      // 15 minutes
});
```

**Statuses** (line 40): `['clean', 'burned', 'unknown']`

**Pool merge** (`mergePoolEntries`, line 665): read-modify-write — keeps unexpired entries, adds/replaces new verdicts. Atomic write via `writePoolAtomic`.

**Candidate selection** (`selectScanCandidates`, line 715): skips nodes already in pool (any status) and nodes whose IP is already covered. Picks up to `--limit` (max 100) candidates.

**Validation trigger** (`needsValidation`, line 864): `cleanCount < activeIPs * 10` (default factor 10). When true, refill is needed.

### File: `providers/opencode/clean-exit/scan.mjs`

**Refill pipeline** (`scan()`, line 585):
1. `probeNative()` — verify broker is up
2. `readGroup()` — GET controller `/proxies/egress-pool` → ~15,761 candidate node names
3. `selectScanCandidates()` — skip covered nodes, pick `--limit` candidates
4. **Pre-filter** (line 651-664, FIXED): `Promise.allSettled(pairs.map(preFilterConnect))` — TCP CONNECT through proxy, 3s timeout. Parallel now (was sequential ~3s each).
5. `runWorkers(concurrency=1)` — `judgeCandidate()` → spawns `judge.mjs` per candidate (concurrency forced to 1 due to shared mihomo selector race)
6. `writePoolAtomic()` — atomic merge into clean-exit.json

**Just applied**: Parallel pre-filter (Promise.allSettled) replaces sequential for-await. 100 candidates pre-filter in ~3s wall-clock instead of ~300s.

### File: `providers/opencode/clean-exit/judge.mjs`

**Per-candidate measurement** (`judge()`, line 607):
1. `probeNative()` — broker health check
2. `selectNode()` — GET controller `/select?node=<name>` → routes through candidate proxy
3. `resolveExitIp()` — GET https://api.ipify.org through proxy → captures exit IP
4. `runNative()` — POST broker `/v1/chat/completions` with `X-Native-Proxy: <proxy-url>`
5. `classifyNativeResult()` — clean=200+text, burned=429/quota, unknown=everything else
6. `buildPoolEntry()` → `mergePoolEntry()` → `writePoolAtomic()`

---

## Worktree 2: native-free-500rpm — The Broker Side (reads clean-exit.json)

### File: `tools/native-free/pool/pool.go`

**Statuses** (lines 56-64):
```go
StatusClean   = "clean"   // selectable
StatusBurned  = "burned"  // locked until TTL lapses
StatusUnknown = "unknown" // not selectable
```

**Entry schema** (lines 78-87): IP, Node, Status, VerifiedAt, TTLMs, Model, Proxy

**Burned lock** (`Report()`, line 384-390):
```go
if ev.Verdict == StatusBurned {
    at := ev.VerdictAt
    if at.IsZero() { at = now }
    node.BurnUntil = at.Add(durationMs(node.TTLMs))  // TTLMs = 48h for burned
}
```

**Cooldown** (429 rate limit, line 368-382): `DefaultCooldown = 5 min`, max 24h. Recoverable — returns to selection when cooldown expires.

**Usable filter** (`usableLocked()`, line 536-557): An exit is usable only if ALL of:
- Status == clean
- TTLMs > 0 and <= MaxCleanTTLMs (30 days)
- `Verified + TTLMs > now` (not expired)
- `BurnUntil <= now` (burn lock lapsed)
- `Cooldown <= now` (cooldown lapsed)

**Validation trigger** (`NeedsValidation()`, line 420-423): `usable < target` where `target = factor * max(active, 1)`, default factor = 10 (`ActiveIPThreshold`).

**File reload** (`reloadLocked()`, line 452): Broker re-reads clean-exit.json when file mtime changes — fresh verdicts picked up without restart.

---

## Cleaning Mechanisms (How IPs Recover)

| Mechanism | What it cleans | Recovery time | Trigger |
|-----------|---------------|---------------|---------|
| **TTL expiry** | All statuses | clean=6h, burned=48h, unknown=15min | `VerifiedAt + TTLMs < now` |
| **Cooldown decay** | 429 rate limits | DefaultCooldown = 5 min | `Cooldown < now` |
| **Burn lock lapse** | Quota burns | TTLMs (48h for burned) | `BurnUntil < now` |
| **Re-validation** | Expired/unknown entries | New judge run | `needsValidation()` / `NeedsValidation()` |

## The Problem: Burned TTL = 48 Hours

When a clean IP hits quota (429) or burns during load test:
1. It's marked `burned` with `TTLMs = 48h`
2. `BurnUntil = now + 48h` — locked for 2 days
3. During those 48h, it's **not selectable** by `usableLocked()`
4. Pool drains as more IPs burn; refill finds ~3 clean/min but burns ~13/min under load
5. Net result: pool empties, broker returns 503 "no clean exit available"

## Right Fix: Add IP Cleaning Controls

### Option A: Reduce Burned TTL (fastest impact)

Change `DEFAULT_TTLS.burned` from 48h → e.g. 15min or 1h in `lib.mjs`. Burned IPs recover faster, pool stays populated.

```javascript
// lib.mjs line 27
burned: 48 * 60 * 60 * 1000,  // → 15 * 60 * 1000 (15min) or 60 * 60 * 1000 (1h)
```

### Option B: Active Burn Cleanup via Re-Judge

Add a `--rejudge-burned` flag to scan.mjs that re-tests burned entries whose TTL is near expiry, instead of waiting for full TTL lapse.

### Option C: Cooldown-Only for 429s (already works)

429s already get 5-min cooldown and recover. The problem is specifically **burned** verdicts (quota exhaustion) locked for 48h.

### Option D: Continuous Refill + Shorter Judge Timeout

Already applied: parallel pre-filter + continuous refill loop. Add `--timeout-ms 30000` so dead candidates burn fast (30s vs 180s).

---

## Current State Summary

| Item | Location | Status |
|------|----------|--------|
| Parallel pre-filter | scan.mjs:651-664 | ✅ Applied, syntax checked |
| Broker max-concurrency | native-free `--max-concurrency 100` | ✅ Applied |
| Broker rate limit | native-free `--rate-rpm 1000` | ✅ Applied |
| Load test module | egress-core/load-test-500rpm.mjs | ✅ Complete |
| Burned TTL reduction | lib.mjs line 27 | ⏳ Not done — key remaining fix |
| Live proxy sources | egress-provider.yaml | ⏳ Not done — 99% dead candidates |
| Continuous refill during load | scan loop in background | ⏳ Documented, not automated |

---

## Immediate Next Steps (in order)

1. **Reduce burned TTL** in `lib.mjs` (48h → 1h or 15min) — makes burned IPs reusable quickly
2. **Add live proxy sources** to `egress-provider.yaml` — current candidates 99% dead
3. **Run continuous refill** during load test (Terminal 1 loop) + load test (Terminal 2)
4. **Re-run 500 RPM validation** — expect all gates to pass with ~200 clean IPs

All documented in `docs/PIPE_BOTTLENECKS.md`.
