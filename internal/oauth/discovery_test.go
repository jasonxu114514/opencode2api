package oauth

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"opencode2api/internal/protocol"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func TestGoDiscoveryRequestsFreshWorkspaceRoutes(t *testing.T) {
	credential := Credential{AccessToken: "test-access", RefreshToken: "test-refresh", ExpiresAt: time.Now().Add(time.Hour), OrganizationID: "wrk_test"}
	client := NewClient(&http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.Method != http.MethodGet || r.URL.Host != "opencode.ai" || r.URL.Path != "/console/api/v2/config" || r.Header.Get("x-org-id") != "wrk_test" {
			t.Fatal("expected a workspace-scoped Console config request")
		}
		body := `{"providers":{}}`
		if r.URL.Query().Get("fresh") == "true" {
			body = `{"providers":{
				"opencode-go":{"package":"@ai-sdk/openai-compatible","settings":{"baseURL":"https://opencode.ai/zen/go/v1"},"models":{
					"chat":{},"disabled":{"disabled":true},
					"messages":{"package":"@opencode/ai/providers/anthropic","settings":{"baseURL":"https://opencode.ai/inference/go/anthropic"}}}},
				"opencode":{"package":"@ai-sdk/openai","settings":{"baseURL":"https://opencode.ai/inference/openai/v1"},"models":{"paid":{}}}
			}}`
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})})
	routes, err := client.Discover(context.Background(), credential)
	if err != nil {
		t.Fatal(err)
	}
	if len(routes) != 2 || routes["chat"].Protocol != protocol.Chat || routes["messages"].Protocol != protocol.Anthropic {
		t.Fatalf("unexpected Go routes: %+v", routes)
	}
	if err := (Connection{Credential: credential, Routes: routes}).Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestOfficialGoAliasesRemainPlanScoped(t *testing.T) {
	for _, path := range []string{"/zen/go", "/zen/go/v1/"} {
		raw := "https://opencode.ai" + path
		base, ok := normalizeBaseForPlan(raw, protocol.Chat, PlanGo)
		if !ok || base != "https://opencode.ai/zen/go" {
			t.Errorf("Go alias %q was not normalized", path)
		}
		if _, ok := normalizeBaseForPlan(raw, protocol.Chat, PlanZen); ok {
			t.Errorf("Go alias %q accepted for PAYG", path)
		}
	}
}

func TestGoUsageRequiresWorkspaceAndDoesNotFollowRedirects(t *testing.T) {
	calls := 0
	client := NewClient(&http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		calls++
		if calls > 1 {
			t.Fatal("usage followed a redirect")
		}
		return &http.Response{StatusCode: http.StatusFound, Header: http.Header{"Location": {"/other"}}, Body: http.NoBody}, nil
	})})
	credential := Credential{AccessToken: "test-access", RefreshToken: "test-refresh", ExpiresAt: time.Now().Add(time.Hour)}
	if _, err := client.GoUsage(context.Background(), credential); err == nil || calls != 0 {
		t.Fatal("usage requires a selected workspace")
	}
	credential.OrganizationID = "wrk_test"
	if _, err := client.GoUsage(context.Background(), credential); err == nil || calls != 1 {
		t.Fatal("unexpected redirect handling")
	}
}
