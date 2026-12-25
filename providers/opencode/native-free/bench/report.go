package bench

import (
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
)

// Dependency summarizes how concentrated the observed traffic was. A single
// live exit behind "no single proxy dependency" must surface, not hide.
type Dependency struct {
	DistinctProxies int     `json:"distinct_proxies"`
	DistinctNodes   int     `json:"distinct_nodes"`
	MaxProxyShare   float64 `json:"max_proxy_share"`
	MaxNodeShare    float64 `json:"max_node_share"`
	ProxyAttributed bool    `json:"proxy_attributed"`
	NodeAttributed  bool    `json:"node_attributed"`
	SingleProxy     bool    `json:"single_proxy"`
	SingleNode      bool    `json:"single_node"`
	Detail          string  `json:"detail"`
}

// AnalyzeDependency measures concentration against the scenario minimums.
func AnalyzeDependency(sum Summary, s Scenario) Dependency {
	s = s.normalize()
	dep := Dependency{}
	var totalProxies, totalNodes int
	for _, b := range sum.PerProxy {
		if b.Count == 0 {
			continue
		}
		totalProxies += b.Count
		dep.DistinctProxies++
		if b.Share > dep.MaxProxyShare {
			dep.MaxProxyShare = b.Share
		}
	}
	for _, b := range sum.PerNode {
		if b.Count == 0 {
			continue
		}
		totalNodes += b.Count
		dep.DistinctNodes++
		if b.Share > dep.MaxNodeShare {
			dep.MaxNodeShare = b.Share
		}
	}
	minProxies := s.MinDistinctProxies
	if minProxies < 1 {
		minProxies = 2
	}
	minNodes := s.MinDistinctNodes
	if minNodes < 1 {
		minNodes = 2
	}
	dep.ProxyAttributed = totalProxies > 0
	dep.NodeAttributed = totalNodes > 0
	if dep.DistinctProxies > 0 {
		dep.SingleProxy = dep.DistinctProxies < minProxies || (s.MaxProxyShare < 1 && dep.MaxProxyShare > s.MaxProxyShare)
	}
	if dep.DistinctNodes > 0 {
		dep.SingleNode = dep.DistinctNodes < minNodes || (s.MaxNodeShare < 1 && dep.MaxNodeShare > s.MaxNodeShare)
	}
	if dep.DistinctProxies == 0 && dep.DistinctNodes == 0 {
		dep.Detail = "no proxy or node attribution observed"
		return dep
	}
	dep.Detail = fmt.Sprintf("proxies=%d max share=%.4f nodes=%d max share=%.4f",
		dep.DistinctProxies, dep.MaxProxyShare, dep.DistinctNodes, dep.MaxNodeShare)
	return dep
}

// AffinityOptions controls SessionAffinity analysis.
type AffinityOptions struct {
	WarmupMs             int64 `json:"warmup_ms"`
	MaxViolations        int   `json:"max_violations"`
	MinSamplesPerSession int   `json:"min_samples_per_session"`
}

// AffinitySession is one client session's cross-node count.
type AffinitySession struct {
	Session    string   `json:"session"`
	Samples    int      `json:"samples"`
	Nodes      []string `json:"nodes"`
	Violations int      `json:"violations"`
}

// AffinityResult is the verdict that a client session stayed on one node.
type AffinityResult struct {
	Sessions   int               `json:"sessions"`
	Analyzed   int               `json:"analyzed"`
	Violations int               `json:"violations"`
	PerSession []AffinitySession `json:"per_session"`
	Pass       bool              `json:"pass"`
	Detail     string            `json:"detail"`
}

// AnalyzeAffinity counts how many times a client session moved between nodes.
func AnalyzeAffinity(samples []Sample, opts AffinityOptions) AffinityResult {
	res := AffinityResult{PerSession: []AffinitySession{}}
	if opts.MinSamplesPerSession < 1 {
		opts.MinSamplesPerSession = 2
	}
	if opts.MaxViolations < 0 {
		opts.MaxViolations = 0
	}
	type acc struct {
		nodes map[string]bool
		order []string
		count int
	}
	bySession := map[string]*acc{}
	var order []string
	for _, s := range samples {
		if opts.WarmupMs > 0 && s.ScheduledMs < opts.WarmupMs {
			continue
		}
		if s.Session == "" {
			continue
		}
		a := bySession[s.Session]
		if a == nil {
			a = &acc{nodes: map[string]bool{}}
			bySession[s.Session] = a
			order = append(order, s.Session)
		}
		a.count++
		if s.Node == "" {
			continue
		}
		if !a.nodes[s.Node] {
			a.nodes[s.Node] = true
			a.order = append(a.order, s.Node)
		}
	}
	sort.Strings(order)
	for _, name := range order {
		a := bySession[name]
		row := AffinitySession{Session: name, Samples: a.count, Nodes: append([]string{}, a.order...)}
		if len(a.order) > 1 {
			row.Violations = len(a.order) - 1
		}
		res.PerSession = append(res.PerSession, row)
	}
	res.Sessions = len(order)
	for _, row := range res.PerSession {
		if row.Samples < opts.MinSamplesPerSession {
			continue
		}
		res.Analyzed++
		res.Violations += row.Violations
	}
	res.Pass = res.Violations <= opts.MaxViolations
	res.Detail = fmt.Sprintf("%d sessions analyzed, %d cross-node moves", res.Analyzed, res.Violations)
	return res
}

