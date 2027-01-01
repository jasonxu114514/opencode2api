package gateway

import (
	"context"
	"net/http"
	"testing"

	"opencode2api/internal/config"
	"opencode2api/internal/models"
	wire "opencode2api/internal/protocol"
	"opencode2api/internal/warp"
)

func testWARPGateway(excluded ...string) *Gateway {
	return &Gateway{
		warp:    &warp.Pool{},
		catalog: models.Catalog(config.TierZen, nil),
		cfg:     config.Config{Warp: config.WarpConfig{ExcludeModels: excluded}},
	}
}

func TestUsesWARPExcludesConfiguredModel(t *testing.T) {
	g := testWARPGateway("subq-savant-1.4-free")
	if g.usesWARP("subq-savant-1.4-free", config.TierZen, false, wire.Chat) {
		t.Fatal("configured model must not use WARP")
	}
	if !g.usesWARP("another-free-model", config.TierZen, false, wire.Chat) {
		t.Fatal("unlisted free model should still use WARP")
	}
}

func TestBypassWARPOnForbiddenMarksAndRetriesWithoutWARP(t *testing.T) {
	g := testWARPGateway()
	g.warpProxyOn403 = true
	if !g.bypassWARPOnForbidden(context.Background(), "subq-savant-1.4-free", &http.Response{StatusCode: http.StatusForbidden}) {
		t.Fatal("403 from WARP should trigger bypass")
	}
	if g.usesWARP("subq-savant-1.4-free", config.TierZen, false, wire.Chat) {
		t.Fatal("model should be excluded from WARP after a 403")
	}
	if g.bypassWARPOnForbidden(context.Background(), "other-free", &http.Response{StatusCode: http.StatusTooManyRequests}) {
		t.Fatal("non-403 responses must not trigger bypass")
	}
}

func TestBypassWARPOnForbiddenDisabledByDefault(t *testing.T) {
	g := testWARPGateway()
	if g.bypassWARPOnForbidden(context.Background(), "subq-savant-1.4-free", &http.Response{StatusCode: http.StatusForbidden}) {
		t.Fatal("bypass must stay off when the environment flag is disabled")
	}
	if !g.usesWARP("subq-savant-1.4-free", config.TierZen, false, wire.Chat) {
		t.Fatal("model should stay on WARP when adaptive bypass is disabled")
	}
}

func TestWarpProxyOn403FromEnv(t *testing.T) {
	cases := []struct {
		value string
		want  bool
	}{
		{"true", true},
		{"1", true},
		{"TRUE", true},
		{"false", false},
		{"0", false},
		{"", false},
		{"invalid", false},
	}
	for _, tc := range cases {
		t.Run(tc.value, func(t *testing.T) {
			t.Setenv("OPENCODE_WARP_PROXY_ON_403", tc.value)
			if got := warpProxyOn403FromEnv(); got != tc.want {
				t.Fatalf("warpProxyOn403FromEnv() = %v, want %v", got, tc.want)
			}
		})
	}
}
