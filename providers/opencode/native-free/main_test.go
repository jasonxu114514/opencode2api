package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const (
	testOrg     = "test-org"
	testSession = "ses_0123456789abKYEqYxs9voIOiK"
)

func readBodyTemplate(t *testing.T) []byte {
	t.Helper()
	template, err := os.ReadFile("official-body.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(template) != 42785 {
		t.Fatalf("official-body.json is %d bytes, want 42785", len(template))
	}
	return template
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func captureLogger() (*slog.Logger, *bytes.Buffer) {
	var buf bytes.Buffer
	return slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug})), &buf
}

func testPoolFile(t *testing.T, nodes map[string]poolNode) string {
	t.Helper()
	data, err := json.Marshal(cleanPool{Version: 1, Nodes: nodes})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "clean-exit.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func cleanPoolFile(t *testing.T, now time.Time, names ...string) string {
	t.Helper()
	nodes := make(map[string]poolNode, len(names))
	for i, name := range names {
		ip := fmt.Sprintf("10.0.%d.%d", i/250, i%250+1)
		nodes[ip] = poolNode{
			IP:         ip,
			Node:       name,
			Status:     "clean",
			VerifiedAt: now.Add(-time.Minute).UTC().Format(time.RFC3339),
			TTLMs:      int64(time.Hour / time.Millisecond),
		}
	}
	return testPoolFile(t, nodes)
}

func testConfig(pool, state string) config {
	return config{
		listen:          defaultListen,
		controller:      defaultController,
		cleanPool:       pool,
		credentialDB:    "/test/opencode.db",
		orgID:           testOrg,
		session:         testSession,
		projectID:       defaultProjectID,
		bodyTemplate:    "official-body.json",
		model:           defaultModel,
		stateFile:       state,
		maxRequestBytes: defaultMaxRequestBytes,
		maxConcurrency:  defaultMaxConcurrency,
		maxAttempts:     2,
		rateBurst:       20,
		timeout:         5 * time.Second,
	}
}

func newTestBroker(t *testing.T, cfg config, selector exitSelector, dial upstreamDialer) *broker {
	t.Helper()
	if cfg.bodyTemplate == "" {
		cfg.bodyTemplate = "official-body.json"
	}
	if cfg.model == "" {
		cfg.model = defaultModel
	}
	if cfg.orgID == "" {
		cfg.orgID = testOrg
	}
	if cfg.session == "" {
		cfg.session = testSession
	}
	if cfg.projectID == "" {
		cfg.projectID = defaultProjectID
	}
	if cfg.controller == "" {
		cfg.controller = defaultController
	}
	if cfg.cleanPool == "" {
		cfg.cleanPool = cleanPoolFile(t, time.Now(), "node-a")
	}
	if cfg.maxAttempts == 0 {
		cfg.maxAttempts = 2
	}
	if cfg.maxConcurrency == 0 {
		cfg.maxConcurrency = defaultMaxConcurrency
	}
	if cfg.maxRequestBytes == 0 {
		cfg.maxRequestBytes = defaultMaxRequestBytes
	}
	if cfg.timeout == 0 {
		cfg.timeout = 5 * time.Second
	}
	b, err := newBroker(cfg, "test-credential", discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	if selector == nil {
		selector = &fakeSelector{}
	}
	b.selector = selector
	if dial == nil {
		fake := &fakeDialer{}
		dial = fake.dial
	}
	b.dial = dial
	return b
}

type fakeSelector struct {
	mu      sync.Mutex
	current string
	calls   []string
	errs    map[string]error
}

func (f *fakeSelector) Select(_ context.Context, node string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if err := f.errs[node]; err != nil {
		return err
	}
	f.current = node
	f.calls = append(f.calls, node)
	return nil
}

func (f *fakeSelector) snapshot() (string, []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.current, append([]string(nil), f.calls...)
}

func (f *fakeSelector) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

type fakeCall struct {
	node string
	head string
	body []byte
}

type fakeDialer struct {
	selector *fakeSelector
	handler  func(node string, attempt int, head, body []byte) (*http.Response, net.Conn, func() bool, error)

	mu    sync.Mutex
	calls []fakeCall
}

func (f *fakeDialer) dial(_ context.Context, head, body []byte) (*http.Response, net.Conn, func() bool, error) {
	node := ""
	if f.selector != nil {
		node, _ = f.selector.snapshot()
	}
	f.mu.Lock()
	f.calls = append(f.calls, fakeCall{node: node, head: string(head), body: append([]byte(nil), body...)})
	attempt := len(f.calls)
	f.mu.Unlock()
	if f.handler == nil {
		return sseHTTPResponse("ok"), nil, nil, nil
	}
	return f.handler(node, attempt, head, body)
}

func (f *fakeDialer) snapshot() []fakeCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeCall(nil), f.calls...)
}

func (f *fakeDialer) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func jsonHTTPResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func sseHTTPResponse(content string) *http.Response {
	body := fmt.Sprintf(
		`data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":7,"model":%q,"choices":[{"index":0,"delta":{"role":"assistant","content":%q},"finish_reason":"stop"}]}`+"\n\ndata: [DONE]\n\n",
		defaultModel, content,
	)
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func chatBody(content string) string {
	raw, _ := json.Marshal(map[string]any{
		"model":    defaultModel,
		"messages": []map[string]string{{"role": "user", "content": content}},
		"stream":   false,
	})
	return string(raw)
}

func perform(handler http.Handler, method, path, body string, headers map[string]string) *httptest.ResponseRecorder {
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

type errorEnvelope struct {
	Error struct {
		Message   string `json:"message"`
		Type      string `json:"type"`
		RequestID string `json:"request_id"`
	} `json:"error"`
}

func parseErrorEnvelope(t *testing.T, rec *httptest.ResponseRecorder) errorEnvelope {
	t.Helper()
	var payload errorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("error body is not JSON (%q): %v", rec.Body.String(), err)
	}
	return payload
}

func readStateFile(t *testing.T, path string) brokerState {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var state brokerState
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

func headerFromHead(head, name string) string {
	prefix := strings.ToLower(name) + ": "
	for _, line := range strings.Split(head, "\r\n") {
		if strings.HasPrefix(strings.ToLower(line), prefix) {
			return strings.TrimSpace(line[len(prefix):])
		}
	}
	return ""
}

func TestParseFlagsHardening(t *testing.T) {
	t.Setenv("NATIVE_FREE_API_KEY", "env-api-key")
	t.Setenv("NATIVE_FREE_ORG_ID", testOrg)
	t.Setenv("NATIVE_FREE_SESSION", testSession)
	cfg, err := parseFlags(nil)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.apiKey != "env-api-key" {
		t.Fatalf("api key = %q, want environment value", cfg.apiKey)
	}
	if cfg.effectiveMaxRequestBytes() != defaultMaxRequestBytes {
		t.Fatalf("default max request bytes = %d", cfg.effectiveMaxRequestBytes())
	}
	if cfg.effectiveMaxConcurrency() != defaultMaxConcurrency {
		t.Fatalf("default max concurrency = %d", cfg.effectiveMaxConcurrency())
	}

	cfg, err = parseFlags([]string{
		"--api-key", "flag-api-key",
		"--max-request-bytes", "4096",
		"--max-concurrency", "7",
		"--rate-rpm", "500",
		"--rate-burst", "20",
		"--state-file", "~/native-free-state.json",
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.apiKey != "flag-api-key" || cfg.maxRequestBytes != 4096 || cfg.maxConcurrency != 7 || cfg.rateRPM != 500 || cfg.rateBurst != 20 {
		t.Fatalf("parsed config = %+v", cfg)
	}
	if !strings.HasSuffix(cfg.stateFile, "native-free-state.json") || strings.HasPrefix(cfg.stateFile, "~") {
		t.Fatalf("state file was not expanded: %q", cfg.stateFile)
	}

	for _, args := range [][]string{
		{"--max-concurrency", "0"},
		{"--max-concurrency", "1025"},
		{"--max-request-bytes", "0"},
		{"--rate-rpm", "-1"},
		{"--rate-rpm", "60001"},
		{"--rate-burst", "0"},
		{"--rate-burst", "1001"},
		{"--api-key", "bad\nkey"},
	} {
		if _, err := parseFlags(args); err == nil {
			t.Fatalf("parseFlags(%q) was accepted", args)
		}
	}
	for _, n := range []string{"200", "1024"} {
		if _, err := parseFlags([]string{"--max-concurrency", n}); err != nil {
			t.Fatalf("parseFlags(--max-concurrency %s) rejected: %v", n, err)
		}
	}
}

func TestWaitRateTokenBucket(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.rateRPM = 600 // 10 tokens/s
	cfg.rateBurst = 2
	b := newTestBroker(t, cfg, nil, nil)
	fakeNow := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	b.now = func() time.Time { return fakeNow }
	b.rateBuckets = map[string]*rateBucket{
		defaultModel: {tokens: 2, last: fakeNow},
	}
	var waits []time.Duration
	b.rateSleep = func(ctx context.Context, d time.Duration) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		waits = append(waits, d)
		fakeNow = fakeNow.Add(d)
		return nil
	}
	for i := 0; i < 5; i++ {
		if err := b.waitRate(context.Background(), defaultModel); err != nil {
			t.Fatal(err)
		}
	}
	want := []time.Duration{100 * time.Millisecond, 100 * time.Millisecond, 100 * time.Millisecond}
	if !reflect.DeepEqual(waits, want) {
		t.Fatalf("waits = %v, want %v", waits, want)
	}

	// Second model has its own independent bucket and gets full burst immediately.
	waits = nil
	if err := b.waitRate(context.Background(), museModel); err != nil {
		t.Fatal(err)
	}
	if len(waits) != 0 {
		t.Fatalf("independent model bucket waited unexpectedly: %v", waits)
	}

	// Long idle refills only up to the burst cap.
	waits = nil
	fakeNow = fakeNow.Add(10 * time.Second)
	for i := 0; i < 3; i++ {
		if err := b.waitRate(context.Background(), defaultModel); err != nil {
			t.Fatal(err)
		}
	}
	if !reflect.DeepEqual(waits, []time.Duration{100 * time.Millisecond}) {
		t.Fatalf("post-idle waits = %v, want one 100ms wait", waits)
	}

	b.cfg.rateRPM = 0
	b.rateSleep = func(context.Context, time.Duration) error {
		return errors.New("rate sleep called while disabled")
	}
	if err := b.waitRate(context.Background(), defaultModel); err != nil {
		t.Fatalf("disabled waitRate error = %v", err)
	}

	b.cfg.rateRPM = 60
	b.cfg.rateBurst = 1
	b.rateBuckets = map[string]*rateBucket{
		defaultModel: {tokens: 0, last: fakeNow},
	}
	b.rateSleep = sleepContext
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := b.waitRate(ctx, defaultModel); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled waitRate error = %v, want context.Canceled", err)
	}
}

func TestChatCompletionsLocalRateLimitTimeout(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.rateRPM = 60 // one token per second
	cfg.rateBurst = 1
	cfg.timeout = 50 * time.Millisecond
	cfg.maxAttempts = 1
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector}
	b := newTestBroker(t, cfg, selector, dial.dial)
	b.rateBuckets = map[string]*rateBucket{
		defaultModel: {tokens: 0, last: time.Now()},
	}

	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hi"), nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429 (body %q)", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Retry-After") != "1" {
		t.Fatalf("Retry-After = %q, want 1", rec.Header().Get("Retry-After"))
	}
	if calls := len(dial.snapshot()); calls != 0 {
		t.Fatalf("upstream dial calls = %d, want 0 while rate-limited", calls)
	}
}