// Verdict is one machine-readable pass/fail row.
type Verdict struct {
	ID       string `json:"id"`
	Pass     bool   `json:"pass"`
	Expected string `json:"expected"`
	Observed string `json:"observed"`
}

// ReportSchema names the report document.
const ReportSchema = "opencode2api/native-free-bench-report/v1"

// ReportCommands are the commands that reproduce this artifact.
var ReportCommands = []string{
	"go test ./providers/opencode/native-free/bench/...",
	"go run ./providers/opencode/native-free/bench/cmd/benchlive --plan-only --scenario 500rpm10m",
	"go run ./providers/opencode/native-free/bench/cmd/benchlive --config providers/opencode/native-free/bench/live.example.json --out /tmp/bench-live-report.json",
}

// Resources is optional in-run host/process telemetry used by resource gates.
// CPUPercent is process CPU usage where 100 means one saturated core.
type Resources struct {
	CPUPercent  float64 `json:"cpu_percent,omitempty"`
	CPUSamples  int     `json:"cpu_samples,omitempty"`
	CPUMeasured bool    `json:"cpu_measured"`
}

// Report is the machine-readable evidence document.
type Report struct {
	Schema     string         `json:"$schema"`
	Plan       Plan           `json:"plan"`
	Summary    Summary        `json:"summary"`
	Dependency Dependency     `json:"dependency"`
	Affinity   AffinityResult `json:"affinity"`
	Verdicts   []Verdict      `json:"verdicts"`
	WindowMs   int64          `json:"window_ms"`
	Resources  *Resources     `json:"resources,omitempty"`
	Commands   []string       `json:"commands"`
}

// BuildReport folds a plan and its summary into a verdict report.
func BuildReport(plan Plan, sum Summary) Report {
	return BuildReportWithResources(plan, sum, Resources{})
}

