package admin

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/oauth"
)

type quotaFixture struct {
	t      *testing.T
	cfg    config.Config
	calls  int
	status int
}

func (f *quotaFixture) Config() config.Config { return f.cfg }

func (f *quotaFixture) ResolveOAuth(_ context.Context, tiers ...config.Tier) (*oauth.Connection, error) {
	if len(tiers) != 1 || tiers[0] != config.TierGo {
		f.t.Error("quota must only resolve Go")
	}
	current := *f.cfg.GoOAuth
	current.Credential.AccessToken = "refreshed-test-access"
	return &current, nil
}

func (f *quotaFixture) RoundTrip(r *http.Request) (*http.Response, error) {
	f.calls++
	if r.Method != http.MethodGet || r.URL.String() != "https://opencode.ai/zen/go/v1/usage" ||
		r.Header.Get("Authorization") != "Bearer refreshed-test-access" ||
		r.Header.Get("x-opencode-org-id") != f.cfg.GoOAuth.Credential.OrganizationID || r.Header.Get("x-org-id") != "" {
		f.t.Error("unexpected Go usage request")
	}
	body := `{"usage":{
		"rolling":{"status":"ok","percent":34,"resetsAt":"2026-10-01T01:00:00Z"},
		"weekly":{"status":"ok","percent":4,"resetsAt":"2026-10-06T00:00:00Z"},
		"monthly":{"status":"rate-limited","percent":100,"resetsAt":"2026-10-31T00:00:00Z"}}}`
	if f.status != 200 {
		body = "private-upstream-detail"
	}
	return &http.Response{StatusCode: f.status, Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestGoOAuthQuotaUsesOnlyConnectedWorkspace(t *testing.T) {
	fixture := &quotaFixture{t: t, status: 200}
	fixture.cfg.Upstream.Go = "https://manual.invalid"
	fixture.cfg.GoKeys = []string{"manual-test-key"}
	fixture.cfg.GoOAuth = &oauth.Connection{Credential: oauth.Credential{
		AccountID: "test-account", OrganizationID: "wrk_one", AccessToken: "test-access", RefreshToken: "test-refresh", ExpiresAt: time.Now().Add(time.Hour),
	}}
	server := &Server{oauthClient: oauth.NewClient(&http.Client{Transport: fixture})}
	read := func() quotaAccount {
		t.Helper()
		accounts, source, _ := server.quotaAccounts(context.Background(), fixture)
		if len(accounts) != 1 || accounts[0].Display != "Go OAuth" || source != "" {
			t.Fatal("expected only the Go OAuth account")
		}
		data, err := json.Marshal(accounts)
		if err != nil || strings.Contains(string(data), "private-upstream-detail") || strings.Contains(string(data), "test-access") {
			t.Fatal("unexpected quota response data")
		}
		return accounts[0]
	}
	// Multiple open tabs should share one upstream query.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			accounts, _, _ := server.quotaAccounts(context.Background(), fixture)
			if len(accounts) != 1 || accounts[0].Status != "ok" {
				t.Error("missing shared quota result")
			}
		}()
	}
	wg.Wait()
	first := read()
	if first.Status != "ok" || len(first.Windows) != 3 || first.Windows["rolling"].RemainingPercent != 66 ||
		first.Windows["weekly"].RemainingPercent != 96 || first.Windows["monthly"].Status != "rate-limited" {
		t.Fatal("missing OAuth usage windows")
	}
	if fixture.calls != 1 {
		t.Fatal("repeated quota read missed cache")
	}
	for id, entry := range server.quotaCache {
		entry.Expires = time.Time{}
		server.quotaCache[id] = entry
	}
	fixture.status = 429
	if got := read(); got.Status != "stale" || got.Windows["rolling"].RemainingPercent != 66 {
		t.Fatal("failed refresh lost previous workspace readings")
	}
	fixture.cfg.GoOAuth.Credential.OrganizationID = "wrk_two"
	fixture.status = 403
	if got := read(); got.ID == first.ID || got.Status != "unavailable" || got.Windows != nil || got.Error == "" {
		t.Fatal("unsubscribed workspace inherited stale usage")
	}
	fixture.cfg.GoOAuth.NeedsLogin = true
	if got := read(); got.Windows != nil || got.Status != "unavailable" || fixture.calls != 3 {
		t.Fatal("re-login should not fetch or reuse usage")
	}
}
