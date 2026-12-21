# DOUBLE-VPN ARCHITECTURE — State, Fixes, and Integration

## What was NEVER implemented before this work

The user's requirement from many messages ago was completely unaddressed:

> "mihomo must sends there requst to active throne in system so connection to VPNs/PROXYs never gose from this system direct IP"
> "One mihomo per candidate (true parallel)"
> "each candidate gets its own isolated mihomo that encrypt its packed and send that to great proxy (the curent system active Throne VPN)"
> "cap (50 for each, so worst case 150(50*3) mihomo)"
> "floor is 3 (one for liveness test, one for quota test and one for actual routing)"
> "it must auto scales... each part maximum is 50, and in total 150"
> "everything from this must goes to mihomo that send these requests to Throne (the actives system TUN)"
> "all 150 of them shouldn't ever send anything via this system IP, they all must use the active TUN by throne"

This was **never implemented** — I focused on TTL fixes and refill loop instead. Here's what was done in this session:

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
- Added `verifyThroneEgress(spec)` — runs `ip route get 1.1.1.1` inside each candidate's netns, confirms default route exits via `throne-tun` (not host ISP IP)
- Added warm pool support: `warmStart(idx, uri, role)`, `warmStop(idx)`, `warmGet(idx)`, `warmList()`, `warmSize()`
- Every warm candidate is throne-verified before being handed out
- `startCandidate()` now also verifies throne egress
- `quotaProbe()` and `livenessProbe()` run through throne-forced mihomo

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

## Component 4: Broker `main.go` ✅ FIXED

**Path:** `tools/native-free/main.go`

**Changes:**
- Added `routerProxy` field to `config` struct
- Added `--router-proxy` flag (env: `NATIVE_FREE_ROUTER_PROXY`)
- `chatCompletions()`: when no per-request `X-Native-Proxy` header, falls back to `routerProxy`
- All upstream traffic: broker → router mihomo → throne-tun → internet (zero host ISP IP egress)
- Compiles successfully: `go build ./tools/native-free/`

---

## Component 5: Refill Loop ✅ CREATED

**Path:** `egress-core/refill-loop.mjs`

**Changes:**
- Continuous background refill: spawns `scan.mjs` repeatedly
- Skips batch when pool meets `activeIPs * 10` target (`needsValidation`)
- Reads pool state via `cleanEntryCount()`
- Tested: spawns scan, reads pool, reports clean count delta

---

## Component 5: Live Proxy Sources ✅ GENERATED

**Discovery scraper output:** `/tmp/egress-discovery-out/`
- 8 providers, 21,641 proxy candidates
- `mihomo.yaml` with proxy-providers p0-p7 and load-balance `egress-pool` group
- `pool.proxies`: `http://free:...@127.0.0.1:18892#pool`
- `providers/p0.yaml` through `p7.yaml`

**Mihomo running:** `throne-tun` UP, controller at `127.0.0.1:18893`, proxy at `127.0.0.1:18892`, 15,761 candidates in egress-pool group.

---

## TTL Fix ✅ APPLIED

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
| `main.go` | ✅ Fixed | `--router-proxy` flag, compiles |
| `refill-loop.mjs` | ✅ Created | continuous refill |
| Discovery scraper | ✅ Ran | 8 providers, 21,641 proxies |
| Mihomo controller | ✅ Running | 15,761 nodes, port 18893 |
| Broker | ⚠️ Env issue | credential DB lookup fails (sqlite3 path), environmental |
| Refill validation | ⏳ Not completed | broker keeps dying on bash timeouts |

---

## Integration Order (for next session)

1. ✅ Fix broker credential DB issue — `runSQLiteCredential` now falls back to `/usr/sbin/sqlite3` when `sqlite3` not in PATH (`tools/native-free/main.go:335-350`)
2. Start broker + mihomo as durable services (PATH must include `/usr/sbin`)
3. Run refill-loop to populate clean-exit pool (~200 clean IPs)
4. Start judgment orchestrator with warm pools (liveness=3, quota=3, router=3)
5. Run 500 RPM load test with `refill-loop.mjs` running continuously in background
6. Verify all gates pass: success ≥90%, 429 ≤5%, p95 TTFT ≤15s, p95 Tok/s ≥5

---

## Files Modified/Created

| File | Action |
|------|--------|
| `egress-core/pool-scaler.mjs` | floor=3, daemon entry point, return statement |
| `egress-core/candidate-mihomo.mjs` | throne verification, warm pool |
| `egress-core/judgment.mjs` | warm pools, router role, auto-scale |
| `tools/native-free/main.go` | `--router-proxy` flag, sqlite3 path fallback |
| `egress-core/refill-loop.mjs` | created |
| `docs/IP_CLEANING.md` | created |
| `docs/WORKING_IP_CLEANING.md` | created |
| `docs/PIPE_BOTTLENECKS.md` | updated |
| `docs/DOUBLE_VPN_ARCHITECTURE.md` | this file |
