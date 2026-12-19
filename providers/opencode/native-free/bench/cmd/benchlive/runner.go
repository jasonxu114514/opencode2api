package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"opencode2api/providers/opencode/native-free/bench"
)

// proxySpec is one resolved egress path. RawURL may carry a password and never
// reaches the report; Sanitized is what every artifact uses.
type proxySpec struct {
	Label         string
	RawURL        string
	Sanitized     string
	Node          string
	ObservedNodes []string
	ProbeIP       string
	ProbeErr      string
}

// probeResult is one exit-IP observation used both for validation and for the
// node label written into every sample.
type probeResult struct {
	Label     string `json:"label"`
	Proxy     string `json:"proxy"`
	IP        string `json:"ip,omitempty"`
	Status    int    `json:"status"`
	LatencyMs int64  `json:"latency_ms"`
	Error     string `json:"error,omitempty"`
}

// runState is the wall-clock and abort record of one live run.
type runState struct {
	StartedAt  string `json:"started_at"`
	FinishedAt string `json:"finished_at"`
	ElapsedMs  int64  `json:"elapsed_ms"`
	Aborted    bool   `json:"aborted"`
	Reason     string `json:"abort_reason,omitempty"`
}

// execute sends the plan to the broker. It is open-loop with a bounded number
// of in-flight requests: a dispatched request never waits for an earlier one
// before its scheduled time, but a saturated worker pool delays dispatch and
// the delay is visible in StartMs-ScheduledMs.
func execute(ctx context.Context, opts options, plan bench.Plan, specs []proxySpec, secrets []string) ([]bench.Sample, runState) {
	state := runState{}
	started := time.Now()
	state.StartedAt = started.UTC().Format(time.RFC3339Nano)

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	sigCtx, stopSignals := signal.NotifyContext(runCtx, os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	proxyByLabel := make(map[string]proxySpec, len(specs))
	for _, spec := range specs {
		proxyByLabel[spec.Label] = spec
	}
	type bodyKey struct {
		model  string
		prompt string
	}
	prompts := plan.Scenario.Prompts
	if len(prompts) == 0 {
		prompts = []string{bench.DefaultPrompt}
	}
	models := make([]string, 0, len(plan.Scenario.Models)+1)
	seenModel := map[string]bool{}
	addModel := func(name string) {
		name = strings.TrimSpace(name)
		if name == "" || seenModel[name] {
			return
		}
		seenModel[name] = true
		models = append(models, name)
	}
	for _, name := range plan.Scenario.Models {
		addModel(name)
	}
	if plan.Scenario.Model != "" {
		addModel(plan.Scenario.Model)
	}
	for _, req := range plan.Requests {
		addModel(req.Model)
	}
	if len(models) == 0 {
		addModel(bench.DefaultModel)
	}
	bodies := make(map[bodyKey][]byte, len(models)*len(prompts))
	for _, model := range models {
		for _, prompt := range prompts {
			body, err := json.Marshal(chatRequest{
				Model:    model,
				Messages: []chatMessage{{Role: "user", Content: prompt}},
				Stream:   plan.Scenario.Stream,
			})
			if err != nil {
				state.Aborted = true
				state.Reason = "encode request body: " + err.Error()
				return nil, state
			}
			bodies[bodyKey{model: model, prompt: prompt}] = body
		}
	}

	samples := make([]bench.Sample, 0, len(plan.Requests))
	var mu sync.Mutex
	sem := make(chan struct{}, plan.Scenario.Concurrency)
	var wg sync.WaitGroup
	var quotaSeen atomic.Bool
	var count, errors atomic.Int64

	client := newBrokerClient()
	defer client.CloseIdleConnections()

	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-sigCtx.Done():
				return
			case <-ticker.C:
				fmt.Fprintf(os.Stderr, "benchlive: elapsed=%s samples=%d errors=%d\n",
					time.Since(started).Round(time.Second), count.Load(), errors.Load())
			}
		}
	}()

