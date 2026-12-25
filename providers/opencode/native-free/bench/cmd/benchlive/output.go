package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"opencode2api/providers/opencode/native-free/bench"
)

// directHTTPClient never follows HTTP_PROXY: the broker is local.
var directHTTPClient = &http.Client{
	Transport: &http.Transport{Proxy: nil, DisableCompression: true},
}

// outputConfig is the sanitized run input recorded in the report. It carries
// no proxy password and no broker key.
type outputConfig struct {
	BaseURLs       []string       `json:"base_urls"`
	UpstreamLabel  string         `json:"upstream_label"`
	Proxies        []outputProxy  `json:"proxies"`
	Scenario       outputScenario `json:"scenario"`
	IPProbe        bool           `json:"ip_probe"`
	RequestTimeout string         `json:"request_timeout"`
	ProbeTimeout   string         `json:"probe_timeout"`
	AbortOnQuota   bool           `json:"abort_on_quota"`
	CPUPID         int            `json:"cpu_pid,omitempty"`
	APIKeyEnv      string         `json:"api_key_env,omitempty"`
	APIKeySet      bool           `json:"api_key_set"`
}

type outputProxy struct {
	Label               string `json:"label"`
	Proxy               string `json:"proxy"`
	URLEnv              string `json:"url_env,omitempty"`
	CredentialsRedacted bool   `json:"credentials_redacted,omitempty"`
	Node                string `json:"node,omitempty"`
}

type outputScenario struct {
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
	Seed               uint64   `json:"seed"`
	MinDistinctProxies int      `json:"min_distinct_proxies"`
	MinDistinctNodes   int      `json:"min_distinct_nodes"`
	MaxProxyShare      float64  `json:"max_proxy_share"`
	MaxNodeShare       float64  `json:"max_node_share"`
	MaxLatencyMs       int64    `json:"max_latency_ms"`
	TTFTTargetMs       int64    `json:"ttft_target_ms"`
	MaxErrorRate       float64  `json:"max_error_rate"`
	MaxCPUPercent      float64  `json:"max_cpu_percent,omitempty"`
	MinCacheHitRate    float64  `json:"min_cache_hit_rate,omitempty"`
}

// brokerSnapshot is the best-effort /healthz and /metrics state around a run.
type brokerSnapshot struct {
	Health       json.RawMessage    `json:"health,omitempty"`
	HealthError  string             `json:"health_error,omitempty"`
	Metrics      json.RawMessage    `json:"metrics,omitempty"`
	MetricsError string             `json:"metrics_error,omitempty"`
	MetricsDelta map[string]float64 `json:"metrics_delta,omitempty"`
}

// liveReport is the machine-readable artifact this command writes. The nested
// report is the deterministic bench report; the rest makes the live run
// reproducible and honest about its evidence.
type liveReport struct {
	Schema             string             `json:"$schema"`
	Config             outputConfig       `json:"config"`
	Probes             []probeResult      `json:"probes,omitempty"`
	Run                runState           `json:"run"`
	ObservedRPM        float64            `json:"observed_rpm"`
	ObservedWindowMs   int64              `json:"observed_window_ms"`
	HealthBefore       brokerSnapshot     `json:"health_before"`
	HealthAfter        brokerSnapshot     `json:"health_after"`
	BrokerMetricsDelta map[string]float64 `json:"broker_metrics_delta,omitempty"`
	Report             bench.Report       `json:"report"`
	RawSamples         string             `json:"raw_samples,omitempty"`
	Commands           []string           `json:"commands"`
	Notes              []string           `json:"notes,omitempty"`
}

