package bench

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestClassifyMatrix(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   Outcome
	}{
		{200, `{"id":"x"}`, OutcomeOK},
		{204, "", OutcomeOK},
		{0, "", OutcomeTransport},
		{401, "unauthorized", OutcomeAuth},
		{403, "forbidden", OutcomeAuth},
		{429, "Too many requests", OutcomeRateLimited},
		{429, "Free usage limit reached", OutcomeQuotaExhausted},
		{429, "usage_limit_reached for weekly window", OutcomeQuotaExhausted},
		{503, "no node", OutcomeUpstream5xx},
		{500, "boom", OutcomeUpstream5xx},
		{400, "bad json", OutcomeClientError},
		{302, "", OutcomeUnknown},
	}
	for _, c := range cases {
		if got := Classify(c.status, c.body); got != c.want {
			t.Fatalf("Classify(%d, %q) = %q, want %q", c.status, c.body, got, c.want)
		}
	}
	if !Classify(429, "Free usage limit reached").IsLimit() {
		t.Fatal("quota outcome must count as a limit class")
	}
	if Classify(200, "").IsError() {
		t.Fatal("ok outcome must not be an error")
	}
}

func TestReportNoSingleProxyAndNode(t *testing.T) {
	scenario := SmokeScenario()
	scenario.MinDistinctProxies = 2
	scenario.MinDistinctNodes = 2
	plan, err := BuildPlan(scenario)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	samples := []Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 10},
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 12},
		{Status: 200, Proxy: "exit-b", Node: "node-2", Upstream: "up-b", StartMs: 0, EndMs: 15},
	}
	sum := Summarize(samples, 1500)
	report := BuildReport(plan, sum)

	proxyVerdict, ok := report.Verdict("no_single_proxy")
	if !ok {
		t.Fatal("no_single_proxy verdict missing")
	}
	if !proxyVerdict.Pass {
		t.Fatalf("two observed proxies must pass: %+v", proxyVerdict)
	}
	if nodeVerdict, _ := report.Verdict("no_single_node"); !nodeVerdict.Pass {
		t.Fatalf("two observed nodes must pass: %+v", nodeVerdict)
	}
	if _, ok := report.Verdict("quota_exhausted"); !ok {
		t.Fatal("quota_exhausted verdict missing")
	}
	if _, ok := report.Verdict("rate_limited"); !ok {
		t.Fatal("rate_limited verdict missing")
	}
	if _, ok := report.Verdict("session_affinity"); !ok {
		t.Fatal("session_affinity verdict missing")
	}

	// Single-dependency must be detected when everything lands on one exit.
	single := Summarize([]Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 10},
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 11},
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 12},
	}, 900)
	singlePlan, err := BuildPlan(scenario)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	singleReport := BuildReport(singlePlan, single)
	if v, _ := singleReport.Verdict("no_single_proxy"); v.Pass {
		t.Fatal("a single-proxy run must fail no_single_proxy, not hide it")
	}
	if v, _ := singleReport.Verdict("no_single_node"); v.Pass {
		t.Fatal("a single-node run must fail no_single_node, not hide it")
	}
}

func TestReportSingleNodeQuotaAndRotationFailure(t *testing.T) {
	scenario := SmokeScenario()
	plan, err := BuildPlan(scenario)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	sum := Summarize([]Sample{
		{Session: "bench-sess-000000", Status: 200, Node: "node-only", StartMs: 0, EndMs: 10, FirstByteMs: 4},
		{Session: "bench-sess-000000", Status: 429, Node: "node-only", StartMs: 10, EndMs: 12, Body: "Free usage limit reached"},
		{Session: "bench-sess-000001", Status: 503, Node: "node-only", StartMs: 20, EndMs: 400},
	}, 20000)
	report := BuildReport(plan, sum)
	for _, id := range []string{"no_single_node", "quota_exhausted", "error_rate", "throughput"} {
		v, ok := report.Verdict(id)
		if !ok {
			t.Fatalf("verdict %s missing", id)
		}
		if v.Pass {
			t.Fatalf("verdict %s must fail for a single exhausted node: %+v", id, v)
		}
	}
	if v, _ := report.Verdict("throughput"); v.Pass {
		t.Fatal("3 samples over 20000 ms cannot claim 108+ rpm")
	}
}