dispatch:
	for _, req := range plan.Requests {
		if !waitUntil(sigCtx, started.Add(time.Duration(req.SendAtMs)*time.Millisecond)) {
			break
		}
		if sigCtx.Err() != nil || quotaSeen.Load() {
			break
		}
		select {
		case sem <- struct{}{}:
		case <-sigCtx.Done():
			break dispatch
		}
		if sigCtx.Err() != nil {
			<-sem
			break
		}
		spec := proxyByLabel[req.Proxy]
		upstream := opts.upstreamLabel
		baseURL := opts.baseURLs[req.Index%len(opts.baseURLs)]
		model := req.Model
		if model == "" {
			model = models[req.Index%len(models)]
			req.Model = model
		}
		body := bodies[bodyKey{model: model, prompt: req.Prompt}]
		if len(body) == 0 {
			body = bodies[bodyKey{model: model, prompt: prompts[0]}]
		}
		wg.Add(1)
		go func(req bench.Request, spec proxySpec, baseURL string, body []byte) {
			defer wg.Done()
			defer func() { <-sem }()
			sample := doRequest(sigCtx, started, client, opts, req, spec, baseURL, upstream, body, secrets)
			count.Add(1)
			if sample.Outcome.IsError() {
				errors.Add(1)
			}
			mu.Lock()
			samples = append(samples, sample)
			mu.Unlock()
			if sample.Outcome == bench.OutcomeQuotaExhausted && opts.abortOnQuota {
				if quotaSeen.CompareAndSwap(false, true) {
					cancel()
				}
			}
		}(req, spec, baseURL, body)
	}
	wg.Wait()
	samples = append([]bench.Sample(nil), samples...)
	finished := time.Now()
	state.FinishedAt = finished.UTC().Format(time.RFC3339Nano)
	state.ElapsedMs = finished.Sub(started).Milliseconds()
	if quotaSeen.Load() {
		state.Aborted = true
		state.Reason = "upstream quota exhausted; stopped to avoid further burn"
	} else if sigCtx.Err() != nil {
		state.Aborted = true
		state.Reason = "canceled by signal"
	}
	return samples, state
}

type chatRequest struct {
	Model    string        `json:"model"`
	Messages []chatMessage `json:"messages"`
	Stream   bool          `json:"stream"`
}

type chatMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

func waitUntil(ctx context.Context, when time.Time) bool {
	delay := time.Until(when)
	if delay <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func newBrokerClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			MaxIdleConns:        1024,
			MaxIdleConnsPerHost: 1024,
			IdleConnTimeout:     90 * time.Second,
			DisableCompression:  true,
			ForceAttemptHTTP2:   false,
		},
	}
}

// responseAttribution extracts broker-reported node/exit attribution from a
// response. Proxy URLs are sanitized so credentials never reach a sample.
func responseAttribution(h http.Header) (node, proxy string) {
	first := func(names ...string) string {
		for _, name := range names {
			value := strings.TrimSpace(h.Get(name))
			if value == "" {
				continue
			}
			if strings.Contains(value, "://") {
				value = sanitizeProxyURL(value)
			}
			return value
		}
		return ""
	}
	node = first(
		"X-Native-Node",
		"X-Native-Exit-Node",
		"X-Native-Exit-IP",
		"X-Native-Node-IP",
		"X-Native-Exit",
		"X-Exit-IP",
		"X-Upstream-Node",
		"X-Node",
	)
	proxy = first("X-Native-Proxy", "X-Exit-Proxy", "X-Proxy-Node")
	return node, proxy
}

func doRequest(parent context.Context, runStart time.Time, client *http.Client, opts options, req bench.Request, spec proxySpec, baseURL, upstream string, body []byte, secrets []string) bench.Sample {
	sample := bench.Sample{
		Index:       req.Index,
		Model:       req.Model,
		Session:     req.Session,
		Proxy:       spec.Label,
		Node:        spec.Node,
		Upstream:    upstream,
		ScheduledMs: req.SendAtMs,
	}
	start := time.Now()
	sample.StartMs = durationMs(runStart, start)

	ctx, cancel := context.WithTimeout(parent, opts.requestTimeout)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		sample.Outcome = bench.OutcomeTransport
		sample.Err = redacted(err, secrets)
		sample.EndMs = durationMs(runStart, time.Now())
		return sample
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if req.Stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}
	if req.Session != "" {
		httpReq.Header.Set("X-Native-Session", req.Session)
		httpReq.Header.Set("X-Opencode-Session", req.Session)
	}
	if spec.RawURL != "" {
		httpReq.Header.Set("X-Native-Proxy", spec.RawURL)
	}
	if opts.apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+opts.apiKey)
	}
	resp, err := client.Do(httpReq)
	if err != nil {
		sample.Outcome = bench.OutcomeTransport
		sample.Err = redacted(err, secrets)
		sample.EndMs = durationMs(runStart, time.Now())
		return sample
	}
	defer resp.Body.Close()
	sample.Status = resp.StatusCode
	if node, proxyAttr := responseAttribution(resp.Header); node != "" || proxyAttr != "" {
		if node != "" {
			sample.Node = node
		}
		if proxyAttr != "" {
			if sample.Node == "" {
				sample.Node = proxyAttr
			}
			if sample.Proxy == "" {
				sample.Proxy = proxyAttr
			}
		}
	}

	buf := make([]byte, 32*1024)
	captured := make([]byte, 0, 512)
	const usageTailLimit = 64 * 1024
	tail := make([]byte, 0, 4096)
	first := true
	var readErr error
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if first {
				sample.FirstByteMs = durationMs(runStart, time.Now())
				first = false
			}
			if len(captured) < 512 {
				room := 512 - len(captured)
				if room > n {
					room = n
				}
				captured = append(captured, buf[:room]...)
			}
			tail = append(tail, buf[:n]...)
			if len(tail) > usageTailLimit {
				tail = tail[len(tail)-usageTailLimit:]
			}
		}
		if err != nil {
			if err != io.EOF {
				readErr = err
			}
			break
		}
	}
	sample.EndMs = durationMs(runStart, time.Now())
	if len(captured) > 0 {
		sample.Body = bench.Redact(string(captured), secrets...)
	}
	sample.Outcome = bench.Classify(sample.Status, sample.Body)
	if readErr != nil && sample.Status >= 200 && sample.Status < 300 {
		sample.Outcome = bench.OutcomeTransport
		sample.Err = redacted(readErr, secrets)
	}
	if sample.Outcome == bench.OutcomeOK {
		sample.PromptTokens, sample.CachedTokens = extractUsage(string(tail))
	}
	return sample
}