func run(opts options, plan bench.Plan, specs []proxySpec, secrets []string) int {
	fmt.Fprintf(os.Stderr, "benchlive: scenario=%s rpm=%d duration=%s sessions=%d concurrency=%d proxies=%d bases=%d\n",
		plan.Scenario.Name, plan.Scenario.RPM, plan.Scenario.Duration,
		plan.Scenario.Sessions, plan.Scenario.Concurrency, len(specs), len(opts.baseURLs))

	ctx := context.Background()
	before := snapshot(ctx, opts.baseURLs[0], secrets)

	if opts.ipProbe {
		fmt.Fprintln(os.Stderr, "benchlive: probing exit IPs (preflight, not acceptance)")
		results := probeProxies(ctx, specs, opts.probeTimeout, secrets)
		for i := range specs {
			ip := results[i].IP
			if ip != "" {
				specs[i].Node = ip
				specs[i].ProbeIP = ip
			} else {
				specs[i].Node = specs[i].Label
				specs[i].ProbeErr = results[i].Error
			}
		}
		opts.probes = results
	} else {
		for i := range specs {
			specs[i].Node = specs[i].Label
		}
	}

	var resources bench.Resources
	var cpuBefore uint64
	var cpuStarted time.Time
	cpuErr := error(nil)
	if opts.cpuPID > 0 {
		cpuBefore, cpuErr = readProcCPUTicks(opts.cpuPID)
		cpuStarted = time.Now()
		if cpuErr != nil {
			fmt.Fprintf(os.Stderr, "benchlive: cpu sample unavailable for pid %d: %v\n", opts.cpuPID, cpuErr)
		}
	}
	samples, state := execute(ctx, opts, plan, specs, secrets)
	if opts.cpuPID > 0 && cpuErr == nil {
		afterTicks, err := readProcCPUTicks(opts.cpuPID)
		elapsed := time.Since(cpuStarted)
		if err != nil {
			fmt.Fprintf(os.Stderr, "benchlive: cpu sample after run unavailable for pid %d: %v\n", opts.cpuPID, err)
		} else if afterTicks >= cpuBefore {
			resources = bench.Resources{
				CPUMeasured: true,
				CPUPercent:  cpuPercentFromTicks(afterTicks-cpuBefore, elapsed),
				CPUSamples:  1,
			}
		}
	}
	after := snapshot(ctx, opts.baseURLs[0], secrets)
	if before.Metrics != nil && after.Metrics != nil {
		after.MetricsDelta = metricDelta(before.Metrics, after.Metrics)
	}

	summary := bench.Summarize(samples, plan.Stats.WindowMs)
	report := bench.BuildReportWithResources(plan, summary, resources)
	runPass := !state.Aborted && summary.Count == len(plan.Requests)
	runObserved := fmt.Sprintf("%d of %d planned requests dispatched", summary.Count, len(plan.Requests))
	if state.Aborted {
		runObserved += "; aborted: " + state.Reason
	}
	report.Verdicts = append(report.Verdicts, bench.Verdict{
		ID:       "run_completed",
		Pass:     runPass,
		Expected: fmt.Sprintf("all %d planned requests dispatched without abort", len(plan.Requests)),
		Observed: runObserved,
	})
	observedRPM, observedWindow := observedRate(samples)

	out := liveReport{
		Schema:             outputSchema,
		Config:             outputConfigFrom(opts, specs, plan.Scenario),
		Probes:             opts.probes,
		Run:                state,
		ObservedRPM:        observedRPM,
		ObservedWindowMs:   observedWindow,
		HealthBefore:       before,
		HealthAfter:        after,
		BrokerMetricsDelta: after.MetricsDelta,
		Report:             report,
		RawSamples:         opts.rawPath,
		Commands:           reproduceCommands(opts),
		Notes:              reportNotes(specs, before),
	}
	if err := writeReport(opts.outPath, out); err != nil {
		fmt.Fprintln(os.Stderr, "benchlive: write report:", err)
		return 3
	}
	if opts.rawPath != "" {
		if err := writeSamples(opts.rawPath, samples); err != nil {
			fmt.Fprintln(os.Stderr, "benchlive: write raw samples:", err)
			return 3
		}
	}
	printVerdicts(report, state, observedRPM)
	if len(samples) == 0 {
		return 1
	}
	return 0
}

