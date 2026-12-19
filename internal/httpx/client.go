package httpx

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// v2ClientVersion is the baseline OpenCode 2.x CLI release the gateway claims
// on the v2 lanes (/inference and /zen/go) when the live updater cannot be
// reached. RefreshV2ClientVersion refreshes it from OpenCode's npm updater at
// most once every 6 hours.
const v2ClientVersion = "2.6.4"

const (
	v2VersionURL      = "https://opencode.ai/update/api/latest/cli/npm"
	v2VersionInterval = 6 * time.Hour
)

var (
	v2VersionMu      sync.RWMutex
	v2VersionCached  = v2ClientVersion
	v2VersionChecked time.Time
	v2SemverPattern  = regexp.MustCompile(`^\d{1,4}\.\d{1,4}\.\d{1,6}$`)
)

func semverAtLeast(a, b string) bool {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	if len(pa) != 3 || len(pb) != 3 {
		return false
	}
	for i := 0; i < 3; i++ {
		na, err1 := strconv.Atoi(pa[i])
		nb, err2 := strconv.Atoi(pb[i])
		if err1 != nil || err2 != nil {
			return false
		}
		if na != nb {
			return na > nb
		}
	}
	return true
}

// RefreshV2ClientVersion queries OpenCode's CLI updater at most once every 6
// hours with a short timeout and updates the cached 2.x version if a newer
// release is advertised. Network lookups are skipped during `go test` or when
// OPENCODE2API_OFFLINE_VERSION=1.
func RefreshV2ClientVersion(ctx context.Context) string {
	if testing.Testing() || strings.EqualFold(os.Getenv("OPENCODE2API_OFFLINE_VERSION"), "1") {
		v2VersionMu.RLock()
		v := v2VersionCached
		v2VersionMu.RUnlock()
		return v
	}
	v2VersionMu.RLock()
	if !v2VersionChecked.IsZero() && time.Since(v2VersionChecked) < v2VersionInterval {
		v := v2VersionCached
		v2VersionMu.RUnlock()
		return v
	}
	current := v2VersionCached
	v2VersionMu.RUnlock()

	reqCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, v2VersionURL+"?current="+current, nil)
	found := ""
	if err == nil {
		if resp, doErr := (&http.Client{Timeout: 3 * time.Second}).Do(req); doErr == nil {
			var payload struct {
				Version string `json:"version"`
			}
			if json.NewDecoder(resp.Body).Decode(&payload) == nil {
				candidate := strings.TrimSpace(payload.Version)
				if v2SemverPattern.MatchString(candidate) && semverAtLeast(candidate, v2ClientVersion) {
					found = candidate
				}
			}
			_ = resp.Body.Close()
		}
	}

	v2VersionMu.Lock()
	defer v2VersionMu.Unlock()
	v2VersionChecked = time.Now()
	if found != "" {
		v2VersionCached = found
	}
	return v2VersionCached
}

// v1ClientVersion is the OpenCode 1.x release the gateway claims to be on the
// v1 lane (/zen), and v1BunVersion is the Bun runtime that release ships with.
// Bump them together with the provider-utils versions below, all taken from a
// captured request of the same release.
const (
	v1ClientVersion = "1.19.3"
	v1BunVersion    = "1.3.14"
)

// The AI SDK provider packages of OpenCode 1.19.3 each bundle their own
// provider-utils, whose version ends up in the User-Agent of every v1 model
// request, so the version depends on the wire protocol.
const (
	// V1ChatSDK is bundled by @ai-sdk/openai-compatible (chat completions).
	V1ChatSDK = "4.0.23"
	// V1ResponsesSDK is bundled by @ai-sdk/openai (responses).
	V1ResponsesSDK = "4.0.40"
	// V1AnthropicSDK is bundled by @ai-sdk/anthropic (messages).
	V1AnthropicSDK = "4.0.46"
)

// V2UserAgent reports the gateway as an OpenCode 2.x CLI using the shape the
// v2 gate expects: "opencode/<channel>/<version>/<name>".
func V2UserAgent() string {
	v2VersionMu.RLock()
	version := v2VersionCached
	v2VersionMu.RUnlock()
	return "opencode/latest/" + version + "/cli"
}

// V2UserAgentLive refreshes the cached OpenCode 2.x CLI version if due and
// returns the resulting User-Agent.
func V2UserAgentLive(ctx context.Context) string {
	return "opencode/latest/" + RefreshV2ClientVersion(ctx) + "/cli"
}

// V1UserAgent is the OpenCode 1.x client's own User-Agent, a bare
// "opencode/<version>", which it sends as-is on requests that bypass the AI
// SDK. The earlier "(<os> <arch>; <runtime>)" suffix carried the gateway's Go
// runtime, which no real OpenCode client sends.
func V1UserAgent() string {
	return "opencode/" + v1ClientVersion
}

// V1ModelUserAgent is the User-Agent of a v1 model request: the AI SDK appends
// the provider-utils version of the package serving the request and the
// runtime to the client's own User-Agent, e.g.
// "opencode/1.19.3 ai-sdk/provider-utils/4.0.23 runtime/bun/1.3.14".
func V1ModelUserAgent(providerUtils string) string {
	return V1UserAgent() + " ai-sdk/provider-utils/" + providerUtils + " runtime/bun/" + v1BunVersion
}