func TestReportWriteJSONMachineReadable(t *testing.T) {
	plan, err := BuildPlan(SmokeScenario())
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	sum := Summarize([]Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", ScheduledMs: 0, StartMs: 0, FirstByteMs: 3, EndMs: 10},
		{Status: 200, Proxy: "exit-b", Node: "node-2", Upstream: "up-b", ScheduledMs: 500, StartMs: 500, FirstByteMs: 503, EndMs: 512},
	}, 1000)
	report := BuildReport(plan, sum)

	var buf bytes.Buffer
	if err := report.WriteJSON(&buf); err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}
	var decoded Report
	if err := json.Unmarshal(buf.Bytes(), &decoded); err != nil {
		t.Fatalf("report is not machine-readable JSON: %v", err)
	}
	if decoded.Schema != ReportSchema {
		t.Fatalf("schema = %q", decoded.Schema)
	}
	if len(decoded.Verdicts) != 14 {
		t.Fatalf("verdict count = %d, want 14", len(decoded.Verdicts))
	}
	if _, ok := decoded.Verdict("no_single_model"); !ok {
		t.Fatal("no_single_model verdict missing")
	}
	if _, ok := decoded.Verdict("model:" + DefaultModel + ":throughput"); !ok {
		t.Fatal("per-model throughput verdict missing")
	}
	if decoded.Summary.Count != 2 || decoded.Summary.Latency.Count != 2 {
		t.Fatal("summary counts lost in JSON round trip")
	}
	if len(decoded.Commands) == 0 {
		t.Fatal("report must carry reproduce commands")
	}
	if _, ok := decoded.Verdict("latency_p99"); !ok {
		t.Fatal("latency_p99 verdict missing")
	}
}

func TestSummarizePerProxyAndUpstreamAccounting(t *testing.T) {
	samples := []Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 0, EndMs: 10},
		{Status: 200, Proxy: "exit-a", Node: "node-1", Upstream: "up-a", StartMs: 10, EndMs: 20},
		{Status: 429, Proxy: "exit-b", Node: "node-2", Upstream: "up-b", StartMs: 20, EndMs: 22, Body: "Too many requests"},
	}
	sum := Summarize(samples, 1500)
	if sum.PerProxy["exit-a"].Count != 2 || sum.PerProxy["exit-a"].Errors != 0 {
		t.Fatalf("per-proxy exit-a = %+v", sum.PerProxy["exit-a"])
	}
	if sum.PerProxy["exit-b"].Count != 1 || sum.PerProxy["exit-b"].Errors != 1 {
		t.Fatalf("per-proxy exit-b = %+v", sum.PerProxy["exit-b"])
	}
	if sum.PerNode["node-1"].Share < 0.65 || sum.PerNode["node-1"].Share > 0.67 {
		t.Fatalf("node share = %v", sum.PerNode["node-1"].Share)
	}
	if sum.PerUpstream["up-a"].Count != 2 {
		t.Fatalf("per-upstream = %+v", sum.PerUpstream)
	}
	if sum.Latency.Count != 3 || sum.Latency.MinMs != 2 || sum.Latency.MaxMs != 10 {
		t.Fatalf("latency = %+v", sum.Latency)
	}
	if sum.Latency.P99Ms != 10 {
		t.Fatalf("p99 = %v", sum.Latency.P99Ms)
	}
	if got := sum.RatePerMinute; got < 119 || got > 121 {
		t.Fatalf("rate per minute = %v, want ~120", got)
	}
	if sum.PerSession[""].Requests != 3 {
		t.Fatal("unlabelled session should be kept for accounting")
	}
}

func TestSummarizeTTFTAndErrorOutcomes(t *testing.T) {
	sum := Summarize([]Sample{
		{Status: 200, Outcome: OutcomeOK, StartMs: 100, FirstByteMs: 130, EndMs: 400},
		{Status: 200, Outcome: OutcomeOK, StartMs: 100, FirstByteMs: 150, EndMs: 420},
		{Status: 503, Outcome: OutcomeUpstream5xx, StartMs: 100, FirstByteMs: 105, EndMs: 106},
	}, 3000)
	if sum.TTFT.Count != 2 {
		t.Fatalf("ttft count = %d, want 2", sum.TTFT.Count)
	}
	if sum.TTFT.MinMs != 30 || sum.TTFT.MaxMs != 50 {
		t.Fatalf("ttft = %+v", sum.TTFT)
	}
	if sum.ByOutcome[OutcomeUpstream5xx] != 1 {
		t.Fatal("5xx sample must be accounted separately from TTFT")
	}
}

func TestSummarizeLatencyPercentiles(t *testing.T) {
	samples := make([]Sample, 0, 100)
	for i := range 100 {
		samples = append(samples, Sample{Status: 200, Outcome: OutcomeOK, StartMs: 0, FirstByteMs: int64(i + 1), EndMs: int64(i + 1)})
	}
	sum := Summarize(samples, 0)
	if sum.Latency.P50Ms < 49 || sum.Latency.P50Ms > 52 {
		t.Fatalf("p50 = %v", sum.Latency.P50Ms)
	}
	if sum.Latency.P99Ms != 99 {
		t.Fatalf("p99 = %v, want 99 (nearest-rank)", sum.Latency.P99Ms)
	}
	if sum.Latency.MeanMs < 50.5 || sum.Latency.MeanMs > 51.5 {
		t.Fatalf("mean = %v", sum.Latency.MeanMs)
	}
}

