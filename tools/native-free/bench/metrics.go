package bench

import (
	"math"
	"sort"
)

// Sample is one observed request. All times are offsets in milliseconds from
// the start of the run; no wall-clock values leak into reports.
type Sample struct {
	Index       int     `json:"index"`
	Model       string  `json:"model,omitempty"`
	Session     string  `json:"session"`
	Proxy       string  `json:"proxy"`
	Node        string  `json:"node"`
	Upstream    string  `json:"upstream"`
	Status      int     `json:"status"`
	Outcome     Outcome `json:"outcome"`
	ScheduledMs int64   `json:"scheduled_ms"`
	StartMs     int64   `json:"start_ms"`
	FirstByteMs int64   `json:"first_byte_ms"`
	EndMs       int64   `json:"end_ms"`
	Err         string  `json:"err,omitempty"`
	Body        string  `json:"body,omitempty"`
	// PromptTokens and CachedTokens are parsed from the successful response
	// usage block (JSON or the trailing SSE usage event).
	PromptTokens int `json:"prompt_tokens,omitempty"`
	CachedTokens int `json:"cached_tokens,omitempty"`
}

// Stats is a stable percentile summary of one metric.
type Stats struct {
	Count  int     `json:"count"`
	MinMs  float64 `json:"min_ms"`
	MaxMs  float64 `json:"max_ms"`
	MeanMs float64 `json:"mean_ms"`
	P50Ms  float64 `json:"p50_ms"`
	P90Ms  float64 `json:"p90_ms"`
	P95Ms  float64 `json:"p95_ms"`
	P99Ms  float64 `json:"p99_ms"`
}

// Bucket is the per-dimension accounting row (one proxy, node or upstream).
type Bucket struct {
	Count         int      `json:"count"`
	Errors        int      `json:"errors"`
	Share         float64  `json:"share"`
	Latency       Stats    `json:"latency"`
	Nodes         []string `json:"nodes,omitempty"`
	DistinctNodes int      `json:"distinct_nodes,omitempty"`
}

// ModelBucket is the per-model accounting row for configured model coverage.
type ModelBucket struct {
	Count        int             `json:"count"`
	Errors       int             `json:"errors"`
	ErrorRate    float64         `json:"error_rate"`
	Share        float64         `json:"share"`
	ByOutcome    map[Outcome]int `json:"by_outcome"`
	Latency      Stats           `json:"latency"`
	TTFT         Stats           `json:"ttft"`
	PromptTokens int             `json:"prompt_tokens,omitempty"`
	CachedTokens int             `json:"cached_tokens,omitempty"`
}

// SessionBucket tracks one client session across the run.
type SessionBucket struct {
	Requests           int      `json:"requests"`
	DistinctNodes      int      `json:"distinct_nodes"`
	Nodes              []string `json:"nodes"`
	AffinityViolations int      `json:"affinity_violations"`
	Latency            Stats    `json:"latency"`
}

// Summary is the pure aggregation of samples, with no wall-clock values.
type Summary struct {
	Count         int                      `json:"count"`
	ByOutcome     map[Outcome]int          `json:"by_outcome"`
	ByStatus      map[int]int              `json:"by_status"`
	Latency       Stats                    `json:"latency"`
	TTFT          Stats                    `json:"ttft"`
	PerProxy      map[string]Bucket        `json:"per_proxy"`
	PerNode       map[string]Bucket        `json:"per_node"`
	PerUpstream   map[string]Bucket        `json:"per_upstream"`
	PerModel      map[string]ModelBucket   `json:"per_model"`
	PerSession    map[string]SessionBucket `json:"per_session"`
	RatePerMinute float64                  `json:"rate_per_minute"`
	WindowMs      int64                    `json:"window_ms"`
	PromptTokens  int                      `json:"prompt_tokens"`
	CachedTokens  int                      `json:"cached_tokens"`
	CacheHitRate  float64                  `json:"cache_hit_rate"`
}

