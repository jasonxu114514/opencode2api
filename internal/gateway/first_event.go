package gateway

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"opencode2api/internal/config"
)

// errFirstEventTimeout and errAttemptTimeout are the cancel causes of the two
// deadlines doInferenceAttempt arms. Both wrap context.DeadlineExceeded, so
// generic timeout checks still match them.
var (
	errFirstEventTimeout = fmt.Errorf("upstream first SSE event timed out: %w", context.DeadlineExceeded)
	errAttemptTimeout    = fmt.Errorf("upstream attempt timed out: %w", context.DeadlineExceeded)
)

// attemptTrace records how far a single attempt got before it failed. The
// shared ResponseHeaderTimeout only covers the header wait; this trace tells
// apart the phases it cannot see (dial, request write) from the ones it can.
// The callbacks run on transport goroutines, so the flags are atomic.
type attemptTrace struct {
	gotConn      atomic.Bool
	wroteRequest atomic.Bool
	gotFirstByte atomic.Bool
}

// phase names the phase the attempt is in: "dial" until a connection is
// obtained, "write" until the request is written, "headers" until the first
// response byte arrives, and "first_event" afterwards.
func (t *attemptTrace) phase() string {
	switch {
	case !t.gotConn.Load():
		return "dial"
	case !t.wroteRequest.Load():
		return "write"
	case !t.gotFirstByte.Load():
		return "headers"
	default:
		return "first_event"
	}
}

func (t *attemptTrace) clientTrace() *httptrace.ClientTrace {
	return &httptrace.ClientTrace{
		GotConn:              func(httptrace.GotConnInfo) { t.gotConn.Store(true) },
		WroteRequest:         func(httptrace.WroteRequestInfo) { t.wroteRequest.Store(true) },
		GotFirstResponseByte: func() { t.gotFirstByte.Store(true) },
	}
}

// upstreamAccepted reports whether an attempt died after the upstream had
// already answered with headers. Such a timeout is slow generation, not a
// broken proxy, so it must not evict the exit.
func upstreamAccepted(err error) bool {
	var pe *phasedError
	return errors.As(err, &pe) && pe.phase == "first_event"
}

// phasedError carries the phase an attempt died in. Unwrap keeps the original
// error, so existing errors.Is checks keep working.
type phasedError struct {
	err   error
	phase string
}

func (e *phasedError) Error() string { return fmt.Sprintf("%s [phase=%s]", e.err.Error(), e.phase) }
func (e *phasedError) Unwrap() error { return e.err }

// errProxyUnavailable marks an attempt that never reached the upstream because
// the proxy route itself failed. When it is the final error of a request, the
// client gets a proxy error instead of a generic bad gateway.
var errProxyUnavailable = errors.New("proxy unavailable")

// timeoutStatus classifies an exhausted request budget for the client.
//
// A write-phase failure means the upstream never finished reading the request
// body: the payload is too large. 413 tells a client that can shrink the
// request (a harness that strips oversized inline images) to shrink it, instead
// of replaying the same oversized payload forever.
//
// Every other phase stays a 504: the upstream was slow to answer, or the model
// was thinking, and neither is the client's fault.
//
// The phase is read from the innermost phasedError, so a wrapped error (the
// key loop hands the attempt error back through its own wrapper) still
// classifies correctly.
func timeoutStatus(err error, budgetAlive bool) (int, string, string) {
	if isPayloadTooLarge(err, budgetAlive) {
		return http.StatusRequestEntityTooLarge, "request payload is too large for the upstream to accept", "payload_too_large"
	}
	return http.StatusGatewayTimeout, "upstream request timed out", "upstream_timeout"
}

// isPayloadTooLarge reports whether the failure was caused by the request
// being too large for the upstream to accept.
//
// A write-phase attempt timeout means the upstream never finished reading the
// request body: the connection was established, but the body did not fit
// through it. A body that big is a payload-size problem, not a flaky network.
//
// Only the write phase counts. A header-phase timeout is the upstream being
// slow to answer, which is not the client's fault, and a first-event timeout
// is the model thinking, which is exactly what a long thinking turn does.
//
// The request budget must also still be alive (budgetAlive). The attempt
// timeout is short (15s) and the request budget is long (900s), so a write
// attempt that stalls for the whole attempt timeout while the request budget
// still has time is the upstream refusing the body. When the request budget is
// what expired, the whole request was too slow and the cause is not the
// payload.
func isPayloadTooLarge(err error, budgetAlive bool) bool {
	if err == nil || !budgetAlive {
		return false
	}
	var pe *phasedError
	if !errors.As(err, &pe) || pe.phase != "write" {
		return false
	}
	return errors.Is(err, errAttemptTimeout) || errors.Is(err, context.DeadlineExceeded)
}

