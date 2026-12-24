# DOUBLE-VPN IMPLEMENTATION PLAN — Per-Candidate Throne-Forced Mihomo

## Problem statement

Our ISP blocks most proxy/VPN/endpoint. Everything this project does — from fetching the subscription, to validating candidates, to measuring quota, to routing actual request traffic — MUST egress through Throne (the working tunnel), not the host ISP IP. A "double VPN" is required:

```
client → per-candidate mihomo (own network namespace) → Throne (fwmark 0x00002023 → ip rule 9001 → table 2022 → throne-tun) → ISP (bypassed) → proxy server → upstream (deepseek/opencode.ai)
```

Each candidate gets its OWN isolated mihomo in its own network namespace (own veth pair, own nft table, own netns). Every traffic to that mihomo FIRST goes to Throne (fwmark `0x00002023` → ip rule 9001 → table 2022 → throne-tun; mark constant: `egress-core/lib.mjs:11` `HOST_THRONE_MARK = "0x00002023"`), and from that Throne exit IP we make the connection. The per-candidate mihomo is the outer layer that presents the candidate's proxy config; Throne is the underlay that bypasses the ISP.

## Mandate: double VPN + hard caps

Three parts, each with a hard cap of 50 concurrent mihomo processes (floor 3 per part; total cap 150):

| Part | Purpose | Hard cap | Floor |
|------|---------|----------|-------|
| **liveness** | candidate reachability test (throne-forced). No quota spent. | 50 | 3 |
| **quota** | one real completion through this candidate's own mihomo | 50 | 3 |
| **router** | route actual broker requests through the candidate's mihomo | 50 | 3 |

Total cap: 150 mihomos. RAM: ~60 MB per mihomo (9216 MB budget). Each part may run up to its cap (50) concurrent mihomo processes; the per-part caps are enforced by `pool-scaler.mjs` (`planPool`), which is pure/deterministic.

## Current state (verified from source)

| Component | State | Evidence |
|-----------|-------|----------|
| `candidate-mihomo.mjs` | ✅ EXISTS | `egressMode:"throne"` in `setupNamespace()` (line 182: `hostNftRuleset(spec, { egressMode: "throne", throneIface })`); prior E2E: clean start, clean verdict via Throne IP. Also added `idx >= 254` guard in `buildCandidateSpec` (line 123) to bound the subnet scheme. |
| `pool-scaler.mjs` | ✅ EXISTS | floor=3, cap=50, totalCap=150; 18/18 tests pass (`--demand`, `--idle` verified). |
| `judgment.mjs` | ⚠️ PARTIAL | imports candidate-mihomo + pool-scaler; `reconcile()`, `ensureWarm(role, ...)`, `acquireLiveness()/acquireQuota()/acquireRouter()`, `judgeCandidate()`, `judgeBatch()` exist; BUT quota stage reuses the liveness mihomo (`quotaProbe({ spec: cand.spec })` at line 179) — role separation not done. |
| `system.mjs` | ⚠️ floor fixed | `DEFAULT_JUDGMENT_POOL_OPTIONS` now `floor: 3, cap: 50, totalCap: 150` (line 16); judgment created (line ~97) and exported (line 933) but NOT wired into the engine request path. |
| `load-test-500rpm.mjs` | ✅ EXISTS | token bucket, `MAX_CONCURRENCY = 60` (line 34), ~100K-token context, 70% sticky sessions, 500 RPM × 5 min; syntax OK; NEVER successfully ran. |
| `scan.mjs` (`providers/opencode/clean-exit/scan.mjs`) | ❌ no --throne | 0 matches for "throne"; no `--throne` arg. |
| `refill-daemon.mjs` | ✅ EXISTS | syntax OK, tests HTTP/SOCKS5 candidates directly. |
| broker `main.go` | ❌ no routerProxy | grep: 0 matches for `routerProxy`/`router-proxy`; but 3 matches for `X-Native-Proxy` (per-request routing header is supported). |
| `docs/DOUBLE_VPN_ARCHITECTURE.md` | ✅ EXISTS | architecture reference. |

## Gap analysis: compare with the 20 RPM problem

### Root cause of the 20 RPM instability (per plan)

The 20 RPM deepseek instability was caused by a floor mismatch: `system.mjs` passed `floor: 1` to the orchestrator instead of the required `floor: 3`. With floor 1 the warm pool is 1 mihomo per role instead of 3, so under real concurrency the pool exhausts immediately and mihomos are started on demand (netns + veth + nft + mihomo spawn, on the order of hundreds of ms each). This causes stutter, timeouts, connection resets, and 429s.

**Status: FIXED** — `egress-core/system.mjs:16` now `floor: 3`, matching `egress-core/pool-scaler.mjs:18-20` (floor 3, cap 50, totalCap 150).

### Remaining gaps (things that must still be implanted)

#### Gap 2 — engine request path doesn't use judgment or candidate-mihomo
`system.mjs` creates `judgment` (~line 97) and exports it (line 933), but no code in the request path calls `acquireRouter()` or routes through a per-candidate mihomo. Without this, actual traffic never gets per-candidate Throne-forced egress.
**Fix:** wire judgment's router pool into the engine request path — when a request comes in, acquire a warm router mihomo from judgment and route through its controller (X-Native-Proxy).

