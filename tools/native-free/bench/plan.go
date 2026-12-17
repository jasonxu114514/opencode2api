package bench

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// RateMode selects how send offsets are generated.
type RateMode string

const (
	// RateSteady spaces requests at exactly 60s/RPM.
	RateSteady RateMode = "steady"
	// RatePoisson spaces requests with seeded exponential gaps scaled so the
	// window still carries exactly the planned request count.
	RatePoisson RateMode = "poisson"
)

// Scenario is the complete, serializable description of a load run. All
// thresholds have defaults applied by normalize so a report can be built from
// a sparse scenario in tests.
type Scenario struct {
	Name               string        `json:"name"`
	RPM                int           `json:"rpm"`
	Warmup             time.Duration `json:"warmup"`
	Duration           time.Duration `json:"duration"`
	Cooldown           time.Duration `json:"cooldown"`
	Mode               RateMode      `json:"mode"`
	Stream             bool          `json:"stream"`
	Sessions           int           `json:"sessions"`
	Concurrency        int           `json:"concurrency"`
	SessionRotation    time.Duration `json:"session_rotation"`
	Proxies            []string      `json:"proxies"`
	Nodes              []string      `json:"nodes"`
	Prompts            []string      `json:"prompts"`
	Model              string        `json:"model"`
	Models             []string      `json:"models,omitempty"`
	Seed               uint64        `json:"seed"`
	MinDistinctProxies int           `json:"min_distinct_proxies"`
	MinDistinctNodes   int           `json:"min_distinct_nodes"`
	MaxProxyShare      float64       `json:"max_proxy_share"`
	MaxNodeShare       float64       `json:"max_node_share"`
	MaxLatencyMs       int64         `json:"max_latency_ms"`
	TTFTTargetMs       int64         `json:"ttft_target_ms"`
	MaxErrorRate       float64       `json:"max_error_rate"`
	// MaxCPUPercent bounds measured process CPU usage (100 = one saturated
	// core). Zero disables the gate. MinCacheHitRate bounds cached prompt
	// tokens over reported prompt tokens; zero disables the gate.
	MaxCPUPercent   float64 `json:"max_cpu_percent,omitempty"`
	MinCacheHitRate float64 `json:"min_cache_hit_rate,omitempty"`
}

const (
	// DefaultModel is the keyless free-tier model this harness measures.
	DefaultModel = "deepseek-v4.1-flash-free"
	// DefaultPrompt is the single secret-free prompt used when a scenario
	// supplies no prompt pool.
	DefaultPrompt = "bench ping: reply with the single word pong"
)

// Default500RPM10Min returns the sustained acceptance scenario: 500 requests
// per minute for ten minutes (5000 requests), streaming, 250 client sessions
// pinned for one hour, four concurrently usable exits expected to be observed
// over the window. It plans no proxy pinning: the broker owns exit rotation,
// and per-exit accounting comes from the observed node labels.
func Default500RPM10Min() Scenario {
	return Scenario{
		Name:               "500rpm-10min",
		RPM:                500,
		Warmup:             30 * time.Second,
		Duration:           10 * time.Minute,
		Cooldown:           10 * time.Second,
		Mode:               RatePoisson,
		Stream:             true,
		Sessions:           250,
		Concurrency:        8,
		SessionRotation:    time.Hour,
		Model:              DefaultModel,
		Seed:               1,
		MinDistinctProxies: 2,
		MinDistinctNodes:   2,
		MaxLatencyMs:       60000,
		TTFTTargetMs:       8000,
		MaxErrorRate:       0.02,
	}
}

// SmokeScenario is the short, safe profile used by smoke mode: two minutes of
// traffic cannot exhaust an account and fits comfortably in CI.
func SmokeScenario() Scenario {
	s := Default500RPM10Min()
	s.Name = "smoke"
	s.RPM = 120
	s.Warmup = 2 * time.Second
	s.Duration = 20 * time.Second
	s.Cooldown = 2 * time.Second
	s.Sessions = 8
	s.Concurrency = 4
	s.Mode = RateSteady
	s.MinDistinctProxies = 2
	s.MinDistinctNodes = 2
	return s
}