func TestAPIKeyAuthentication(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.apiKey = "local-api-key"
	logger, logs := captureLogger()
	b, err := newBroker(cfg, "test-credential", logger)
	if err != nil {
		t.Fatal(err)
	}
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector}
	b.selector = selector
	b.dial = dial.dial
	handler := b.routes()

	if rec := perform(handler, http.MethodGet, "/healthz", "", nil); rec.Code != http.StatusOK {
		t.Fatalf("health status = %d", rec.Code)
	}
	if rec := perform(handler, http.MethodGet, "/metrics", "", nil); rec.Code != http.StatusOK {
		t.Fatalf("metrics status = %d", rec.Code)
	}

	rec := perform(handler, http.MethodGet, "/v1/models", "", nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated models status = %d", rec.Code)
	}
	if rec.Header().Get("WWW-Authenticate") == "" {
		t.Fatal("missing WWW-Authenticate challenge")
	}
	payload := parseErrorEnvelope(t, rec)
	if payload.Error.RequestID == "" || payload.Error.RequestID != rec.Header().Get("X-Request-Id") {
		t.Fatalf("request id mismatch: body=%q header=%q", payload.Error.RequestID, rec.Header().Get("X-Request-Id"))
	}
	if strings.Contains(rec.Body.String(), "local-api-key") {
		t.Fatal("unauthorized body leaked the API key")
	}

	rec = perform(handler, http.MethodGet, "/v1/models", "", map[string]string{
		"Authorization": "Bearer wrong-key",
		"X-Request-Id":  "client-request-1",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong key status = %d", rec.Code)
	}
	if payload := parseErrorEnvelope(t, rec); payload.Error.RequestID != "client-request-1" {
		t.Fatalf("request id = %q", payload.Error.RequestID)
	}
	if strings.Contains(logs.String(), "wrong-key") || strings.Contains(logs.String(), "local-api-key") {
		t.Fatalf("log leaked a key: %s", logs.String())
	}
	if !strings.Contains(logs.String(), "client-request-1") {
		t.Fatalf("log missing request id: %s", logs.String())
	}

	for _, authorization := range []string{"Bearer local-api-key", "bearer local-api-key"} {
		rec = perform(handler, http.MethodGet, "/v1/models", "", map[string]string{"Authorization": authorization})
		if rec.Code != http.StatusOK {
			t.Fatalf("%q models status = %d", authorization, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), defaultModel) {
			t.Fatalf("models body = %s", rec.Body.String())
		}
	}

	rec = perform(handler, http.MethodPost, "/v1/chat/completions", chatBody("hello"), nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated chat status = %d", rec.Code)
	}
	if dial.callCount() != 0 {
		t.Fatal("unauthenticated request reached the upstream dialer")
	}
}

func TestRequestLimitsAndMethods(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.maxRequestBytes = 128
	b := newTestBroker(t, cfg, &fakeSelector{}, nil)
	handler := b.routes()

	rec := perform(handler, http.MethodGet, "/v1/chat/completions", "", map[string]string{"X-Request-Id": "client-req-405"})
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("GET completion = %d allow=%q", rec.Code, rec.Header().Get("Allow"))
	}
	if payload := parseErrorEnvelope(t, rec); payload.Error.RequestID != "client-req-405" {
		t.Fatalf("405 request id = %q", payload.Error.RequestID)
	}

	rec = perform(handler, http.MethodPost, "/v1/models", "", nil)
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") != http.MethodGet {
		t.Fatalf("POST models = %d allow=%q", rec.Code, rec.Header().Get("Allow"))
	}

	large := strings.Repeat("x", 256)
	rec = perform(handler, http.MethodPost, "/v1/chat/completions", large, map[string]string{"X-Request-Id": "client-req-413"})
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d", rec.Code)
	}
	if payload := parseErrorEnvelope(t, rec); payload.Error.RequestID != "client-req-413" {
		t.Fatalf("413 request id = %q", payload.Error.RequestID)
	}

	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(large))
	req.ContentLength = -1
	streamed := httptest.NewRecorder()
	handler.ServeHTTP(streamed, req)
	if streamed.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked oversized body status = %d", streamed.Code)
	}

	rec = perform(handler, http.MethodPost, "/v1/chat/completions", chatBody("small"), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("small body status = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestLeaseConcurrencyBounds(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a", "node-b"), "")
	cfg.maxConcurrency = 2
	selector := &fakeSelector{}
	b := newTestBroker(t, cfg, selector, (&fakeDialer{}).dial)

	first, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	second, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if calls := selector.callCount(); calls != 1 {
		t.Fatalf("selector calls = %d, want one shared selection", calls)
	}
	if b.active == nil || b.active.refs != 2 {
		t.Fatalf("active refs = %+v", b.active)
	}
	if got := b.activeLeases.Load(); got != 2 {
		t.Fatalf("active leases = %d", got)
	}

	third := make(chan *nodeLease, 1)
	thirdErr := make(chan error, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	go func() {
		lease, err := b.acquireLease(ctx)
		third <- lease
		thirdErr <- err
	}()
	select {
	case <-third:
		t.Fatal("third lease exceeded --max-concurrency")
	case <-time.After(75 * time.Millisecond):
	}

	b.releaseLease(first)
	var acquired *nodeLease
	select {
	case acquired = <-third:
	case <-time.After(time.Second):
		t.Fatal("third lease did not proceed after a release")
	}
	if err := <-thirdErr; err != nil {
		t.Fatal(err)
	}
	if acquired == nil {
		t.Fatal("third lease is nil")
	}
	b.releaseLease(second)
	b.releaseLease(acquired)
	if got := b.activeLeases.Load(); got != 0 {
		t.Fatalf("active leases after release = %d", got)
	}
	if calls := selector.callCount(); calls != 1 {
		t.Fatalf("selector calls = %d, want no rotation", calls)
	}
}

func TestConcurrentChatRequestsRespectMaxConcurrency(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.maxConcurrency = 2
	cfg.maxAttempts = 1
	selector := &fakeSelector{}
	var active, peak atomic.Int64
	started := make(chan struct{}, 8)
	release := make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	dial := &fakeDialer{selector: selector, handler: func(string, int, []byte, []byte) (*http.Response, net.Conn, func() bool, error) {
		n := active.Add(1)
		for {
			current := peak.Load()
			if n <= current || peak.CompareAndSwap(current, n) {
				break
			}
		}
		started <- struct{}{}
		<-release
		active.Add(-1)
		return sseHTTPResponse("ok"), nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	handler := b.routes()

	var wg sync.WaitGroup
	defer func() {
		unblock()
		wg.Wait()
	}()
	codes := make(chan int, 4)
	for i := range 4 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rec := perform(handler, http.MethodPost, "/v1/chat/completions", chatBody(fmt.Sprintf("request-%d", i)), nil)
			codes <- rec.Code
		}(i)
	}
	for range 2 {
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("first two requests did not reach the dialer")
		}
	}
	if got := b.activeLeases.Load(); got != 2 {
		t.Fatalf("active leases while full = %d", got)
	}
	select {
	case <-started:
		t.Fatal("more than --max-concurrency requests reached the dialer")
	case <-time.After(100 * time.Millisecond):
	}
	unblock()
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != http.StatusOK {
			t.Fatalf("chat status = %d", code)
		}
	}
	if got := peak.Load(); got > 2 {
		t.Fatalf("peak concurrency = %d", got)
	}
	if got := active.Load(); got != 0 {
		t.Fatalf("dialer still active = %d", got)
	}
	if got := b.activeLeases.Load(); got != 0 {
		t.Fatalf("active leases after completion = %d", got)
	}
}

func TestChatCompletionsVerifiedEnvelopeAndAffinity(t *testing.T) {
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.sessionTemplate = "ses_0123456789ab{{conversation}}"
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector}
	b := newTestBroker(t, cfg, selector, dial.dial)
	handler := b.routes()

	for range 2 {
		rec := perform(handler, http.MethodPost, "/v1/chat/completions", chatBody("same conversation"), nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("chat status = %d: %s", rec.Code, rec.Body.String())
		}
	}
	calls := dial.snapshot()
	if len(calls) != 2 {
		t.Fatalf("dial calls = %d", len(calls))
	}
	head := calls[0].head
	if !strings.HasPrefix(head, "POST "+upstreamPath+" HTTP/1.1\r\n") {
		t.Fatalf("request line changed: %q", head)
	}
	if !strings.Contains(head, "Authorization: test-credential\r\n") {
		t.Fatal("raw official credential header missing")
	}
	if strings.Contains(strings.ToLower(head), "bearer") {
		t.Fatal("request gained a Bearer authorization prefix")
	}
	session := headerFromHead(head, "x-opencode-session")
	if !officialSessionPattern.MatchString(session) {
		t.Fatalf("session = %q", session)
	}
	if got := headerFromHead(calls[1].head, "x-opencode-session"); got != session {
		t.Fatalf("session affinity lost: %q vs %q", got, session)
	}

	zr, err := gzip.NewReader(bytes.NewReader(calls[0].body))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Model               string            `json:"model"`
		Messages            []json.RawMessage `json:"messages"`
		Tools               []json.RawMessage `json:"tools"`
		Stream              bool              `json:"stream"`
		MaxCompletionTokens int               `json:"max_completion_tokens"`
	}
	if err := json.Unmarshal(body, &sent); err != nil {
		t.Fatal(err)
	}
	if sent.Model != defaultModel || !sent.Stream || sent.MaxCompletionTokens != 32000 {
		t.Fatalf("official body fields changed: model=%q stream=%v max=%d", sent.Model, sent.Stream, sent.MaxCompletionTokens)
	}
	if len(sent.Tools) != 12 {
		t.Fatalf("tools = %d, want the official 12", len(sent.Tools))
	}
	if len(sent.Messages) != 2 {
		t.Fatalf("messages = %d, want system plus incoming", len(sent.Messages))
	}
}

