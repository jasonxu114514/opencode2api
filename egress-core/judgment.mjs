#!/usr/bin/env node
// Judgment orchestrator (mandate: EGRESS-MANDATE.md §4 two-stage split, §5 auto-scaling).
//
// Ties the three delivered pieces together:
//   - candidate-mihomo.mjs  -> per-candidate Throne-forced mihomo (liveness + quota probes, warm pool)
//   - pool-scaler.mjs       -> auto-scaling plan (floor 3/role, cap 50/role, 150 total)
//   - e2e-gate.mjs          -> (used by the engine E2E harness, not here)
//
// Two-stage judgment per candidate (mandate AC-3):
//   1. LIVENESS first (cheap, quota-free). A candidate that fails liveness is
//      NEVER sent to the quota oracle — no quota is spent on undialable candidates.
//   2. QUOTA only for liveness survivors (one real OpenCode completion through the
//      candidate's own Throne-forced mihomo).
//
// Auto-scaling: the orchestrator keeps warm pools of candidate mihomos sized by
// planPool(). It scales up when demand rises and scales down (releasing hardware)
// when idle, respecting floor=3/cap=50/totalCap=150/RAM budget.
//
// Roles:
//   liveness  - warm mihomos that test candidate reachability (throne-forced)
//   quota     - warm mihomos that test candidate quota (throne-forced)
//   router    - warm mihomos that route actual broker requests through throne-tun
//
// Builtins only. Requires root (netns/nft) for the candidate mihomos.

import { createCandidateManager } from "./candidate-mihomo.mjs";
import { planPool, ROLES, DEFAULTS } from "./pool-scaler.mjs";

let lastOrchestrator = null;

// Status of the most recently created orchestrator (null if none was created in
// this process). Used by monitors/debuggers to read judgment pool counts.
export function getJudgmentStatus() {
  if (!lastOrchestrator) return null;
  return lastOrchestrator.status();
}