func outputConfigFrom(opts options, specs []proxySpec, s bench.Scenario) outputConfig {
	userEnv := make(map[string]string, len(opts.proxies))
	cred := make(map[string]bool, len(opts.proxies))
	for _, cfg := range opts.proxies {
		userEnv[cfg.Label] = cfg.URLEnv
		if u, err := url.Parse(cfg.URL); err == nil && u.User != nil {
			cred[cfg.Label] = true
		}
	}
	proxies := make([]outputProxy, 0, len(specs))
	for _, spec := range specs {
		if u, err := url.Parse(spec.RawURL); err == nil && u.User != nil {
			cred[spec.Label] = true
		}
		proxies = append(proxies, outputProxy{
			Label:               spec.Label,
			Proxy:               spec.Sanitized,
			URLEnv:              userEnv[spec.Label],
			CredentialsRedacted: cred[spec.Label],
			Node:                spec.Node,
		})
	}
	return outputConfig{
		BaseURLs:      append([]string{}, opts.baseURLs...),
		UpstreamLabel: opts.upstreamLabel,
		Proxies:       proxies,
		Scenario: outputScenario{
			Name:               s.Name,
			RPM:                s.RPM,
			Warmup:             s.Warmup.String(),
			Duration:           s.Duration.String(),
			Cooldown:           s.Cooldown.String(),
			Mode:               string(s.Mode),
			Stream:             s.Stream,
			Sessions:           s.Sessions,
			Concurrency:        s.Concurrency,
			SessionRotation:    s.SessionRotation.String(),
			Prompts:            s.Prompts,
			Model:              s.Model,
			Seed:               s.Seed,
			MinDistinctProxies: s.MinDistinctProxies,
			MinDistinctNodes:   s.MinDistinctNodes,
			MaxProxyShare:      s.MaxProxyShare,
			MaxNodeShare:       s.MaxNodeShare,
			MaxLatencyMs:       s.MaxLatencyMs,
			TTFTTargetMs:       s.TTFTTargetMs,
			MaxErrorRate:       s.MaxErrorRate,
			MaxCPUPercent:      s.MaxCPUPercent,
			MinCacheHitRate:    s.MinCacheHitRate,
		},
		IPProbe:        opts.ipProbe,
		RequestTimeout: opts.requestTimeout.String(),
		ProbeTimeout:   opts.probeTimeout.String(),
		AbortOnQuota:   opts.abortOnQuota,
		CPUPID:         opts.cpuPID,
		APIKeyEnv:      opts.apiKeyEnv,
		APIKeySet:      opts.apiKey != "",
	}
}

// observedRate is the request rate over the actual interval between the first
// dispatched request and the last completed one. It deliberately differs from
// the plan rate when the run is aborted or dispatch is delayed.
func observedRate(samples []bench.Sample) (float64, int64) {
	if len(samples) == 0 {
		return 0, 0
	}
	first := int64(1 << 62)
	last := int64(0)
	for _, sample := range samples {
		start := sample.StartMs
		if start < first {
			first = start
		}
		end := sample.EndMs
		if end > last {
			last = end
		}
	}
	window := last - first
	if window <= 0 {
		window = 1
	}
	return float64(len(samples)) / (float64(window) / 60000), window
}

func snapshot(ctx context.Context, baseURL string, secrets []string) brokerSnapshot {
	snap := brokerSnapshot{}
	health, err := fetchJSON(ctx, baseURL+"/healthz", secrets)
	if err != nil {
		snap.HealthError = err.Error()
	} else {
		snap.Health = health
	}
	metrics, err := fetchJSON(ctx, baseURL+"/metrics", secrets)
	if err != nil {
		snap.MetricsError = err.Error()
	} else {
		snap.Metrics = metrics
	}
	return snap
}

func fetchJSON(ctx context.Context, endpoint string, secrets []string) (json.RawMessage, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New(bench.Redact(err.Error(), secrets...))
	}
	resp, err := directHTTPClient.Do(req)
	if err != nil {
		return nil, errors.New(bench.Redact(err.Error(), secrets...))
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, errors.New(bench.Redact(err.Error(), secrets...))
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s returned HTTP %d", sanitizeBaseURL(endpoint), resp.StatusCode)
	}
	if !json.Valid(raw) {
		return nil, fmt.Errorf("%s returned invalid JSON", sanitizeBaseURL(endpoint))
	}
	return raw, nil
}