// proxyUnavailableError attributes an attempt failure to its proxy route while
// preserving both the proxy-unavailable marker and the original error.
type proxyUnavailableError struct {
	proxy string
	err   error
}

func (e *proxyUnavailableError) Error() string {
	return fmt.Sprintf("proxy %s unavailable: %s", e.proxy, e.err.Error())
}
func (e *proxyUnavailableError) Unwrap() []error { return []error{errProxyUnavailable, e.err} }

// asProxyUnavailable tags an attempt error that belongs to the proxy route
// rather than the upstream: one that died before a connection to the upstream
// existed (the "dial" phase), or a *net.OpError raised by the proxy dialer
// itself (Op "proxyconnect", or one starting with "socks"). Through a real
// proxy the dial phase covers the proxy dial, the CONNECT/SOCKS handshake and
// the TLS handshake tunnelled through it, so the failure belongs to the proxy
// rather than the upstream. Direct transports are left untouched: there a dial
// failure is an upstream reachability problem.
func asProxyUnavailable(proxy *proxyTransport, err error) error {
	if err == nil || proxy == nil || config.DirectNetwork(proxy.name) != "" {
		return err
	}
	var pe *phasedError
	var op *net.OpError
	if errors.As(err, &pe) && pe.phase == "dial" || errors.As(err, &op) && (op.Op == "proxyconnect" || strings.HasPrefix(op.Op, "socks")) {
		return &proxyUnavailableError{proxy: config.RedactURL(proxy.name), err: err}
	}
	return err
}

// classifyAttemptError renders a leg token for the request log. The phase is
// appended for the attempt-deadline, generic timeout and transport cases so a
// hung exit can be attributed without grepping logs; a first-event timeout is
// its own phase and is reported as plain "first_event".
func classifyAttemptError(err error) string {
	var pe *phasedError
	phase := ""
	if errors.As(err, &pe) {
		phase = "_" + pe.phase
	}
	switch {
	case errors.Is(err, errAttemptTimeout):
		return "attempt_timeout" + phase
	case errors.Is(err, errFirstEventTimeout):
		return "first_event"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout" + phase
	default:
		return "transport" + phase
	}
}

// attemptBody is the response body doInferenceAttempt hands back. Reading
// replays any buffered SSE prelude before the rest of the stream, and Close
// also releases the attempt's context.
type attemptBody struct {
	io.Reader
	body   io.ReadCloser
	cancel context.CancelCauseFunc
}

func (b *attemptBody) Close() error {
	b.cancel(nil)
	return b.body.Close()
}

// Non-2xx bodies are buffered before classification or forwarding; see
// doInferenceAttempt. The time cap applies even when the optional attempt
// deadline is disabled; cancellation interrupts the transport read without a
// background reader.
const (
	maxErrorBodyBytes = 1 << 20
	errorBodyTimeout  = 2 * time.Second
)

