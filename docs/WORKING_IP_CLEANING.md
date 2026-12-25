# Working IP Cleaning & Rotation — Cross-Repo Inventory

## What Already Works (Proven)

### 1. rotate-free.mjs — `/mnt/btrfs4t/Projects/opencode2api/rotate-free.mjs`
**Proven mechanism (2026-11-17):** On 429, force mihomo outlet to a fresh exit-IP node + restart daemon to clear cooldown.

Key code:
- `discover()` — reads mihomo.yaml for mixed-port, controller, secret, auth
- `rotateOutlet(d)` — GET `/proxies/<GROUP>`, filter alive nodes, PUT to a different alive node
- `restartDaemon()` — kill + respawn opencode2api to clear 15-min proxy cooldown
- `cycle()` — test free lane → on 429/down: rotate + restart → verify 200
- `testFree()` — POST `/v1/chat/completions`, expect 200

**Verified:** After PUT to `Rose | 🇸🇬 SG | VLESS | 335` + daemon restart, `deepseek-v4.1-flash-free` returned **HTTP 200**. Rotation works once but new node burns too — need per-request rotation for sustained use.

### 2. ExitFlow / scheduler.mjs — `egress-core/scheduler.mjs`
**Cooldown-based IP management** (not 48h TTL locks):

| State | Meaning | Recovery |
|-------|---------|----------|
| `hot` | Usable, ready now | Immediately selectable |
| `rate-limited` | 429 hit | `rateLimitCooldownMs` = 60s default |
| `exhausted` | Quota burned | `exhaustedCooldownMs` = 3600s (1hr) default, max 3600s |
| `backoff` | Transport failure | `failureBackoffMs` = 5s default |

**Key methods:**
- `acquire()` — picks hot exit with `cooldownUntil <= now`, returns `waitMs` if all in cooldown
- `release(id, result)` — on 429/exhausted: sets `cooldownUntil = now + classified.cooldownMs`; on `maxFailures` (3): removes exit entirely
- `purge(nowMs)` — removes expired exits (`expiresAt <= now`); promotes holding exits to hot when buffer has room (max `bufferSize` = 50 hot)
- `addExit()` — rejects duplicate exitIp; evicts oldest hot exit when buffer full
- `stats()` — returns `inBuffer/hot/cooldown/held/readyNow/total` + counters

**Why this beats 48h TTL:** Burned IPs recover in 1 hour (exhausted) or 1 minute (rate limit), not 48 hours. Buffer rotates evicting old hot exits, keeping pool fresh.

### 3. batch-probe.mjs — `egress-core/batch-probe.mjs`
**Parallel batch proxy testing** (50-80x faster than one mihomo per candidate):

- `BatchDelayProber.probeBatch(candidates, slotId)` — spawns ONE mihomo per slot, tests 200-1000 candidates in parallel via `/group/chk/delay`, then verifies exit IPs of survivors via curl through proxy
- `renderBatchProbeConfig()` — generates mihomo config with proxy-provider for batch
- `_runCurl()` — curl through proxy to ip echo, checks `net.isIP()`
- Filters out exit IPs matching `slotExitIp` (avoids reuse)
- Returns `{ live: [{id, uri, exitIp, delayMs, ...}], deadIds, scanned, delayLive, elapsedMs }`

### 4. clean-exit scan/judge — `providers/opencode/clean-exit/`
**Current pipeline** (writes clean-exit.json):
- `scan.mjs` — sequential pre-filter (FIXED: now parallel `Promise.allSettled`), `--limit 100`, concurrency 1 (shared selector race)
- `judge.mjs` — per-candidate: selectNode → resolveExitIp → runNative → classify → writePoolEntry
- TTLs: clean=6h, burned=48h, unknown=15m ← **48h burned lock is the problem**

### 5. pool.go — `tools/native-free/pool/pool.go`
**Broker reads clean-exit.json:**
- `usableLocked()` — exit usable only if: clean status, TTL not expired, BurnUntil <= now, Cooldown <= now
- `Report()` — 429 → cooldown (5min default, max 24h); burned → BurnUntil = now + TTLMs (48h)
- `NeedsValidation()` — `usable < activeIPs * 10` triggers on-demand refill
- `reloadLocked()` — re-reads file on mtime change

---

## What's Broken (Why 500 RPM Fails)

| Issue | Location | Impact |
|-------|----------|--------|
| **Burned TTL = 48h** | `lib.mjs:27` + `pool.go:389` | Burned IPs locked 2 days; pool drains faster than refill |
| **Sequential pre-filter** | `scan.mjs` (FIXED) | Was 3s/candidate; now parallel ~3s/100 candidates |
| **Judge concurrency = 1** | `scan.mjs` + `judge.mjs` | Shared mihomo selector race; one candidate at a time |
| **99% dead candidates** | `egress-provider.yaml` | ~15,761 candidates, ~3 clean/min found |
| **No per-request rotation** | rotate-free.mjs (rotation per-cycle, not per-request) | Each node burns after few requests |