// BuildReportWithResources folds a plan, summary and measured resources into a
// verdict report. Resource gates are only emitted when the scenario configures
// a threshold; a configured gate fails when its measurement is missing.
func BuildReportWithResources(plan Plan, sum Summary, resources Resources) Report {
	s := plan.Scenario.normalize()
	dep := AnalyzeDependency(sum, s)
	aff := affinityFromSummary(sum)
	var measured *Resources
	if resources.CPUMeasured || resources.CPUSamples != 0 || resources.CPUPercent != 0 {
		r := resources
		measured = &r
	}
	report := Report{
		Schema:     ReportSchema,
		Plan:       plan,
		Summary:    sum,
		Dependency: dep,
		Affinity:   aff,
		WindowMs:   sum.WindowMs,
		Resources:  measured,
		Commands:   append([]string{}, ReportCommands...),
		Verdicts:   []Verdict{},
	}

	// throughput
	rpm := float64(s.RPM) * 0.9
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "throughput",
		Pass:     sum.Count > 0 && sum.RatePerMinute >= rpm,
		Expected: fmt.Sprintf(">= %.0f of %d rpm over the load window", rpm, s.RPM),
		Observed: fmt.Sprintf("%.2f rpm (%d samples, %d ms window)", sum.RatePerMinute, sum.Count, sum.WindowMs),
	})

	// error_rate
	errors := 0
	for outcome, n := range sum.ByOutcome {
		if outcome.IsError() {
			errors += n
		}
	}
	rate := 0.0
	if sum.Count > 0 {
		rate = float64(errors) / float64(sum.Count)
	}
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "error_rate",
		Pass:     sum.Count > 0 && rate <= s.MaxErrorRate,
		Expected: fmt.Sprintf("error rate <= %.2f%%", s.MaxErrorRate*100),
		Observed: fmt.Sprintf("%.2f%% (%d of %d)", rate*100, errors, sum.Count),
	})

	// latency_p99
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "latency_p99",
		Pass:     sum.Latency.Count > 0 && sum.Latency.P99Ms <= float64(s.MaxLatencyMs),
		Expected: fmt.Sprintf("p99 latency <= %d ms", s.MaxLatencyMs),
		Observed: fmt.Sprintf("p99=%.0f ms (n=%d)", sum.Latency.P99Ms, sum.Latency.Count),
	})

	// ttft_p99
	if !s.Stream {
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "ttft_p99",
			Pass:     true,
			Expected: "non-streaming scenario",
			Observed: fmt.Sprintf("p99 ttft=%.0f ms (n=%d)", sum.TTFT.P99Ms, sum.TTFT.Count),
		})
	} else {
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "ttft_p99",
			Pass:     sum.TTFT.Count > 0 && sum.TTFT.P99Ms <= float64(s.TTFTTargetMs),
			Expected: fmt.Sprintf("p99 time to first token <= %d ms", s.TTFTTargetMs),
			Observed: fmt.Sprintf("p99=%.0f ms (n=%d)", sum.TTFT.P99Ms, sum.TTFT.Count),
		})
	}

	// no_single_proxy / no_single_node. Missing attribution is not a pass: the
	// verdict is unknown and therefore fails so a clean-path run cannot claim
	// multi-exit coverage without evidence.
	proxyObserved := fmt.Sprintf("%d proxies, max share %.4f", dep.DistinctProxies, dep.MaxProxyShare)
	if !dep.ProxyAttributed {
		proxyObserved = "unknown: no proxy attribution observed; " + proxyObserved
	}
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "no_single_proxy",
		Pass:     dep.ProxyAttributed && !dep.SingleProxy,
		Expected: fmt.Sprintf("at least %d distinct proxies observed", s.MinDistinctProxies),
		Observed: proxyObserved,
	})
	nodeObserved := fmt.Sprintf("%d nodes, max share %.4f", dep.DistinctNodes, dep.MaxNodeShare)
	if !dep.NodeAttributed {
		nodeObserved = "unknown: no node attribution observed; " + nodeObserved
	}
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "no_single_node",
		Pass:     dep.NodeAttributed && !dep.SingleNode,
		Expected: fmt.Sprintf("at least %d distinct nodes observed", s.MinDistinctNodes),
		Observed: nodeObserved,
	})

	// session_affinity
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "session_affinity",
		Pass:     aff.Pass,
		Expected: "no cross-node moves within an analyzed session",
		Observed: aff.Detail,
	})

	// quota_exhausted / rate_limited
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "quota_exhausted",
		Pass:     sum.ByOutcome[OutcomeQuotaExhausted] == 0,
		Expected: "no upstream quota-exhaustion responses",
		Observed: fmt.Sprintf("%d quota responses of %d samples", sum.ByOutcome[OutcomeQuotaExhausted], sum.Count),
	})
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "rate_limited",
		Pass:     sum.ByOutcome[OutcomeRateLimited] == 0,
		Expected: "no upstream rate-limit responses",
		Observed: fmt.Sprintf("%d rate-limited responses of %d samples", sum.ByOutcome[OutcomeRateLimited], sum.Count),
	})

	// Per-model verdicts and coverage guard. A configured model with fewer
	// than its planned sample count cannot pass any per-model verdict.
	plannedPerModel := map[string]int{}
	for _, req := range plan.Requests {
		model := req.Model
		if model == "" {
			model = s.Model
		}
		plannedPerModel[model]++
	}
	requiredSamples := func(model string) int {
		required := plannedPerModel[model]
		if required < 1 {
			required = 1
		}
		return required
	}
	coverageParts := make([]string, 0, len(s.Models))
	missingModels := make([]string, 0)
	coveragePass := len(s.Models) > 0
	for _, model := range s.Models {
		required := requiredSamples(model)
		count := sum.PerModel[model].Count
		if count < required {
			coveragePass = false
			missingModels = append(missingModels, model)
		}
		coverageParts = append(coverageParts, fmt.Sprintf("%s=%d/%d", model, count, required))
	}
	coverageObserved := strings.Join(coverageParts, ", ")
	if len(missingModels) > 0 {
		coverageObserved = fmt.Sprintf("insufficient samples for %s (%s)", strings.Join(missingModels, ", "), coverageObserved)
	}
	report.Verdicts = append(report.Verdicts, Verdict{
		ID:       "no_single_model",
		Pass:     coveragePass,
		Expected: fmt.Sprintf("all %d configured model(s) observed with at least their planned sample count", len(s.Models)),
		Observed: coverageObserved,
	})
	modelCount := len(s.Models)
	if modelCount < 1 {
		modelCount = 1
	}
	perModelRPM := float64(s.RPM) / float64(modelCount)
	perModelThreshold := perModelRPM * 0.9
	for _, model := range s.Models {
		required := requiredSamples(model)
		mb := sum.PerModel[model]
		covered := mb.Count >= required
		coverageNote := ""
		if !covered {
			coverageNote = fmt.Sprintf("; insufficient samples: %d < %d required", mb.Count, required)
		}
		rate := 0.0
		if sum.WindowMs > 0 {
			rate = float64(mb.Count) / (float64(sum.WindowMs) / 60000)
		}
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "model:" + model + ":throughput",
			Pass:     covered && mb.Count > 0 && rate >= perModelThreshold,
			Expected: fmt.Sprintf(">= %.0f of %.0f rpm for model %s over the load window", perModelThreshold, perModelRPM, model),
			Observed: fmt.Sprintf("%.2f rpm (%d samples)%s", rate, mb.Count, coverageNote),
		})
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "model:" + model + ":error_rate",
			Pass:     covered && mb.Count > 0 && mb.ErrorRate <= s.MaxErrorRate,
			Expected: fmt.Sprintf("error rate <= %.2f%% for model %s", s.MaxErrorRate*100, model),
			Observed: fmt.Sprintf("%.2f%% (%d of %d)%s", mb.ErrorRate*100, mb.Errors, mb.Count, coverageNote),
		})
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "model:" + model + ":quota_exhausted",
			Pass:     covered && mb.ByOutcome[OutcomeQuotaExhausted] == 0,
			Expected: fmt.Sprintf("no upstream quota-exhaustion responses for model %s", model),
			Observed: fmt.Sprintf("%d quota responses of %d samples%s", mb.ByOutcome[OutcomeQuotaExhausted], mb.Count, coverageNote),
		})
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "model:" + model + ":rate_limited",
			Pass:     covered && mb.ByOutcome[OutcomeRateLimited] == 0,
			Expected: fmt.Sprintf("no upstream rate-limit responses for model %s", model),
			Observed: fmt.Sprintf("%d rate-limited responses of %d samples%s", mb.ByOutcome[OutcomeRateLimited], mb.Count, coverageNote),
		})
	}
	if s.MinCacheHitRate > 0 {
		observed := "no usage reported"
		pass := false
		if sum.PromptTokens > 0 {
			pass = sum.CacheHitRate >= s.MinCacheHitRate
			observed = fmt.Sprintf("%.2f%% (%d/%d cached prompt tokens)", sum.CacheHitRate*100, sum.CachedTokens, sum.PromptTokens)
		}
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "cache_hit_rate",
			Pass:     pass,
			Expected: fmt.Sprintf("cached prompt-token share >= %.2f%%", s.MinCacheHitRate*100),
			Observed: observed,
		})
	}
	if s.MaxCPUPercent > 0 {
		pass := false
		observed := "not measured"
		if resources.CPUMeasured {
			pass = resources.CPUPercent <= s.MaxCPUPercent
			observed = fmt.Sprintf("%.1f%% CPU (%d samples)", resources.CPUPercent, resources.CPUSamples)
		}
		report.Verdicts = append(report.Verdicts, Verdict{
			ID:       "cpu_budget",
			Pass:     pass,
			Expected: fmt.Sprintf("process CPU <= %.1f%% (100%% = one saturated core)", s.MaxCPUPercent),
			Observed: observed,
		})
	}
	return report
}