// latencyStats summarizes a slice without mutating it.
func latencyStats(values []float64) Stats {
	if len(values) == 0 {
		return Stats{}
	}
	sorted := append([]float64(nil), values...)
	sort.Float64s(sorted)
	var sum float64
	for _, v := range sorted {
		sum += v
	}
	return Stats{
		Count:  len(sorted),
		MinMs:  sorted[0],
		MaxMs:  sorted[len(sorted)-1],
		MeanMs: sum / float64(len(sorted)),
		P50Ms:  percentile(sorted, 0.50),
		P90Ms:  percentile(sorted, 0.90),
		P95Ms:  percentile(sorted, 0.95),
		P99Ms:  percentile(sorted, 0.99),
	}
}

func percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return sorted[idx]
}

// Summarize aggregates samples into a deterministic Summary. windowMs is the
// measured load window used to compute the observed request rate. Samples with
// an empty outcome are classified from their status and body.
func Summarize(samples []Sample, windowMs int64) Summary {
	sum := Summary{
		ByOutcome:   map[Outcome]int{},
		ByStatus:    map[int]int{},
		PerProxy:    map[string]Bucket{},
		PerNode:     map[string]Bucket{},
		PerUpstream: map[string]Bucket{},
		PerModel:    map[string]ModelBucket{},
		PerSession:  map[string]SessionBucket{},
		WindowMs:    windowMs,
	}
	var latencies, ttfts []float64

	type modelAcc struct {
		count    int
		errors   int
		outcomes map[Outcome]int
		lat      []float64
		ttft     []float64
		prompt   int
		cached   int
	}
	modelAccs := map[string]*modelAcc{}
	proxyNodes := map[string]map[string]bool{}

	type dim struct {
		count  int
		errors int
		lat    []float64
	}
	dims := map[string]map[string]*dim{
		"proxy":    {},
		"node":     {},
		"upstream": {},
	}
	note := func(kind, key string, s Sample, latency float64) {
		if key == "" {
			return
		}
		if dims[kind][key] == nil {
			dims[kind][key] = &dim{}
		}
		d := dims[kind][key]
		d.count++
		if s.Outcome.IsError() {
			d.errors++
		}
		if latency >= 0 {
			d.lat = append(d.lat, latency)
		}
	}

	for _, s := range samples {
		if s.Outcome == "" {
			s.Outcome = Classify(s.Status, s.Body)
		}
		sum.Count++
		sum.ByOutcome[s.Outcome]++
		sum.ByStatus[s.Status]++
		if s.PromptTokens > 0 {
			sum.PromptTokens += s.PromptTokens
			sum.CachedTokens += s.CachedTokens
		}

		var latency float64 = -1
		if s.EndMs >= s.StartMs && s.EndMs > 0 {
			latency = float64(s.EndMs - s.StartMs)
			latencies = append(latencies, latency)
		}
		if s.Outcome == OutcomeOK && s.FirstByteMs > 0 && s.FirstByteMs >= s.StartMs {
			ttfts = append(ttfts, float64(s.FirstByteMs-s.StartMs))
		}
		if s.Model != "" {
			acc := modelAccs[s.Model]
			if acc == nil {
				acc = &modelAcc{outcomes: map[Outcome]int{}}
				modelAccs[s.Model] = acc
			}
			acc.count++
			acc.outcomes[s.Outcome]++
			if s.Outcome.IsError() {
				acc.errors++
			}
			if latency >= 0 {
				acc.lat = append(acc.lat, latency)
			}
			if s.Outcome == OutcomeOK && s.FirstByteMs > 0 && s.FirstByteMs >= s.StartMs {
				acc.ttft = append(acc.ttft, float64(s.FirstByteMs-s.StartMs))
			}
			if s.PromptTokens > 0 {
				acc.prompt += s.PromptTokens
				acc.cached += s.CachedTokens
			}
		}
		if s.Proxy != "" && s.Node != "" {
			if proxyNodes[s.Proxy] == nil {
				proxyNodes[s.Proxy] = map[string]bool{}
			}
			proxyNodes[s.Proxy][s.Node] = true
		}

		note("proxy", s.Proxy, s, latency)
		note("node", s.Node, s, latency)
		note("upstream", s.Upstream, s, latency)

		bucket := sum.PerSession[s.Session]
		bucket.Requests++
		if s.Node != "" {
			found := false
			for _, n := range bucket.Nodes {
				if n == s.Node {
					found = true
					break
				}
			}
			if !found {
				bucket.Nodes = append(bucket.Nodes, s.Node)
			}
		}
		if latency >= 0 {
			bucket.Latency = addLatency(bucket.Latency, latency)
		}
		sum.PerSession[s.Session] = bucket
	}

	sum.Latency = latencyStats(latencies)
	sum.TTFT = latencyStats(ttfts)
	for model, acc := range modelAccs {
		mb := ModelBucket{
			Count:        acc.count,
			Errors:       acc.errors,
			ByOutcome:    acc.outcomes,
			Latency:      latencyStats(acc.lat),
			TTFT:         latencyStats(acc.ttft),
			PromptTokens: acc.prompt,
			CachedTokens: acc.cached,
		}
		if acc.count > 0 {
			mb.ErrorRate = float64(acc.errors) / float64(acc.count)
		}
		if sum.Count > 0 {
			mb.Share = float64(acc.count) / float64(sum.Count)
		}
		sum.PerModel[model] = mb
	}
	for key, bucket := range sum.PerProxy {
		nodes := make([]string, 0, len(proxyNodes[key]))
		for node := range proxyNodes[key] {
			nodes = append(nodes, node)
		}
		sort.Strings(nodes)
		bucket.Nodes = nodes
		bucket.DistinctNodes = len(nodes)
		sum.PerProxy[key] = bucket
	}

	for kind, keyed := range dims {
		total := 0
		for _, d := range keyed {
			total += d.count
		}
		target := map[string]Bucket{}
		switch kind {
		case "proxy":
			target = sum.PerProxy
		case "node":
			target = sum.PerNode
		case "upstream":
			target = sum.PerUpstream
		}
		for key, d := range keyed {
			b := Bucket{Count: d.count, Errors: d.errors, Latency: latencyStats(d.lat)}
			if total > 0 {
				b.Share = float64(d.count) / float64(total)
			}
			target[key] = b
		}
	}

	for name, bucket := range sum.PerSession {
		sort.Strings(bucket.Nodes)
		bucket.DistinctNodes = len(bucket.Nodes)
		if bucket.Requests > 1 && bucket.DistinctNodes > 1 {
			bucket.AffinityViolations = bucket.DistinctNodes - 1
		}
		sum.PerSession[name] = bucket
	}

	if windowMs > 0 {
		sum.RatePerMinute = float64(sum.Count) / (float64(windowMs) / 60000)
	}
	if sum.PromptTokens > 0 {
		sum.CacheHitRate = float64(sum.CachedTokens) / float64(sum.PromptTokens)
	}
	return sum
}

// addLatency folds one latency value into a running Stats without keeping the
// whole slice: percentiles are only produced by latencyStats, so this stores
// the values in a compact count-like way. Callers that need true percentiles
// pass the samples to latencyStats instead; this helper exists only to keep
// per-session rows cheap.
func addLatency(stats Stats, value float64) Stats {
	// Per-session rows are rebuilt from a single pass; we keep the running
	// sums and defer percentile precision to the global summary.
	if stats.Count == 0 {
		stats.MinMs = value
		stats.MaxMs = value
	}
	if value < stats.MinMs {
		stats.MinMs = value
	}
	if value > stats.MaxMs {
		stats.MaxMs = value
	}
	stats.Count++
	stats.MeanMs += (value - stats.MeanMs) / float64(stats.Count)
	stats.P50Ms = stats.MeanMs
	stats.P90Ms = stats.MaxMs
	stats.P95Ms = stats.MaxMs
	stats.P99Ms = stats.MaxMs
	return stats
}
