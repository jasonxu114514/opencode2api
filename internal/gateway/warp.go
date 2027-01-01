package gateway

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/httpx"
	"opencode2api/internal/identity"
	"opencode2api/internal/models"
	wire "opencode2api/internal/protocol"
	"opencode2api/internal/telemetry"
	"opencode2api/internal/warp"
)

const warpProxyOn403Env = "OPENCODE_WARP_PROXY_ON_403"

func warpProxyOn403FromEnv() bool {
	raw := strings.TrimSpace(os.Getenv(warpProxyOn403Env))
	if raw == "" {
		return false
	}
	enabled, err := strconv.ParseBool(raw)
	return err == nil && enabled
}

// errWARPUnavailable marks a free-lane attempt that could not acquire a WARP
// exit at all. The client gets a 503 that points at the egress switch instead
// of a generic upstream failure.
var errWARPUnavailable = errors.New("WARP egress is unavailable")

// warpUnavailableMessage is what a client receives when the free lane is
// configured to leave through WARP but no exit could be acquired. It is a 503
// because the request never reached the upstream.
const warpUnavailableMessage = "no WARP exit could carry this free-model request; the upstream was not contacted. Check the WARP switch and this host's UDP access to the Cloudflare endpoint."

// usesWARP reports whether this request's egress must bypass proxies. Only
// free models on the anonymous lane and the Zen key tier qualify; the Go plan
// and paid models keep their proxy bindings. System One decisions are excluded
// because that endpoint answers 451 through WARP egress while succeeding
// through the ordinary direct/proxy lane.
func (g *Gateway) usesWARP(model string, tier config.Tier, anonymous bool, protocol wire.Protocol) bool {
	if protocol == wire.SystemOne {
		return false
	}
	if g.warpExcludesModel(model) {
		return false
	}
	return g.warp != nil && g.catalog.IsFreeModel(model) && (anonymous || tier == config.TierZen)
}

// warpExcludesModel reports whether the operator listed the model in
// warp.exclude_models or a runtime WARP 403 removed it from the WARP lane.
func (g *Gateway) warpExcludesModel(model string) bool {
	if g == nil {
		return false
	}
	for _, excluded := range g.cfg.Warp.ExcludeModels {
		if excluded == model {
			return true
		}
	}
	g.warpBypassMu.RLock()
	_, bypassed := g.warpBypass[model]
	g.warpBypassMu.RUnlock()
	return bypassed
}

func (g *Gateway) bypassWARPForModel(model, reason string) {
	if g == nil || model == "" {
		return
	}
	g.warpBypassMu.Lock()
	if g.warpBypass == nil {
		g.warpBypass = make(map[string]struct{})
	}
	_, already := g.warpBypass[model]
	g.warpBypass[model] = struct{}{}
	g.warpBypassMu.Unlock()
	if !already && g.logger != nil {
		g.logger.Warn("WARP returned HTTP 403; excluding model from WARP and switching it to the configured proxy lane", "component", "warp", "event", "warp_model_bypass", "model", model, "reason", reason)
	}
}

// bypassWARPOnForbidden implements the opt-in adaptive policy: a 403 carried
// by WARP removes that model from the WARP lane for the lifetime of this
// Gateway and asks the caller to retry the same request through the normal
// proxy/direct path.
func (g *Gateway) bypassWARPOnForbidden(ctx context.Context, model string, resp *http.Response) bool {
	if g == nil || !g.warpProxyOn403 || isDiagnosticRequest(ctx) || resp == nil || resp.StatusCode != http.StatusForbidden {
		return false
	}
	g.bypassWARPForModel(model, "HTTP 403 via WARP")
	return true
}

// warpUsesBun mirrors inferenceClient for traffic that leaves through WARP:
// free-model traffic to the v1 /zen lane or the v2 /inference origin must look
// like the official Bun runtime. The other lanes use the regular client.
func (g *Gateway) warpUsesBun(baseURL, model string) bool {
	lane := strings.ToLower(strings.TrimRight(strings.TrimSpace(baseURL), "/"))
	return g.catalog.IsFreeModel(model) && (models.IsV1Upstream(baseURL) || strings.HasSuffix(lane, "/inference"))
}

