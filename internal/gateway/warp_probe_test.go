package gateway

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"testing"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/freequota"
	"opencode2api/internal/identity"
	modelcatalog "opencode2api/internal/models"
	"opencode2api/internal/warpdocker"
)

var errNoDocker = errors.New("docker unavailable")

type noDockerRunner struct{}

func (noDockerRunner) Output(context.Context, ...string) ([]byte, error) {
	return nil, errNoDocker
}

func (noDockerRunner) Run(context.Context, ...string) error { return errNoDocker }

var freeLimitBody = []byte(`{"error":{"message":"Free usage limit reached.","type":"FreeUsageLimitError"}}`)

func warpRelayTestManager() (*warpdocker.Manager, string) {
	cfg := config.WarpDockerConfig{Count: 1, PortBase: 10800}
	return warpdocker.New(warpdocker.Options{Config: cfg, Runner: noDockerRunner{}}), cfg.ProxyURL(1)
}

func relaySuspect(manager *warpdocker.Manager) bool {
	statuses := manager.Relays(context.Background())
	return len(statuses) == 1 && statuses[0].Suspect
}

func TestWarpProbeModelUsesCandidateEgress(t *testing.T) {
	tracker := freequota.Open("", freequota.Options{})
	tracker.Record(freequota.Event{Egress: "old-egress", Model: "old-drained-model", Status: http.StatusTooManyRequests, Body: freeLimitBody})
	tracker.Record(freequota.Event{Egress: "candidate-egress", Model: "candidate-drained-model", Status: http.StatusTooManyRequests, Body: freeLimitBody})

	if got := probeModelForEgress(nil, tracker, "old-egress"); got != "old-drained-model" {
		t.Fatalf("probe model for old egress = %q, want %q", got, "old-drained-model")
	}
	if got := probeModelForEgress(nil, tracker, "candidate-egress"); got != "candidate-drained-model" {
		t.Fatalf("probe model for candidate egress = %q, want %q (not old egress model)", got, "candidate-drained-model")
	}
}

// A probe-marked request must be invisible to both freequota and the relay
// bookkeeping, or the probe's own 429 would confirm itself.
func TestWarpProbeRequestIsNotRecorded(t *testing.T) {
	manager, proxyURL := warpRelayTestManager()
	g := &Gateway{
		catalog:    modelcatalog.Catalog(config.TierZen, nil),
		freeQuota:  freequota.Open("", freequota.Options{AssumedDailyLimit: 200}),
		warpDocker: manager,
	}
	route := modelcatalog.Route{ID: "free-test-model"}
	proxy := &proxyTransport{name: proxyURL}
	ok := func(status int, body []byte) *http.Response {
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(body))}
	}

	g.recordUpstreamAttempt(WithWarpProbe(context.Background()), route, identity.RequestIDs{}, 0, "", "", false, proxy, ok(http.StatusOK, nil), nil, 0)
	if used := g.freeQuota.Snapshot().TotalUsed; used != 0 {
		t.Fatalf("probe usage = %d, want 0", used)
	}

	// A pre-existing bench for (egress, model) must not survive a probe that
	// got a 2xx: that answer proves the exit still serves the model.
	g.freeQuota.Record(freequota.Event{Egress: proxyURL, Model: route.ID, Status: http.StatusTooManyRequests, Body: freeLimitBody})
	if !g.exitDrained(proxy, route.ID) {
		t.Fatal("expected a pre-existing bench for the probe model")
	}
	g.recordUpstreamAttempt(WithWarpProbe(context.Background()), route, identity.RequestIDs{}, 0, "", "", false, proxy, ok(http.StatusOK, nil), nil, 0)
	if g.exitDrained(proxy, route.ID) {
		t.Fatal("a probe 2xx must clear the bench for that egress and model")
	}

	quota := ok(http.StatusTooManyRequests, freeLimitBody)
	g.recordUpstreamAttempt(WithWarpProbe(context.Background()), route, identity.RequestIDs{}, 0, "", "", false, proxy, quota, nil, 0)
	if relaySuspect(manager) {
		t.Fatal("probe 429 marked its own relay suspect")
	}

	g.recordUpstreamAttempt(context.Background(), route, identity.RequestIDs{}, 0, "", "", false, proxy, ok(http.StatusTooManyRequests, freeLimitBody), nil, 0)
	if !relaySuspect(manager) {
		t.Fatal("a real quota 429 did not mark the relay suspect")
	}
}

