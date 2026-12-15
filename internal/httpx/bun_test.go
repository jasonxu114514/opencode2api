package httpx

import (
	"net/http"
	"strings"
	"testing"
)

func TestV2UserAgent(t *testing.T) {
	if got, want := V2UserAgent(), "opencode/latest/2.5.1/cli"; got != want {
		t.Fatalf("V2UserAgent() = %q, want %q", got, want)
	}
}

// TestBunRequestHeadOfficialOrder pins the request head of the verified raw
// OpenCode 2.5.1 inference request: every header, its spelling, and its
// position, with fetch's own headers appended after the caller's fields.
func TestBunRequestHeadOfficialOrder(t *testing.T) {
	const (
		traceID  = "abababababababababababababababab"
		spanID   = "cdcdcdcdcdcdcdcd"
		parentID = "efefefefefefefef"
		org      = "org_test"
		project  = "0123456789abcdef0123456789abcdef01234567"
		session  = "ses_test"
	)
	req, err := http.NewRequest(http.MethodPost, "https://opencode.ai/inference/openai/v1/chat/completions", nil)
	if err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"Authorization":         "test-credential",
		"Content-Encoding":      "gzip",
		"Content-Type":          "application/json",
		"User-Agent":            "opencode/latest/2.5.1/cli",
		"b3":                    traceID + "-" + spanID + "-1-" + parentID,
		"traceparent":           "00-" + traceID + "-" + spanID + "-01",
		"x-opencode-client":     "cli",
		"x-opencode-org-id":     org,
		"x-opencode-project":    project,
		"x-opencode-session":    session,
		"x-opencode-session-id": session,
		"x-session-affinity":    session,
		"x-session-id":          session,
	} {
		req.Header.Set(name, value)
	}

	body := make([]byte, 1234)
	head, decompress, err := bunRequestHead(req, body)
	if err != nil {
		t.Fatal(err)
	}
	want := strings.Join([]string{
		"POST /inference/openai/v1/chat/completions HTTP/1.1",
		"Authorization: test-credential",
		"Content-Encoding: gzip",
		"Content-Type: application/json",
		"User-Agent: opencode/latest/2.5.1/cli",
		"b3: " + traceID + "-" + spanID + "-1-" + parentID,
		"traceparent: 00-" + traceID + "-" + spanID + "-01",
		"x-opencode-client: cli",
		"x-opencode-org-id: " + org,
		"x-opencode-project: " + project,
		"x-opencode-session: " + session,
		"x-opencode-session-id: " + session,
		"x-session-affinity: " + session,
		"x-session-id: " + session,
		"Connection: keep-alive",
		"Accept: */*",
		"Host: opencode.ai",
		"Accept-Encoding: gzip, deflate, br, zstd",
		"Content-Length: 1234",
	}, "\r\n") + "\r\n\r\n"
	if string(head) != want {
		t.Fatalf("request head mismatch:\n got %q\nwant %q", head, want)
	}
	if !decompress {
		t.Fatal("decompress = false, want true for the added Accept-Encoding")
	}
	lower := strings.ToLower(string(head))
	if strings.Contains(lower, "bearer") || strings.Contains(lower, "x-opencode-request") {
		t.Fatal("request head carries a header the official client never sends")
	}
}

func TestBunRequestHeadWithoutBody(t *testing.T) {
	tests := []struct {
		name   string
		method string
		url    string
		line   string
	}{
		{
			name:   "get",
			method: http.MethodGet,
			url:    "https://opencode.ai/zen/v1/models?limit=10",
			line:   "GET /zen/v1/models?limit=10 HTTP/1.1",
		},
		{
			name:   "post_without_body",
			method: http.MethodPost,
			url:    "https://opencode.ai/inference/openai/v1/chat/completions",
			line:   "POST /inference/openai/v1/chat/completions HTTP/1.1",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequest(tt.method, tt.url, nil)
			if err != nil {
				t.Fatal(err)
			}
			head, decompress, err := bunRequestHead(req, nil)
			if err != nil {
				t.Fatal(err)
			}
			want := tt.line + "\r\n" +
				"Connection: keep-alive\r\n" +
				"User-Agent: Bun/" + v1BunVersion + "\r\n" +
				"Accept: */*\r\n" +
				"Host: opencode.ai\r\n" +
				"Accept-Encoding: gzip, deflate, br, zstd\r\n\r\n"
			if string(head) != want {
				t.Fatalf("request head mismatch:\n got %q\nwant %q", head, want)
			}
			if !decompress {
				t.Fatal("decompress = false, want true for the added Accept-Encoding")
			}
		})
	}
}

func TestBunRequestHeadEmptyBody(t *testing.T) {
	req, err := http.NewRequest(http.MethodPost, "https://opencode.ai/inference/openai/v1/chat/completions", nil)
	if err != nil {
		t.Fatal(err)
	}
	head, _, err := bunRequestHead(req, []byte{})
	if err != nil {
		t.Fatal(err)
	}
	want := "POST /inference/openai/v1/chat/completions HTTP/1.1\r\n" +
		"Connection: keep-alive\r\n" +
		"User-Agent: Bun/" + v1BunVersion + "\r\n" +
		"Accept: */*\r\n" +
		"Host: opencode.ai\r\n" +
		"Accept-Encoding: gzip, deflate, br, zstd\r\n" +
		"Content-Length: 0\r\n\r\n"
	if string(head) != want {
		t.Fatalf("request head mismatch:\n got %q\nwant %q", head, want)
	}
}