#### Gap 4 — scan.mjs does not route through Throne
`providers/opencode/clean-exit/scan.mjs` has no `--throne` flag (0 matches for "throne"). Refill/scan must force egress through Throne (same pattern as `hostNftRuleset(spec, { egressMode: "throne" })`, see `egress-core/candidate-mihomo.mjs:182`).

#### Gap 6 — judgment.mjs doesn't separate liveness and quota stages
`judgeCandidate()` reuses the liveness mihomo's spec for the quota stage (`egress-core/judgment.mjs:179`: `quotaProbe({ spec: cand.spec })`). The mandate treats liveness and quota as separate roles (hard cap 50 each).
**Fix:** the quota stage must acquire a warm quota mihomo via `acquireQuota()`.

#### Gap 7/8 — actual request traffic does not use Throne-forced egress (broker main.go)
`main.go` has no `routerProxy` (0 matches). The broker supports per-request `X-Native-Proxy` (3 matches in main.go; `providers/opencode/adapter.mjs:121` sends it), but nothing selects a per-candidate router mihomo.
**Fix:** add `--router-proxy` to main.go: when set, route upstream requests via a router mihomo that itself has Throne-forced egress.

#### Gap 3 (partial) — candidate spec uniqueness
`buildCandidateSpec` (candidate-mihomo.mjs:121-124) now throws for `idx >= 254`, bounding the scheme to 254 distinct /30 networks. The octet formula `octet = ((subnetOctetBase + idx) % 254) + 1` is collision-free only within idx 0..253.

#### Other gaps (beyond the plan list)

1. **Load-test concurrency cap below the required in-flight.** 500 RPM at ~18 s latency needs ~150 concurrent in-flight (Little's Law: 8.33 RPS × 18 s ≈ 150; `egress-core/CALCULATION-500RPM.md`). The load test caps in-flight at `MAX_CONCURRENCY = 60` (`egress-core/load-test-500rpm.mjs:34`), and the broker was restarted with `--max-concurrency 100` (docs). Both are below ~150, so 500 RPM is unattainable even with unlimited clean IPs.
2. **Clean IP pool quality is the blocker.** `clean-exit.json` has 11 clean nodes; each clean IP burns out after ~10-20 requests (upstream proxies drop connections: `read tcp ... connection reset by peer`). 500 RPM needs 38-150 clean IPs always available plus ~3 new clean IPs/min to replace burned ones (`egress-core/CALCULATION-500RPM.md`).
3. **Candidate sources are ~99% dead.** ~15,761 candidates in the source list, ~99% dead (connection resets to upstream), so refill cannot find live IPs.
4. **Success = 0 trace** (below).


## Trace: why Success is 0

Two distinct failure modes:

### 500 RPM run (2,500 requests, 5 min)

Result (from `docs/PIPE_BOTTLENECKS.md`, "Final Test Results (Run 2)"): 0 OK (200), 242 × 429 (9.68%), 2,258 × other errors (90.32%) → success rate 0%. Raw output `/tmp/load-test-final.jsonl` no longer exists, so these numbers are doc-sourced, not from a live rerun.

Chain:
1. Only ~11 clean exit IPs exist (`/home/gfardad/.local/state/native-free/clean-exit.json`: 11 clean nodes).
2. Each clean IP burns out after ~10-20 requests (connection reset by peer from upstream proxies).
3. 500 RPM needs ~38-150 clean IPs in flight (Little's Law: 8.33 RPS × ~18 s ≈ 150; or 38 if 4 per IP).
4. All clean IPs burn within the first minute → broker left with 0 clean nodes.
5. Broker then returns `503 { "message": "no verified clean exits available", "type": "service_unavailable" }` for every subsequent request (`providers/opencode/server.mjs:400`). The broker does not crash; it serves 503.
6. Result: no request ever returns 200 → Success 0%.

### 20 RPM run (40 requests)

Notebook evidence: 0/40 success (0%).

Cause: the clean IPs in the pool are dead under load (connection resets), not insufficient in count — 40 requests would burn only ~2-4 IPs at ~10-20 burns each, so pool exhaustion cannot explain 0%.

## Implementation order (updated)

1. Floor fix (system.mjs `floor: 3`) — done.
2. Wire judgment router pool into the engine request path (Gap 2).
3. Add `--throne` to scan.mjs (Gap 4).
4. Separate liveness/quota roles in judgment (Gap 6).
5. Add `--router-proxy` to main.go (Gap 7/8).
6. Raise load-test `MAX_CONCURRENCY` to ≥ ~150 and broker max-concurrency to ≥ ~150 (other gap 1).
7. Get live proxy sources; accumulate ~38-150 clean IPs; run refill with Throne; run the 500 RPM load test.

## Files

| File | Action needed |
|------|---------------|
| `egress-core/system.mjs` | floor 1→3 (done); wire judgment into request path |
| `egress-core/candidate-mihomo.mjs` | idx guard (done); subnet scheme limit is 254 |
| `egress-core/judgment.mjs` | separate liveness/quota mihomo per stage (Gap 6) |
| `egress-core/scan.mjs` (`providers/opencode/clean-exit/scan.mjs`) | add --throne flag + proper nft route hook (Gap 4) |
| `providers/opencode/native-free/main.go` | add --router-proxy flag (Gap 7/8) |
| `egress-core/load-test-500rpm.mjs` | raise MAX_CONCURRENCY to ≥ ~150 (other gap 1) |
| `docs/DOUBLE_VPN_ARCHITECTURE.md` | extend with plan above; mark router-proxy as NOT DONE |