export function createJudgmentOrchestrator(options = {}) {
  const manager =
    options.candidateManager ??
    createCandidateManager({
      sudo: options.sudo,
      stateDir: options.stateDir,
      mihomoBin: options.mihomoBin,
      throneIface: options.throneIface,
      ipEchoUrls: options.ipEchoUrls,
    });
  const poolOptions = options.poolOptions ?? {};
  const providerUrl = options.providerUrl ?? "http://127.0.0.1:18790/v1/chat/completions";
  const model = options.model ?? "deepseek-v4.1-flash-free";

  // role -> array of live warm candidate records { idx, spec, secret, uri, role, exitIp, ... }
  const pools = { liveness: [], quota: [], router: [] };
  let nextIdx = 0;
  let idleCycles = 0;

  function planFor(demand) {
    return planPool({ demand, idleCycles }, poolOptions);
  }

  // Ensure the warm pool for a role has at least `desired` running mihomos.
  // Borrows from warmCandidates (already throne-verified) when possible.
  async function ensureWarm(role, desired, uriSupply) {
    const live = pools[role];

    // scale down: release excess (most recently added first)
    while (live.length > desired) {
      const rec = live[live.length - 1];
      await manager.warmStop(rec.idx);
      const at = live.indexOf(rec);
      if (at >= 0) live.splice(at, 1);
    }

    // scale up: borrow from warm pool or start new
    while (live.length < desired) {
      let record = null;
      // Try to find an unused warm candidate of this role
      for (const warm of manager.warmList()) {
        if (warm.role === role && !pools[role].some((r) => r.idx === warm.idx)) {
          record = warm;
          break;
        }
      }
      if (!record) {
        // No spare warm candidate of this role — start a new one
        const uri = typeof uriSupply.next === "function" ? uriSupply.next().value : uriSupply.shift();
        if (uri === undefined) break; // supply exhausted
        record = await manager.warmStart(nextIdx++, uri, role, {
          readyTimeoutMs: options.readyTimeoutMs,
          probeTimeoutMs: options.probeTimeoutMs,
          dir: options.candidateDir,
        });
      }
      live.push(record);
    }
    return live.length;
  }

  // Reconcile the live pools toward a desired plan: spawn missing, release excess.
  // `demand` = { liveness, quota, router } desired concurrent candidates per role.
  // `uriSupply` = an array (or generator function) of candidate URIs to spawn from.
  async function reconcile(demand, uriSupply) {
    const plan = planFor(demand);
    const supply = typeof uriSupply === "function" ? uriSupply() : uriSupply;
    const iterator = typeof supply[Symbol.iterator] === "function" ? supply[Symbol.iterator]() : supply;

    const actions = { spawned: [], released: [] };

    for (const role of ROLES) {
      const desired = plan.desired[role];
      const before = pools[role].length;
      await ensureWarm(role, desired, iterator);
      const after = pools[role].length;
      if (after > before) {
        for (let i = before; i < after; i += 1) {
          const rec = pools[role][i];
          actions.spawned.push({ role, idx: rec.idx, exitIp: rec.exitIp });
        }
      } else if (after < before) {
        actions.released.push({ role, released: before - after });
      }
    }
    return { plan, actions };
  }

  // Acquire a warm liveness mihomo from the pool (does not start/stop).
  function acquireLiveness() {
    const live = pools.liveness;
    if (live.length === 0) return null;
    return live[0]; // round-robin could be added later
  }

  // Acquire a warm quota mihomo from the pool.
  function acquireQuota() {
    const live = pools.quota;
    if (live.length === 0) return null;
    return live[0];
  }

  // Acquire a warm router mihomo from the pool.
  function acquireRouter() {
    const live = pools.router;
    if (live.length === 0) return null;
    return live[0];
  }

  // Release a borrowed record back to its warm pool (no-op: warm mihomos stay running).
  function release(record) {
    // Warm mihomos stay running; nothing to do.
    return true;
  }

  // Two-stage judgment for ONE candidate URI (mandate AC-3):
  //   liveness first; quota only if liveness passes.
  async function judgeCandidate(uri, options = {}) {
    const idx = nextIdx++;
    const verdict = { uri: uri.slice(0, 60), liveness: null, quota: null, clean: false, reason: "" };

    // Use a warm liveness mihomo if available, otherwise start a temporary one.
    let cand;
    const warm = acquireLiveness();
    if (warm) {
      cand = { spec: warm.spec, secret: warm.secret };
    } else {
      try {
        const started = await manager.startCandidate(idx, uri, {
          readyTimeoutMs: options.readyTimeoutMs,
          probeTimeoutMs: options.probeTimeoutMs,
          dir: options.candidateDir,
        });
        cand = { spec: started.spec, secret: started.secret };
      } catch (err) {
        verdict.reason = `start failed: ${err?.message || err}`;
        verdict.liveness = { alive: false, status: null, detail: verdict.reason };
        return verdict;
      }
    }

    try {
      // Stage 1: liveness (cheap, quota-free)
      const lv = await manager.livenessProbe(cand.spec, { timeoutMs: options.livenessTimeoutMs });
      verdict.liveness = lv;
      if (!lv.ok) {
        verdict.reason = "liveness failed";
        return verdict; // AC-3: never spend quota on a dead candidate
      }
      // Stage 2: quota oracle (one real completion through this candidate)
      const q = await manager.quotaProbe({ spec: cand.spec }, {
        providerUrl,
        model,
        timeoutMs: options.quotaTimeoutMs,
      });
      verdict.quota = q;
      verdict.clean = q.clean === true;
      verdict.reason = verdict.clean ? "clean" : `quota status ${q.status}`;
      return verdict;
    } finally {
      // If we started a temporary mihomo, stop it. Warm ones stay running.
      if (!warm) {
        await manager.stopCandidate({ spec: cand.spec });
      }
    }
  }

  // Batch judgment: judge N candidate URIs with bounded concurrency, two-stage.
  async function judgeBatch(uris, options = {}) {
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 4, 50));
    const list = Array.from(uris);
    const results = [];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, list.length) }, async () => {
      while (cursor < list.length) {
        const at = cursor++;
        results[at] = await judgeCandidate(list[at], options);
      }
    });
    await Promise.all(workers);
    return results;
  }

  // Per-pool member detail (idx/exitIp/protocol only). Never includes the
  // candidate secret, uri, spec, or throne probe data — safe to persist and
  // read by external monitors.
  function poolDetail() {
    return Object.fromEntries(
      ROLES.map((role) => [
        role,
        pools[role].map((rec) => ({
          idx: rec.idx,
          exitIp: rec.exitIp ?? null,
          protocol: rec.protocol ?? null,
        })),
      ])
    );
  }

  function status() {
    return {
      pools: Object.fromEntries(ROLES.map((r) => [r, pools[r].length])),
      poolDetail: poolDetail(),
      total: ROLES.reduce((n, r) => n + pools[r].length, 0),
      warmTotal: manager.warmSize(),
      nextIdx,
      idleCycles,
    };
  }

  function markIdle() {
    idleCycles += 1;
  }

  function markActive() {
    idleCycles = 0;
  }

  const instance = {
    reconcile,
    judgeCandidate,
    judgeBatch,
    acquireLiveness,
    acquireQuota,
    acquireRouter,
    release,
    status,
    markIdle,
    markActive,
    planFor,
    // exposed for testing
    _pools: pools,
    _manager: manager,
  };
  lastOrchestrator = instance;
  return instance;
}

export { ROLES, DEFAULTS };