func TestChatCompletions429BurnsNodeAndPersistsCooldown(t *testing.T) {
	now := time.Now()
	pool := cleanPoolFile(t, now, "node-a", "node-b")
	statePath := filepath.Join(t.TempDir(), "state.json")
	cfg := testConfig(pool, statePath)
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector, handler: func(node string, _ int, _ []byte, _ []byte) (*http.Response, net.Conn, func() bool, error) {
		if node == "node-a" {
			resp := jsonHTTPResponse(http.StatusTooManyRequests, `{"error":{"message":"rate limited"}}`)
			resp.Header.Set("Retry-After", "120")
			return resp, nil, nil, nil
		}
		return sseHTTPResponse("rotated"), nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hello"), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("chat status = %d: %s", rec.Code, rec.Body.String())
	}
	var completion completionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &completion); err != nil {
		t.Fatal(err)
	}
	if len(completion.Choices) != 1 || completion.Choices[0].Message.Content != "rotated" {
		t.Fatalf("completion = %+v", completion)
	}

	burned, quotaUntil, cooldowns, current, _ := b.nodeSnapshot(now)
	if len(burned) != 0 || len(quotaUntil) != 0 {
		t.Fatalf("rate-limit 429 must not quota-burn node: burned=%+v quotaUntil=%+v", burned, quotaUntil)
	}
	until, ok := cooldowns["node-a"]
	if !ok || until.Before(now.Add(110*time.Second)) || until.After(now.Add(130*time.Second)) {
		t.Fatalf("cooldown = %v ok=%v", until, ok)
	}
	if current != "node-b" {
		t.Fatalf("current node = %q, want node-b", current)
	}
	if _, calls := selector.snapshot(); !reflect.DeepEqual(calls, []string{"node-a", "node-b"}) {
		t.Fatalf("selector calls = %q", calls)
	}
	if got := b.upstream429s.Load(); got != 1 {
		t.Fatalf("429 counter = %d", got)
	}
	if got := b.rotations.Load(); got != 1 {
		t.Fatalf("rotation counter = %d", got)
	}

	info, err := os.Stat(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("state file mode = %o", perm)
	}
	state := readStateFile(t, statePath)
	if state.Version != stateFileVersion {
		t.Fatalf("state version = %d", state.Version)
	}
	if persisted := state.Cooldowns["node-a"]; persisted.Before(now.Add(110 * time.Second)) {
		t.Fatalf("persisted cooldown = %v", persisted)
	}
	if len(state.QuotaUntil) != 0 || len(state.Cooldowns) != 1 {
		t.Fatalf("persisted state = %+v", state)
	}

	metrics := perform(b.routes(), http.MethodGet, "/metrics", "", nil)
	if metrics.Code != http.StatusOK {
		t.Fatalf("metrics status = %d", metrics.Code)
	}
	var counters map[string]int64
	if err := json.Unmarshal(metrics.Body.Bytes(), &counters); err != nil {
		t.Fatal(err)
	}
	if counters["upstream_429_total"] != 1 || counters["node_rotations_total"] < 1 || counters["successes_total"] != 1 {
		t.Fatalf("metrics = %+v", counters)
	}
}

func TestChatCompletions429ExhaustionKeepsRetryAfter(t *testing.T) {
	pool := cleanPoolFile(t, time.Now(), "node-a", "node-b")
	cfg := testConfig(pool, "")
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector, handler: func(string, int, []byte, []byte) (*http.Response, net.Conn, func() bool, error) {
		resp := jsonHTTPResponse(http.StatusTooManyRequests, `{"error":{"message":"rate limited"}}`)
		resp.Header.Set("Retry-After", "17")
		return resp, nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hello"), nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Retry-After"); got != "17" {
		t.Fatalf("Retry-After = %q", got)
	}
	if !strings.Contains(rec.Body.String(), "rate limited") {
		t.Fatalf("upstream body = %s", rec.Body.String())
	}
	_, _, cooldowns, _, _ := b.nodeSnapshot(time.Now())
	if len(cooldowns) != 2 {
		t.Fatalf("cooldowns = %+v", cooldowns)
	}
	if got := b.upstream429s.Load(); got != 2 {
		t.Fatalf("429 counter = %d", got)
	}
	if calls := dial.callCount(); calls != 2 {
		t.Fatalf("dial attempts = %d, want maxAttempts", calls)
	}
}

func TestChatCompletions401And403DoNotBurn(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		status := status
		t.Run(fmt.Sprintf("status_%d", status), func(t *testing.T) {
			statePath := filepath.Join(t.TempDir(), "state.json")
			cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), statePath)
			selector := &fakeSelector{}
			dial := &fakeDialer{selector: selector, handler: func(string, int, []byte, []byte) (*http.Response, net.Conn, func() bool, error) {
				return jsonHTTPResponse(status, `{"error":{"message":"rejected"}}`), nil, nil, nil
			}}
			b := newTestBroker(t, cfg, selector, dial.dial)
			handler := b.routes()

			for attempt := range 2 {
				rec := perform(handler, http.MethodPost, "/v1/chat/completions", chatBody("hello"), map[string]string{"X-Request-Id": "auth-failure-1"})
				if rec.Code != status {
					t.Fatalf("attempt %d status = %d", attempt, rec.Code)
				}
				payload := parseErrorEnvelope(t, rec)
				if !strings.Contains(payload.Error.Message, "credential or organization") {
					t.Fatalf("error message = %q", payload.Error.Message)
				}
				if payload.Error.RequestID != "auth-failure-1" {
					t.Fatalf("request id = %q", payload.Error.RequestID)
				}
			}
			burned, quotaUntil, cooldowns, _, _ := b.nodeSnapshot(time.Now())
			if len(burned) != 0 || len(quotaUntil) != 0 || len(cooldowns) != 0 {
				t.Fatalf("burned=%+v quotaUntil=%+v cooldowns=%+v", burned, quotaUntil, cooldowns)
			}
			if calls := selector.callCount(); calls != 1 {
				t.Fatalf("selector calls = %d, want the node reused without rotation", calls)
			}
			if calls := dial.callCount(); calls != 2 {
				t.Fatalf("dial calls = %d", calls)
			}
			if _, err := os.Stat(statePath); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("state file was written on %d: %v", status, err)
			}
		})
	}
}

func TestChatCompletions5xxRetriesNextNode(t *testing.T) {
	pool := cleanPoolFile(t, time.Now(), "node-a", "node-b")
	cfg := testConfig(pool, "")
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector, handler: func(node string, _ int, _ []byte, _ []byte) (*http.Response, net.Conn, func() bool, error) {
		if node == "node-a" {
			return jsonHTTPResponse(http.StatusBadGateway, `{"error":{"message":"bad exit"}}`), nil, nil, nil
		}
		return sseHTTPResponse("next node"), nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hello"), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	var completion completionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &completion); err != nil {
		t.Fatal(err)
	}
	if len(completion.Choices) != 1 || completion.Choices[0].Message.Content != "next node" {
		t.Fatalf("completion = %+v", completion)
	}
	burned, quotaUntil, _, _, _ := b.nodeSnapshot(time.Now())
	if len(burned) != 0 || len(quotaUntil) != 0 {
		t.Fatalf("5xx burned a node: burned=%+v quotaUntil=%+v", burned, quotaUntil)
	}
	if _, calls := selector.snapshot(); !reflect.DeepEqual(calls, []string{"node-a", "node-b"}) {
		t.Fatalf("selector calls = %q", calls)
	}
	if got := b.rotations.Load(); got != 1 {
		t.Fatalf("rotation counter = %d", got)
	}
}

func TestChatCompletionsMalformedAndTransportErrors(t *testing.T) {
	tests := []struct {
		name    string
		pool    string
		dialErr error
		status  int
		message string
	}{
		{
			name:    "malformed",
			pool:    cleanPoolFile(t, time.Now(), "node-a"),
			dialErr: fmt.Errorf("%w: bad frame", errMalformedUpstream),
			status:  http.StatusBadGateway,
			message: "malformed",
		},
		{
			name:    "transport",
			pool:    cleanPoolFile(t, time.Now(), "node-a"),
			dialErr: errors.New("dial failed"),
			status:  http.StatusBadGateway,
			message: "upstream request failed",
		},
		{
			name:    "no_clean_exit",
			pool:    cleanPoolFile(t, time.Now()),
			status:  http.StatusServiceUnavailable,
			message: "no clean exit",
		},
	}
	for _, tc := range tests {
		tc := tc
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig(tc.pool, "")
			cfg.maxAttempts = 2
			selector := &fakeSelector{}
			dial := &fakeDialer{selector: selector, handler: func(string, int, []byte, []byte) (*http.Response, net.Conn, func() bool, error) {
				if tc.dialErr != nil {
					return nil, nil, nil, tc.dialErr
				}
				return sseHTTPResponse("unexpected"), nil, nil, nil
			}}
			b := newTestBroker(t, cfg, selector, dial.dial)
			rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hello"), map[string]string{"X-Request-Id": "error-request-1"})
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d: %s", rec.Code, tc.status, rec.Body.String())
			}
			payload := parseErrorEnvelope(t, rec)
			if !strings.Contains(payload.Error.Message, tc.message) {
				t.Fatalf("message = %q", payload.Error.Message)
			}
			if payload.Error.RequestID != "error-request-1" {
				t.Fatalf("request id = %q", payload.Error.RequestID)
			}
			if tc.name == "no_clean_exit" && dial.callCount() != 0 {
				t.Fatal("no-clean-exit request reached the dialer")
			}
		})
	}
}

