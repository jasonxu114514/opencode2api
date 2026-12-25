// Command benchlive runs the native-free bench against a live broker.
//
// It builds the deterministic plan from package bench, sends every planned
// request to a native-free /v1/chat/completions endpoint, and records what the
// wire actually did: status, outcome, latency, time to first body byte, and
// per-proxy/per-upstream accounting. The machine-readable report is the regular
// bench.Report plus the run configuration, proxy preflight results and broker
// health/metric deltas.
//
// The command never invents a result. A missing proxy, a broker that never
// answers, or a quota-exhausted upstream produces an explicit failure sample
// and a report whose verdicts fail; it does not fabricate a 500 RPM run.
package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"opencode2api/providers/opencode/native-free/bench"
)

const outputSchema = "opencode2api/native-free-bench-live/v1"

// proxyConfig is one egress path. URL contains a credential when the listener
// authenticates; URLEnv is the safer way to supply such a URL in a committed
// configuration. The report only ever carries the sanitized form.
type proxyConfig struct {
	Label  string `json:"label"`
	URL    string `json:"url,omitempty"`
	URLEnv string `json:"url_env,omitempty"`
}

// scheduleConfig mirrors bench.Scenario with human-readable durations. A
// config file is decoded over defaultConfig, so omitted fields keep their
// defaults.
type scheduleConfig struct {
	Name               string   `json:"name"`
	RPM                int      `json:"rpm"`
	Warmup             string   `json:"warmup"`
	Duration           string   `json:"duration"`
	Cooldown           string   `json:"cooldown"`
	Mode               string   `json:"mode"`
	Stream             bool     `json:"stream"`
	Sessions           int      `json:"sessions"`
	Concurrency        int      `json:"concurrency"`
	SessionRotation    string   `json:"session_rotation"`
	Prompts            []string `json:"prompts"`
	Model              string   `json:"model"`
	Models             []string `json:"models,omitempty"`
	Seed               uint64   `json:"seed"`
	MinDistinctProxies int      `json:"min_distinct_proxies"`
	MinDistinctNodes   int      `json:"min_distinct_nodes"`
	MaxProxyShare      float64  `json:"max_proxy_share"`
	MaxNodeShare       float64  `json:"max_node_share"`
	MaxLatencyMs       int64    `json:"max_latency_ms"`
	TTFTTargetMs       int64    `json:"ttft_target_ms"`
	MaxErrorRate       float64  `json:"max_error_rate"`
	MaxCPUPercent      float64  `json:"max_cpu_percent"`
	MinCacheHitRate    float64  `json:"min_cache_hit_rate"`
}

// fileConfig is the reproducible input document. No secret belongs here: use
// url_env for authenticated proxies and api_key_env for a broker bearer key.
type fileConfig struct {
	BaseURLs            []string       `json:"base_urls"`
	UpstreamLabel       string         `json:"upstream_label"`
	Proxies             []proxyConfig  `json:"proxies"`
	Scenario            scheduleConfig `json:"scenario"`
	IPProbe             bool           `json:"ip_probe"`
	RequestTimeout      string         `json:"request_timeout"`
	ProbeTimeout        string         `json:"probe_timeout"`
	AbortOnQuota        bool           `json:"abort_on_quota"`
	AllowFailedVerdicts bool           `json:"allow_failed_verdicts,omitempty"`
	CPUPID              int            `json:"cpu_pid,omitempty"`
	APIKeyEnv           string         `json:"api_key_env"`
}

// options is the fully resolved run input.
type options struct {
	configPath          string
	outPath             string
	rawPath             string
	planOnly            bool
	baseURLs            []string
	proxies             []proxyConfig
	scenario            bench.Scenario
	ipProbe             bool
	requestTimeout      time.Duration
	probeTimeout        time.Duration
	abortOnQuota        bool
	allowFailedVerdicts bool
	cpuPID              int
	apiKeyEnv           string
	apiKey              string
	upstreamLabel       string
	probes              []probeResult
}

