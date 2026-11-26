package gateway

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"opencode2api/internal/config"
	"opencode2api/internal/freequota"
	"opencode2api/internal/identity"
	modelcatalog "opencode2api/internal/models"
	wire "opencode2api/internal/protocol"
	"opencode2api/internal/warpdocker"
)

// recordingTransport counts the attempts carried by one exit's client.
type recordingTransport struct {
	hits *atomic.Int64
	base http.RoundTripper
}

func (t *recordingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	t.hits.Add(1)
	return t.base.RoundTrip(req)
}

// newDrainLane builds a two-exit anonymous lane whose exits are all benched
// for free-test-model, behind one upstream server. It returns the gateway, the
// route, the request identity and each exit's attempt counter.
func newDrainLane(t *testing.T, rawBody []byte, upstreamStatus int, upstreamBody []byte) (*Gateway, modelcatalog.Route, identity.RequestIDs, map[string]*atomic.Int64) {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(upstreamStatus)
		_, _ = w.Write(upstreamBody)
	}))
	t.Cleanup(upstream.Close)

	cfg := config.WarpDockerConfig{Count: 1, PortBase: 10800}
	manager := warpdocker.New(warpdocker.Options{Config: cfg, Runner: noDockerRunner{}})
	transports := &proxyTransports{}
	hits := make(map[string]*atomic.Int64)
	for _, name := range []string{cfg.ProxyURL(1), cfg.ProxyURL(2)} {
		counter := &atomic.Int64{}
		hits[name] = counter
		proxy := &proxyTransport{
			name:   name,
			client: &http.Client{Transport: &recordingTransport{hits: counter, base: http.DefaultTransport}},
			bun:    &http.Client{Transport: &recordingTransport{hits: counter, base: http.DefaultTransport}},
		}
		proxy.healthy.Store(true)
		transports.items = append(transports.items, proxy)
	}
	g := &Gateway{
		catalog:    modelcatalog.Catalog(config.TierZen, nil),
		freeQuota:  freequota.Open("", freequota.Options{AssumedDailyLimit: 200}),
		warpDocker: manager,
		transports: transports,
		anonymous:  anonymousPool(true, transports, 0, anonymousBackoff{}),
		logger:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
	g.cfg.Upstream.Anonymous = upstream.URL
	for name := range hits {
		g.freeQuota.Record(freequota.Event{Egress: name, Model: "free-test-model", Status: http.StatusTooManyRequests, Body: freeLimitBody})
	}
	route := modelcatalog.Route{ID: "free-test-model", Tier: config.TierZen, Protocol: wire.Chat}
	ids := identity.RequestIDs{Session: "drain-session", Request: "drain-request"}
	return g, route, ids, hits
}

func totalHits(hits map[string]*atomic.Int64) int64 {
	var total int64
	for _, counter := range hits {
		total += counter.Load()
	}
	return total
}

// When every exit is benched the lane still makes one real attempt through
// the session's preferred exit instead of answering the synthetic drained 429:
// a 200 there clears the bench and unblocks the relay.
func TestDrainedExitGetsOneLastResortAttempt(t *testing.T) {
	rawBody := []byte(`{"model":"free-test-model","messages":[{"role":"user","content":"hello"}]}`)
	g, route, ids, hits := newDrainLane(t, rawBody, http.StatusOK, []byte(`{"choices":[]}`))

	cursor := g.anonymous.CursorForOffset(ids.Session, 0)
	node := cursor.Next()
	if node == nil {
		t.Fatal("the lane has no preferred exit")
	}
	preferred := node.proxy.name

	resp, err, attempts := g.doAnonymousUpstream(context.Background(), route, map[config.Tier][]byte{config.TierZen: rawBody}, ids, 0)
	if err != nil {
		t.Fatalf("err = %v, want the upstream answer instead of a drained error", err)
	}
	if attempts != 1 {
		t.Fatalf("attempts = %d, want exactly 1", attempts)
	}
	if resp == nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("resp = %v, want the upstream 200", resp)
	}
	defer resp.Body.Close()
	for name, counter := range hits {
		want := int64(0)
		if name == preferred {
			want = 1
		}
		if got := counter.Load(); got != want {
			t.Fatalf("exit %s attempts = %d, want %d (preferred %s)", name, got, want, preferred)
		}
	}
}

// The drain bypass is for agent traffic: a title request keeps the old path,
// so its fallback is synthesized without an upstream attempt.
func TestDrainedTitleRequestKeepsTheOldPath(t *testing.T) {
	rawBody := []byte(`{"messages":[{"role":"user","content":"generate a title for this conversation\nWaveli"}]}`)
	g, route, ids, hits := newDrainLane(t, rawBody, http.StatusOK, []byte(`{}`))

	resp, _, attempts := g.doAnonymousUpstream(context.Background(), route, map[config.Tier][]byte{config.TierZen: rawBody}, ids, 0)
	if attempts > 1 {
		t.Fatalf("attempts = %d, want at most 1 for a title request", attempts)
	}
	if total := totalHits(hits); total != 0 {
		t.Fatalf("upstream attempts = %d, want 0: the title path must not take the bypass", total)
	}
	if resp != nil {
		resp.Body.Close()
	}
}
