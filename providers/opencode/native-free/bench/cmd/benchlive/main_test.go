package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"opencode2api/providers/opencode/native-free/bench"
)

func TestSanitizeProxyURLStripsCredentials(t *testing.T) {
	raw := "http://ofm:sekret@127.0.0.1:17892"
	got := sanitizeProxyURL(raw)
	if got != "http://127.0.0.1:17892" {
		t.Fatalf("sanitize = %q", got)
	}
	if strings.Contains(got, "sekret") || strings.Contains(got, "ofm") {
		t.Fatal("sanitized URL retained userinfo")
	}
}

func TestOutputConfigNeverCarriesProxyPassword(t *testing.T) {
	opts := options{
		baseURLs:      []string{"http://127.0.0.1:18790"},
		upstreamLabel: "native-free",
		proxies: []proxyConfig{
			{Label: "auth-exit", URL: "http://user:sekret@127.0.0.1:17892"},
			{Label: "socks-exit", URL: "socks5h://127.0.0.1:52002"},
		},
	}
	specs := []proxySpec{
		{Label: "auth-exit", RawURL: "http://user:sekret@127.0.0.1:17892", Sanitized: sanitizeProxyURL("http://user:sekret@127.0.0.1:17892"), Node: "1.2.3.4"},
		{Label: "socks-exit", RawURL: "socks5h://127.0.0.1:52002", Sanitized: sanitizeProxyURL("socks5h://127.0.0.1:52002"), Node: "5.6.7.8"},
	}
	cfg := outputConfigFrom(opts, specs, bench.SmokeScenario())
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if strings.Contains(string(raw), "sekret") || strings.Contains(string(raw), "user:") {
		t.Fatalf("config leaked credentials: %s", raw)
	}
	if !cfg.Proxies[0].CredentialsRedacted {
		t.Fatal("authenticated proxy must be marked credentials_redacted")
	}
	if cfg.Proxies[1].CredentialsRedacted {
		t.Fatal("credential-free socks proxy must not be marked redacted")
	}
}

func TestParseProxyFlagsLabelsBareURL(t *testing.T) {
	specs, err := parseProxyFlags([]string{
		"named=http://user:pass@127.0.0.1:1",
		"socks5h://127.0.0.1:2",
	})
	if err != nil {
		t.Fatalf("parseProxyFlags: %v", err)
	}
	if len(specs) != 2 {
		t.Fatalf("spec count = %d", len(specs))
	}
	if specs[0].Label != "named" || specs[0].URL != "http://user:pass@127.0.0.1:1" {
		t.Fatalf("named spec = %+v", specs[0])
	}
	if specs[1].Label == "" || strings.Contains(specs[1].Label, "pass") {
		t.Fatalf("bare URL label leaked or empty: %+v", specs[1])
	}
	if specs[1].URL != "socks5h://127.0.0.1:2" {
		t.Fatalf("bare URL body = %+v", specs[1])
	}
}

func TestBuildScenarioDurationsAndMode(t *testing.T) {
	s, err := buildScenario(scheduleConfig{
		RPM:                500,
		Warmup:             "2s",
		Duration:           "90s",
		Cooldown:           "0",
		Mode:               "poisson",
		Seed:               7,
		Sessions:           8,
		Concurrency:        32,
		SessionRotation:    "1h",
		Model:              bench.DefaultModel,
		MinDistinctProxies: 2,
		MinDistinctNodes:   2,
		MaxLatencyMs:       60000,
		TTFTTargetMs:       8000,
		MaxErrorRate:       0.02,
	})
	if err != nil {
		t.Fatalf("buildScenario: %v", err)
	}
	if s.Duration.String() != "1m30s" || s.Warmup.String() != "2s" || s.Cooldown != 0 {
		t.Fatalf("durations = warmup %v duration %v cooldown %v", s.Warmup, s.Duration, s.Cooldown)
	}
	if s.Mode != bench.RatePoisson {
		t.Fatalf("mode = %q", s.Mode)
	}
	if _, err := buildScenario(scheduleConfig{RPM: 0, Duration: "1m"}); err == nil {
		t.Fatal("zero RPM must be rejected")
	}
}