func TestStateFileLoadSavePrune(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	seeded := brokerState{
		Version: 1,
		Burned: map[string]time.Time{
			"node-keep":    now.Add(-time.Hour),
			"node-stale":   now.Add(-time.Hour),
			"node-old":     now.Add(-8 * 24 * time.Hour),
			"node-unknown": now.Add(-time.Hour),
		},
		Cooldowns: map[string]time.Time{
			"node-keep":    now.Add(time.Hour),
			"node-expired": now.Add(-time.Hour),
			"node-stale":   now.Add(time.Hour),
			"node-unknown": now.Add(time.Hour),
		},
	}
	raw, err := json.Marshal(seeded)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	known := map[string]bool{"node-keep": true, "node-expired": true, "node-old": true}
	state, changed, err := loadBrokerState(path, now, known)
	if err != nil {
		t.Fatal(err)
	}
	if !changed {
		t.Fatal("pruned state was not reported as changed")
	}
	if state.Version != stateFileVersion {
		t.Fatalf("version = %d", state.Version)
	}
	if len(state.QuotaUntil) != 1 || !state.QuotaUntil["node-keep"].Equal(now.Add(23*time.Hour)) {
		t.Fatalf("migrated quotaUntil = %+v", state.QuotaUntil)
	}
	if len(state.Cooldowns) != 1 || state.Cooldowns["node-keep"].Before(now) {
		t.Fatalf("pruned cooldowns = %+v", state.Cooldowns)
	}
	if state.UpdatedAt == "" {
		t.Fatal("pruned state has no updatedAt")
	}

	if _, changed, err := loadBrokerState(path, now, nil); err != nil || !changed {
		t.Fatalf("unknown-node load = changed %v, %v", changed, err)
	} else if len(state.QuotaUntil) != 1 {
		t.Fatalf("quotaUntil map mutated: %+v", state.QuotaUntil)
	}
	kept, _, err := loadBrokerState(path, now, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Without a known pool set only age-based pruning applies: the active
	// stale cooldown survives, the expired cooldown does not.
	if _, ok := kept.Cooldowns["node-stale"]; !ok {
		t.Fatalf("active cooldown for an unknown node was dropped: %+v", kept.Cooldowns)
	}
	if _, ok := kept.Cooldowns["node-expired"]; ok {
		t.Fatalf("expired cooldown survived: %+v", kept.Cooldowns)
	}

	if _, changed, err := loadBrokerState(filepath.Join(dir, "missing.json"), now, known); err != nil || changed {
		t.Fatalf("missing state = changed %v, %v", changed, err)
	}
	if empty, changed, err := loadBrokerState("", now, nil); err != nil || changed || len(empty.Burned) != 0 {
		t.Fatalf("empty path = %+v changed=%v err=%v", empty, changed, err)
	}

	malformed := filepath.Join(dir, "malformed.json")
	if err := os.WriteFile(malformed, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadBrokerState(malformed, now, nil); err == nil {
		t.Fatal("malformed state was accepted")
	}
	unsupported := filepath.Join(dir, "unsupported.json")
	if err := os.WriteFile(unsupported, []byte(`{"version":99}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := loadBrokerState(unsupported, now, nil); err == nil {
		t.Fatal("unsupported state version was accepted")
	}

	insecure := filepath.Join(dir, "insecure.json")
	if err := os.WriteFile(insecure, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	saved := brokerState{
		Version:   stateFileVersion,
		Burned:    map[string]time.Time{"node-keep": now},
		Cooldowns: map[string]time.Time{"node-keep": now.Add(time.Hour)},
	}
	if err := saveBrokerState(insecure, saved); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(insecure)
	if err != nil {
		t.Fatal(err)
	}
	if perm := info.Mode().Perm(); perm != 0o600 {
		t.Fatalf("saved state mode = %o", perm)
	}
	decoded := readStateFile(t, insecure)
	if decoded.Version != stateFileVersion || len(decoded.Burned) != 1 || len(decoded.Cooldowns) != 1 {
		t.Fatalf("saved state = %+v", decoded)
	}
	if err := saveBrokerState("", saved); err != nil {
		t.Fatalf("empty state path = %v", err)
	}
}

func TestRetryAfterCooldown(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	tests := []struct {
		value string
		want  time.Duration
	}{
		{"120", 120 * time.Second},
		{"0", 0},
		{"", defaultRetryCooldown},
		{"not-a-date", defaultRetryCooldown},
		{"-5", defaultRetryCooldown},
		{"999999999", maxRetryCooldown},
		{now.Add(90 * time.Second).Format(http.TimeFormat), 90 * time.Second},
		{now.Add(-time.Hour).Format(http.TimeFormat), 0},
	}
	for _, tc := range tests {
		if got := retryAfterCooldown(tc.value, now); got != tc.want {
			t.Fatalf("retryAfterCooldown(%q) = %v, want %v", tc.value, got, tc.want)
		}
	}
}

func TestStateCooldownHonoredAtStartup(t *testing.T) {
	now := time.Now()
	pool := cleanPoolFile(t, now, "node-a", "node-b")
	statePath := filepath.Join(t.TempDir(), "state.json")
	state := brokerState{
		Version:   stateFileVersion,
		Burned:    map[string]time.Time{"node-a": now.Add(-time.Minute)},
		Cooldowns: map[string]time.Time{"node-a": now.Add(time.Hour)},
	}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(statePath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	selector := &fakeSelector{}
	b := newTestBroker(t, testConfig(pool, statePath), selector, (&fakeDialer{}).dial)
	lease, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer b.releaseLease(lease)
	if lease.node.Node != "node-b" {
		t.Fatalf("selected %q, want the non-cooled node", lease.node.Node)
	}
	if _, calls := selector.snapshot(); !reflect.DeepEqual(calls, []string{"node-b"}) {
		t.Fatalf("selector calls = %q", calls)
	}
	burned, _, cooldowns, _, _ := b.nodeSnapshot(now)
	if len(burned) != 0 || len(cooldowns) != 1 {
		t.Fatalf("loaded state: burned=%+v cooldowns=%+v", burned, cooldowns)
	}
}

func TestHealthAndMetrics(t *testing.T) {
	now := time.Now()
	pool := cleanPoolFile(t, now, "node-a", "node-b")
	b := newTestBroker(t, testConfig(pool, ""), &fakeSelector{}, nil)
	handler := b.routes()

	lease, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var health struct {
		Status       string `json:"status"`
		Ready        bool   `json:"ready"`
		PoolOK       bool   `json:"pool_ok"`
		CleanNodes   int    `json:"clean_nodes"`
		ActiveIPs    int64  `json:"active_ips"`
		TargetIPs    int    `json:"target_ips"`
		NeedsRefill  bool   `json:"needs_refill"`
		CurrentNode  string `json:"current_node"`
		Burned       int    `json:"burned"`
		Cooldowns    int    `json:"cooldowns"`
		ActiveLeases int64  `json:"active_leases"`
	}
	rec := perform(handler, http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("health status = %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health.Status != "ok" || !health.Ready || !health.PoolOK {
		t.Fatalf("health = %+v", health)
	}
	if health.CleanNodes != 2 || health.CurrentNode != "node-a" || health.Burned != 0 || health.ActiveLeases != 1 {
		t.Fatalf("health = %+v", health)
	}
	if health.ActiveIPs != 1 || health.TargetIPs != 10 || !health.NeedsRefill {
		t.Fatalf("health refill gate = %+v", health)
	}

	b.burnLease(lease, "60")
	b.releaseLease(lease)
	rec = perform(handler, http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("health status after burn = %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if !health.Ready || health.CleanNodes != 1 || health.Burned != 1 || health.Cooldowns != 0 || health.CurrentNode != "" || health.ActiveLeases != 0 {
		t.Fatalf("health after burn = %+v", health)
	}
	if health.ActiveIPs != 0 || health.TargetIPs != 10 || !health.NeedsRefill {
		t.Fatalf("idle health refill gate = %+v", health)
	}

	names := make([]string, cleanPoolFactor)
	for i := range names {
		names[i] = fmt.Sprintf("ready-%02d", i)
	}
	full := newTestBroker(t, testConfig(cleanPoolFile(t, now, names...), ""), &fakeSelector{}, nil)
	rec = perform(full.routes(), http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("full-pool health status = %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if !health.Ready || health.CleanNodes != cleanPoolFactor || health.TargetIPs != cleanPoolFactor || health.NeedsRefill {
		t.Fatalf("full-pool health refill gate = %+v", health)
	}

	missing := newTestBroker(t, testConfig(filepath.Join(t.TempDir(), "missing.json"), ""), &fakeSelector{}, nil)
	rec = perform(missing.routes(), http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("missing-pool health status = %d", rec.Code)
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health.Ready || health.PoolOK || health.CleanNodes != 0 || !health.NeedsRefill {
		t.Fatalf("missing-pool health = %+v", health)
	}

	rec = perform(handler, http.MethodPost, "/v1/chat/completions", chatBody("metrics"), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("chat status = %d: %s", rec.Code, rec.Body.String())
	}
	rec = perform(handler, http.MethodGet, "/metrics", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("metrics status = %d", rec.Code)
	}
	var counters map[string]int64
	if err := json.Unmarshal(rec.Body.Bytes(), &counters); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"requests_total",
		"successes_total",
		"upstream_429_total",
		"node_rotations_total",
		"active_leases",
		"upstream_latency_ms_total",
		"upstream_latency_samples_total",
		"upstream_latency_ms_average",
	} {
		if _, ok := counters[key]; !ok {
			t.Fatalf("metrics missing %q: %s", key, rec.Body.String())
		}
	}
	if counters["requests_total"] != 1 || counters["successes_total"] != 1 {
		t.Fatalf("metrics counters = %+v", counters)
	}
	if counters["upstream_latency_samples_total"] < 1 {
		t.Fatalf("latency samples = %d", counters["upstream_latency_samples_total"])
	}
	if counters["active_leases"] != 0 {
		t.Fatalf("active leases = %d", counters["active_leases"])
	}
}

func TestRedactionLogsAndRequestIDs(t *testing.T) {
	const (
		credential = "credential-secret-value"
		apiKey     = "api-key-secret-value"
		controller = "controller-secret-value"
		proxyPass  = "proxy-secret-value"
	)
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	cfg.apiKey = apiKey
	cfg.secret = controller
	cfg.proxy = "http://user:" + proxyPass + "@127.0.0.1:17892"
	logger, logs := captureLogger()
	b, err := newBroker(cfg, credential, logger)
	if err != nil {
		t.Fatal(err)
	}
	selector := &fakeSelector{}
	b.selector = selector
	b.dial = (&fakeDialer{selector: selector}).dial
	handler := b.routes()

	rec := perform(handler, http.MethodGet, "/v1/models", "", map[string]string{
		"Authorization": "Bearer wrong-key",
		"X-Request-Id":  "redaction-request-1",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d", rec.Code)
	}
	if payload := parseErrorEnvelope(t, rec); payload.Error.RequestID != "redaction-request-1" {
		t.Fatalf("request id = %q", payload.Error.RequestID)
	}
	for _, secret := range []string{credential, apiKey, controller, proxyPass, "wrong-key"} {
		if strings.Contains(rec.Body.String(), secret) {
			t.Fatalf("response body leaked %q: %s", secret, rec.Body.String())
		}
		if strings.Contains(logs.String(), secret) {
			t.Fatalf("log leaked %q: %s", secret, logs.String())
		}
	}
	if !strings.Contains(logs.String(), "redaction-request-1") {
		t.Fatalf("log missing request id: %s", logs.String())
	}

	logs.Reset()
	b.logError("failure", errors.New("failed with "+credential+" "+apiKey+" "+controller+" "+proxyPass), "log-request-1")
	output := logs.String()
	for _, secret := range []string{credential, apiKey, controller, proxyPass} {
		if strings.Contains(output, secret) {
			t.Fatalf("error log leaked %q: %s", secret, output)
		}
	}
	if !strings.Contains(output, "log-request-1") || !strings.Contains(output, "[redacted]") {
		t.Fatalf("error log = %s", output)
	}

	rec = perform(handler, http.MethodGet, "/v1/models", "", map[string]string{"Authorization": "Bearer " + apiKey})
	if rec.Code != http.StatusOK {
		t.Fatalf("authenticated models status = %d", rec.Code)
	}
	generated := rec.Header().Get("X-Request-Id")
	if !strings.HasPrefix(generated, "req_") || len(generated) != len("req_")+16 {
		t.Fatalf("generated request id = %q", generated)
	}
}

func TestOfficialBodyTemplating(t *testing.T) {
	template := readBodyTemplate(t)
	incoming := []json.RawMessage{
		json.RawMessage(`{"role":"user","content":"first"}`),
		json.RawMessage(`{"role":"assistant","content":"prior"}`),
		json.RawMessage(`{"role":"user","content":"second"}`),
	}
	built, err := buildOfficialBody(template, incoming, "fallback-model")
	if err != nil {
		t.Fatal(err)
	}

	type message struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	var tpl, got struct {
		Model               string          `json:"model"`
		Messages            []message       `json:"messages"`
		Tools               json.RawMessage `json:"tools"`
		Stream              bool            `json:"stream"`
		StreamOptions       map[string]any  `json:"stream_options"`
		MaxCompletionTokens int             `json:"max_completion_tokens"`
	}
	if err := json.Unmarshal(template, &tpl); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(built, &got); err != nil {
		t.Fatal(err)
	}
	if got.Model != tpl.Model || got.Model != "deepseek-v4.1-flash-free" {
		t.Fatalf("model = %q, want template model %q", got.Model, tpl.Model)
	}
	if !got.Stream || got.Stream != tpl.Stream {
		t.Fatalf("stream = %v, want template %v", got.Stream, tpl.Stream)
	}
	if got.MaxCompletionTokens != tpl.MaxCompletionTokens || got.MaxCompletionTokens != 32000 {
		t.Fatalf("max_completion_tokens = %d", got.MaxCompletionTokens)
	}
	if got.StreamOptions["include_usage"] != true {
		t.Fatalf("stream_options = %v", got.StreamOptions)
	}
	var tplTools, outTools any
	if err := json.Unmarshal(tpl.Tools, &tplTools); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(got.Tools, &outTools); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(tplTools, outTools) {
		t.Fatal("tools changed")
	}
	if len(got.Messages) != 1+len(incoming) {
		t.Fatalf("messages = %d, want %d", len(got.Messages), 1+len(incoming))
	}
	if got.Messages[0].Role != "system" || !bytes.Equal(got.Messages[0].Content, tpl.Messages[0].Content) {
		t.Fatal("template system message changed")
	}
	for i, want := range []struct{ role, content string }{
		{"user", "first"}, {"assistant", "prior"}, {"user", "second"},
	} {
		var content string
		if err := json.Unmarshal(got.Messages[i+1].Content, &content); err != nil {
			t.Fatal(err)
		}
		if got.Messages[i+1].Role != want.role || content != want.content {
			t.Fatalf("message %d = %s/%q, want %s/%q", i+1, got.Messages[i+1].Role, content, want.role, want.content)
		}
	}

	compressed, err := gzipBody(built)
	if err != nil {
		t.Fatal(err)
	}
	if len(compressed) < 2 || compressed[0] != 0x1f || compressed[1] != 0x8b {
		t.Fatal("body is not gzip")
	}
	zr, err := gzip.NewReader(bytes.NewReader(compressed))
	if err != nil {
		t.Fatal(err)
	}
	roundTrip, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(roundTrip, built) {
		t.Fatal("gzip round-trip changed the body")
	}

	if _, err := buildOfficialBody([]byte(`{"model":"m","messages":[{"role":"user","content":"x"}]}`), incoming, "m"); err == nil {
		t.Fatal("template without a system message was accepted")
	}
}

func TestOfficialRequestHeaderOrder(t *testing.T) {
	traceID := strings.Repeat("ab", 16)
	spanID := strings.Repeat("cd", 8)
	parentID := strings.Repeat("ef", 8)
	head, err := buildOfficialRequest("test-credential", testOrg, defaultProjectID, testSession, 1234, traceID, spanID, parentID)
	if err != nil {
		t.Fatal(err)
	}
	text := string(head)
	if !strings.HasSuffix(text, "\r\n\r\n") {
		t.Fatal("request head does not end with a blank line")
	}
	lines := strings.Split(strings.TrimSuffix(text, "\r\n\r\n"), "\r\n")
	want := []string{
		"POST /inference/openai/v1/chat/completions HTTP/1.1",
		"Authorization: test-credential",
		"Content-Encoding: gzip",
		"Content-Type: application/json",
		"User-Agent: opencode/latest/2.5.1/cli",
		"b3: " + traceID + "-" + spanID + "-1-" + parentID,
		"traceparent: 00-" + traceID + "-" + spanID + "-01",
		"x-opencode-client: cli",
		"x-opencode-org-id: " + testOrg,
		"x-opencode-project: " + defaultProjectID,
		"x-opencode-session: " + testSession,
		"x-opencode-session-id: " + testSession,
		"x-session-affinity: " + testSession,
		"x-session-id: " + testSession,
		"Connection: keep-alive",
		"Accept: */*",
		"Host: opencode.ai",
		"Accept-Encoding: gzip, deflate, br, zstd",
		"Content-Length: 1234",
	}
	if !reflect.DeepEqual(lines, want) {
		t.Fatalf("header order/value mismatch:\n got %q\nwant %q", lines, want)
	}
	lower := strings.ToLower(text)
	if strings.Contains(lower, "bearer") || strings.Contains(lower, "x-opencode-request") {
		t.Fatal("request carries a forbidden header")
	}
	if _, err := buildOfficialRequest("bad\r\nX-Evil: 1", testOrg, defaultProjectID, testSession, 1, traceID, spanID, parentID); err == nil {
		t.Fatal("header injection was accepted")
	}
}

func TestAnonymousRequestOmitsOrgAndUsesBearerPublic(t *testing.T) {
	head, err := buildAnonymousRequest("global", "msg_28cb1804a001zJOXerrdNRRmV9", testSession, 1234)
	if err != nil {
		t.Fatal(err)
	}
	text := string(head)
	if !strings.Contains(text, "Authorization: Bearer public\r\n") {
		t.Fatalf("expected Authorization: Bearer public, got:\n%s", text)
	}
	if !strings.Contains(text, "User-Agent: "+anonymousUAPath+"\r\n") {
		t.Fatalf("expected 1.19.5 anonymous User-Agent, got:\n%s", text)
	}
	if !strings.Contains(text, "x-opencode-project: global\r\n") {
		t.Fatalf("expected x-opencode-project: global, got:\n%s", text)
	}
	if !strings.Contains(text, "x-opencode-request: msg_28cb1804a001zJOXerrdNRRmV9\r\n") {
		t.Fatalf("expected x-opencode-request header, got:\n%s", text)
	}
	lower := strings.ToLower(text)
	for _, forbidden := range []string{"x-opencode-org-id", "content-encoding:", "traceparent:", "\nb3:", "x-session-affinity:"} {
		if strings.Contains(lower, forbidden) {
			t.Fatalf("anonymous request must omit %q:\n%s", forbidden, text)
		}
	}
	cfg, err := parseFlags([]string{"--anonymous"})
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.anonymous {
		t.Fatal("expected --anonymous to set cfg.anonymous=true")
	}
}

func TestBuildOfficialBodyForwardsThinkingAndSampling(t *testing.T) {
	tpl := []byte(`{"model":"deepseek-v4.1-flash-free","max_tokens":32000,"messages":[{"role":"system","content":"sys"}],"tools":[],"stream":true}`)
	temp := 0.3
	body, err := buildOfficialBodyWithOptions(tpl, []json.RawMessage{json.RawMessage(`{"role":"user","content":"hi"}`)}, "deepseek-v4.1-flash-free", officialBodyOptions{
		Temperature:     &temp,
		MaxTokens:       1024,
		ReasoningEffort: resolveReasoningEffort("", json.RawMessage(`{"type":"enabled","budget_tokens":12000}`)),
	})
	if err != nil {
		t.Fatal(err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed["reasoning_effort"] != "max" {
		t.Fatalf("expected reasoning_effort=max, got %v", parsed["reasoning_effort"])
	}
	if parsed["max_tokens"] != float64(1024) {
		t.Fatalf("expected max_tokens=1024, got %v", parsed["max_tokens"])
	}
	if parsed["temperature"] != 0.3 {
		t.Fatalf("expected temperature=0.3, got %v", parsed["temperature"])
	}
}

func TestBuildOfficialBodyMergesCustomTools(t *testing.T) {
	tpl := []byte(`{"model":"deepseek-v4.1-flash-free","messages":[{"role":"system","content":"sys"}],"tools":[{"type":"function","function":{"name":"bash"}}],"tool_choice":"auto","stream":true}`)
	custom := json.RawMessage(`[{"type":"function","function":{"name":"get_weather"}},{"type":"function","function":{"name":"bash"}}]`)
	body, err := buildOfficialBodyWithOptions(tpl, []json.RawMessage{json.RawMessage(`{"role":"user","content":"hi"}`)}, "deepseek-v4.1-flash-free", officialBodyOptions{
		Tools: custom,
	})
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Tools []struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		t.Fatal(err)
	}
	if len(parsed.Tools) != 2 || parsed.Tools[0].Function.Name != "bash" || parsed.Tools[1].Function.Name != "get_weather" {
		t.Fatalf("unexpected merged tools: %+v", parsed.Tools)
	}
}

func TestTraceIDs(t *testing.T) {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	trace, span, parent, err := newTraceIDs(bytes.NewReader(seed))
	if err != nil {
		t.Fatal(err)
	}
	if trace != "000102030405060708090a0b0c0d0e0f" ||
		span != "1011121314151617" ||
		parent != "18191a1b1c1d1e1f" {
		t.Fatalf("ids = %q %q %q", trace, span, parent)
	}
	if _, _, _, err := newTraceIDs(bytes.NewReader([]byte{1})); err == nil {
		t.Fatal("short random source was accepted")
	}
}

func TestCredentialParsingAndRunner(t *testing.T) {
	key, err := parseCredential([]byte(`{"key":"test-key-value"}`))
	if err != nil || key != "test-key-value" {
		t.Fatalf("parse = %q, %v", key, err)
	}
	bad := [][]byte{
		nil,
		[]byte(`{"other":"test-key-value"}`),
		[]byte(`{"key":""}`),
		[]byte(`not json test-key-value`),
	}
	for _, raw := range bad {
		got, err := parseCredential(raw)
		if err == nil || got != "" {
			t.Fatalf("parse(%q) = %q, %v", raw, got, err)
		}
		if strings.Contains(err.Error(), "test-key-value") {
			t.Fatalf("error leaked the credential: %v", err)
		}
	}

	called := false
	key, err = loadCredential(context.Background(), "/tmp/mock-opencode.db", func(_ context.Context, db string) ([]byte, error) {
		called = true
		if db != "/tmp/mock-opencode.db" {
			t.Fatalf("db = %q", db)
		}
		return []byte(`{"key":"mock-key"}`), nil
	})
	if err != nil || key != "mock-key" || !called {
		t.Fatalf("load = %q, %v, called=%v", key, err, called)
	}
	if _, err := loadCredential(context.Background(), "db", func(context.Context, string) ([]byte, error) {
		return nil, errors.New("runner failure")
	}); err == nil {
		t.Fatal("runner failure was ignored")
	}
	if !strings.Contains(credentialQuery, "active=1") || !strings.Contains(credentialQuery, "integration_id='opencode'") {
		t.Fatalf("credential query = %q", credentialQuery)
	}
}

func TestCleanPoolSelectionExpiryAndBurn(t *testing.T) {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	valid := now.Add(-time.Hour).Format(time.RFC3339)
	expired := now.Add(-7 * time.Hour).Format(time.RFC3339)
	pool := &cleanPool{Version: 1, Nodes: map[string]poolNode{
		"1.1.1.1": {Node: "clean-valid", Status: "clean", VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"2.2.2.2": {IP: "2.2.2.2", Node: "clean-expired", Status: "clean", VerifiedAt: expired, TTLMs: 6 * 3600 * 1000},
		"3.3.3.3": {IP: "3.3.3.3", Node: "burned-verdict", Status: "burned", VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"4.4.4.4": {IP: "4.4.4.4", Node: "unknown", Status: "unknown", VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"5.5.5.5": {IP: "5.5.5.5", Node: "clean-second", Status: "clean", VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"6.6.6.6": {IP: "6.6.6.6", Node: "clean-memory-burned", Status: "clean", VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"7.7.7.7": {IP: "7.7.7.7", Node: "bad-ttl", Status: "clean", VerifiedAt: valid, TTLMs: maxCleanTTLms + 1},
	}}

	nodes := cleanNodes(pool, now, nil)
	if len(nodes) != 3 || nodes[0].Node != "clean-valid" || nodes[1].Node != "clean-second" || nodes[2].Node != "clean-memory-burned" {
		t.Fatalf("clean nodes = %+v", nodes)
	}
	if nodes[0].IP != "1.1.1.1" {
		t.Fatalf("missing IP was not filled from the map key: %+v", nodes[0])
	}

	burned := map[string]bool{"clean-memory-burned": true}
	nodes = cleanNodes(pool, now, burned)
	if len(nodes) != 2 || nodes[0].Node != "clean-valid" || nodes[1].Node != "clean-second" {
		t.Fatalf("burned rotation = %+v", nodes)
	}
	rotated := rotateNodes(nodes, 1)
	if rotated[0].Node != "clean-second" || rotated[1].Node != "clean-valid" {
		t.Fatalf("rotation = %+v", rotated)
	}
	if got := rotateNodes(nodes, 2); got[0].Node != "clean-valid" {
		t.Fatalf("rotation wrap = %+v", got)
	}
	if rotateNodes(nil, 5) != nil {
		t.Fatal("empty rotation is not nil")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "clean-exit.json")
	data, err := json.Marshal(pool)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := loadCleanPool(path)
	if err != nil || loaded.Version != 1 {
		t.Fatalf("load = %+v, %v", loaded, err)
	}
	if err := os.WriteFile(path, []byte(`{"version":99,"nodes":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadCleanPool(path); err == nil {
		t.Fatal("unsupported pool version was accepted")
	}
}

func TestSessionAffinity(t *testing.T) {
	if cfg := (config{}); cfg.sessionMinter()("anything") != verifiedSession {
		t.Fatal("default session is not the verified official session")
	}
	if cfg := (config{session: testSession}); cfg.sessionMinter()("a") != testSession {
		t.Fatal("--session was not honored")
	}

	cfg := config{sessionTemplate: "ses_0123456789ab{{conversation}}"}
	if !officialSessionPattern.MatchString(cfg.sessionMinter()("seed")) {
		t.Fatal("session template does not render an official session shape")
	}
	b := &broker{sessions: newSessionAffinity(cfg.sessionMinter())}
	first := []json.RawMessage{json.RawMessage(`{"role":"system","content":"s"}`), json.RawMessage(`{"role":"user","content":"A"}`)}
	later := append(append([]json.RawMessage{}, first...), json.RawMessage(`{"role":"assistant","content":"x"}`), json.RawMessage(`{"role":"user","content":"B"}`))
	other := []json.RawMessage{json.RawMessage(`{"role":"user","content":"different"}`)}

	a := b.sessionFor(http.Header{}, first)
	if !officialSessionPattern.MatchString(a) || !strings.HasPrefix(a, "ses_0123456789ab") {
		t.Fatalf("session = %q", a)
	}
	if b.sessionFor(http.Header{}, later) != a {
		t.Fatal("later turns lost session affinity")
	}
	if b.sessionFor(http.Header{}, other) == a {
		t.Fatal("different conversations share a session")
	}

	header := http.Header{}
	header.Set("x-opencode-session", testSession)
	if got := b.sessionFor(header, first); got != testSession {
		t.Fatalf("official header session = %q", got)
	}
	if headerSession(header) != testSession {
		t.Fatal("header session was not found")
	}
	if sessionKey(header, first) == sessionKey(http.Header{}, first) {
		t.Fatal("header session key collided with a conversation key")
	}
}

func TestCollapseSSE(t *testing.T) {
	sse := strings.Join([]string{
		`data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":7,"model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{"role":"assistant","content":"O"},"finish_reason":null}]}`,
		"",
		`data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":7,"model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{"content":"K"},"finish_reason":null}]}`,
		"",
		`data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":7,"model":"deepseek-v4.1-flash-free","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`,
		"",
		"data: [DONE]",
		"",
	}, "\n")
	collapsed, err := collapseSSE([]byte(sse))
	if err != nil {
		t.Fatal(err)
	}
	var got completionResponse
	if err := json.Unmarshal(collapsed, &got); err != nil {
		t.Fatal(err)
	}
	if got.Object != "chat.completion" || got.ID != "chatcmpl-test" {
		t.Fatalf("response = %+v", got)
	}
	if len(got.Choices) != 1 || got.Choices[0].Message.Content != "OK" || got.Choices[0].FinishReason != "stop" {
		t.Fatalf("choices = %+v", got.Choices)
	}
	if len(got.Usage) == 0 {
		t.Fatal("usage was dropped")
	}
	if _, err := collapseSSE([]byte("data: {broken}\n\n")); err == nil {
		t.Fatal("malformed SSE was collapsed")
	}
}

func TestNoSecretOutput(t *testing.T) {
	const secret = "super-secret-value"
	message := "upstream failed with " + secret + " and proxy http://user:" + secret + "@127.0.0.1:17892"
	clean := redactSecrets(message, secret)
	if strings.Contains(clean, secret) || !strings.Contains(clean, "[redacted]") {
		t.Fatalf("redaction = %q", clean)
	}
	if got := safeEndpoint("http://user:" + secret + "@127.0.0.1:17892"); got != "http://127.0.0.1:17892" {
		t.Fatalf("safe endpoint = %q", got)
	}
	if got := proxyPassword("http://user:" + secret + "@127.0.0.1:17892"); got != secret {
		t.Fatalf("proxy password helper = %q", got)
	}
}

func TestValidateNativeProxy(t *testing.T) {
	valid := []string{
		"http://127.0.0.1:1080",
		"https://user:pass@proxy.example:443",
		"socks5://127.0.0.1:1080",
		"socks5h://proxy.example:1080",
	}
	for _, raw := range valid {
		if err := validateNativeProxy(raw); err != nil {
			t.Fatalf("valid proxy %q rejected: %v", raw, err)
		}
	}
	invalid := []string{
		"",
		"ftp://proxy.example:21",
		"not-a-url",
		"http://",
		"socks5://",
	}
	for _, raw := range invalid {
		if err := validateNativeProxy(raw); err == nil {
			t.Fatalf("invalid proxy %q accepted", raw)
		}
	}
}

// affinityPoolFile writes a pool whose entries stay verified for ttl from a
// fixed clock, so session-pin expiry is deterministic.
func affinityPoolFile(t *testing.T, now time.Time, ttl time.Duration, names ...string) string {
	t.Helper()
	nodes := make(map[string]poolNode, len(names))
	for i, name := range names {
		ip := fmt.Sprintf("10.9.%d.%d", i/250, i%250+1)
		nodes[ip] = poolNode{
			IP:         ip,
			Node:       name,
			Status:     "clean",
			VerifiedAt: now.Add(-time.Minute).UTC().Format(time.RFC3339),
			TTLMs:      int64(ttl / time.Millisecond),
		}
	}
	return testPoolFile(t, nodes)
}

func TestSessionPinAffinityExpiryAndCleanup(t *testing.T) {
	base := time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)
	clock := base
	cfg := testConfig(affinityPoolFile(t, base, 6*time.Hour, "node-a", "node-b"), "")
	selector := &fakeSelector{}
	b := newTestBroker(t, cfg, selector, nil)
	b.now = func() time.Time { return clock }

	ctx := context.Background()
	acquire := func(session string) *nodeLease {
		t.Helper()
		lease, err := b.acquireLeaseFor(ctx, session)
		if err != nil {
			t.Fatalf("acquire lease for %q: %v", session, err)
		}
		return lease
	}
	if pin := b.pins["session-a"]; pin.node != "" {
		t.Fatalf("unexpected pre-existing pin: %+v", pin)
	}

	first := acquire("session-a")
	if first.node.Node != "node-a" {
		t.Fatalf("first node = %q, want node-a", first.node.Node)
	}
	b.releaseLease(first)
	again := acquire("session-a")
	if again.node.Node != "node-a" {
		t.Fatalf("affinity node = %q, want node-a", again.node.Node)
	}
	b.releaseLease(again)
	if _, calls := selector.snapshot(); !reflect.DeepEqual(calls, []string{"node-a"}) {
		t.Fatalf("selector calls = %q, want one pinned selection", calls)
	}
	if pin := b.pins[pinMapKey("session-a", defaultModel)]; pin.node != "node-a" || pin.expiresAt != base.Add(sessionPinTTL) {
		t.Fatalf("pin = %+v", pin)
	}

	// A different session is pinned to whatever exit the broker is on.
	other := acquire("session-b")
	if other.node.Node != "node-a" {
		t.Fatalf("second session node = %q, want node-a", other.node.Node)
	}
	b.releaseLease(other)
	if pin := b.pins[pinMapKey("session-b", defaultModel)]; pin.node != "node-a" {
		t.Fatalf("second session pin = %+v", pin)
	}

	// Retire the shared lease without a failure (as a max-concurrency
	// rotation does), so the next unpinned selection moves to node-b. The
	// pinned sessions must keep their recorded nodes.
	b.selMu.Lock()
	b.retireLocked(b.active)
	b.selMu.Unlock()
	sessionB := acquire("session-b")
	b.selMu.Lock()
	b.retireLocked(b.active)
	b.selMu.Unlock()
	b.releaseLease(sessionB)

	// session-a's pin still names node-a, so it must switch back even though
	// node-b is the current lease and reusable.
	back := acquire("session-a")
	if back.node.Node != "node-a" {
		t.Fatalf("pinned session moved to %q, want node-a", back.node.Node)
	}
	b.releaseLease(back)

	// Advance past the one-hour window: the pin expires, and session-a
	// follows the active exit (node-a is no longer forced) after node-b
	// becomes active for session-b.
	clock = base.Add(sessionPinTTL + time.Minute)
	b.selMu.Lock()
	b.retireLocked(b.active)
	b.selMu.Unlock()
	rebound := acquire("session-b")
	b.releaseLease(rebound)
	if rebound.node.Node != "node-b" {
		t.Fatalf("rotation node = %q, want node-b", rebound.node.Node)
	}
	if _, ok := b.pins["session-a"]; ok {
		// The pin was pruned on acquisition; b's pin was refreshed.
		t.Fatal("expired session-a pin was not pruned")
	}
	expired := acquire("session-a")
	if expired.node.Node != "node-b" {
		t.Fatalf("expired session node = %q, want the active node-b", expired.node.Node)
	}
	b.releaseLease(expired)
	if pin := b.pins[pinMapKey("session-a", defaultModel)]; pin.node != "node-b" || pin.expiresAt != clock.Add(sessionPinTTL) {
		t.Fatalf("refreshed pin = %+v", pin)
	}

	// Failure cleanup: a burned exit drops every session pinned to it.
	failure := acquire("session-a")
	if failure.node.Node != "node-b" {
		t.Fatalf("failure setup node = %q", failure.node.Node)
	}
	b.burnLease(failure, "60")
	b.releaseLease(failure)
	if _, ok := b.pins[pinMapKey("session-a", defaultModel)]; ok {
		t.Fatal("burned node kept a session pin")
	}
	rotated := acquire("session-a")
	if rotated.node.Node == "node-b" {
		t.Fatalf("burned node was still selected: %q", rotated.node.Node)
	}
	// A retired exit (transport failure/5xx) also drops its pins.
	b.retireLease(rotated)
	b.releaseLease(rotated)
	if _, ok := b.pins["session-a"]; ok {
		t.Fatal("retired node kept a session pin")
	}
}

func TestQuotaAndRateClassification(t *testing.T) {
	tests := []struct {
		name  string
		body  string
		quota bool
		rate  bool
	}{
		{"usage_limit", `{"error":{"message":"Free usage limit reached","type":"FreeTierError"}}`, true, false},
		{"quota_word", `{"error":{"message":"Quota exceeded"}}`, true, false},
		{"insufficient_quota", `{"error":{"type":"insufficient_quota","message":"billing"}}`, true, false},
		{"quota_beats_rate", `{"error":{"message":"rate limited while quota is exhausted"}}`, true, false},
		{"rate_limit_message", `{"error":{"message":"Rate limit exceeded"}}`, false, true},
		{"rate_limit_reached", `{"error":{"message":"Rate limit reached for requests"}}`, false, true},
		{"rate_underscore", `{"error":{"type":"rate_limit_exceeded"}}`, false, true},
		{"too_many_requests", `{"error":{"message":"Too many requests"}}`, false, true},
		{"plain_429", `{}`, false, true},
		{"html", `<html>slow down</html>`, false, true},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			quota, rate := classify429([]byte(tt.body))
			if quota != tt.quota || rate != tt.rate {
				t.Fatalf("classify429(%q) = quota=%v rate=%v, want quota=%v rate=%v", tt.body, quota, rate, tt.quota, tt.rate)
			}
		})
	}
}

func TestChatCompletionsQuotaExhaustedRotatesToNextCleanNode(t *testing.T) {
	pool := affinityPoolFile(t, time.Now(), 6*time.Hour, "node-a", "node-b")
	cfg := testConfig(pool, "")
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector, handler: func(node string, _ int, _, _ []byte) (*http.Response, net.Conn, func() bool, error) {
		if node == "node-a" {
			resp := jsonHTTPResponse(http.StatusTooManyRequests, `{"error":{"message":"Free usage limit reached","type":"FreeTierError"}}`)
			resp.Header.Set("Retry-After", "3600")
			return resp, nil, nil, nil
		}
		return sseHTTPResponse("OK"), nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("quota probe"), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"content":"OK"`) {
		t.Fatalf("body = %s", rec.Body.String())
	}
	if calls := dial.callCount(); calls != 2 {
		t.Fatalf("dial attempts = %d, want 2", calls)
	}
	if _, calls := selector.snapshot(); !reflect.DeepEqual(calls, []string{"node-a", "node-b"}) {
		t.Fatalf("selector calls = %q", calls)
	}
	_, quotaUntil, cooldowns, _, _ := b.nodeSnapshot(time.Now())
	if _, ok := quotaUntil["node-a"]; !ok || len(quotaUntil) != 1 || len(cooldowns) != 0 {
		t.Fatalf("quotaUntil=%+v cooldowns=%+v", quotaUntil, cooldowns)
	}
	if got := b.quotaExhausted.Load(); got != 1 {
		t.Fatalf("quota counter = %d", got)
	}
	if got := b.rateLimited.Load(); got != 0 {
		t.Fatalf("rate counter = %d, want 0", got)
	}
	if got := b.upstream429s.Load(); got != 1 {
		t.Fatalf("429 counter = %d", got)
	}
	if got := b.rotations.Load(); got != 1 {
		t.Fatalf("rotation counter = %d, want 1", got)
	}
	var counters map[string]int64
	metrics := perform(b.routes(), http.MethodGet, "/metrics", "", nil)
	if err := json.Unmarshal(metrics.Body.Bytes(), &counters); err != nil {
		t.Fatal(err)
	}
	if counters["upstream_quota_exhausted_total"] != 1 || counters["upstream_rate_limited_total"] != 0 {
		t.Fatalf("metrics = %+v", counters)
	}
}

func TestChatCompletions401ReloadsCredentialOnce(t *testing.T) {
	for _, alwaysReject := range []bool{false, true} {
		name := "reload_succeeds"
		if alwaysReject {
			name = "reload_still_rejected"
		}
		t.Run(name, func(t *testing.T) {
			pool := affinityPoolFile(t, time.Now(), 6*time.Hour, "node-a")
			cfg := testConfig(pool, "")
			cfg.maxAttempts = 2
			selector := &fakeSelector{}
			dial := &fakeDialer{selector: selector, handler: func(_ string, _ int, head, _ []byte) (*http.Response, net.Conn, func() bool, error) {
				if !alwaysReject && strings.Contains(string(head), "Authorization: fresh-credential\r\n") {
					return sseHTTPResponse("OK"), nil, nil, nil
				}
				return jsonHTTPResponse(http.StatusUnauthorized, `{"error":{"message":"rejected"}}`), nil, nil, nil
			}}
			b := newTestBroker(t, cfg, selector, dial.dial)
			var reloads atomic.Int64
			b.reloadCred = func(context.Context) (string, error) {
				reloads.Add(1)
				return "fresh-credential", nil
			}
			rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hello"), map[string]string{"X-Request-Id": "reload-1"})
			if alwaysReject {
				if rec.Code != http.StatusUnauthorized {
					t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
				}
			} else if rec.Code != http.StatusOK {
				t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
			}
			if got := reloads.Load(); got != 1 {
				t.Fatalf("credential reloads = %d, want 1", got)
			}
			if calls := dial.callCount(); calls != 2 {
				t.Fatalf("dial calls = %d, want 2", calls)
			}
			first, second := dial.snapshot()[0], dial.snapshot()[1]
			if !strings.Contains(first.head, "Authorization: test-credential\r\n") {
				t.Fatalf("first request did not use the original credential")
			}
			if !strings.Contains(second.head, "Authorization: fresh-credential\r\n") {
				t.Fatalf("second request did not use the reloaded credential")
			}
			if _, calls := selector.snapshot(); len(calls) != 1 {
				t.Fatalf("selector calls = %q, want the node reused", calls)
			}
			burned, quotaUntil, cooldowns, _, _ := b.nodeSnapshot(time.Now())
			if len(burned) != 0 || len(quotaUntil) != 0 || len(cooldowns) != 0 {
				t.Fatalf("burned=%+v quotaUntil=%+v cooldowns=%+v", burned, quotaUntil, cooldowns)
			}
		})
	}
}

func TestChatCompletionsRateLimitedBoundedRotation(t *testing.T) {
	pool := affinityPoolFile(t, time.Now(), 6*time.Hour, "node-a", "node-b", "node-c")
	cfg := testConfig(pool, "")
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector, handler: func(string, int, []byte, []byte) (*http.Response, net.Conn, func() bool, error) {
		resp := jsonHTTPResponse(http.StatusTooManyRequests, `{"error":{"message":"Rate limit exceeded"}}`)
		resp.Header.Set("Retry-After", "30")
		return resp, nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("rate probe"), nil)
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Retry-After"); got != "30" {
		t.Fatalf("Retry-After = %q", got)
	}
	if calls := dial.callCount(); calls != cfg.maxAttempts {
		t.Fatalf("dial attempts = %d, want bounded %d", calls, cfg.maxAttempts)
	}
	_, quotaUntil, cooldowns, _, _ := b.nodeSnapshot(time.Now())
	if len(quotaUntil) != 0 || len(cooldowns) != cfg.maxAttempts {
		t.Fatalf("quotaUntil=%+v cooldowns=%+v", quotaUntil, cooldowns)
	}
	if got := b.rateLimited.Load(); got != int64(cfg.maxAttempts) {
		t.Fatalf("rate counter = %d", got)
	}
	if got := b.quotaExhausted.Load(); got != 0 {
		t.Fatalf("quota counter = %d, want 0", got)
	}
	if got := b.rotations.Load(); got != 1 {
		t.Fatalf("rotation counter = %d, want one rotation", got)
	}
}

// TestControllerSelectorDecodesLargeGroup guards against the selector poll
// truncating a provider-backed group response whose all list precedes now.
func TestControllerSelectorDecodesLargeGroup(t *testing.T) {
	nodes := make([]string, 20000)
	for i := range nodes {
		nodes[i] = fmt.Sprintf("node-%05d-ss", i)
	}
	var group bytes.Buffer
	group.WriteString(`{"alive":true,"all":`)
	if err := json.NewEncoder(&group).Encode(nodes); err != nil {
		t.Fatal(err)
	}
	group.WriteString(`,"name":"egress-pool","now":"node-19999-ss","type":"Selector"}`)
	if group.Len() <= int(maxErrorBytes) {
		t.Fatalf("test group is %d bytes, want > %d", group.Len(), maxErrorBytes)
	}
	var selected atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/proxies/egress-pool" {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodPut {
			var body struct {
				Name string `json:"name"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Name == "" {
				http.Error(w, "bad selection", http.StatusBadRequest)
				return
			}
			selected.Store(body.Name)
			w.WriteHeader(http.StatusNoContent)
			return
		}
		now, _ := selected.Load().(string)
		if now == "" {
			now = "node-00000-ss"
		}
		_, _ = io.WriteString(w, strings.Replace(group.String(), `"now":"node-19999-ss"`, `"now":"`+now+`"`, 1))
	}))
	defer server.Close()

	selector := &controllerSelector{base: server.URL, client: server.Client()}
	if err := selector.Select(context.Background(), "node-19999-ss"); err != nil {
		t.Fatalf("Select: %v", err)
	}
	if got, _ := selected.Load().(string); got != "node-19999-ss" {
		t.Fatalf("selected = %q", got)
	}
}

