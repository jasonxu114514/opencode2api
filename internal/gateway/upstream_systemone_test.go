package gateway

import (
	"testing"

	"opencode2api/internal/identity"
	wire "opencode2api/internal/protocol"
)

func TestUpstreamRequestSystemOneEndpoint(t *testing.T) {
	cases := []struct {
		name string
		base string
		want string
	}{
		{"zen base", "https://opencode.ai/zen", "https://opencode.ai/inference/systemone/v1/systemone"},
		{"go base", "https://opencode.ai/zen/go", "https://opencode.ai/inference/systemone/v1/systemone"},
		{"inference base", "https://opencode.ai/inference", "https://opencode.ai/inference/systemone/v1/systemone"},
		{"systemone v1 base", "https://opencode.ai/inference/systemone/v1", "https://opencode.ai/inference/systemone/v1/systemone"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := upstreamRequest(t.Context(), tc.base, wire.SystemOne, []byte(`{}`), identity.RequestIDs{}, "test-key")
			if err != nil {
				t.Fatalf("upstreamRequest: %v", err)
			}
			if got := req.URL.String(); got != tc.want {
				t.Fatalf("endpoint = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestUpstreamRequestExistingRoutesUnchanged(t *testing.T) {
	cases := []struct {
		name     string
		base     string
		protocol wire.Protocol
		want     string
	}{
		{"zen chat", "https://opencode.ai/zen", wire.Chat, "https://opencode.ai/zen/v1/chat/completions"},
		{"inference chat", "https://opencode.ai/inference", wire.Chat, "https://opencode.ai/inference/openai/v1/chat/completions"},
		{"go chat", "https://opencode.ai/zen/go", wire.Chat, "https://opencode.ai/zen/go/v1/chat/completions"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req, err := upstreamRequest(t.Context(), tc.base, tc.protocol, []byte(`{}`), identity.RequestIDs{}, "test-key")
			if err != nil {
				t.Fatalf("upstreamRequest: %v", err)
			}
			if got := req.URL.String(); got != tc.want {
				t.Fatalf("endpoint = %q, want %q", got, tc.want)
			}
		})
	}
}
