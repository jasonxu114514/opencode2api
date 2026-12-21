import { test } from "node:test";
import assert from "node:assert/strict";

import { ROLES, DEFAULTS, planPool } from "./pool-scaler.mjs";

test("ROLES and DEFAULTS are frozen and exact", () => {
  assert.deepEqual(ROLES, ["liveness", "quota", "router"]);
  assert.ok(Object.isFrozen(ROLES));
  assert.deepEqual(DEFAULTS, {
    floor: 1,
    cap: 50,
    totalCap: 150,
    mihomoRamMb: 60,
    ramBudgetMb: 9216,
  });
  assert.ok(Object.isFrozen(DEFAULTS));
});

test("floor behavior: demand 0 for a role keeps floor warm", () => {
  const out = planPool({ demand: { liveness: 0, quota: 7, router: 0 } });
  assert.deepEqual(out.desired, { liveness: 1, quota: 7, router: 1 });
  assert.equal(out.total, 9);
  assert.equal(out.residentRamMb, 9 * 60);
  assert.equal(out.scaleDown, false);
});

test("floor with custom floor value", () => {
  const out = planPool(
    { demand: { liveness: 0, quota: 0, router: 0 } },
    { floor: 2 }
  );
  assert.deepEqual(out.desired, { liveness: 2, quota: 2, router: 2 });
  assert.equal(out.total, 6);
});

test("clamp to cap when demand exceeds cap", () => {
  const out = planPool({
    demand: { liveness: 999, quota: 50, router: 51 },
  });
  assert.deepEqual(out.desired, { liveness: 50, quota: 50, router: 50 });
  assert.equal(out.total, 150);
});

test("cap never exceeded even with tiny cap option", () => {
  const out = planPool(
    { demand: { liveness: 10, quota: 10, router: 10 } },
    { cap: 3, totalCap: 9 }
  );
  assert.deepEqual(out.desired, { liveness: 3, quota: 3, router: 3 });
  assert.equal(out.total, 9);
});

test("totalCap proportional reduction", () => {
  // 30+30+30 = 90 > totalCap 60 → proportional cut, never below floor
  const out = planPool(
    { demand: { liveness: 30, quota: 30, router: 30 } },
    { totalCap: 60 }
  );
  assert.ok(out.total <= 60, `total ${out.total} must be <= 60`);
  assert.ok(out.desired.liveness >= 1);
  assert.ok(out.desired.quota >= 1);
  assert.ok(out.desired.router >= 1);
  // All roles reduced equally-ish: proportional from equal demands → equal
  assert.equal(out.desired.liveness, out.desired.quota);
  assert.equal(out.desired.quota, out.desired.router);
  assert.ok(out.scaleDown === false || out.reason === "totalCap reduction");
});

test("totalCap reduction with asymmetric demands stays proportional", () => {
  const out = planPool(
    { demand: { liveness: 40, quota: 20, router: 0 } },
    { totalCap: 30 }
  );
  // router demand 0 → floor 1; liveness+quota share the rest
  assert.equal(out.desired.router, 1);
  assert.ok(out.total <= 30);
  // liveness had more demand than quota → must not end below quota
  assert.ok(out.desired.liveness >= out.desired.quota);
});

test("floors alone exceeding totalCap is a config error", () => {
  assert.throws(
    () => planPool({ demand: { liveness: 1, quota: 1, router: 1 } }, { floor: 2, totalCap: 5 }),
    TypeError
  );
});

test("RAM budget forces scale-down", () => {
  // 150 mihomos * 60 MB = 9000 MB > 6000 MB budget
  const out = planPool(
    { demand: { liveness: 50, quota: 50, router: 50 } },
    { ramBudgetMb: 6000 }
  );
  assert.equal(out.scaleDown, true);
  assert.match(out.reason, /ram/i);
  assert.ok(out.residentRamMb <= 6000, `residentRamMb ${out.residentRamMb} must be <= 6000`);
  assert.ok(out.total * 60 <= 6000);
  // floors still respected
  assert.ok(out.desired.liveness >= 1);
  assert.ok(out.desired.quota >= 1);
  assert.ok(out.desired.router >= 1);
});

test("RAM budget exact fit needs no scale-down", () => {
  // 3 roles * floor 1 * 60 MB = 180 MB exactly at budget
  const out = planPool(
    { demand: { liveness: 0, quota: 0, router: 0 } },
    { ramBudgetMb: 180 }
  );
  assert.equal(out.scaleDown, false);
  assert.equal(out.residentRamMb, 180);
});

test("idleCycles >= 1 with all-zero demand keeps only floor and flags scaleDown", () => {
  const out = planPool({
    demand: { liveness: 0, quota: 0, router: 0 },
    idleCycles: 3,
  });
  assert.deepEqual(out.desired, { liveness: 1, quota: 1, router: 1 });
  assert.equal(out.total, 3);
  assert.equal(out.scaleDown, true);
  assert.match(out.reason, /idle/i);
});

test("idleCycles = 0 does not flag idle scale-down", () => {
  const out = planPool({
    demand: { liveness: 0, quota: 0, router: 0 },
    idleCycles: 0,
  });
  assert.deepEqual(out.desired, { liveness: 1, quota: 1, router: 1 });
  assert.equal(out.scaleDown, false);
});

test("idleCycles ignored when some demand exists", () => {
  const out = planPool({
    demand: { liveness: 5, quota: 0, router: 0 },
    idleCycles: 10,
  });
  assert.equal(out.desired.liveness, 5);
  assert.equal(out.scaleDown, false);
});

test("invalid demand throws TypeError", () => {
  const bad = [
    { liveness: -1, quota: 0, router: 0 },
    { liveness: 0, quota: 1.5, router: 0 },
    { liveness: 0, quota: 0, router: "3" },
    { liveness: 0, quota: 0 },
    { liveness: NaN, quota: 0, router: 0 },
    { liveness: Infinity, quota: 0, router: 0 },
  ];
  for (const demand of bad) {
    assert.throws(() => planPool({ demand }), TypeError, JSON.stringify(demand));
  }
  // missing demand object entirely
  assert.throws(() => planPool({}), TypeError);
  assert.throws(() => planPool(null), TypeError);
});

test("invalid options throw TypeError", () => {
  const state = { demand: { liveness: 1, quota: 1, router: 1 } };
  assert.throws(() => planPool(state, { floor: 0 }), TypeError);
  assert.throws(() => planPool(state, { cap: 0 }), TypeError);
  assert.throws(() => planPool(state, { mihomoRamMb: -5 }), TypeError);
});

test("determinism: same input produces identical output", () => {
  const state = {
    demand: { liveness: 12, quota: 3, router: 40 },
    idleCycles: 2,
  };
  const opts = { totalCap: 100, ramBudgetMb: 5000 };
  const a = planPool(state, opts);
  const b = planPool(state, opts);
  assert.deepEqual(a, b);
});

test("planPool does not mutate its inputs", () => {
  const state = { demand: { liveness: 10, quota: 10, router: 10 } };
  const frozenState = structuredClone(state);
  const opts = { totalCap: 100 };
  const frozenOpts = { ...opts };
  planPool(state, opts);
  assert.deepEqual(state, frozenState);
  assert.deepEqual(opts, frozenOpts);
});

test("worst case: all demands at cap fits totalCap and default RAM budget", () => {
  const out = planPool({
    demand: { liveness: 50, quota: 50, router: 50 },
  });
  assert.equal(out.total, 150);
  assert.equal(out.residentRamMb, 150 * 60); // 9000 <= 9216 default budget
  assert.equal(out.scaleDown, false);
});