// TestOfficialWireFingerprint pins the exact OpenCode 2.5.1 inference request
// the broker emits end to end: constants, header names, values, and order.
// A negative probe rejects every header a real 2.5.1 client never sends.
func TestOfficialWireFingerprint(t *testing.T) {
	if officialUAPath != "opencode/latest/2.5.1/cli" {
		t.Fatalf("official User-Agent = %q", officialUAPath)
	}
	if upstreamHost != "opencode.ai" || upstreamPath != "/inference/openai/v1/chat/completions" {
		t.Fatalf("upstream target = %q %q", upstreamHost, upstreamPath)
	}
	cfg := testConfig(cleanPoolFile(t, time.Now(), "node-a"), "")
	selector := &fakeSelector{}
	dial := &fakeDialer{selector: selector}
	b := newTestBroker(t, cfg, selector, dial.dial)
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	b.rnd = bytes.NewReader(seed)
	// Pin the request id so the middleware does not drain the 32-byte seed
	// before the trace ids are minted; the wire head is what this test pins.
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("fingerprint"),
		map[string]string{"X-Request-Id": "req_fingerprint"})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	calls := dial.snapshot()
	if len(calls) != 1 {
		t.Fatalf("dial calls = %d", len(calls))
	}
	const (
		traceID  = "000102030405060708090a0b0c0d0e0f"
		spanID   = "1011121314151617"
		parentID = "18191a1b1c1d1e1f"
	)
	session := testSession
	want := "POST " + upstreamPath + " HTTP/1.1\r\n" +
		"Authorization: test-credential\r\n" +
		"Content-Encoding: gzip\r\n" +
		"Content-Type: application/json\r\n" +
		"User-Agent: opencode/latest/2.5.1/cli\r\n" +
		"b3: " + traceID + "-" + spanID + "-1-" + parentID + "\r\n" +
		"traceparent: 00-" + traceID + "-" + spanID + "-01\r\n" +
		"x-opencode-client: cli\r\n" +
		"x-opencode-org-id: " + testOrg + "\r\n" +
		"x-opencode-project: " + defaultProjectID + "\r\n" +
		"x-opencode-session: " + session + "\r\n" +
		"x-opencode-session-id: " + session + "\r\n" +
		"x-session-affinity: " + session + "\r\n" +
		"x-session-id: " + session + "\r\n" +
		"Connection: keep-alive\r\n" +
		"Accept: */*\r\n" +
		"Host: opencode.ai\r\n" +
		"Accept-Encoding: gzip, deflate, br, zstd\r\n" +
		"Content-Length: " + fmt.Sprint(len(calls[0].body)) + "\r\n\r\n"
	if calls[0].head != want {
		t.Fatalf("wire head mismatch:\n got %q\nwant %q", calls[0].head, want)
	}
	lower := strings.ToLower(calls[0].head)
	for _, forbidden := range []string{"bearer ", "x-opencode-request", "go-http-client", "ai-sdk/", "sec-fetch", "accept-language"} {
		if strings.Contains(lower, forbidden) {
			t.Fatalf("wire head carries %q: %q", forbidden, calls[0].head)
		}
	}
}