var (
	promptTokensPattern = regexp.MustCompile(`"prompt_tokens"\s*:\s*([0-9]+)`)
	cachedTokensPattern = regexp.MustCompile(`"cached_tokens"\s*:\s*([0-9]+)`)
)

// extractUsage returns the last prompt and cached prompt token counts found in
// a JSON response or SSE stream tail. A stream may emit partial usage objects,
// so taking the last occurrence reports the final usage event.
func extractUsage(text string) (prompt, cached int) {
	return lastCapturedInt(promptTokensPattern, text), lastCapturedInt(cachedTokensPattern, text)
}

func lastCapturedInt(pattern *regexp.Regexp, text string) int {
	matches := pattern.FindAllStringSubmatch(text, -1)
	if len(matches) == 0 {
		return 0
	}
	n, err := strconv.Atoi(matches[len(matches)-1][1])
	if err != nil {
		return 0
	}
	return n
}

// linuxCLKTck is USER_HZ on the Linux targets this harness supports; /proc
// utime and stime are expressed in these ticks.
const linuxCLKTck = 100.0

// cpuPercentFromTicks converts process CPU ticks over an interval to percent
// where 100 is one saturated core.
func cpuPercentFromTicks(deltaTicks uint64, elapsed time.Duration) float64 {
	if elapsed <= 0 {
		return 0
	}
	return float64(deltaTicks) / linuxCLKTck / elapsed.Seconds() * 100
}

func readProcCPUTicks(pid int) (uint64, error) {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, err
	}
	closeIdx := bytes.LastIndexByte(raw, ')')
	if closeIdx < 0 || closeIdx+1 >= len(raw) {
		return 0, fmt.Errorf("malformed /proc/%d/stat", pid)
	}
	fields := strings.Fields(string(raw[closeIdx+1:]))
	if len(fields) < 13 {
		return 0, fmt.Errorf("short /proc/%d/stat: %d fields", pid, len(fields))
	}
	utime, err := strconv.ParseUint(fields[11], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("parse utime: %w", err)
	}
	stime, err := strconv.ParseUint(fields[12], 10, 64)
	if err != nil {
		return 0, fmt.Errorf("parse stime: %w", err)
	}
	return utime + stime, nil
}

func durationMs(from, to time.Time) int64 {
	return to.Sub(from).Milliseconds()
}

func redacted(err error, secrets []string) string {
	if err == nil {
		return ""
	}
	return bench.Redact(err.Error(), secrets...)
}

// probeProxies observes each configured exit IP through the same proxy the
// broker will use. It is a preflight, not acceptance: the live completion
// itself is the only oracle that matters, and a probe failure is reported
// rather than retried away.
func probeProxies(ctx context.Context, specs []proxySpec, timeout time.Duration, secrets []string) []probeResult {
	results := make([]probeResult, len(specs))
	var wg sync.WaitGroup
	for i := range specs {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i] = probeOne(ctx, specs[i], timeout, secrets)
		}(i)
	}
	wg.Wait()
	return results
}

func probeOne(parent context.Context, spec proxySpec, timeout time.Duration, secrets []string) probeResult {
	res := probeResult{Label: spec.Label, Proxy: spec.Sanitized}
	proxyURL, err := url.Parse(spec.RawURL)
	if err != nil {
		res.Error = redacted(err, secrets)
		return res
	}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:              http.ProxyURL(proxyURL),
			DisableKeepAlives:  true,
			DisableCompression: true,
		},
		Timeout: timeout,
	}
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	started := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.ipify.org", nil)
	if err != nil {
		res.Error = redacted(err, secrets)
		return res
	}
	resp, err := client.Do(req)
	if err != nil {
		res.LatencyMs = time.Since(started).Milliseconds()
		res.Error = redacted(err, secrets)
		return res
	}
	defer resp.Body.Close()
	res.Status = resp.StatusCode
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 128))
	res.LatencyMs = time.Since(started).Milliseconds()
	ip := strings.TrimSpace(string(raw))
	if resp.StatusCode != http.StatusOK {
		res.Error = fmt.Sprintf("ip probe returned HTTP %d", resp.StatusCode)
		return res
	}
	if net.ParseIP(ip) == nil {
		res.Error = "ip probe returned a non-IP body"
		return res
	}
	res.IP = ip
	return res
}