// The usage lookup matches on the plain relay URL, so it must survive
// RedactURL unchanged.
func TestWarpRelayProxyURLSurvivesRedaction(t *testing.T) {
	proxyURL := (config.WarpDockerConfig{Count: 1, PortBase: 10800}).ProxyURL(1)
	if got := config.RedactURL(proxyURL); got != proxyURL {
		t.Fatalf("RedactURL(%q) = %q, want it unchanged", proxyURL, got)
	}
	controller := &RuntimeController{freeQuota: freequota.Open("", freequota.Options{AssumedDailyLimit: 200})}
	controller.freeQuota.Record(freequota.Event{Egress: proxyURL, Status: http.StatusOK})
	if usage := controller.warpUsage(proxyURL); usage.Used != 1 || usage.Limit != 0 || usage.Exhausted {
		t.Fatalf("warpUsage = %+v, want used 1 and no learned floor", usage)
	}
	if usage := controller.warpUsage("socks5h://127.0.0.1:9"); usage != (warpdocker.Usage{}) {
		t.Fatalf("warpUsage(absent) = %+v, want zero", usage)
	}
	// The assumed default is a console hint, not an allowance: only a genuine
	// daily refusal teaches the floor, and it is the accepted count at that
	// moment even when it is below the assumed default.
	now := time.Now().UTC()
	midnight := time.Date(now.Year(), now.Month(), now.Day()+1, 0, 0, 0, 0, time.UTC)
	controller.freeQuota.Record(freequota.Event{
		Egress: proxyURL, Status: http.StatusTooManyRequests, Body: freeLimitBody, RetryAfter: midnight.Sub(now),
	})
	if usage := controller.warpUsage(proxyURL); usage.Limit != 1 || !usage.Exhausted {
		t.Fatalf("warpUsage after daily refusal = %+v, want learned floor 1 and exhausted", usage)
	}
}

// A free-limit refusal must bench that exit for that model only, so failover
// stops walking drained IPs with one identity while another model on the same
// exit stays usable.
func TestQuotaRefusalBenchesTheExitForThatModel(t *testing.T) {
	manager, proxyURL := warpRelayTestManager()
	g := &Gateway{
		catalog:    modelcatalog.Catalog(config.TierZen, nil),
		freeQuota:  freequota.Open("", freequota.Options{AssumedDailyLimit: 200}),
		warpDocker: manager,
	}
	route := modelcatalog.Route{ID: "free-test-model"}
	proxy := &proxyTransport{name: proxyURL}
	quota := &http.Response{StatusCode: http.StatusTooManyRequests, Header: make(http.Header), Body: io.NopCloser(bytes.NewReader(freeLimitBody))}

	g.recordUpstreamAttempt(context.Background(), route, identity.RequestIDs{}, 0, "", "", false, proxy, quota, nil, 0)

	if !g.exitDrained(proxy, "free-test-model") {
		t.Fatal("the refused model was not benched on that exit")
	}
	if g.exitDrained(proxy, "another-free-model") {
		t.Fatal("a different model on the same exit must not be benched")
	}
}

// After a re-key the tracker holds a scope under the relay's new egress while
// a stale proxy-labelled row from before the discovery may still exist. The
// lookup must prefer the current identity, or the pool's quota column keeps
// showing the relay's old numbers.
func TestWarpUsageResolvesTheCurrentEgressFirst(t *testing.T) {
	scopes := []freequota.Scope{
		{Egress: "socks5h://127.0.0.1:10801", Used: 169},
		{Egress: "2001:db8::9", Used: 2, Limit: 80, LimitSource: "learned", Exhausted: true},
	}
	usage, ok := usageForScope(scopes, "2001:db8::9")
	if !ok || usage.Used != 2 || usage.Limit != 80 || !usage.Exhausted {
		t.Fatalf("usageForScope(egress) = %+v ok=%v, want the egress-keyed scope", usage, ok)
	}
	// Before discovery the manager reports no identity, so the proxy label is
	// the only key and must still find the legacy row.
	usage, ok = usageForScope(scopes, "socks5h://127.0.0.1:10801")
	if !ok || usage.Used != 169 || usage.Limit != 0 {
		t.Fatalf("usageForScope(proxy) = %+v ok=%v, want the legacy proxy row", usage, ok)
	}
	if usage, ok := usageForScope(scopes, "socks5h://127.0.0.1:9"); ok {
		t.Fatalf("usageForScope(absent) = %+v, want no match", usage)
	}
}

func transportFailureGateway(t *testing.T) (*Gateway, string) {
	t.Helper()
	manager, proxyURL := warpRelayTestManager()
	return &Gateway{
		catalog:    modelcatalog.Catalog(config.TierZen, nil),
		freeQuota:  freequota.Open("", freequota.Options{AssumedDailyLimit: 200}),
		warpDocker: manager,
	}, proxyURL
}

func TestTransportFailureMarksRelaySuspect(t *testing.T) {
	g, proxyURL := transportFailureGateway(t)
	route := modelcatalog.Route{ID: "free-test-model"}
	proxy := &proxyTransport{name: proxyURL}
	err := errors.New("dial tcp 127.0.0.1:10801: connect: connection refused")

	for i := 0; i < 3; i++ {
		g.recordUpstreamAttempt(context.Background(), route, identity.RequestIDs{}, i, "", "", false, proxy, nil, err, 0)
	}
	if !relaySuspect(g.warpDocker) {
		t.Fatal("transport failures did not mark the relay suspect")
	}
}

func TestWarpProbeTransportErrorDoesNotMarkRelay(t *testing.T) {
	g, proxyURL := transportFailureGateway(t)
	route := modelcatalog.Route{ID: "free-test-model"}
	proxy := &proxyTransport{name: proxyURL}
	err := errors.New("dial tcp 127.0.0.1:10801: connect: connection refused")

	for i := 0; i < 3; i++ {
		g.recordUpstreamAttempt(WithWarpProbe(context.Background()), route, identity.RequestIDs{}, i, "", "", false, proxy, nil, err, 0)
	}
	if relaySuspect(g.warpDocker) {
		t.Fatal("probe transport errors fed the failure counter")
	}
}