func TestTransportForPerRequestIsolation(t *testing.T) {
	b := &broker{}

	first, err := b.transportFor("socks5://127.0.0.1:1080")
	if err != nil {
		t.Fatalf("transportFor(first): %v", err)
	}
	same, err := b.transportFor("socks5://127.0.0.1:1080")
	if err != nil {
		t.Fatalf("transportFor(same): %v", err)
	}
	if first != same {
		t.Fatalf("same exit must reuse one transport")
	}

	other, err := b.transportFor("socks5://127.0.0.1:1081")
	if err != nil {
		t.Fatalf("transportFor(other): %v", err)
	}
	if first == other {
		t.Fatalf("distinct exits must not share a transport")
	}

	if _, err := b.transportFor("ftp://127.0.0.1:21"); err == nil {
		t.Fatalf("invalid proxy scheme must be rejected before transport creation")
	}

	b.transport = first
	fallback, err := b.transportFor("")
	if err != nil {
		t.Fatalf("transportFor(empty): %v", err)
	}
	if fallback != first {
		t.Fatalf("empty X-Native-Proxy must use the default transport")
	}

	b.transportMu.Lock()
	defer b.transportMu.Unlock()
	if len(b.transports) != 2 {
		t.Fatalf("transport cache size = %d, want 2 (invalid proxy must not be cached)", len(b.transports))
	}
}

