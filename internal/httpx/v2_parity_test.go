package httpx

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
)

func TestBunRequestHeadContentLengthAfterAcceptEncoding(t *testing.T) {
	target, err := url.Parse("https://opencode.ai/inference/openai/v1/chat/completions")
	if err != nil {
		t.Fatal(err)
	}
	req := &http.Request{
		Method: http.MethodPost,
		URL:    target,
		Host:   "opencode.ai",
		Header: http.Header{
			"Authorization":      {"Bearer public"},
			"Content-Type":       {"application/json"},
			"User-Agent":         {"opencode/latest/2.6.4/cli"},
			"b3":                 {"0123456789abcdef0123456789abcdef-0123456789abcdef-1-fedcba9876543210"},
			"traceparent":        {"00-0123456789abcdef0123456789abcdef-0123456789abcdef-01"},
			"x-opencode-client":  {"cli"},
			"x-opencode-project": {"0123456789abcdef0123456789abcdef01234567"},
			"x-opencode-session": {"ses_d700cf347ffeeCL85KbR7tNbr8"},
		},
	}
	head, decompress, err := bunRequestHead(req, []byte(`{"ok":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if !decompress {
		t.Fatal("expected decompress=true when Accept-Encoding is not caller-supplied")
	}
	rendered := string(head)
	encIdx := strings.Index(rendered, "Accept-Encoding: gzip, deflate, br, zstd\r\n")
	lenIdx := strings.Index(rendered, "Content-Length: 11\r\n\r\n")
	if encIdx < 0 || lenIdx < 0 || lenIdx < encIdx {
		t.Fatalf("expected Content-Length after Accept-Encoding at end of request head, got:\n%s", rendered)
	}
	b3Idx := strings.Index(rendered, "b3: ")
	tpIdx := strings.Index(rendered, "traceparent: ")
	if b3Idx < 0 || tpIdx < 0 || b3Idx > tpIdx {
		t.Fatalf("expected b3 before traceparent in custom headers, got:\n%s", rendered)
	}
}

func TestSemverAtLeast(t *testing.T) {
	cases := []struct {
		a, b string
		want bool
	}{
		{"2.6.4", "2.6.4", true},
		{"2.7.0", "2.6.4", true},
		{"3.0.0", "2.6.4", true},
		{"2.1.1", "2.6.4", false},
		{"invalid", "2.6.4", false},
	}
	for _, tc := range cases {
		if got := semverAtLeast(tc.a, tc.b); got != tc.want {
			t.Errorf("semverAtLeast(%q, %q) = %v, want %v", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestV2UserAgentDefault(t *testing.T) {
	if got, want := V2UserAgent(), "opencode/latest/"+v2ClientVersion+"/cli"; got != want {
		t.Fatalf("V2UserAgent() = %q, want %q", got, want)
	}
}