// warpLease is one acquired WARP exit together with the HTTP clients that dial
// through it. Every client is per-attempt: the exit is released as soon as the
// response body is closed, so pooled connections must be closed at the same
// time.
type warpLease struct {
	lease   *warp.Lease
	pool    *warp.Pool
	regular *http.Client
	bun     *http.Client
	useBun  bool
	once    sync.Once
}

func (g *Gateway) newWarpLease(lease *warp.Lease, useBun bool) (*warpLease, error) {
	perf := g.cfg.Performance
	dial := func(ctx context.Context, _, address string) (net.Conn, error) {
		return lease.DialContext(ctx, lease.DialNetwork(), address)
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = dial
	transport.ForceAttemptHTTP2 = false
	// A clone of DefaultTransport made after its first dial inherits the
	// configured HTTP/2 ALPN and TLSNextProto map, so the transport negotiates
	// h2 and then hands SETTINGS frames to the HTTP/1.x reader ("malformed HTTP
	// response"). Every WARP attempt must speak HTTP/1.1 over a fresh tunnel,
	// so pin the ALPN and disable the h2 wiring explicitly.
	transport.TLSNextProto = make(map[string]func(authority string, c *tls.Conn) http.RoundTripper)
	if transport.TLSClientConfig == nil {
		transport.TLSClientConfig = &tls.Config{NextProtos: []string{"http/1.1"}}
	} else {
		tlsCfg := transport.TLSClientConfig.Clone()
		tlsCfg.NextProtos = []string{"http/1.1"}
		transport.TLSClientConfig = tlsCfg
	}
	transport.MaxIdleConns = perf.MaxIdleConns
	transport.MaxIdleConnsPerHost = perf.MaxIdleConnsPerHost
	transport.MaxConnsPerHost = perf.MaxConnsPerHost
	transport.IdleConnTimeout = time.Duration(perf.IdleConnTimeoutSeconds) * time.Second
	transport.ResponseHeaderTimeout = g.attemptTimeout
	bun, err := httpx.NewBunTransport(httpx.BunOptions{
		DialContext:           dial,
		ConnectTimeout:        time.Duration(perf.ConnectTimeoutSeconds) * time.Second,
		ResponseHeaderTimeout: g.attemptTimeout,
		IdleConnTimeout:       transport.IdleConnTimeout,
		MaxIdleConnsPerHost:   perf.MaxIdleConnsPerHost,
	})
	if err != nil {
		return nil, err
	}
	rejectRedirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &warpLease{
		lease:   lease,
		pool:    g.warp,
		regular: &http.Client{Transport: transport, CheckRedirect: rejectRedirect},
		bun:     &http.Client{Transport: bun, CheckRedirect: rejectRedirect},
		useBun:  useBun,
	}, nil
}

func (l *warpLease) client() *http.Client {
	if l.useBun {
		return l.bun
	}
	return l.regular
}

func (l *warpLease) close() {
	if l == nil {
		return
	}
	l.once.Do(func() {
		l.bun.CloseIdleConnections()
		l.regular.CloseIdleConnections()
		l.lease.Release()
	})
}

// warpBody ties the lease to the response body. Closing the body (or the
// gateway's drain helpers) releases the exit, and an upstream stream that dies
// mid-body retires the exit that carried it.
type warpBody struct {
	io.ReadCloser
	lease      *warpLease
	diagnostic bool
}

func (b *warpBody) Read(data []byte) (int, error) {
	n, err := b.ReadCloser.Read(data)
	if err != nil && err != io.EOF && !b.diagnostic && !errors.Is(err, context.Canceled) {
		b.lease.pool.Fail(b.lease.lease, "stream read error")
	}
	return n, err
}

func (b *warpBody) Close() error {
	err := b.ReadCloser.Close()
	b.lease.close()
	return err
}

// warpFailReason names the condition that should retire an exit. A stalled
// first token is treated as a tunnel failure: retrying the same userspace
// tunnel would only repeat the stall.
func warpFailReason(err error) string {
	switch {
	case errors.Is(err, errFirstEventTimeout):
		return "first event timeout"
	case errors.Is(err, errAttemptTimeout):
		return "attempt timeout"
	default:
		return "transport error"
	}
}

// doWARPAttempt sends one prepared request through an acquired WARP exit,
// feeds the outcome back into the pool, and returns the response with a body
// that releases the exit when closed. The egress label is returned for
// telemetry ("warp:<public address>").
func (g *Gateway) doWARPAttempt(ctx context.Context, req *http.Request, baseURL, model string, firstEventTimeout time.Duration) (*http.Response, string, error) {
	lease, err := g.warp.AcquireAffinity(ctx, req.Header.Get("x-opencode-session"))
	if err != nil {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		return nil, "", fmt.Errorf("%w: %v", errWARPUnavailable, err)
	}
	owned, err := g.newWarpLease(lease, g.warpUsesBun(baseURL, model))
	if err != nil {
		lease.Release()
		return nil, "", fmt.Errorf("%w: %v", errWARPUnavailable, err)
	}
	label := "warp:" + lease.EgressKey()
	setWarpEgress(ctx, label)
	diagnostic := isDiagnosticRequest(ctx)
	resp, err := doInferenceAttempt(owned.client(), req, firstEventTimeout, g.attemptTimeout)
	if err != nil {
		if ctx.Err() == nil && !diagnostic {
			g.warp.Fail(lease, warpFailReason(err))
		}
		owned.close()
		return nil, label, err
	}
	if !diagnostic {
		var body []byte
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			body = peekResponseBody(resp)
		}
		var retryAfter time.Duration
		if resp.StatusCode == http.StatusTooManyRequests {
			retryAfter = parseRetryAfter(resp.Header.Get("Retry-After"))
		}
		g.warp.ReportWithRetryAfter(lease, resp.StatusCode, body, retryAfter)
	}
	resp.Body = &warpBody{ReadCloser: resp.Body, lease: owned, diagnostic: diagnostic}
	return resp, label, nil
}