func defaultConfig() fileConfig {
	return fileConfig{
		BaseURLs: []string{"http://127.0.0.1:8790"},
		Proxies:  nil,
		Scenario: scheduleConfig{
			Name:               "live-500rpm-60s",
			RPM:                500,
			Warmup:             "5s",
			Duration:           "60s",
			Cooldown:           "5s",
			Mode:               string(bench.RateSteady),
			Stream:             true,
			Sessions:           8,
			Concurrency:        64,
			SessionRotation:    "1h",
			Model:              bench.DefaultModel,
			Seed:               1,
			MinDistinctProxies: 2,
			MinDistinctNodes:   2,
			MaxLatencyMs:       60000,
			TTFTTargetMs:       8000,
			MaxErrorRate:       0.02,
		},
		IPProbe:        true,
		RequestTimeout: "90s",
		ProbeTimeout:   "15s",
		AbortOnQuota:   true,
		APIKeyEnv:      "NATIVE_FREE_API_KEY",
	}
}

func namedScenario(name string) (scheduleConfig, error) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "", "live500x60", "live-500rpm-60s", "500rpm60s":
		return defaultConfig().Scenario, nil
	case "smoke":
		s := defaultConfig().Scenario
		s.Name = "smoke"
		s.RPM = 120
		s.Warmup = "2s"
		s.Duration = "20s"
		s.Cooldown = "2s"
		s.Sessions = 8
		s.Concurrency = 8
		s.Mode = string(bench.RateSteady)
		return s, nil
	case "500rpm10m", "500rpm-10min", "sustained":
		s := defaultConfig().Scenario
		s.Name = "500rpm-10min"
		s.Warmup = "30s"
		s.Duration = "10m"
		s.Cooldown = "10s"
		s.Mode = string(bench.RatePoisson)
		s.Sessions = 8
		s.Concurrency = 64
		return s, nil
	default:
		return scheduleConfig{}, fmt.Errorf("benchlive: unknown scenario %q", name)
	}
}