func TestAnalyzeAffinityRotationAndViolations(t *testing.T) {
	samples := []Sample{
		{Session: "s1", Node: "node-1", ScheduledMs: 0},
		{Session: "s1", Node: "node-1", ScheduledMs: 500},
		{Session: "s1", Node: "node-2", ScheduledMs: 1000},
		{Session: "s2", Node: "node-3", ScheduledMs: 0},
	}
	res := AnalyzeAffinity(samples, AffinityOptions{MaxViolations: 0, MinSamplesPerSession: 2})
	if res.Violations != 1 {
		t.Fatalf("violations = %d, want 1", res.Violations)
	}
	if res.Analyzed != 1 {
		t.Fatalf("analyzed = %d, want 1 (s2 has one sample)", res.Analyzed)
	}
	if len(res.PerSession[0].Nodes) != 2 {
		t.Fatalf("nodes = %v", res.PerSession[0].Nodes)
	}
	if res.Pass {
		t.Fatal("one cross-node move must fail the affinity verdict")
	}

	warm := AnalyzeAffinity(samples, AffinityOptions{WarmupMs: 1000})
	if warm.Violations != 0 {
		t.Fatalf("warmup filtering dropped tracked violations: %+v", warm)
	}

	stable := AnalyzeAffinity([]Sample{
		{Session: "s1", Node: "node-1", ScheduledMs: 0},
		{Session: "s1", Node: "node-1", ScheduledMs: 600},
	}, AffinityOptions{})
	if !stable.Pass || stable.Analyzed != 1 {
		t.Fatalf("stable session must pass: %+v", stable)
	}
}

func TestAnalyzeDependencyShareThresholds(t *testing.T) {
	scenario := SmokeScenario()
	scenario.MinDistinctProxies = 2
	scenario.MinDistinctNodes = 2
	scenario.MaxProxyShare = 0.5
	scenario.MaxNodeShare = 0.5
	sum := Summarize([]Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1"},
		{Status: 200, Proxy: "exit-a", Node: "node-1"},
		{Status: 200, Proxy: "exit-a", Node: "node-1"},
		{Status: 200, Proxy: "exit-a", Node: "node-1"},
		{Status: 429, Proxy: "exit-b", Node: "node-2", Body: "Free usage limit reached"},
	}, 5000)
	dep := AnalyzeDependency(sum, scenario)
	if !dep.SingleProxy && !dep.SingleNode {
		t.Fatal("80/20 split with a required floor of two distinct exits must be judged single-dependency")
	}
	if dep.DistinctNodes != 2 || dep.MaxNodeShare < 0.79 || dep.MaxNodeShare > 0.81 {
		t.Fatalf("node accounting = %+v", dep)
	}
	clean := Summarize([]Sample{
		{Status: 200, Proxy: "exit-a", Node: "node-1"},
		{Status: 200, Proxy: "exit-b", Node: "node-2"},
	}, 1000)
	if d := AnalyzeDependency(clean, scenario); d.SingleNode || d.SingleProxy {
		t.Fatalf("two exits each at 50%% must not be single-dependency: %+v", d)
	}
	if empty := AnalyzeDependency(Summarize(nil, 0), scenario); empty.SingleNode || empty.SingleProxy || empty.Detail == "" {
		t.Fatalf("empty summary must report n/a, not a hidden verdict: %+v", empty)
	}
}

func TestRedactAndOutcomeHelpers(t *testing.T) {
	if got := Redact("token=abc123 key=abc123", "abc123"); got != "token=[redacted] key=[redacted]" {
		t.Fatalf("redact = %q", got)
	}
	long := ""
	for range 600 {
		long += "x"
	}
	if len(Redact(long)) != 512 {
		t.Fatalf("redact cap = %d", len(Redact(long)))
	}
	if Redact("plain", "") != "plain" {
		t.Fatal("empty secrets must not redact")
	}
}

func TestSignalsWithoutAttributionFailClosed(t *testing.T) {
	scenario := SmokeScenario()
	plan, _ := BuildPlan(scenario)
	sum := Summarize([]Sample{
		{Status: 200, StartMs: 0, FirstByteMs: 5, EndMs: 20},
		{Status: 200, StartMs: 0, FirstByteMs: 6, EndMs: 22},
	}, 1000)
	sum.ByOutcome[OutcomeRateLimited] = 0
	report := BuildReport(plan, sum)
	if v, _ := report.Verdict("no_single_proxy"); v.Pass {
		t.Fatalf("missing proxy attribution must fail closed, not pass: %+v", v)
	}
	if v, _ := report.Verdict("no_single_node"); v.Pass {
		t.Fatalf("missing node attribution must fail closed, not pass: %+v", v)
	}
	if v, _ := report.Verdict("rate_limited"); !v.Pass {
		t.Fatal("no rate-limit responses means the rate_limited verdict passes")
	}
}