// normalize fills every threshold default and defensive minimum without
// touching the caller's value.
func (s Scenario) normalize() Scenario {
	if s.Mode != RatePoisson && s.Mode != RateSteady {
		s.Mode = RateSteady
	}
	if s.Sessions < 1 {
		s.Sessions = 1
	}
	if s.Concurrency < 1 {
		s.Concurrency = 1
	}
	if len(s.Models) > 0 || strings.TrimSpace(s.Model) != "" {
		primary := strings.TrimSpace(s.Model)
		seenModels := map[string]bool{}
		models := make([]string, 0, len(s.Models)+1)
		addModel := func(name string) {
			name = strings.TrimSpace(name)
			if name == "" || seenModels[name] {
				return
			}
			seenModels[name] = true
			models = append(models, name)
		}
		for _, name := range s.Models {
			addModel(name)
		}
		if len(models) == 0 {
			models = append(models, primary)
		} else if primary != "" && !seenModels[primary] {
			models = append([]string{primary}, models...)
		}
		s.Model = models[0]
		s.Models = models
	} else {
		s.Model = DefaultModel
		s.Models = []string{DefaultModel}
	}
	if len(s.Prompts) == 0 {
		s.Prompts = []string{DefaultPrompt}
	}
	if s.MinDistinctProxies < 1 {
		s.MinDistinctProxies = 2
	}
	if s.MinDistinctNodes < 1 {
		s.MinDistinctNodes = 2
	}
	if s.MaxProxyShare <= 0 || s.MaxProxyShare > 1 {
		s.MaxProxyShare = 1
	}
	if s.MaxNodeShare <= 0 || s.MaxNodeShare > 1 {
		s.MaxNodeShare = 1
	}
	if s.MaxLatencyMs <= 0 {
		s.MaxLatencyMs = 60000
	}
	if s.TTFTTargetMs <= 0 {
		s.TTFTTargetMs = 8000
	}
	if s.MaxErrorRate < 0 || s.MaxErrorRate > 1 {
		s.MaxErrorRate = 0.02
	}
	return s
}

// Validate rejects scenarios that cannot produce a plan. It does not apply
// defaults; Plan does that first.
func (s Scenario) Validate() error {
	if s.RPM <= 0 {
		return errors.New("bench: scenario rpm must be > 0")
	}
	if s.Duration <= 0 {
		return errors.New("bench: scenario duration must be > 0")
	}
	if s.Warmup < 0 {
		return errors.New("bench: scenario warmup must be >= 0")
	}
	if s.Cooldown < 0 {
		return errors.New("bench: scenario cooldown must be >= 0")
	}
	if s.RPM > 60000 {
		return errors.New("bench: scenario rpm exceeds 60000 (sub-millisecond spacing)")
	}
	if s.Sessions < 0 {
		return errors.New("bench: scenario sessions must be >= 0")
	}
	if s.Concurrency < 0 {
		return errors.New("bench: scenario concurrency must be >= 0")
	}
	if s.Mode != "" && s.Mode != RateSteady && s.Mode != RatePoisson {
		return fmt.Errorf("bench: unknown rate mode %q", s.Mode)
	}
	if s.MaxCPUPercent < 0 {
		return errors.New("bench: scenario max_cpu_percent must be >= 0")
	}
	if s.MinCacheHitRate < 0 || s.MinCacheHitRate > 1 {
		return errors.New("bench: scenario min_cache_hit_rate must be in [0, 1]")
	}
	return nil
}

// TotalDuration is warmup + load window + cooldown.
func (s Scenario) TotalDuration() time.Duration {
	return s.Warmup + s.Duration + s.Cooldown
}

// Plan is the deterministic schedule plus its summary.
type Plan struct {
	Scenario Scenario  `json:"scenario"`
	Requests []Request `json:"requests"`
	Stats    PlanStats `json:"stats"`
}

// PlanStats describes the generated schedule without wall-clock values.
type PlanStats struct {
	RequestCount     int            `json:"request_count"`
	IntervalMs       float64        `json:"interval_ms"`
	WindowMs         int64          `json:"window_ms"`
	DistinctSessions int            `json:"distinct_sessions"`
	ProxiesPlanned   int            `json:"proxies_planned"`
	RequestsPerModel map[string]int `json:"requests_per_model,omitempty"`
}

// Request is one scheduled client call.
type Request struct {
	Index        int    `json:"index"`
	SendAtMs     int64  `json:"send_at_ms"`
	Session      string `json:"session"`
	Conversation string `json:"conversation"`
	Proxy        string `json:"proxy"`
	Prompt       string `json:"prompt"`
	Model        string `json:"model"`
	Stream       bool   `json:"stream"`
	Affinity     bool   `json:"affinity"`
}