// parseOptions decodes the config file (if any), applies explicit flags, and
// resolves env-backed proxy URLs. Flag values only override config fields that
// were actually passed.
func parseOptions(args []string) (options, error) {
	fs := flag.NewFlagSet("benchlive", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)

	var (
		configPath  = fs.String("config", "", "JSON run configuration (see live.example.json)")
		outPath     = fs.String("out", "bench-live-report.json", "machine-readable report output path (- for stdout)")
		rawPath     = fs.String("raw", "", "optional JSONL sample output path")
		planOnly    = fs.Bool("plan-only", false, "build and print the plan, no network")
		scenario    = fs.String("scenario", "", "scenario base: live500x60, smoke, 500rpm10m")
		modelFlag   = fs.String("model", "", "single model override (overrides config)")
		modelsFlag  = fs.String("models", "", "comma-separated models for deterministic per-request round-robin; empty uses the default single model")
		strictFlag  = fs.Bool("strict", true, "exit 2 when any verdict fails (default true)")
		allowFailed = fs.Bool("allow-failed-verdicts", false, "exit 0 even when verdicts fail")
		noIPProbe   = fs.Bool("no-ip-probe", false, "skip the preflight exit-IP probe")
		noAbort     = fs.Bool("no-abort-on-quota", false, "keep sending after an upstream quota response")
		cpuPID      = fs.Int("cpu-pid", 0, "optional broker PID to sample process CPU usage via /proc")
		requestTO   = fs.Duration("request-timeout", 0, "per-request timeout (overrides config)")
		probeTO     = fs.Duration("probe-timeout", 0, "per-proxy preflight timeout (overrides config)")
		baseURL     stringList
		proxyFlags  stringList
		rpm         int
		duration    string
		concurrency int
		sessions    int
	)
	fs.Var(&baseURL, "base-url", "broker base URL, repeatable (overrides config)")
	fs.Var(&proxyFlags, "proxy", "proxy label=url, repeatable (overrides config)")
	fs.IntVar(&rpm, "rpm", 0, "planning RPM (overrides config)")
	fs.StringVar(&duration, "duration", "", "load duration (overrides config)")
	fs.IntVar(&concurrency, "concurrency", 0, "in-flight request limit (overrides config)")
	fs.IntVar(&sessions, "sessions", 0, "distinct client sessions (overrides config)")
	if err := fs.Parse(args); err != nil {
		return options{}, err
	}
	visited := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { visited[f.Name] = true })

	cfg := defaultConfig()
	if *configPath != "" {
		raw, err := os.ReadFile(*configPath)
		if err != nil {
			return options{}, fmt.Errorf("read config: %w", err)
		}
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return options{}, fmt.Errorf("decode config: %w", err)
		}
	}
	if visited["scenario"] {
		s, err := namedScenario(*scenario)
		if err != nil {
			return options{}, err
		}
		cfg.Scenario = s
	}
	if visited["rpm"] {
		cfg.Scenario.RPM = rpm
	}
	if visited["duration"] {
		cfg.Scenario.Duration = duration
	}
	if visited["concurrency"] {
		cfg.Scenario.Concurrency = concurrency
	}
	if visited["sessions"] {
		cfg.Scenario.Sessions = sessions
	}
	if visited["model"] {
		m := strings.TrimSpace(*modelFlag)
		if m == "" {
			m = bench.DefaultModel
		}
		cfg.Scenario.Model = m
		cfg.Scenario.Models = nil
	}
	if visited["models"] {
		models := parseModelList(*modelsFlag)
		if len(models) == 0 {
			cfg.Scenario.Model = bench.DefaultModel
			cfg.Scenario.Models = nil
		} else {
			cfg.Scenario.Models = models
			cfg.Scenario.Model = models[0]
		}
	}
	allowFailedVerdicts := cfg.AllowFailedVerdicts
	if visited["strict"] {
		allowFailedVerdicts = !*strictFlag
	}
	if visited["allow-failed-verdicts"] {
		allowFailedVerdicts = *allowFailed
	}
	if visited["base-url"] {
		cfg.BaseURLs = baseURL
	}
	if visited["proxy"] {
		parsed, err := parseProxyFlags(proxyFlags)
		if err != nil {
			return options{}, err
		}
		cfg.Proxies = parsed
	}
	if visited["cpu-pid"] {
		cfg.CPUPID = *cpuPID
	}
	if *noIPProbe {
		cfg.IPProbe = false
	}
	if *noAbort {
		cfg.AbortOnQuota = false
	}
	if *requestTO > 0 {
		cfg.RequestTimeout = requestTO.String()
	}
	if *probeTO > 0 {
		cfg.ProbeTimeout = probeTO.String()
	}

	sc, err := buildScenario(cfg.Scenario)
	if err != nil {
		return options{}, err
	}
	if len(cfg.BaseURLs) == 0 {
		cfg.BaseURLs = []string{"http://127.0.0.1:8790"}
	}
	upstream := strings.TrimSpace(cfg.UpstreamLabel)
	if upstream == "" {
		upstream = sanitizeBaseURL(cfg.BaseURLs[0])
	}
	reqTO, err := parseDuration(cfg.RequestTimeout, 90*time.Second)
	if err != nil {
		return options{}, fmt.Errorf("request_timeout: %w", err)
	}
	probeTimeout, err := parseDuration(cfg.ProbeTimeout, 15*time.Second)
	if err != nil {
		return options{}, fmt.Errorf("probe_timeout: %w", err)
	}
	apiKey := ""
	if cfg.APIKeyEnv != "" {
		apiKey = strings.TrimSpace(os.Getenv(cfg.APIKeyEnv))
	}
	return options{
		configPath:          *configPath,
		outPath:             *outPath,
		rawPath:             *rawPath,
		planOnly:            *planOnly,
		baseURLs:            cfg.BaseURLs,
		proxies:             cfg.Proxies,
		scenario:            sc,
		ipProbe:             cfg.IPProbe,
		requestTimeout:      reqTO,
		probeTimeout:        probeTimeout,
		abortOnQuota:        cfg.AbortOnQuota,
		allowFailedVerdicts: allowFailedVerdicts,
		cpuPID:              cfg.CPUPID,
		apiKeyEnv:           cfg.APIKeyEnv,
		apiKey:              apiKey,
		upstreamLabel:       upstream,
	}, nil
}

// stringList is a repeatable flag value.
type stringList []string

func (s *stringList) String() string { return strings.Join(*s, ",") }
func (s *stringList) Set(v string) error {
	*s = append(*s, v)
	return nil
}