// setWarpEgress records the exit that actually carries the attempt so request
// logs show the WARP address instead of the unused key proxy binding.
func setWarpEgress(ctx context.Context, label string) {
	if meta := telemetry.MetaFromContext(ctx); meta != nil {
		meta.Proxy = label
	}
}

// warpProxy is a name-only proxyTransport used by telemetry records for WARP
// attempts. The value is never used for dialing or health tracking.
func warpProxy(label string) *proxyTransport {
	if label == "" {
		return nil
	}
	return &proxyTransport{name: label}
}

// doWarpAnonymousUpstream is the anonymous lane with WARP as its only egress.
// It walks the same two upstream gates (v2 /inference first, v1 /zen second)
// as doAnonymousUpstream, but draws a WARP lease per attempt instead of a
// proxy. The lane breaker still applies; per-proxy cooldowns and the block
// cursor do not, because a block is a property of the WARP exit and rotation
// replaces it.
func (g *Gateway) doWarpAnonymousUpstream(ctx context.Context, route models.Route, bodies map[config.Tier][]byte, ids identity.RequestIDs, attemptOffset int, proxyFallback bool) (response *http.Response, resultErr error, resultAttempts int) {
	deferredFailure := false
	defer func() {
		if deferredFailure && ctx.Err() == nil && !shouldFallbackWARP(ctx, response, resultErr) && (response == nil || response.StatusCode/100 != 2) && !errors.Is(resultErr, errDeterministicClientRejection) {
			if pause, tripped := g.anonymous.NoteFailure(); tripped {
				g.logger.Warn("anonymous lane circuit breaker opened", "component", "upstream", "event", "anonymous_breaker_open", "paused_for", pause.String())
			}
		}
	}()
	rawBody := bodies[config.TierZen]
	if len(rawBody) == 0 {
		return nil, errors.New("no prepared Zen request body"), 0
	}
	protocol := route.ProtocolFor(config.TierZen)
	upstreams := g.anonymousUpstreams()
	prepared := make([][]byte, len(upstreams))
	renames := make([]*wire.ToolRenames, len(upstreams))
	for index, baseURL := range upstreams {
		prepared[index], renames[index] = prepareAnonymousBody(rawBody, protocol, models.IsV1Upstream(baseURL), g.requestEnvironment(ctx))
	}
	// A 429 is scoped to the exit that carried it, so the request keeps
	// rotating exits until the configured attempt budget is spent; only then
	// does the last 429 reach the client.
	isTitle := isTitleGenerationBody(rawBody)
	limit := g.cfg.Retry.MaxAttempts
	if limit < 1 || isTitle {
		// A title request gets one attempt: on failure it is answered locally.
		limit = 1
	}
	firstEventTimeout := time.Duration(g.cfg.Performance.FirstEventTimeoutSeconds) * time.Second
	var lastResponse *http.Response
	defer func() {
		if lastResponse != nil && lastResponse != response {
			httpx.DrainAndClose(lastResponse.Body)
		}
	}()
	var lastErr error
	blocked, halted := false, false
	attempts := 0
	triedEgresses := make(map[string]bool)
	for attempts < limit {
		if ctx.Err() != nil {
			if lastErr == nil {
				lastErr = ctx.Err()
			}
			break
		}
		leaseBlocked := false
		lastStatus := 0
		for index, baseURL := range upstreams {
			if ctx.Err() != nil {
				break
			}
			setRequestShape(ctx, false, renames[index])
			attempts++
			if meta := telemetry.MetaFromContext(ctx); meta != nil {
				meta.Attempts = attemptOffset + attempts
				meta.Tier = string(config.TierZen)
			}
			bufferRetryResponse(lastResponse)
			req, err := upstreamRequest(ctx, baseURL, protocol, prepared[index], ids, anonymousZenKey)
			if err != nil {
				return nil, err, attempts
			}
			setRequestCredential(ctx, config.TierZen, "anonymous", "anonymous", true, nil)
			started := time.Now()
			resp, egress, err := g.doWARPAttempt(ctx, req, baseURL, route.ID, firstEventTimeout)
			duration := time.Since(started)
			lastResponse = replaceRetryResponse(lastResponse, resp)
			if ctx.Err() != nil {
				lastErr = err
				if lastErr == nil && lastResponse == nil {
					lastErr = ctx.Err()
				}
				break
			}
			status := upstreamStatus(resp)
			lastStatus = status
			g.recordUpstreamAttempt(ctx, route, ids, attemptOffset+attempts, "anonymous", "anonymous", true, warpProxy(egress), resp, err, duration)
			if err == nil && status/100 == 2 {
				g.anonymous.NoteSuccess()
				rememberAnonymousStream(ctx, nil, resp.Body)
				g.logger.Debug("anonymous WARP upstream accepted request", "component", "upstream", "event", "anonymous_attempt_succeeded", "request_id", ids.Request, "attempt", attempts, "tier", config.TierZen, "upstream", config.RedactURL(baseURL), "key_id", "anonymous", "channel", "anonymous", "anonymous", true, "proxy", egress, "status", status, "duration_ms", duration.Milliseconds())
				return resp, nil, attempts
			}
			lastErr = err
			if err != nil {
				g.logger.Debug("anonymous WARP transport attempt failed", "component", "upstream", "event", "anonymous_attempt_transport_failed", "request_id", ids.Request, "attempt", attempts, "tier", config.TierZen, "upstream", config.RedactURL(baseURL), "key_id", "anonymous", "channel", "anonymous", "anonymous", true, "proxy", egress, "duration_ms", duration.Milliseconds(), "error", err)
				// A broken tunnel affects both upstream gates; rotate the exit
				// instead of repeating the request on the same lease.
				break
			}
			if peekNetworkAbuseBlock(resp) {
				lastErr = errFreeTierIPBlocked
				blocked, leaseBlocked = true, true
				g.logger.Warn("free tier blocked the WARP exit; rotating it", "component", "upstream", "event", "free_tier_ip_blocked", "request_id", ids.Request, "attempt", attempts, "tier", config.TierZen, "upstream", config.RedactURL(baseURL), "proxy", egress)
				break
			}
			if isDeterministicClientResponse(status, peekResponseBody(resp)) {
				lastErr = errDeterministicClientRejection
				halted = true
				g.logger.Warn("upstream rejected the request; not trying other upstreams", "component", "upstream", "event", "deterministic_rejection", "request_id", ids.Request, "attempt", attempts, "tier", config.TierZen, "upstream", config.RedactURL(baseURL), "status", status, "duration_ms", duration.Milliseconds())
				break
			}
			if status == http.StatusTooManyRequests {
				triedEgresses[strings.TrimPrefix(egress, "warp:")] = true
				if !g.warp.HasUntriedActive(triedEgresses) {
					g.logger.Warn("all active WARP exits exhausted or cooling down; stopping retries", "component", "upstream", "event", "warp_429_exhausted", "request_id", ids.Request, "attempt", attempts)
					break
				}
			}
			g.logger.Debug("anonymous WARP upstream returned an error response; trying the next upstream or exit", "component", "upstream", "event", "anonymous_attempt_response_failed", "request_id", ids.Request, "attempt", attempts, "tier", config.TierZen, "upstream", config.RedactURL(baseURL), "key_id", "anonymous", "channel", "anonymous", "anonymous", true, "proxy", egress, "status", status, "duration_ms", duration.Milliseconds())
			if index+1 < len(upstreams) {
				break
			}
		}
		if halted || ctx.Err() != nil {
			break
		}
		if lastStatus == http.StatusTooManyRequests {
			if !g.warp.HasUntriedActive(triedEgresses) {
				break
			}
		}
		if !leaseBlocked && lastStatus != http.StatusTooManyRequests {
			if proxyFallback {
				deferredFailure = true
				continue
			}
			if pause, tripped := g.anonymous.NoteFailure(); tripped {
				g.logger.Warn("anonymous lane circuit breaker opened", "component", "upstream", "event", "anonymous_breaker_open", "status", lastStatus, "paused_for", pause.String())
				break
			}
		}
	}
	if errors.Is(ctx.Err(), context.Canceled) {
		return nil, ctx.Err(), attempts
	}
	if halted {
		g.anonymous.NoteNeutral()
		return lastResponse, errDeterministicClientRejection, attempts
	}
	if isTitle {
		if fallback := titleFallback(g.logger, route.ID, rawBody, lastResponse, lastErr); fallback != nil {
			lastResponse = nil
			return fallback, nil, attempts
		}
	}
	if lastResponse != nil {
		if blocked {
			return lastResponse, errFreeTierIPBlocked, attempts
		}
		return lastResponse, nil, attempts
	}
	if blocked {
		return nil, errFreeTierIPBlocked, attempts
	}
	if lastErr == nil {
		lastErr = errWARPUnavailable
	}
	return nil, lastErr, attempts
}