func affinityFromSummary(sum Summary) AffinityResult {
	res := AffinityResult{PerSession: []AffinitySession{}}
	names := make([]string, 0, len(sum.PerSession))
	for name := range sum.PerSession {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		b := sum.PerSession[name]
		row := AffinitySession{Session: name, Samples: b.Requests, Nodes: append([]string{}, b.Nodes...)}
		if b.Requests > 1 && b.DistinctNodes > 1 {
			row.Violations = b.AffinityViolations
		}
		res.PerSession = append(res.PerSession, row)
	}
	res.Sessions = len(names)
	for _, row := range res.PerSession {
		if row.Samples < 2 {
			continue
		}
		res.Analyzed++
		res.Violations += row.Violations
	}
	res.Pass = res.Violations == 0
	res.Detail = fmt.Sprintf("%d sessions analyzed, %d cross-node moves", res.Analyzed, res.Violations)
	return res
}

// Verdict returns the verdict with id and whether it was present.
func (r Report) Verdict(id string) (Verdict, bool) {
	for _, v := range r.Verdicts {
		if v.ID == id {
			return v, true
		}
	}
	return Verdict{}, false
}

// WriteJSON emits the report as indented, machine-readable JSON.
func (r Report) WriteJSON(w io.Writer) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(r)
}

// Redact removes secrets from text and caps the result at 512 bytes so no
// credential, key or password can reach a report.
func Redact(text string, secrets ...string) string {
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		text = strings.ReplaceAll(text, secret, "[redacted]")
	}
	if len(text) > 512 {
		text = strings.ToValidUTF8(text[:512], "")
	}
	return text
}