// doInferenceAttempt sends one upstream attempt through client under two
// optional deadlines. It passes straight through to client.Do when both
// timeouts are zero or negative, and for the /systemone path.
//
// firstEventTimeout applies only to a 2xx text/event-stream response: before
// returning it to the retry loop, while nothing has been committed downstream,
// it waits for the first complete SSE event (see readFirstEvent). Every byte
// read meanwhile is kept and replayed for native forwarding. Comments and
// incomplete frames do not count as the first event. Any other response is
// returned as soon as its headers arrive.
//
// attemptTimeout bounds the whole attempt (dial + request write + response
// headers + first event). ResponseHeaderTimeout only covers the header wait,
// so a wedged exit can otherwise hang in the write or dial phase until the
// request-level budget is gone. Once the response is committed the timer can
// no longer cut the established stream.
//
// Outside the pass-through cases, failures are returned as a *phasedError
// naming the phase the attempt reached, with errAttemptTimeout or
// errFirstEventTimeout as the error when that deadline caused the failure, and
// closing the returned body also releases the attempt's context.
func doInferenceAttempt(client *http.Client, req *http.Request, firstEventTimeout, attemptTimeout time.Duration) (*http.Response, error) {
	// /systemone skips the optional deadlines, but its error bodies are still
	// bounded below like every other attempt's.
	if strings.HasSuffix(req.URL.Path, "/systemone") {
		firstEventTimeout, attemptTimeout = 0, 0
	}
	trace := &attemptTrace{}
	ctx, cancel := context.WithCancelCause(req.Context())
	req = req.Clone(httptrace.WithClientTrace(ctx, trace.clientTrace()))
	var (
		deadlineMu   sync.Mutex
		committed    bool
		attemptTimer *time.Timer
	)
	if attemptTimeout > 0 {
		attemptTimer = time.AfterFunc(attemptTimeout, func() {
			deadlineMu.Lock()
			defer deadlineMu.Unlock()
			if !committed {
				cancel(errAttemptTimeout)
			}
		})
	}
	// commitDeadline decides success against the attempt deadline atomically:
	// either the deadline already fired (cause returned) or the response is
	// committed and the timer can no longer cut an established stream.
	commitDeadline := func() error {
		if attemptTimer == nil {
			return context.Cause(ctx)
		}
		deadlineMu.Lock()
		defer deadlineMu.Unlock()
		if cause := context.Cause(ctx); cause != nil {
			return cause
		}
		committed = true
		attemptTimer.Stop()
		return nil
	}
	defer func() {
		deadlineMu.Lock()
		committed = true
		deadlineMu.Unlock()
		if attemptTimer != nil {
			attemptTimer.Stop()
		}
	}()
	resp, err := client.Do(req)
	if err != nil {
		if cause := context.Cause(ctx); cause != nil && errors.Is(cause, errAttemptTimeout) {
			err = cause
		}
		cancel(nil)
		return resp, &phasedError{err: err, phase: trace.phase()}
	}
	if resp.StatusCode/100 != 2 {
		// Error bodies are read by classification, retries and the error copied
		// to the client, all after this function returns and without a deadline
		// of their own: a peer that sends headers and then stalls would hold the
		// retry loop until the request budget is gone. Read at most
		// maxErrorBodyBytes here under an absolute errorBodyTimeout (not reset
		// by a peer trickling bytes; the attempt timer also stays armed), then
		// close without draining. Status, headers and whatever bytes arrived are
		// kept, so 403/429/5xx classification and retries are unchanged.
		bodyTimer := time.AfterFunc(errorBodyTimeout, func() { cancel(context.DeadlineExceeded) })
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBodyBytes))
		bodyTimer.Stop()
		_ = resp.Body.Close()
		cancel(nil)
		resp.Body = io.NopCloser(bytes.NewReader(body))
		resp.ContentLength = int64(len(body))
		resp.Header.Del("Content-Length")
		resp.Header.Del("Transfer-Encoding")
		resp.TransferEncoding = nil
		resp.Trailer = nil
		return resp, nil
	}
	// Without a first-event wait a successful attempt commits at headers.
	if firstEventTimeout <= 0 || !strings.Contains(strings.ToLower(resp.Header.Get("Content-Type")), "text/event-stream") {
		if attemptTimer != nil {
			if cause := commitDeadline(); cause != nil {
				cancel(nil)
				resp.Body.Close()
				return nil, &phasedError{err: cause, phase: trace.phase()}
			}
		}
		resp.Body = &attemptBody{Reader: resp.Body, body: resp.Body, cancel: cancel}
		return resp, nil
	}
	timer := time.AfterFunc(firstEventTimeout, func() { cancel(errFirstEventTimeout) })
	reader := bufio.NewReader(resp.Body)
	prefix, err := readFirstEvent(reader)
	stopped := timer.Stop()
	if !stopped && ctx.Err() == nil {
		// Stop(false) means the callback may still be about to run.
		cancel(errFirstEventTimeout)
	}
	if err != nil {
		if cause := context.Cause(ctx); cause != nil {
			err = cause
		}
		cancel(nil)
		resp.Body.Close()
		return nil, &phasedError{err: err, phase: trace.phase()}
	}
	if cause := commitDeadline(); cause != nil {
		cancel(nil)
		resp.Body.Close()
		return nil, &phasedError{err: cause, phase: trace.phase()}
	}
	resp.Body = &attemptBody{Reader: io.MultiReader(bytes.NewReader(prefix), reader), body: resp.Body, cancel: cancel}
	return resp, nil
}

// readFirstEvent reads up to and including the blank line that ends the first
// SSE event carrying a data field, and returns every byte read for replay.
// Comment lines and data-less events before it stay in the returned prefix but
// do not end the wait. It fails if the stream ends first (io.ErrUnexpectedEOF),
// on a read error, or once the prelude would exceed 1 MiB.
func readFirstEvent(reader *bufio.Reader) ([]byte, error) {
	const maxPrelude = 1 << 20
	var prefix, line []byte
	hasData := false
	for {
		part, err := reader.ReadSlice('\n')
		if len(prefix)+len(part) > maxPrelude {
			return nil, errors.New("upstream SSE prelude exceeds 1 MiB")
		}
		prefix = append(prefix, part...)
		line = append(line, part...)
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				err = io.ErrUnexpectedEOF
			}
			return nil, err
		}
		text := strings.TrimSuffix(strings.TrimSuffix(string(line), "\n"), "\r")
		line = line[:0]
		if text == "" && hasData {
			return prefix, nil
		}
		if strings.HasPrefix(text, "data:") || text == "data" {
			hasData = true
		}
	}
}
