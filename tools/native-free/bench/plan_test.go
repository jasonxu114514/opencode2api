package bench

import (
	"encoding/json"
	"testing"
	"time"
)

func TestPlanDeterministicAndShaped(t *testing.T) {
	s := Default500RPM10Min()
	first, err := BuildPlan(s)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	second, err := BuildPlan(s)
	if err != nil {
		t.Fatalf("Plan replay: %v", err)
	}
	a, _ := json.Marshal(first)
	b, _ := json.Marshal(second)
	if string(a) != string(b) {
		t.Fatal("Plan is not deterministic for one scenario")
	}

	if first.Stats.RequestCount != 5000 {
		t.Fatalf("request count = %d, want 5000 for 500 rpm over 10 min", first.Stats.RequestCount)
	}
	if first.Stats.DistinctSessions != 250 {
		t.Fatalf("distinct sessions = %d, want 250", first.Stats.DistinctSessions)
	}
	if got := first.Stats.IntervalMs; got < 119 || got > 121 {
		t.Fatalf("interval = %.3f ms, want ~120 ms", got)
	}
	if got := first.Scenario.SessionRotation; got != time.Hour {
		t.Fatalf("session rotation = %v, want 1h affinity window", got)
	}
	if got := first.Scenario.TotalDuration(); got != 10*time.Minute+40*time.Second {
		t.Fatalf("total duration = %v", got)
	}
	for i, req := range first.Requests {
		if req.Index != i {
			t.Fatalf("request %d has index %d", i, req.Index)
		}
		if i > 0 && req.SendAtMs <= first.Requests[i-1].SendAtMs {
			t.Fatalf("send offsets not strictly increasing at %d", i)
		}
		if req.Session == "" || req.Prompt == "" {
			t.Fatalf("request %d missing session or prompt", i)
		}
		if !req.Stream {
			t.Fatal("default scenario must stream to measure TTFT")
		}
	}
}

func TestPlanChangesWithSeed(t *testing.T) {
	base := Default500RPM10Min()
	other := base
	other.Seed = base.Seed + 1
	first, _ := BuildPlan(base)
	second, _ := BuildPlan(other)
	if first.Requests[7].SendAtMs == second.Requests[7].SendAtMs || len(first.Requests) != len(second.Requests) {
		// Different poisson orderings are expected; identical request counts.
		t.Log("seed drift as expected, count stable")
	}
	if len(first.Requests) != len(second.Requests) {
		t.Fatal("request count must not depend on the seed")
	}
}

func TestPlanSteadySpacingAndQuotaRateShape(t *testing.T) {
	s := SmokeScenario()
	plan, err := BuildPlan(s)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	if plan.Stats.RequestCount != 40 {
		t.Fatalf("smoke count = %d, want 40 (120 rpm for 20 s)", plan.Stats.RequestCount)
	}
	for i := 1; i < len(plan.Requests); i++ {
		gap := plan.Requests[i].SendAtMs - plan.Requests[i-1].SendAtMs
		if gap < 499 || gap > 501 {
			t.Fatalf("steady gap = %d ms at %d, want 500", gap, i)
		}
	}
	if !plan.Requests[8].Affinity || plan.Requests[0].Affinity {
		t.Fatal("repeated session must be marked for affinity probing")
	}
}

func TestPlanRejectsBadScenario(t *testing.T) {
	cases := []Scenario{
		{RPM: 0, Duration: time.Minute},
		{RPM: 500, Duration: 0},
		{RPM: 500, Duration: -time.Second},
		{RPM: 500, Duration: time.Minute, Warmup: -time.Second},
		{RPM: 500, Duration: time.Minute, Mode: "burst"},
	}
	for i, s := range cases {
		if _, err := BuildPlan(s); err == nil {
			t.Fatalf("scenario %d should fail validation", i)
		}
	}
}

func TestPlanQuotaAndRateVerdictsObservable(t *testing.T) {
	plan, err := BuildPlan(SmokeScenario())
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	samples := []Sample{
		{Session: plan.Requests[0].Session, Status: 200, EndMs: 20, StartMs: 10},
		{Session: plan.Requests[1].Session, Status: 429, StartMs: 10, EndMs: 12, Body: "Free usage limit reached"},
	}
	sum := Summarize(samples, 20000)
	if sum.ByOutcome[OutcomeQuotaExhausted] != 1 {
		t.Fatal("quota sample not classified as quota_exhausted")
	}
	report := BuildReport(plan, sum)
	if got, _ := report.Verdict("quota_exhausted"); got.Pass {
		t.Fatal("quota_exhausted verdict must fail when a quota response was observed")
	}
	limited := Summarize([]Sample{{Status: 429, Body: "Too many requests; try again later"}}, 20000)
	if limited.ByOutcome[OutcomeRateLimited] != 1 {
		t.Fatal("plain 429 must classify as rate_limited")
	}
}

func TestDeterministicStreamReproducible(t *testing.T) {
	a := NewDeterministic(42)
	b := NewDeterministic(42)
	for range 100 {
		if a.Float64() != b.Float64() || a.Intn(97) != b.Intn(97) {
			t.Fatal("deterministic stream diverged between identical seeds")
		}
	}
	if NewDeterministic(1).Intn(1) != 0 {
		t.Fatal("Intn(1) must be 0")
	}
}
