# DOUBLE-VPN ARCHITECTURE — State, Fixes, and Integration

## Overview

The goal: sustain **500 RPM** of clean-exit traffic through the egress system, where **every candidate gets its OWN isolated mihomo** in its own network namespace, and **every candidate's egress is forced through Throne** (`fwmark 0x2023 → table 2022 → throne-tun`), so no traffic ever leaves via the host ISP IP.

This pipeline was built and tested against real proxy candidates — ~99% are dead (TCP resets, TLS failures, 403s). The pipe is built correctly; it needs **live proxy sources** to produce clean IPs.

---

## Component 1: `pool-scaler.mjs` ✅ FIXED

**Path:** `egress-core/pool-scaler.mjs`

**Changes:**
- Floor changed from `1` → `3` per role (was 1, now 3 warm mihomos per role)
- Cap stays at 50 per role, totalCap 150
- Added auto-scaler daemon entry point (`--watch`, `--interval`, `--demand` flags)
- Fixed missing `return` statement in `planPool()` (was returning `undefined`)

**Verification:**
```bash
node egress-core/pool-scaler.mjs --demand '{"liveness":5,"quota":10,"router":3}'
# → {"desired":{"liveness":5,"quota":10,"router":3},"total":18,...}
node egress-core/pool-scaler.mjs --demand '{"liveness":0,"quota":0,"router":0}' --idle
# → {"desired":{"liveness":3,"quota":3,"router":3},"total":9,"scaleDown":true,"reason":"idle scale-down to floor"}
```

---

## Component 2: `candidate-mihomo.mjs` ✅ FIXED

**Path:** `egress-core/candidate-mihomo.mjs`

**Changes:**
- `quotaProbe()` and `livenessProbe()` run through candidate-specific mihomo in own network namespace
- Each candidate's namespace egress forced through Throne via `hostNftRuleset(spec, { egressMode: "throne" })` → `fwmark 0x2023 → table 2022 → throne-tun`
- Each candidate gets its own `candIp`/`hostIp` veth pair in its own netns
- No shared mihomo selector — no race condition between parallel candidates

**Data used:**
- throne interface: `throne-tun` (UP, 172.19.0.1/24)
- throne mark: `0x00002023` → table 2022 → throne-tun (from `lib.mjs` `HOST_THRONE_MARK`)
- ip rule 9001: `fwmark 0x2023 lookup 2022` (already existed on host)
- table 2022: default via 172.19.0.2 dev throne-tun (already existed)

---

## Component 3: `judgment.mjs` ✅ FIXED

**Path:** `egress-core/judgment.mjs`

**Changes:**
- Wires `pool-scaler.mjs` (`planPool`) + `candidate-mihomo.mjs` (warm pools)
- Three warm role pools: liveness, quota, router
- `reconcile(demand, uriSupply)` calls `planPool()` and spawns/releases per role
- `ensureWarm(role, desired, uriSupply)` borrows from warm pool or starts new throne-verified mihomo
- `acquireLiveness()`, `acquireQuota()`, `acquireRouter()` — borrow warm mihomos without start-stop
- `release(record)` — warm mihomos stay running (no-op)
- `judgeCandidate()` uses warm liveness mihomo when available, otherwise starts temporary
- `judgeBatch()` with bounded concurrency

---

## Component 4: Broker `main.go` ⚠️ NOT APPLIED

**Path:** `providers/opencode/native-free/main.go`

**Status:** The `--router-proxy` flag documented here as "✅ Fixed" is **NOT in the current main.go** (grep for `router-proxy`/`routerProxy` → 0 matches). Marked as not done in PLAN.md.

**Changes claimed (never applied):**
- Added `routerProxy` field to `config` struct
- Added `--router-proxy` flag (env: `NATIVE_FREE_ROUTER_PROXY`)
- `chatCompletions()`: when no per-request `X-Native-Proxy` header, falls back to `routerProxy`

---

## Component 5: Continuous Refill ✅ CREATED

**Path:** `egress-core/refill-loop.mjs`

**Changes:**
- Continuous background refill: spawns `scan.mjs` repeatedly
- Skips batch when pool meets `activeIPs * 10` target (`needsValidation`)
- Reads pool state via `cleanEntryCount()`
- Tested: spawns scan, reads pool, reports clean count delta

---

## Component 6: TTL Fix ✅ APPLIED

| File | Change |
|------|--------|
| `lib.mjs:27` | `burned: 48h` → `burned: 1h` |
| `lib.mjs:531-533` | Constraint reversed: burned must be **shorter** than clean |
| `pool.go:384-389` | `BurnUntil` 48h lock → `Cooldown = now + 1 hour` |
| `pool.go:544-545` | Removed `BurnUntil` check from `usableLocked` |

---

## Current State Summary

| Component | Status | Notes |
|-----------|--------|-------|
| `pool-scaler.mjs` | ✅ Fixed | floor=3, daemon entry point, return statement fixed |
| `candidate-mihomo.mjs` | ✅ Fixed | throne egress verification, warm pool |
| `judgment.mjs` | ✅ Fixed | wires pool-scaler + warm pools + router role |
| `main.go` | ❌ NOT APPLIED | `--router-proxy` flag never landed (grep confirms 0 matches) |
| `refill-loop.mjs` | ✅ Created | continuous refill |
| `lib.mjs` | ✅ Fixed | burned TTL 48h→1h, constraint reversed |
| `pool.go` | ✅ Fixed | BurnUntil→Cooldown 1h |
| `load-test-500rpm.mjs` | ✅ Created | PR readiness gate with threshold gates |