// parseModelList splits a comma-separated model list, trimming blanks and
// removing duplicates while preserving order.
func parseModelList(raw string) []string {
	parts := strings.Split(raw, ",")
	models := make([]string, 0, len(parts))
	seen := map[string]bool{}
	for _, part := range parts {
		name := strings.TrimSpace(part)
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		models = append(models, name)
	}
	return models
}

// normalizeScenarioModels mirrors bench.Scenario model normalization so
// callers see the same deterministic list before BuildPlan runs.
func normalizeScenarioModels(model string, models []string) (string, []string) {
	primary := strings.TrimSpace(model)
	seen := map[string]bool{}
	out := make([]string, 0, len(models)+1)
	add := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seen[name] {
			return
		}
		seen[name] = true
		out = append(out, name)
	}
	for _, name := range models {
		add(name)
	}
	if len(out) == 0 {
		if primary == "" {
			primary = bench.DefaultModel
		}
		out = append(out, primary)
	} else if primary != "" && !seen[primary] {
		out = append([]string{primary}, out...)
	}
	return out[0], out
}

// parseProxyFlags accepts either label=url or a bare URL. A bare URL gets a
// label from its sanitized host:port form so the report never carries a
// password.
func parseProxyFlags(values []string) ([]proxyConfig, error) {
	out := make([]proxyConfig, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		label, raw := "", value
		if idx := strings.Index(value, "="); idx > 0 && !strings.Contains(value[:idx], "://") {
			label, raw = value[:idx], value[idx+1:]
		}
		if label == "" {
			label = sanitizeProxyURL(raw)
		}
		out = append(out, proxyConfig{Label: label, URL: raw})
	}
	return out, nil
}

// resolveProxies fills env-backed URLs, validates schemes and labels, and
// returns the sanitized report rows plus the secrets that must be redacted.
func resolveProxies(configs []proxyConfig) ([]proxySpec, []string, error) {
	specs := make([]proxySpec, 0, len(configs))
	secrets := make([]string, 0, len(configs)*2+1)
	seen := map[string]bool{}
	for i, cfg := range configs {
		raw := strings.TrimSpace(cfg.URL)
		if raw == "" && cfg.URLEnv != "" {
			raw = strings.TrimSpace(os.Getenv(cfg.URLEnv))
			if raw == "" {
				return nil, nil, fmt.Errorf("benchlive: proxy %d: %s is empty", i, cfg.URLEnv)
			}
		}
		if raw == "" {
			return nil, nil, fmt.Errorf("benchlive: proxy %d has no url or url_env", i)
		}
		u, err := url.Parse(raw)
		if err != nil || u.Host == "" {
			return nil, nil, fmt.Errorf("benchlive: proxy %d is not a valid URL", i)
		}
		switch strings.ToLower(u.Scheme) {
		case "http", "https", "socks5", "socks5h":
		default:
			return nil, nil, fmt.Errorf("benchlive: proxy %d has unsupported scheme %q", i, u.Scheme)
		}
		label := strings.TrimSpace(cfg.Label)
		if label == "" {
			label = sanitizeProxyURL(raw)
		}
		if seen[label] {
			return nil, nil, fmt.Errorf("benchlive: duplicate proxy label %q", label)
		}
		seen[label] = true
		if u.User != nil {
			secrets = append(secrets, u.User.String())
			if password, ok := u.User.Password(); ok {
				secrets = append(secrets, password)
			}
		}
		specs = append(specs, proxySpec{Label: label, RawURL: raw, Sanitized: sanitizeProxyURL(raw)})
	}
	return specs, secrets, nil
}

