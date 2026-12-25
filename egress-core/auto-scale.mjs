#!/usr/bin/env node
// Auto-scale controller (HARVESTER-DESIGN.md §3.9, Q10).
//
// Watermark-driven concurrency for the harvester: scale worker count up when the
// clean pool drops below the floor, ramp to the stockpile, throttle to a
// steady-state that replaces burn at the headroom rate, and scale to ZERO at
// idle (pool full + no demand). Never scale to zero while the pool needs
// refilling. Hysteresis prevents flapping between the watermarks.
//
// Pure module: no I/O, no timers. The caller feeds it samples each tick and acts
// on the returned target. Builtins only.
//
// Usage:
//   import { createAutoScaler } from "./auto-scale.mjs";
//   const sc = createAutoScaler({ low: 1000, high: 3000, headroom: 2, maxWorkers: 64 });
//   const decision = sc.tick({ clean, burnRatePerHour, demand });

export const DEFAULTS = Object.freeze({
  low: 1000, // floor watermark: below this, harvest hard
  high: 3000, // stockpile watermark: above this, throttle to steady-state
  headroom: 2, // production must be >= burn × headroom (Q6)
  maxWorkers: 64, // concurrency cap (listener/judge workers)
  k: 4, // burst aggressiveness: workers added per unit deficit below floor
  ramp: 8, // extra workers when topping up between low and high
  yieldPerWorkerPerHour: 20, // clean IPs one worker produces per hour (calibrate)
  scaleDownSustainTicks: 6, // ticks above high before scaling down (hysteresis)
  idleScaleToZero: true, // allow target 0 when pool full + no demand
});

function clampInt(n, lo, hi) {
  const v = Math.round(n);
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

export function createAutoScaler(options = {}) {
  const opts = { ...DEFAULTS, ...options };
  let aboveHighTicks = 0;
  let lastTarget = 0;

  // steady-state workers needed to replace burn at the headroom rate.
  // production >= burn × headroom, so workers = burn × headroom / yield.
  function steadyStateWorkers(burnRatePerHour) {
    const burn = Number.isFinite(burnRatePerHour) && burnRatePerHour > 0 ? burnRatePerHour : 0;
    const needed = (burn * opts.headroom) / Math.max(1, opts.yieldPerWorkerPerHour);
    return Math.ceil(needed);
  }

  // One control tick. `sample` = { clean, burnRatePerHour, demand }.
  // Returns { target, reason, steady, deficit }.
  function tick(sample = {}) {
    const clean = clampInt(sample.clean ?? 0, 0, Number.MAX_SAFE_INTEGER);
    const burn = sample.burnRatePerHour ?? 0;
    const demand = sample.demand ?? 0;
    const steady = steadyStateWorkers(burn);

    let target;
    let reason;

    if (clean >= opts.high) {
      aboveHighTicks++;
      // Pool is full. If there is no demand and idle-scale-to-zero is on, go to
      // zero; otherwise hold steady-state (replace burn at headroom).
      if (demand === 0 && opts.idleScaleToZero) {
        target = 0;
        reason = "idle: pool full (>=high) and no demand";
      } else {
        target = steady;
        reason = clean >= opts.high ? "pool full: steady-state replacement" : "topping up";
      }
    } else {
      aboveHighTicks = 0;
      if (clean >= opts.low) {
        // Between floor and stockpile: steady-state + a ramp to climb to high.
        target = steady + opts.ramp;
        reason = "between low and high: steady + ramp";
      } else {
        // Below floor: burst hard, proportional to the deficit.
        const deficit = opts.low - clean;
        target = steady + deficit * opts.k;
        reason = `below floor: burst (deficit ${deficit})`;
      }
    }

    // Hysteresis: do not scale down quickly once ramping. If we were recently
    // above a higher target and the pool is not yet at high, keep the previous
    // (higher) target to avoid flapping. Only relax when sustainably above high.
    if (
      aboveHighTicks < opts.scaleDownSustainTicks &&
      lastTarget > target &&
      clean < opts.high
    ) {
      target = lastTarget;
      reason += " (hysteresis: hold previous target)";
    }

    target = clampInt(target, 0, opts.maxWorkers);
    lastTarget = target;
    return {
      target,
      reason,
      steady,
      deficit: Math.max(0, opts.low - clean),
      clean,
      burnRatePerHour: burn,
      demand,
    };
  }

  // Projected clean count after `seconds` of burn at the current rate, used for
  // predictive scale-up (scale before the pool actually empties).
  function projectedClean(clean, burnRatePerHour, seconds) {
    const burn = Number.isFinite(burnRatePerHour) && burnRatePerHour > 0 ? burnRatePerHour : 0;
    return Math.max(0, clean - (burn * seconds) / 3600);
  }

  function reset() {
    aboveHighTicks = 0;
    lastTarget = 0;
  }

  function status() {
    return { ...opts, aboveHighTicks, lastTarget };
  }

  return { tick, projectedClean, steadyStateWorkers, reset, status, DEFAULTS: opts };
}

// CLI: run a few synthetic ticks to demonstrate the control law.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const sc = createAutoScaler({ low: 1000, high: 3000, headroom: 2, maxWorkers: 64, yieldPerWorkerPerHour: 20 });
  const scenarios = [
    { name: "idle, pool full, no demand", sample: { clean: 3200, burnRatePerHour: 0, demand: 0 } },
    { name: "serving 500 RPM, pool full", sample: { clean: 3100, burnRatePerHour: 650, demand: 500 } },
    { name: "pool dropping to floor", sample: { clean: 950, burnRatePerHour: 650, demand: 500 } },
    { name: "pool nearly empty", sample: { clean: 50, burnRatePerHour: 650, demand: 500 } },
    { name: "empty, refilling", sample: { clean: 0, burnRatePerHour: 650, demand: 500 } },
    { name: "back to full, still serving", sample: { clean: 3050, burnRatePerHour: 650, demand: 500 } },
  ];
  for (const s of scenarios) {
    const d = sc.tick(s.sample);
    console.log(`${s.name}: clean=${d.clean} -> target=${d.target} workers (${d.reason})`);
  }
}