func metricDelta(before, after json.RawMessage) map[string]float64 {
	var b, a map[string]float64
	if json.Unmarshal(before, &b) != nil || json.Unmarshal(after, &a) != nil {
		return nil
	}
	delta := make(map[string]float64, len(a))
	for key, value := range a {
		if prev, ok := b[key]; ok {
			delta[key] = value - prev
		}
	}
	return delta
}

func reportNotes(specs []proxySpec, before brokerSnapshot) []string {
	notes := []string{
		"Live run against a real native-free broker; upstream is the keyless OpenCode free tier.",
		"Node labels are exit IPs observed by the preflight probe unless the probe failed, in which case the proxy label is used.",
		"The session_affinity verdict reflects client-side proxy stickiness; the X-Native-Proxy path does not create broker-side pins.",
	}
	if len(specs) == 0 {
		notes = append(notes, "No X-Native-Proxy was configured: requests used the broker's clean-exit selector path.")
	}
	if before.Health == nil {
		notes = append(notes, "The broker /healthz was unavailable before the run; a degraded pool is expected when using X-Native-Proxy without a clean pool.")
	}
	return notes
}

func reproduceCommands(opts options) []string {
	commands := []string{
		"go build -o /tmp/native-free-live ./providers/opencode/native-free",
		"go run ./providers/opencode/native-free/bench/cmd/benchlive --help",
	}
	if opts.configPath != "" {
		commands = append(commands, fmt.Sprintf("go run ./providers/opencode/native-free/bench/cmd/benchlive --config %s --out %s", shellQuote(opts.configPath), shellQuote(opts.outPath)))
	} else {
		commands = append(commands, "go run ./providers/opencode/native-free/bench/cmd/benchlive --base-url http://127.0.0.1:18790 --out bench-live-report.json")
	}
	return append(commands, bench.ReportCommands...)
}

func shellQuote(value string) string {
	if value == "" {
		return "''"
	}
	if !strings.ContainsAny(value, " \t\n'\"") {
		return value
	}
	return "'" + strings.ReplaceAll(value, "'", "'\\''") + "'"
}

func sanitizeProxyURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return "[invalid-url]"
	}
	u.User = nil
	return u.String()
}

func sanitizeBaseURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" {
		return strings.TrimSpace(raw)
	}
	u.User = nil
	return u.String()
}

func writeReport(path string, out liveReport) error {
	if path == "-" {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(out)
	}
	raw, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	return writeAtomic(path, raw)
}

func writeSamples(path string, samples []bench.Sample) error {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	writer := bufio.NewWriter(file)
	for _, sample := range samples {
		raw, err := json.Marshal(sample)
		if err != nil {
			file.Close()
			return err
		}
		if _, err := writer.Write(append(raw, '\n')); err != nil {
			file.Close()
			return err
		}
	}
	if err := writer.Flush(); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".benchlive-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func printVerdicts(report bench.Report, state runState, observedRPM float64) {
	fmt.Fprintf(os.Stderr, "benchlive: samples=%d observed_rpm=%.1f aborted=%v", report.Summary.Count, observedRPM, state.Aborted)
	if state.Reason != "" {
		fmt.Fprintf(os.Stderr, " reason=%q", state.Reason)
	}
	fmt.Fprintln(os.Stderr)
	verdicts := append([]bench.Verdict(nil), report.Verdicts...)
	sort.Slice(verdicts, func(i, j int) bool { return verdicts[i].ID < verdicts[j].ID })
	for _, verdict := range verdicts {
		status := "PASS"
		if !verdict.Pass {
			status = "FAIL"
		}
		fmt.Fprintf(os.Stderr, "benchlive: %-18s %s  expected=%s observed=%s\n", verdict.ID, status, verdict.Expected, verdict.Observed)
	}
}
