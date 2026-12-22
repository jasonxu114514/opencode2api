# 500 RPM Clean IP Calculation

## Parameters

| Parameter | Value | Source |
|-----------|-------|--------|
| Target rate | 500 RPM = 8.33 RPS | User requirement |
| Avg request latency | ~18 seconds | Observed (2.5s TTFT + completion) |
| Concurrent requests in flight | 8.33 × 18 = ~150 | Little's Law |
| Concurrency per clean IP | 4 | Broker default `max-concurrency` |
| Session stickiness | 1 IP per session until 429 | User requirement |

## Clean IPs Needed

### Option A: 1 IP per session (no IP sharing)
Concurrent sessions = 150 → **150 clean IPs needed**

### Option B: 4 concurrent sessions per IP (max-concurrency)
150 concurrent ÷ 4 = **38 clean IPs minimum**

### Replacement rate (burned IPs)
If each IP burns after ~N requests:
- At 500 RPM, if an IP burns every ~100 requests → 500/100 = **5 new IPs/minute**
- If each IP burns every ~200 requests → 500/200 = **2.5 new IPs/minute**
- User's estimate: **3 new clean IPs/minute**

## Summary

| Scenario | Clean IPs Needed | New IPs/Min |
|----------|-----------------|-------------|
| 1 IP per session | 150 | ~3 |
| 4 sessions per IP | 38 | ~3 |

**Bottom line: Need 38–150 clean IPs always available, plus ~3 new clean IPs/minute to replace burned ones.**

---

## Why 15K IPs (not more)?

`egress-provider.yaml` has ~15,761 candidate proxy entries. Why not many more?

1. **Candidate quality, not quantity, is the bottleneck.** ~99% of candidates are dead (connection resets to upstream). Having 150K candidates instead of 15K doesn't help if only ~1% are alive.

2. **Processing overhead.** Scanning candidates through `judge.mjs` requires a real inference request through each proxy — expensive and slow. More candidates = longer refill cycles without proportional gain.

3. **Source list limits.** The public proxy sources (GitHub repos, subscription lists) have a finite number of entries. Most are stale/dead. There simply aren't 150K+ *verified working* free proxies available.

4. **Storage/memory.** Each pool entry stores IP, node name, status, TTL, verifiedAt, model. More entries = more memory and slower pool lookups.

**The real problem isn't candidate count — it's candidate quality.** We need *live* proxy sources, not *more* dead ones.