func TestReportDualModelCoverage(t *testing.T) {
	scenario := SmokeScenario()
	scenario.Models = []string{DefaultModel, "muse-ember-1.1-free"}
	scenario.Model = DefaultModel
	plan, err := BuildPlan(scenario)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	samples := make([]Sample, 0, len(plan.Requests))
	for i, req := range plan.Requests {
		proxy := "exit-a"
		node := "node-1"
		if i%2 == 1 {
			proxy = "exit-b"
			node = "node-2"
		}
		samples = append(samples, Sample{
			Index:       req.Index,
			Model:       req.Model,
			Session:     req.Session,
			Proxy:       proxy,
			Node:        node,
			Upstream:    "up-a",
			Status:      200,
			ScheduledMs: req.SendAtMs,
			StartMs:     req.SendAtMs,
			FirstByteMs: req.SendAtMs + 5,
			EndMs:       req.SendAtMs + 15,
		})
	}
	sum := Summarize(samples, scenario.Duration.Milliseconds())
	report := BuildReport(plan, sum)
	if v, ok := report.Verdict("no_single_model"); !ok || !v.Pass {
		t.Fatalf("dual-model full coverage must pass no_single_model: %+v ok=%v", v, ok)
	}
	if len(sum.PerModel) != 2 {
		t.Fatalf("per_model count = %d, want 2", len(sum.PerModel))
	}

	// Missing second model must fail no_single_model and its per-model verdicts.
	onlyFirst := make([]Sample, 0, len(samples))
	for _, s := range samples {
		if s.Model == DefaultModel {
			onlyFirst = append(onlyFirst, s)
		}
	}
	partialReport := BuildReport(plan, Summarize(onlyFirst, scenario.Duration.Milliseconds()))
	if v, _ := partialReport.Verdict("no_single_model"); v.Pass {
		t.Fatalf("missing muse model must fail no_single_model: %+v", v)
	}
	if v, _ := partialReport.Verdict("model:muse-ember-1.1-free:throughput"); v.Pass {
		t.Fatalf("missing muse model must fail its throughput verdict: %+v", v)
	}
}

func TestReportCacheAndCPUGates(t *testing.T) {
	scenario := SmokeScenario()
	scenario.MinCacheHitRate = 0.5
	scenario.MaxCPUPercent = 250
	plan, err := BuildPlan(scenario)
	if err != nil {
		t.Fatalf("Plan: %v", err)
	}
	sum := Summarize([]Sample{
		{Status: 200, Outcome: OutcomeOK, StartMs: 0, FirstByteMs: 2, EndMs: 10, PromptTokens: 1000, CachedTokens: 800},
	}, 500)
	if sum.PromptTokens != 1000 || sum.CachedTokens != 800 || sum.CacheHitRate != 0.8 {
		t.Fatalf("usage summary = %+v", sum)
	}
	report := BuildReportWithResources(plan, sum, Resources{CPUMeasured: true, CPUPercent: 200, CPUSamples: 1})
	if v, ok := report.Verdict("cache_hit_rate"); !ok || !v.Pass {
		t.Fatalf("cache_hit_rate verdict = %+v ok=%v", v, ok)
	}
	if v, ok := report.Verdict("cpu_budget"); !ok || !v.Pass {
		t.Fatalf("cpu_budget verdict = %+v ok=%v", v, ok)
	}

	lowCache := Summarize([]Sample{
		{Status: 200, Outcome: OutcomeOK, PromptTokens: 1000, CachedTokens: 100},
	}, 500)
	lowReport := BuildReportWithResources(plan, lowCache, Resources{CPUMeasured: true, CPUPercent: 300})
	if v, _ := lowReport.Verdict("cache_hit_rate"); v.Pass {
		t.Fatal("10% cache hit rate must fail a 50% gate")
	}
	if v, _ := lowReport.Verdict("cpu_budget"); v.Pass {
		t.Fatal("300% CPU must fail a 250% gate")
	}

	noUsage := Summarize([]Sample{{Status: 200, Outcome: OutcomeOK}}, 500)
	noUsageReport := BuildReportWithResources(plan, noUsage, Resources{})
	if v, _ := noUsageReport.Verdict("cache_hit_rate"); v.Pass {
		t.Fatal("missing usage must fail a configured cache gate")
	}
	if v, _ := noUsageReport.Verdict("cpu_budget"); v.Pass {
		t.Fatal("unmeasured CPU must fail a configured CPU gate")
	}
}