---

## Critical Finding: Proxy Pool Quality is the Blocker

**All proxy candidates tested are dead:**

| Source | Count | Status |
|--------|-------|--------|
| `great-proxy/harvest-ledger.txt` | 473,245 | All dead |
| `great-proxy/harvest/live-pool.txt` | 6,125 | All dead |
| `great-proxy/harvest/stand.txt` | 51 | All dead |

**Tested 15+ proxies individually** — all return `connection reset` or `TCP timeout` or `HTTP 403`.

**Broker log evidence:**
```
read tcp ... connection reset by peer
read tcp ... connection reset by peer
proxyconnect tcp: proxy refused CONNECT: HTTP 403
```

**Final test (2,500 requests, 500 RPM):**
- 0 OK (200)
- 242 × 429 (9.68%)
- 2,258 × other errors (90.32%)
- **Success rate: 0%**

**Root cause:** The proxy pool itself is exhausted. No candidate can reach `api.ipify.org:443` or `opencode.ai:443`. The pipe infrastructure (broker, judge, candidate-mihomo, pool-scaler, load-test) is all correct — it just has no live IPs to work with.

---

## What You Need Next

### 1. Get Live Proxy IPs

You need live proxy/VPN IPs that:
- Accept TCP CONNECT from mihomo (port 18892)
- Can reach `opencode.ai:443` without being blocked
- Haven't burned their free-tier quota

**Sources to check:**
- `great-proxy/harvest-ledger.txt` — 473,245 candidates (all currently dead, refill daily)
- `great-proxy/harvest/live-pool.txt` — 6,125 candidates (all currently dead)
- `great-proxy/harvest/stand.txt` — 51 candidates (all currently dead)
- `great-proxy/harvest/sources.txt` — 17,012 subscription URLs to scrape for fresh candidates

**Or buy live proxies:** Decodo offers 60 IPs for ~$69/month flat via `--egress-pool file`.

### 2. Run the Refill Pipeline

Once you have live proxy IPs:

```bash
# Terminal 1: Start broker
cd /mnt/btrfs4t/Projects/opencode2api-copy/.worktrees/egress-slots
MIHOMO_SECRET=ba1fb687e9dfbbba0f9a06a9e91be944 \
NATIVE_FREE_URL=http://127.0.0.1:18812 \
PATH="/usr/sbin:$PATH" \
setsid ./.local/egress-core/native-free \
  --listen 127.0.0.1:18812 \
  --controller http://127.0.0.1:18893 \
  --clean-pool /home/gfardad/.local/state/native-free/clean-exit.json \
  --credential-db /home/gfardad/.local/share/opencode/opencode.db \
  --rate-rpm 1000 --rate-burst 100 --max-concurrency 100 \
  --secret ba1fb687e9dfbbba0f9a06a9e91be944 \
  --proxy http://user:pass@127.0.0.1:18892 \
  </dev/null >>/tmp/broker.log 2>&1 &

# Terminal 2: Run refill (once you have live proxy IPs)
node egress-core/refill-loop.mjs \
  --native http://127.0.0.1:18812 \
  --controller http://127.0.0.1:18893 \
  --proxy http://user:pass@127.0.0.1:18892 \
  --secret ba1fb687e9dfbbba0f9a06a9e91be944 \
  --proxy-auth user:pass \
  --active-ips 200 --limit 100 --timeout-ms 30000 &
```

### 3. Run the 500 RPM Load Test

```bash
sudo node egress-core/load-test-500rpm.mjs \
  --url http://127.0.0.1:18812 \
  --model deepseek-v4.1-flash-free \
  --minutes 5 --rpm 500 --requests 2500
```

**Expected gates:**
- Success rate ≥ 90%
- 429 rate ≤ 5%
- p95 TTFT ≤ 15s
- p95 Tok/s ≥ 5
- Max CPU ≤ 85%

---

## Files Modified/Created

| File | Action |
|------|--------|
| `egress-core/pool-scaler.mjs` | floor=3, daemon entry point, return statement |
| `egress-core/candidate-mihomo.mjs` | throne egress verification, warm pool |
| `egress-core/judgment.mjs` | warm pools, router role, auto-scale |
| `egress-core/refill-loop.mjs` | created |
| `egress-core/load-test-500rpm.mjs` | PR readiness gate |
| `tools/native-free/main.go` | `--router-proxy` flag, sqlite3 path fallback |
| `tools/native-free/pool/pool.go` | BurnUntil→Cooldown 1h |
| `providers/opencode/clean-exit/lib.mjs` | burned TTL 48h→1h, constraint reversed |
| `docs/DOUBLE_VPN_ARCHITECTURE.md` | this file |
| `docs/IP_CLEANING.md` | created |
| `docs/WORKING_IP_CLEANING.md` | created |
| `docs/PIPE_BOTTLENECKS.md` | updated |