---

## The Combined Fix for 500 RPM Scale

### Step 1: Reduce Burned TTL (immediate, high impact)

`egress-slots/providers/opencode/clean-exit/lib.mjs:27`:
```javascript
// Before: burned: 48 * 60 * 60 * 1000,  // 48 hours
// After:
burned: 60 * 60 * 1000,  // 1 hour — matches ExitFlow exhaustedCooldownMs
```
This makes burned IPs reusable in 1h instead of 48h. With continuous refill, pool stays populated.

### Step 2: Copy ExitFlow cooldown logic into broker pool

`native-free-500rpm/tools/native-free/pool/pool.go` — Replace 48h burned lock with cooldown-based recovery:
- 429 → cooldown 5min (already works)
- Burned/quota → cooldown 1hr (instead of 48h TTL lock)
- Remove `BurnUntil` field; use `Cooldown` only
- `usableLocked()` checks `Cooldown <= now` instead of `BurnUntil <= now`

### Step 3: Parallel batch probe instead of sequential judge

`egress-slots/providers/opencode/clean-exit/scan.mjs` — Replace per-candidate `judge.mjs` subprocess with `BatchDelayProber`:
- One mihomo per slot, 200-1000 candidates tested in parallel via `/group/chk/delay`
- Verify exit IPs of survivors via curl through proxy
- Skip IPs matching already-covered pool entries
- Writes clean entries directly to clean-exit.json

### Step 4: Continuous refill during load test

Terminal 1 (background):
```bash
while true; do
  node providers/opencode/clean-exit/scan.mjs \
    --native http://127.0.0.1:18790 \
    --controller http://127.0.0.1:18893 \
    --proxy http://127.0.0.1:18892 \
    --secret ba1fb687e9dfbbba0f9a06a9e91be944 \
    --proxy-auth nf-ue392e0c59435:56de9d90e98c66f013af \
    --out /home/gfardad/.local/state/native-free/clean-exit.json \
    --active-ips 200 --limit 100 --concurrency 1 \
    --order random --timeout-ms 30000
  sleep 5
done &
```

Terminal 2:
```bash
sudo node egress-core/load-test-500rpm.mjs \
  --url http://127.0.0.1:18790 \
  --model deepseek-v4.1-flash-free \
  --minutes 5 --rpm 500 --requests 2500
```

### Step 5: Add live proxy sources

`egress-provider.yaml` needs live URLs — current 15,761 candidates are 99% dead. Add working proxy sources so refill finds ~50 clean IPs/min instead of ~3/min.

---

## Expected Throughput After Combined Fix

| Stage | Before | After |
|-------|--------|-------|
| Pre-filter 100 candidates | ~300s sequential | ~3s parallel |
| Batch probe 200-1000 candidates | N/A (one-at-a-time judge) | ~30-60s per batch (one mihomo) |
| Burned IP recovery | 48 hours | 1 hour (cooldown) |
| Clean IPs per minute | ~3 | ~10-50 (with live sources + batch probe) |
| Time to fill 200 clean IPs | ~60+ min | ~5-20 min |
| 500 RPM sustainable | ❌ Pool empties | ✅ With ~200 clean IPs + continuous refill |

---

## Key Files to Copy/Adapt

| Source | Destination | What |
|--------|-------------|------|
| `opencode2api/rotate-free.mjs` | `egress-slots/` | Rotation pattern: PUT mihomo to fresh node on 429, restart daemon |
| `egress-core/scheduler.mjs` (ExitFlow) | `native-free-500rpm/tools/native-free/pool/pool.go` | Cooldown-based recovery instead of 48h TTL lock |
| `egress-core/batch-probe.mjs` | `providers/opencode/clean-exit/scan.mjs` | Parallel batch proxy testing instead of sequential judge |
| `docs/IP_CLEANING.md` | — | Full mechanism documentation |
| `docs/PIPE_BOTTLENECKS.md` | — | Bottleneck ranking, test results, commands |

All three repos are at:
- `~/projects/opencode2api/` — rotate-free.mjs (proven rotation)
- `~/projects/opencode2api-copy.feat-session-exit-binding/` — slots.mjs, system.mjs, scheduler.mjs (ExitFlow)
- `.worktrees/egress-slots/` — current working tree with scan/judge/load-test
- `.worktrees/native-free-500rpm/` — broker pool.go

Waiting for your next step.