// BuildPlan builds the schedule. Identical scenarios produce identical plans.
func BuildPlan(s Scenario) (Plan, error) {
	if err := s.Validate(); err != nil {
		return Plan{}, err
	}
	s = s.normalize()

	count := int(s.Duration * time.Duration(s.RPM) / time.Minute)
	if count < 1 {
		count = 1
	}
	intervalMs := 60000.0 / float64(s.RPM)

	offsets := make([]int64, count)
	offsetFloats := make([]float64, count)
	switch s.Mode {
	case RatePoisson:
		// Seeded exponential gaps, rescaled so the last request lands at the
		// end of the load window. This preserves the mean rate exactly and
		// keeps the schedule reproducible.
		rng := NewDeterministic(s.Seed)
		var total float64
		for i := 0; i < count; i++ {
			u := rng.Float64()
			gap := -math.Log(1-u) * intervalMs
			if gap > 20*intervalMs {
				gap = 20 * intervalMs
			}
			if gap < 1 {
				gap = 1
			}
			total += gap
			offsetFloats[i] = total
		}
		scale := float64(s.Duration.Milliseconds()) / total
		for i := range offsetFloats {
			offsetFloats[i] *= scale
		}
	default:
		for i := 0; i < count; i++ {
			offsetFloats[i] = float64(i) * intervalMs
		}
	}

	warmupMs := s.Warmup.Milliseconds()
	var prev int64 = -1
	for i, v := range offsetFloats {
		ms := warmupMs + int64(math.Round(v))
		if ms <= prev {
			ms = prev + 1
		}
		prev = ms
		offsets[i] = ms
	}

	sessions := make([]string, s.Sessions)
	for i := range sessions {
		sessions[i] = SessionName(i)
	}
	seen := make(map[string]bool, s.Sessions)
	deck := make([]string, 0, len(s.Proxies))
	deck = append(deck, s.Proxies...)
	rng := NewDeterministic(s.Seed ^ 0x5deece66d)
	rng.Shuffle(len(deck), func(i, j int) { deck[i], deck[j] = deck[j], deck[i] })
	prompts := s.Prompts
	models := s.Models
	if len(models) == 0 {
		models = []string{s.Model}
	}

	requests := make([]Request, 0, count)
	proxySeen := make(map[string]bool, len(deck))
	perModel := make(map[string]int, len(models))
	for i := 0; i < count; i++ {
		slot := i % len(sessions)
		session := sessions[slot]
		model := models[i%len(models)]
		req := Request{
			Index:        i,
			SendAtMs:     offsets[i],
			Session:      session,
			Conversation: "conv-" + session,
			Prompt:       prompts[i%len(prompts)],
			Model:        model,
			Stream:       s.Stream,
			Affinity:     seen[session],
		}
		if len(deck) > 0 {
			// A session slot stays on one proxy for its whole lifetime while
			// consecutive session slots rotate across the deck.
			req.Proxy = deck[slot%len(deck)]
			proxySeen[req.Proxy] = true
		}
		seen[session] = true
		perModel[model]++
		requests = append(requests, req)
	}

	windowMs := s.Duration.Milliseconds()
	if n := len(requests); n > 0 {
		windowMs = requests[n-1].SendAtMs - warmupMs
		if windowMs <= 0 {
			windowMs = s.Duration.Milliseconds()
		}
	}
	plan := Plan{
		Scenario: s,
		Requests: requests,
		Stats: PlanStats{
			RequestCount:     len(requests),
			IntervalMs:       intervalMs,
			WindowMs:         s.Duration.Milliseconds(),
			DistinctSessions: len(seen),
			ProxiesPlanned:   len(proxySeen),
			RequestsPerModel: perModel,
		},
	}
	return plan, nil
}

// SessionName is the stable client-session identifier for index i.
func SessionName(i int) string {
	return fmt.Sprintf("bench-sess-%06d", i)
}

// Deterministic is a splitmix64 stream: stable across Go releases, unlike
// math/rand's generators.
type Deterministic struct {
	state uint64
}

// NewDeterministic seeds a deterministic stream. Zero is a valid seed.
func NewDeterministic(seed uint64) *Deterministic {
	return &Deterministic{state: seed}
}

func (d *Deterministic) next() uint64 {
	d.state += 0x9e3779b97f4a7c15
	z := d.state
	z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9
	z = (z ^ (z >> 27)) * 0x94d049bb133111eb
	return z ^ (z >> 31)
}

// Float64 returns a value in [0, 1).
func (d *Deterministic) Float64() float64 {
	return float64(d.next()>>11) / float64(uint64(1)<<53)
}

// Intn returns a value in [0, n). n <= 1 returns 0.
func (d *Deterministic) Intn(n int) int {
	if n <= 1 {
		return 0
	}
	return int(d.next() % uint64(n))
}

// Shuffle permutes n elements using swap, Fisher-Yates.
func (d *Deterministic) Shuffle(n int, swap func(i, j int)) {
	for i := n - 1; i > 0; i-- {
		j := d.Intn(i + 1)
		if i != j {
			swap(i, j)
		}
	}
}

// SortRequests is a convenience for callers that build requests out of order.
func SortRequests(requests []Request) {
	sort.SliceStable(requests, func(i, j int) bool {
		if requests[i].SendAtMs != requests[j].SendAtMs {
			return requests[i].SendAtMs < requests[j].SendAtMs
		}
		return requests[i].Index < requests[j].Index
	})
}