// observeKeyResultWARP is observeKeyResult for a keyed attempt that left
// through WARP: the key still cools on an upstream rejection, but failures of
// the tunnel itself (no exit, dial or first-event failure) are not the key's
// fault and must not cool it.
func (g *Gateway) observeKeyResultWARP(ctx context.Context, nodes *upstreamNodes, node *upstreamNode, resp *http.Response, err error) {
	if isDiagnosticRequest(ctx) {
		return
	}
	status := upstreamStatus(resp)
	if err == nil && status/100 == 2 || isNonRetryableClientResponse(resp, err) {
		nodes.MarkSuccess(node)
		return
	}
	if err != nil && resp == nil {
		// The lease acquisition, dial, or first event failed: the upstream
		// never judged this key. The pool already retired the exit.
		return
	}
	// A 429 or a network-abuse 403 is scoped to the WARP exit, which the pool
	// has just retired; holding it against the key would stop a single-key
	// rotation after the first attempt instead of retrying on a fresh exit.
	if resp != nil && (resp.StatusCode == http.StatusTooManyRequests || peekNetworkAbuseBlock(resp)) {
		return
	}
	if g.warpProxyOn403 && resp != nil && resp.StatusCode == http.StatusForbidden {
		// The adaptive 403 policy attributes this rejection to the WARP exit,
		// not to the key: the next attempt uses the key through the proxy lane.
		return
	}
	nodes.MarkFailure(node, resp, err)
}