func TestMetricDeltaSubtractsCounters(t *testing.T) {
	before := json.RawMessage(`{"requests_total":10,"successes_total":8,"active_leases":2}`)
	after := json.RawMessage(`{"requests_total":15,"successes_total":11,"active_leases":0}`)
	delta := metricDelta(before, after)
	if delta["requests_total"] != 5 || delta["successes_total"] != 3 || delta["active_leases"] != -2 {
		t.Fatalf("delta = %+v", delta)
	}
}

func TestPlanLabelsDoNotRequireEnv(t *testing.T) {
	labels := planLabels([]proxyConfig{
		{Label: "free-lane", URLEnv: "BENCH_PROXY_NOT_SET"},
		{URL: "socks5h://127.0.0.1:52002"},
		{URLEnv: "ALSO_NOT_SET"},
	})
	if len(labels) != 3 {
		t.Fatalf("labels = %v", labels)
	}
	if labels[0] != "free-lane" || labels[1] != "socks5h://127.0.0.1:52002" || labels[2] != "proxy-2" {
		t.Fatalf("labels = %v", labels)
	}
}

func TestExtractUsageFromJSONAndSSE(t *testing.T) {
	jsonBody := `{"id":"x","usage":{"prompt_tokens":123,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":100}}}`
	if prompt, cached := extractUsage(jsonBody); prompt != 123 || cached != 100 {
		t.Fatalf("json usage = %d/%d", prompt, cached)
	}
	sse := `data: {"choices":[{"delta":{"content":"hi"}}]}` + "\n\n" +
		`data: {"usage":{"prompt_tokens":50,"prompt_tokens_details":{"cached_tokens":10}}}` + "\n\n" +
		`data: {"usage":{"prompt_tokens":200,"prompt_tokens_details":{"cached_tokens":150}}}` + "\n\n"
	if prompt, cached := extractUsage(sse); prompt != 200 || cached != 150 {
		t.Fatalf("sse usage = %d/%d, want last usage event", prompt, cached)
	}
	if prompt, cached := extractUsage(`{"id":"no-usage"}`); prompt != 0 || cached != 0 {
		t.Fatalf("missing usage = %d/%d", prompt, cached)
	}
}

func TestCPUPercentFromTicks(t *testing.T) {
	if got := cpuPercentFromTicks(100, time.Second); got < 99.9 || got > 100.1 {
		t.Fatalf("100 ticks/sec = %v%%, want 100%%", got)
	}
	if got := cpuPercentFromTicks(300, 2*time.Second); got < 149.9 || got > 150.1 {
		t.Fatalf("300 ticks/2s = %v%%, want 150%%", got)
	}
	if got := cpuPercentFromTicks(100, 0); got != 0 {
		t.Fatalf("zero elapsed = %v, want 0", got)
	}
}

func TestDoRequestCapturesStreamingUsage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"pong"}}]}`+"\n\n")
		fmt.Fprint(w, `data: {"usage":{"prompt_tokens":200,"prompt_tokens_details":{"cached_tokens":150}}}`+"\n\n")
	}))
	defer server.Close()
	start := time.Now()
	sample := doRequest(context.Background(), start, server.Client(), options{requestTimeout: 2 * time.Second},
		bench.Request{Index: 1, Session: "s1", Stream: true}, proxySpec{Label: "p"}, server.URL, "up",
		[]byte(`{"model":"m","messages":[],"stream":true}`), nil)
	if sample.Status != http.StatusOK || sample.Outcome != bench.OutcomeOK {
		t.Fatalf("sample = %+v", sample)
	}
	if sample.PromptTokens != 200 || sample.CachedTokens != 150 {
		t.Fatalf("usage = prompt %d cached %d, want 200/150", sample.PromptTokens, sample.CachedTokens)
	}
}