func buildScenario(sc scheduleConfig) (bench.Scenario, error) {
	warmup, err := parseDuration(sc.Warmup, 5*time.Second)
	if err != nil {
		return bench.Scenario{}, fmt.Errorf("scenario warmup: %w", err)
	}
	duration, err := parseDuration(sc.Duration, 60*time.Second)
	if err != nil {
		return bench.Scenario{}, fmt.Errorf("scenario duration: %w", err)
	}
	cooldown, err := parseDuration(sc.Cooldown, 5*time.Second)
	if err != nil {
		return bench.Scenario{}, fmt.Errorf("scenario cooldown: %w", err)
	}
	rotation, err := parseDuration(sc.SessionRotation, time.Hour)
	if err != nil {
		return bench.Scenario{}, fmt.Errorf("scenario session_rotation: %w", err)
	}
	mode := bench.RateMode(strings.ToLower(strings.TrimSpace(sc.Mode)))
	if mode == "" {
		mode = bench.RateSteady
	}
	model, models := normalizeScenarioModels(sc.Model, sc.Models)
	scenario := bench.Scenario{
		Name:               sc.Name,
		RPM:                sc.RPM,
		Warmup:             warmup,
		Duration:           duration,
		Cooldown:           cooldown,
		Mode:               mode,
		Stream:             sc.Stream,
		Sessions:           sc.Sessions,
		Concurrency:        sc.Concurrency,
		SessionRotation:    rotation,
		Prompts:            sc.Prompts,
		Model:              model,
		Models:             models,
		Seed:               sc.Seed,
		MinDistinctProxies: sc.MinDistinctProxies,
		MinDistinctNodes:   sc.MinDistinctNodes,
		MaxProxyShare:      sc.MaxProxyShare,
		MaxNodeShare:       sc.MaxNodeShare,
		MaxLatencyMs:       sc.MaxLatencyMs,
		TTFTTargetMs:       sc.TTFTTargetMs,
		MaxErrorRate:       sc.MaxErrorRate,
		MaxCPUPercent:      sc.MaxCPUPercent,
		MinCacheHitRate:    sc.MinCacheHitRate,
	}
	if err := scenario.Validate(); err != nil {
		return bench.Scenario{}, err
	}
	return scenario, nil
}

// parseDuration accepts Go duration syntax or a bare number of seconds.
func parseDuration(value string, fallback time.Duration) (time.Duration, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return fallback, nil
	}
	if d, err := time.ParseDuration(value); err == nil {
		return d, nil
	}
	seconds, err := strconv.ParseFloat(value, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid duration %q", value)
	}
	return time.Duration(seconds * float64(time.Second)), nil
}

func main() {
	opts, err := parseOptions(os.Args[1:])
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, "benchlive:", err)
		os.Exit(2)
	}
	if opts.planOnly {
		scenario := opts.scenario
		scenario.Proxies = planLabels(opts.proxies)
		plan, err := bench.BuildPlan(scenario)
		if err != nil {
			fmt.Fprintln(os.Stderr, "benchlive:", err)
			os.Exit(2)
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(plan); err != nil {
			fmt.Fprintln(os.Stderr, "benchlive:", err)
			os.Exit(1)
		}
		return
	}
	specs, secrets, err := resolveProxies(opts.proxies)
	if err != nil {
		fmt.Fprintln(os.Stderr, "benchlive:", err)
		os.Exit(2)
	}
	for i := range opts.baseURLs {
		opts.baseURLs[i] = strings.TrimRight(strings.TrimSpace(opts.baseURLs[i]), "/")
		if opts.baseURLs[i] == "" {
			fmt.Fprintln(os.Stderr, "benchlive: empty base URL")
			os.Exit(2)
		}
	}
	if opts.apiKey != "" {
		secrets = append(secrets, opts.apiKey)
	}

	labels := make([]string, len(specs))
	for i, spec := range specs {
		labels[i] = spec.Label
	}
	scenario := opts.scenario
	scenario.Proxies = labels
	plan, err := bench.BuildPlan(scenario)
	if err != nil {
		fmt.Fprintln(os.Stderr, "benchlive:", err)
		os.Exit(2)
	}
	if len(opts.baseURLs) == 0 {
		fmt.Fprintln(os.Stderr, "benchlive: at least one base URL is required")
		os.Exit(2)
	}
	code := run(opts, plan, specs, secrets)
	os.Exit(code)
}

// planLabels derives the labels a plan-only invocation can use without
// resolving credentials. A URL-backed label is sanitized; an env-backed label
// that is not set keeps its configured name.
func planLabels(configs []proxyConfig) []string {
	labels := make([]string, 0, len(configs))
	for i, cfg := range configs {
		label := strings.TrimSpace(cfg.Label)
		if label == "" && strings.TrimSpace(cfg.URL) != "" {
			label = sanitizeProxyURL(cfg.URL)
		}
		if label == "" {
			label = fmt.Sprintf("proxy-%d", i)
		}
		labels = append(labels, label)
	}
	return labels
}
