#!/usr/bin/env node
// EGRESS-MANDATE.md §4–5: auto-scaling pool planner.
//
// Pure, deterministic module: no network, no filesystem, no Date.now(), no
// randomness. The caller owns all time/randomness concerns.
//
// Roles (§4): every egress mihomo belongs to exactly one of liveness | quota
// | router. Each role keeps a warm floor (>=3) and never exceeds its cap.
// Bounds (§5): floor 3/role, cap 50/role, totalCap 150, ~60 MB RAM per
// mihomo, default RAM budget 9216 MB (9 GB).
//
// Auto-scaler daemon: run directly to plan and print one tick:
//   node egress-core/pool-scaler.mjs --demand '{"liveness":5,"quota":10,"router":3}'
// With --watch it runs continuously, printing each tick's plan.
export const ROLES = Object.freeze(["liveness", "quota", "router"]);

export const DEFAULTS = Object.freeze({
  floor: 3,
  cap: 50,
  totalCap: 150,
  mihomoRamMb: 60,
  ramBudgetMb: 9216,
});

function resolveOptions(options = {}) {
  if (options === null || typeof options !== "object") {
    throw new TypeError("options must be an object");
  }
  const opts = {};
  for (const key of Object.keys(DEFAULTS)) {
    const value = options[key];
    opts[key] = value === undefined ? DEFAULTS[key] : value;
    if (typeof opts[key] !== "number" || !Number.isFinite(opts[key]) || opts[key] < 0) {
      throw new TypeError(`options.${key} must be a finite non-negative number, got ${JSON.stringify(value)}`);
    }
  }
  if (opts.floor < 1) {
    throw new TypeError(`options.floor must be >= 1 (floor is always >= 1 per role), got ${opts.floor}`);
  }
  if (opts.cap < opts.floor) {
    throw new TypeError(`options.cap (${opts.cap}) must be >= floor (${opts.floor})`);
  }
  return opts;
}

function validateDemand(demand) {
  if (demand === null || typeof demand !== "object") {
    throw new TypeError("state.demand must be an object");
  }
  for (const role of ROLES) {
    const value = demand[role];
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new TypeError(
        `state.demand.${role} must be a non-negative integer, got ${JSON.stringify(value)}`
      );
    }
  }
}

/**
 * Plan the pool for one tick.
 *
 * @param {{ demand: { liveness: number, quota: number, router: number }, idleCycles?: number }} state
 *        demand = desired concurrent mihomos per role right now (0 = none needed).
 * @param {{ floor?: number, cap?: number, totalCap?: number, mihomoRamMb?: number, ramBudgetMb?: number }} [options]
 * @returns {{ desired: { liveness: number, quota: number, router: number }, total: number,
 *            residentRamMb: number, scaleDown: boolean, reason: string }}
 */
export function planPool(state, options = {}) {
  if (state === null || typeof state !== "object") {
    throw new TypeError("state must be an object");
  }
  validateDemand(state.demand);
  const { floor, cap, totalCap, mihomoRamMb, ramBudgetMb } = resolveOptions(options);

  // 1. Per-role clamp: clamp(demand, floor, cap). Floor is always >=1 per role
  //    (warm), cap never exceeded.
  const desired = {};
  for (const role of ROLES) {
    desired[role] = Math.min(Math.max(state.demand[role], floor), cap);
  }

  let total = ROLES.reduce((sum, role) => sum + desired[role], 0);
  let scaleDown = false;
  let reason = "ok";

  // 2. Total cap: reduce proportionally, never below any role's floor.
  const floorTotal = ROLES.length * floor;
  if (total > totalCap) {
    if (floorTotal > totalCap) {
      throw new TypeError(
        `config error: floors alone (${floorTotal}) exceed totalCap (${totalCap})`
      );
    }
    const overage = total - totalCap;
    const reducible = total - floorTotal;
    // Reduce each role's above-floor share proportionally; floor() keeps the
    // result <= totalCap (may land slightly under, which is fine).
    for (const role of ROLES) {
      const aboveFloor = desired[role] - floor;
      desired[role] = floor + Math.floor((aboveFloor * (reducible - overage)) / reducible);
    }
    total = ROLES.reduce((sum, role) => sum + desired[role], 0);
    scaleDown = true;
    reason = "totalCap reduction";
  }

  // 3. RAM budget: reduce counts (respecting floors) until under budget.
  let residentRamMb = total * mihomoRamMb;
  if (residentRamMb > ramBudgetMb) {
    const maxByBudget = Math.floor(ramBudgetMb / mihomoRamMb);
    if (maxByBudget < floorTotal) {
      // Cannot fit the warm floor set in budget; floors win, caller decides.
      reason = "ramBudget below floor requirement";
    } else {
      const overage = total - maxByBudget;
      const reducible = total - floorTotal;
      for (const role of ROLES) {
        const aboveFloor = desired[role] - floor;
        desired[role] = floor + Math.floor((aboveFloor * (reducible - overage)) / reducible);
      }
      total = ROLES.reduce((sum, role) => sum + desired[role], 0);
      residentRamMb = total * mihomoRamMb;
      reason = "ramBudget forced scale-down";
    }
    scaleDown = true;
  }

  // 4. Idle scale-down: every demand 0 and idleCycles >= 1 → keep only floors.
  const idleCycles = state.idleCycles ?? 0;
  if (idleCycles >= 1 && ROLES.every((role) => state.demand[role] === 0)) {
    for (const role of ROLES) {
      desired[role] = floor;
    }
    total = floorTotal;
    residentRamMb = total * mihomoRamMb;
    scaleDown = true;
    reason = "idle scale-down to floor";
  }

  return { desired, total, residentRamMb, scaleDown, reason };
}

// --- Auto-scaler daemon entry point (runs only when invoked directly) ---
const entryPoint = process.argv[1];
if (
  entryPoint &&
  new URL(entryPoint, "file://").pathname.endsWith("pool-scaler.mjs")
) {
  const args = process.argv.slice(2);
  let demand = { liveness: 3, quota: 3, router: 3 };
  let watch = false;
  let intervalMs = 5000;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--watch" || arg === "-w") {
      watch = true;
      continue;
    }
    if (arg === "--interval") {
      intervalMs = Number(args[++i]);
      continue;
    }
    if (arg === "--demand") {
      try {
        demand = JSON.parse(args[++i]);
      } catch {
        throw new Error(`invalid --demand JSON: ${args[i]}`);
      }
      continue;
    }
    throw new Error(`unknown option: ${arg}`);
  }

  function planAndPrint() {
    const plan = planPool({ demand, idleCycles: 0 });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      desired: plan.desired,
      total: plan.total,
      residentRamMb: plan.residentRamMb,
      scaleDown: plan.scaleDown,
      reason: plan.reason,
    });
    console.log(line);
    return plan;
  }

  if (watch) {
    console.error(
      `pool-scaler watch mode: interval=${intervalMs}ms demand=${JSON.stringify(demand)}`
    );
    planAndPrint();
    const timer = setInterval(planAndPrint, intervalMs);
    timer.unref();
  } else {
    planAndPrint();
  }
}