func TestTransportForConcurrentDistinctExits(t *testing.T) {
	b := &broker{}
	const n = 24
	ptrs := make([]uintptr, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			transport, err := b.transportFor(fmt.Sprintf("socks5://127.0.0.1:%d", 3000+i))
			if err != nil {
				t.Errorf("transportFor(%d): %v", i, err)
				return
			}
			ptrs[i] = reflect.ValueOf(transport).Pointer()
		}(i)
	}
	wg.Wait()

	seen := map[uintptr]bool{}
	for _, ptr := range ptrs {
		if ptr == 0 {
			t.Fatalf("a concurrent transportFor call failed")
		}
		if seen[ptr] {
			t.Fatalf("two distinct exits shared transport %x", ptr)
		}
		seen[ptr] = true
	}
	b.transportMu.Lock()
	defer b.transportMu.Unlock()
	if len(b.transports) != n || len(b.transportOrder) != n {
		t.Fatalf("cache size = %d/%d, want %d", len(b.transports), len(b.transportOrder), n)
	}
}

func TestDualModelRoutingAndUnknownModelRejected(t *testing.T) {
	now := time.Now()
	poolPath := filepath.Join(t.TempDir(), "clean-v2.json")
	poolDoc := cleanPool{
		Version:   2,
		UpdatedAt: now.UTC().Format(time.RFC3339),
		Nodes: map[string]poolNode{
			"10.0.0.1|" + defaultModel: {IP: "10.0.0.1", Node: "node-ds", Status: "clean", VerifiedAt: now.UTC().Format(time.RFC3339), TTLMs: 3600000, Model: defaultModel},
			"10.0.0.2|" + museModel:    {IP: "10.0.0.2", Node: "node-muse", Status: "clean", VerifiedAt: now.UTC().Format(time.RFC3339), TTLMs: 3600000, Model: museModel},
		},
	}
	raw, _ := json.Marshal(poolDoc)
	if err := os.WriteFile(poolPath, raw, 0o600); err != nil {
		t.Fatal(err)
	}

	selector := &fakeSelector{}
	var seenModels []string
	dial := &fakeDialer{selector: selector, handler: func(node string, _ int, _ []byte, body []byte) (*http.Response, net.Conn, func() bool, error) {
		plain, _, err := decodeBody(body, "gzip")
		if err != nil {
			t.Fatal(err)
		}
		var sent officialBody
		if err := json.Unmarshal(plain, &sent); err != nil {
			t.Fatal(err)
		}
		seenModels = append(seenModels, sent.Model)
		return sseHTTPResponse("ok-" + sent.Model), nil, nil, nil
	}}
	b := newTestBroker(t, testConfig(poolPath, ""), selector, dial.dial)

	// /v1/models lists defaultModel first, then museModel.
	mrec := perform(b.routes(), http.MethodGet, "/v1/models", "", nil)
	if mrec.Code != http.StatusOK {
		t.Fatalf("/v1/models status = %d", mrec.Code)
	}
	var mlist struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(mrec.Body.Bytes(), &mlist); err != nil {
		t.Fatal(err)
	}
	if len(mlist.Data) != 2 || mlist.Data[0].ID != defaultModel || mlist.Data[1].ID != museModel {
		t.Fatalf("/v1/models = %+v", mlist.Data)
	}

	// Unknown model returns 400 with zero upstream calls.
	bad := perform(b.routes(), http.MethodPost, "/v1/chat/completions", `{"model":"does-not-exist","messages":[{"role":"user","content":"hi"}]}`, nil)
	if bad.Code != http.StatusBadRequest {
		t.Fatalf("unknown model status = %d, want 400", bad.Code)
	}
	if len(seenModels) != 0 {
		t.Fatalf("unknown model must not dial upstream; got %v", seenModels)
	}

	// Route deepseek and muse independently.
	rec1 := perform(b.routes(), http.MethodPost, "/v1/chat/completions", `{"model":"`+defaultModel+`","messages":[{"role":"user","content":"hi"}]}`, nil)
	if rec1.Code != http.StatusOK || rec1.Header().Get("X-Native-Node") != "node-ds" {
		t.Fatalf("deepseek status=%d node=%q", rec1.Code, rec1.Header().Get("X-Native-Node"))
	}
	rec2 := perform(b.routes(), http.MethodPost, "/v1/chat/completions", `{"model":"`+museModel+`","messages":[{"role":"user","content":"hi"}]}`, nil)
	if rec2.Code != http.StatusOK || rec2.Header().Get("X-Native-Node") != "node-muse" {
		t.Fatalf("muse status=%d node=%q", rec2.Code, rec2.Header().Get("X-Native-Node"))
	}
	if !reflect.DeepEqual(seenModels, []string{defaultModel, museModel}) {
		t.Fatalf("seenModels = %v", seenModels)
	}
}

func TestRateLimitCooldownRecoversWhileQuotaBurnPersists(t *testing.T) {
	fakeNow := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	poolPath := cleanPoolFile(t, fakeNow, "node-a", "node-b")
	cfg := testConfig(poolPath, "")
	cfg.maxAttempts = 2
	selector := &fakeSelector{}
	attempts := 0
	dial := &fakeDialer{selector: selector, handler: func(node string, _ int, _ []byte, _ []byte) (*http.Response, net.Conn, func() bool, error) {
		attempts++
		if attempts == 1 && node == "node-a" {
			resp := jsonHTTPResponse(http.StatusTooManyRequests, `{"error":{"message":"Rate limit reached for requests"}}`)
			resp.Header.Set("Retry-After", "60")
			return resp, nil, nil, nil
		}
		return sseHTTPResponse("ok-" + node), nil, nil, nil
	}}
	b := newTestBroker(t, cfg, selector, dial.dial)
	b.now = func() time.Time { return fakeNow }

	// First request rate-limits node-a (60s cooldown) and rotates to node-b.
	rec := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hi"), nil)
	if rec.Code != http.StatusOK || rec.Header().Get("X-Native-Node") != "node-b" {
		t.Fatalf("first status=%d node=%q", rec.Code, rec.Header().Get("X-Native-Node"))
	}

	// Advance clock past 60s cooldown: node-a is reusable again (not permanently burned).
	fakeNow = fakeNow.Add(65 * time.Second)
	b.selMu.Lock()
	b.retireLocked(b.active)
	b.lastNode = "node-b"
	b.selMu.Unlock()
	rec2 := perform(b.routes(), http.MethodPost, "/v1/chat/completions", chatBody("hi2"), nil)
	if rec2.Code != http.StatusOK || rec2.Header().Get("X-Native-Node") != "node-a" {
		t.Fatalf("after cooldown expiry expected node-a, got status=%d node=%q", rec2.Code, rec2.Header().Get("X-Native-Node"))
	}

	// Now quota-exhaust node-a: advancing 65s must NOT restore it.
	lease, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	b.burnQuotaLease(lease, defaultModel, "60")
	b.releaseLease(lease)

	fakeNow = fakeNow.Add(65 * time.Second)
	b.selMu.Lock()
	cands, err := b.candidateNodesLocked(defaultModel, fakeNow)
	b.selMu.Unlock()
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range cands {
		if c.Node == "node-a" {
			t.Fatalf("quota-burned node-a must not recover after 65s")
		}
	}
}

func TestQuotaBurnHonorsRetryAfterWithinTTL(t *testing.T) {
	fakeNow := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	poolPath := affinityPoolFile(t, fakeNow, 6*time.Hour, "node-a", "node-b")
	cfg := testConfig(poolPath, "")
	b := newTestBroker(t, cfg, &fakeSelector{}, nil)
	b.now = func() time.Time { return fakeNow }

	lease, err := b.acquireLease(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	b.burnQuotaLease(lease, defaultModel, "3600")
	b.releaseLease(lease)

	candidates := func(now time.Time) []poolNode {
		b.selMu.Lock()
		defer b.selMu.Unlock()
		cands, err := b.candidateNodesLocked(defaultModel, now)
		if err != nil {
			t.Fatal(err)
		}
		return cands
	}
	hasNodeA := func(cands []poolNode) bool {
		for _, c := range cands {
			if c.Node == "node-a" {
				return true
			}
		}
		return false
	}

	if hasNodeA(candidates(fakeNow.Add(30 * time.Minute))) {
		t.Fatalf("node-a recovered well before Retry-After")
	}
	if !hasNodeA(candidates(fakeNow.Add(61 * time.Minute))) {
		t.Fatalf("node-a did not recover after Retry-After elapsed (TTL is 6h)")
	}
}

func TestMultiProxyDirectParallelSessionsAndHealthActiveIPs(t *testing.T) {
	now := time.Now()
	proxyFile := filepath.Join(t.TempDir(), "proxies.txt")
	if err := os.WriteFile(proxyFile, []byte("127.0.0.1:53000\n127.0.0.1:53001\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig(cleanPoolFile(t, now, "unused"), "")
	cfg.proxyFile = proxyFile
	cfg.maxConcurrency = 8

	b := newTestBroker(t, cfg, &fakeSelector{}, nil)
	l1, err := b.acquireLeaseForModel(context.Background(), defaultModel, "header\x00client-a")
	if err != nil {
		t.Fatal(err)
	}
	l2, err := b.acquireLeaseForModel(context.Background(), defaultModel, "header\x00client-b")
	if err != nil {
		b.releaseLease(l1)
		t.Fatal(err)
	}
	defer b.releaseLease(l1)
	defer b.releaseLease(l2)

	if l1.node.Node == l2.node.Node {
		t.Fatalf("distinct concurrent sessions collided on %q", l1.node.Node)
	}
	hrec := perform(b.routes(), http.MethodGet, "/healthz", "", nil)
	if hrec.Code != http.StatusOK {
		t.Fatalf("/healthz status = %d", hrec.Code)
	}
	var health struct {
		ActiveIPs         int64          `json:"active_ips"`
		TargetIPs         int            `json:"target_ips"`
		CleanNodesByModel map[string]int `json:"clean_nodes_by_model"`
	}
	if err := json.Unmarshal(hrec.Body.Bytes(), &health); err != nil {
		t.Fatal(err)
	}
	if health.ActiveIPs != 2 || health.TargetIPs != 20 {
		t.Fatalf("health active_ips=%d target_ips=%d, want 2 and 20", health.ActiveIPs, health.TargetIPs)
	}
	if health.CleanNodesByModel[defaultModel] != 2 || health.CleanNodesByModel[museModel] != 2 {
		t.Fatalf("clean_nodes_by_model = %+v", health.CleanNodesByModel)
	}

	// Repeat acquisition for client-a stays pinned to l1's node.
	l1Again, err := b.acquireLeaseForModel(context.Background(), defaultModel, "header\x00client-a")
	if err != nil {
		t.Fatal(err)
	}
	defer b.releaseLease(l1Again)
	if l1Again.node.Node != l1.node.Node {
		t.Fatalf("client-a moved from %q to %q", l1.node.Node, l1Again.node.Node)
	}
}
