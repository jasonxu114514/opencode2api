// Package warpdocker owns a pool of Docker containers, each running Cloudflare
// WARP in userspace. Every container registers its own device, so every relay
// gets its own public egress and its own free-model allowance. Rotation is a
// re-key (drop the WireGuard registration, restart), never a plain restart, and
// an observed 429 alone never rotates: it only marks the relay suspect until a
// confirmation probe through the relay's own SOCKS port agrees.
package warpdocker

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"sync"
	"time"

	xproxy "golang.org/x/net/proxy"

	"opencode2api/internal/config"
)

const (
	failureThreshold = 3
	selfHealStrikes  = 2
	livenessInterval = 2 * time.Minute
	livenessIdle     = 10 * time.Minute
)

// Runner abstracts the docker CLI so tests never shell out.
type Runner interface {
	Output(ctx context.Context, args ...string) ([]byte, error)
	Run(ctx context.Context, args ...string) error
}

// ProbeFunc performs a real free-model request through proxyURL (socks5h),
// using egress when the caller has just observed a candidate, and reports the
// upstream HTTP status and whether the body was a genuine quota refusal
// ("Free usage limit reached" / FreeUsageLimitError).
type ProbeFunc func(ctx context.Context, proxyURL, egress string) (status int, quota bool, err error)

// Usage is the tracked free-model usage for one relay's proxy URL.
type Usage struct {
	Used      int
	Limit     int  // learned floor; 0 when no daily refusal has taught one
	Exhausted bool // a genuine daily refusal was observed for the current day
}

// UsageFunc reports the tracked free-model usage for a relay's proxy URL. A
// zero Usage means the relay has no traffic today.
type UsageFunc func(proxyURL string) Usage

// Options configures a Manager. A nil Runner shells out to "docker"; a nil
// Probe disables probe-driven rotation; a nil Usage disables near-limit probing.
type Options struct {
	Config config.WarpDockerConfig
	Runner Runner
	Probe  ProbeFunc
	Usage  UsageFunc
	Logger *slog.Logger
	Now    func() time.Time

	egress func(ctx context.Context, proxyURL string) (string, error)
	sleep  func(ctx context.Context, d time.Duration) error
}

// Status is the merged docker + bookkeeping + usage view of one relay.
type Status struct {
	Index        int
	Name         string
	Proxy        string
	State        string
	Tunnel       string
	Egress       string
	Used         int
	Limit        int
	LimitSource  string
	Remaining    int
	Exhausted    bool
	Strikes      int
	Suspect      bool
	LastRotation time.Time
	Error        string
}

type relay struct {
	index        int
	egress       string
	tunnel       string
	strikes      int
	failures     int
	suspect      bool
	suspectSince time.Time
	probeBackoff time.Duration
	probeAfter   time.Time
	probedUsed   int
	lastRotation time.Time
	lastOK       time.Time
	lastCheck    time.Time
	errMsg       string
	epoch        uint64
	rotating     bool
}

func newRelay(i int) *relay { return &relay{index: i, probedUsed: -1} }

// Manager owns the relay pool. Its background loop rotates relays that a probe
// confirms are exhausted; everything else is driven by Ensure/Relays/Action.
type Manager struct {
	cfg    config.WarpDockerConfig
	runner Runner
	probe  ProbeFunc
	usage  UsageFunc
	logger *slog.Logger
	now    func() time.Time
	egress func(ctx context.Context, proxyURL string) (string, error)
	sleep  func(ctx context.Context, d time.Duration) error

	mu       sync.Mutex
	rotateMu sync.Mutex
	relays   map[int]*relay
	cancel   context.CancelFunc
	done     chan struct{}
	started  bool
	closed   bool
}

// New builds a Manager. The config is expected to be normalized already.
func New(opts Options) *Manager {
	cfg := opts.Config
	if cfg.ConfirmSeconds <= 0 {
		cfg.ConfirmSeconds = 5
	}
	if cfg.NearLimitMargin <= 0 {
		cfg.NearLimitMargin = 10
	}
	m := &Manager{
		cfg:    cfg,
		runner: opts.Runner,
		probe:  opts.Probe,
		usage:  opts.Usage,
		logger: opts.Logger,
		now:    opts.Now,
		egress: opts.egress,
		sleep:  opts.sleep,
		relays: make(map[int]*relay),
	}
	if m.runner == nil {
		m.runner = execRunner{}
	}
	if m.logger == nil {
		m.logger = slog.Default()
	}
	if m.now == nil {
		m.now = time.Now
	}
	if m.egress == nil {
		m.egress = dialEgress
	}
	if m.sleep == nil {
		m.sleep = sleepContext
	}
	for i := 1; i <= cfg.Count; i++ {
		m.relays[i] = newRelay(i)
	}
	return m
}

// Start launches the maintenance loop. It is a no-op if already started.
func (m *Manager) Start(ctx context.Context) {
	m.mu.Lock()
	if m.started || m.closed {
		m.mu.Unlock()
		return
	}
	m.started = true
	runCtx, cancel := context.WithCancel(ctx)
	m.cancel = cancel
	m.done = make(chan struct{})
	done := m.done
	m.mu.Unlock()
	go func() {
		// Warm the identity cache so the first console poll does not pay for
		// twenty SOCKS traces itself.
		m.Relays(runCtx)
		m.loop(runCtx, done)
	}()
}

// Close stops the maintenance loop and waits for it. It is idempotent.
func (m *Manager) Close() {
	m.mu.Lock()
	cancel, done := m.cancel, m.done
	m.cancel, m.done, m.started = nil, nil, false
	m.closed = true
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if done != nil {
		<-done
	}
}

func (m *Manager) loop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.tick(ctx)
		}
	}
}

func (m *Manager) tick(ctx context.Context) {
	now := m.now()
	count := m.count()
	for i := 1; i <= count; i++ {
		if ctx.Err() != nil {
			return
		}
		if !m.processSuspect(ctx, i, now) {
			m.processNearLimit(ctx, i)
		}
		m.processLiveness(ctx, i, now)
	}
}

// processSuspect probes one suspect once and reports whether it probed at all.
// The epoch captured before the probe makes a 2xx Observe during it abort any
// rotation the stale probe result would otherwise have caused.
func (m *Manager) processSuspect(ctx context.Context, i int, now time.Time) bool {
	m.mu.Lock()
	r := m.relayLocked(i)
	ready := r.suspect &&
		now.Sub(r.suspectSince) >= m.confirm() &&
		!now.Before(r.probeAfter)
	epoch := r.epoch
	probe := m.probe
	proxy := m.cfg.ProxyURL(i)
	m.mu.Unlock()
	if !ready || probe == nil {
		return false
	}

	status, quota, err := probe(ctx, proxy, "")

	m.mu.Lock()
	if r.epoch != epoch {
		m.mu.Unlock()
		return true
	}
	if err != nil {
		r.failures++
		if r.failures >= failureThreshold {
			m.mu.Unlock()
			_ = m.rotate(ctx, i, epoch)
			return true
		}
		r.probeBackoff = nextBackoff(r.probeBackoff)
		r.probeAfter = m.now().Add(r.probeBackoff)
		m.mu.Unlock()
		return true
	}
	if status != http.StatusOK && !(quota && status == http.StatusTooManyRequests) {
		r.probeBackoff = nextBackoff(r.probeBackoff)
		r.probeAfter = m.now().Add(r.probeBackoff)
		m.mu.Unlock()
		return true
	}
	if status == http.StatusOK {
		r.suspect = false
		r.strikes = 0
		r.failures = 0
		r.errMsg = ""
		r.lastOK = m.now()
		r.epoch++
		r.probeBackoff = 0
		r.probeAfter = time.Time{}
		m.mu.Unlock()
		return true
	}
	if !r.suspect {
		m.mu.Unlock()
		return true
	}
	m.mu.Unlock()
	_ = m.rotate(ctx, i, epoch)
	return true
}

// processNearLimit probes once when tracked usage approaches the assumed limit.
func (m *Manager) processNearLimit(ctx context.Context, i int) {
	if m.usage == nil || m.probe == nil {
		return
	}
	proxy := m.cfg.ProxyURL(i)
	usage := m.usage(proxy)
	// Only a learned floor can trigger a pre-emptive probe: the console's
	// assumed default is not a real allowance. A relay already refused today
	// is left to the observed-429 path instead of spending another request.
	if usage.Limit <= 0 || usage.Exhausted {
		return
	}
	used, limit := usage.Used, usage.Limit
	margin := m.cfg.NearLimitMargin
	if used < limit-margin {
		return
	}
	now := m.now()
	m.mu.Lock()
	r := m.relayLocked(i)
	if r.probedUsed >= 0 && used < r.probedUsed {
		r.probedUsed = -1
	}
	skip := now.Before(r.probeAfter) ||
		(r.probedUsed >= 0 && used >= r.probedUsed && used-r.probedUsed < margin)
	m.mu.Unlock()
	if skip {
		return
	}
	if m.stateOf(ctx, i) != "running" {
		return
	}
	status, quota, err := m.probe(ctx, proxy, "")
	m.mu.Lock()
	if err != nil {
		r.probeBackoff = nextBackoff(r.probeBackoff)
		r.probeAfter = m.now().Add(r.probeBackoff)
	} else {
		r.probedUsed = used
		r.probeBackoff = 0
		r.probeAfter = time.Time{}
	}
	m.mu.Unlock()
	if err == nil && quota && status == http.StatusTooManyRequests {
		_ = m.rotate(ctx, i, 0)
	}
}

// processLiveness periodically dials an idle relay's SOCKS port so a dead
// tunnel is caught even when no request ever reaches it.
func (m *Manager) processLiveness(ctx context.Context, i int, now time.Time) {
	m.mu.Lock()
	r := m.relayLocked(i)
	if r.suspect || r.rotating || now.Sub(r.lastCheck) < livenessInterval {
		m.mu.Unlock()
		return
	}
	idle := r.egress == "" || now.Sub(r.lastOK) >= livenessIdle
	if !idle {
		m.mu.Unlock()
		return
	}
	r.lastCheck = now
	m.mu.Unlock()
	if m.stateOf(ctx, i) != "running" {
		return
	}
	egress, err := m.egress(ctx, m.cfg.ProxyURL(i))
	m.mu.Lock()
	r = m.relayLocked(i)
	if err != nil {
		r.failures++
		if r.failures >= failureThreshold && !r.suspect {
			r.suspect = true
			r.suspectSince = now
			r.epoch++
			r.probeBackoff = 0
			r.probeAfter = time.Time{}
			m.logger.Debug("warp relay marked suspect", "index", i, "reason", "liveness")
		}
		m.mu.Unlock()
		return
	}
	r.failures = 0
	needIdentity := r.egress == ""
	m.mu.Unlock()
	if needIdentity {
		m.setIdentity(ctx, i, egress)
	}
}

// Ensure creates missing containers and starts stopped ones.
func (m *Manager) Ensure(ctx context.Context) error {
	if m.isClosed() {
		return errors.New("warpdocker manager closed")
	}
	count := m.count()
	var firstErr error
	for i := 1; i <= count; i++ {
		switch st := m.stateOf(ctx, i); st {
		case "running":
			continue
		case "missing":
			if err := m.create(ctx, i); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
		case "unknown":
			m.setError(i, "docker state unavailable")
			if firstErr == nil {
				firstErr = errors.New("docker state unavailable")
			}
			continue
		default:
			if err := m.runner.Run(ctx, "start", m.cfg.ContainerName(i)); err != nil {
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
		}
		egress, err := m.waitForEgress(ctx, i, "")
		if err != nil {
			m.setError(i, "egress: "+err.Error())
			continue
		}
		m.setIdentity(ctx, i, egress)
	}
	return firstErr
}

// Relays returns a snapshot ordered by Index. The per-relay facts cost a docker
// exec and, until they are known, a SOCKS egress trace, so they are collected
// concurrently: a sequential pass took ~15s and the console polls this every
// few seconds. A discovered egress or tunnel is cached on the relay, so only
// the first call after a restart or a rotation pays for the trace.
func (m *Manager) Relays(ctx context.Context) []Status {
	if m.isClosed() {
		return []Status{}
	}
	count := m.count()
	out := make([]Status, count)
	sem := make(chan struct{}, min(count, 8))
	var wg sync.WaitGroup
	for i := 1; i <= count; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			out[i-1] = m.status(ctx, i)
		}(i)
	}
	wg.Wait()
	return out
}

// status is the merged view of one relay. It never writes a relay's identity
// back on its own; a fresh observation goes through setIdentity so rotation
// keeps ownership of the egress.
func (m *Manager) status(ctx context.Context, i int) Status {
	state := m.stateOf(ctx, i)
	m.mu.Lock()
	r := m.relayLocked(i)
	egress, tunnel := r.egress, r.tunnel
	m.mu.Unlock()
	if state == "running" {
		if egress == "" {
			if eg, err := m.egress(ctx, m.cfg.ProxyURL(i)); err == nil && eg != "" {
				m.setIdentity(ctx, i, eg)
				egress = eg
				m.mu.Lock()
				tunnel = m.relayLocked(i).tunnel
				m.mu.Unlock()
			}
		}
		if tunnel == "" {
			if t := m.readTunnel(ctx, i); t != "" {
				m.mu.Lock()
				m.relayLocked(i).tunnel = t
				m.mu.Unlock()
				tunnel = t
			}
		}
	}

	s := Status{
		Index:       i,
		Name:        m.cfg.ContainerName(i),
		Proxy:       m.cfg.ProxyURL(i),
		State:       state,
		Tunnel:      tunnel,
		Egress:      egress,
		LimitSource: "unknown",
	}
	m.mu.Lock()
	r = m.relayLocked(i)
	s.Strikes, s.Suspect, s.LastRotation, s.Error = r.strikes, r.suspect, r.lastRotation, r.errMsg
	m.mu.Unlock()
	if m.usage != nil {
		usage := m.usage(s.Proxy)
		s.Used, s.Exhausted = usage.Used, usage.Exhausted
		if usage.Limit > 0 {
			s.Limit, s.LimitSource = usage.Limit, "learned"
			s.Remaining = usage.Limit - usage.Used
			if s.Remaining < 0 {
				s.Remaining = 0
			}
			if s.Exhausted {
				s.Remaining = 0
			}
		}
	}
	return s
}

// Action runs one lifecycle action against relay index (1-based).
func (m *Manager) Action(ctx context.Context, index int, action string) error {
	if m.isClosed() {
		return errors.New("warpdocker manager closed")
	}
	if index < 1 || index > m.count() {
		return fmt.Errorf("warp relay index %d out of range", index)
	}
	name := m.cfg.ContainerName(index)
	switch action {
	case "start":
		if m.stateOf(ctx, index) == "running" {
			return nil
		}
		if err := m.runner.Run(ctx, "start", name); err != nil {
			return err
		}
		egress, err := m.waitForEgress(ctx, index, "")
		if err != nil {
			m.setError(index, "egress: "+err.Error())
			return err
		}
		m.setIdentity(ctx, index, egress)
		m.mu.Lock()
		r := m.relayLocked(index)
		r.failures = 0
		r.suspect = false
		r.strikes = 0
		r.errMsg = ""
		r.lastOK = m.now()
		m.mu.Unlock()
		return nil
	case "stop":
		return m.runner.Run(ctx, "stop", name)
	case "restart":
		if err := m.runner.Run(ctx, "restart", name); err != nil {
			return err
		}
		egress, err := m.waitForEgress(ctx, index, "")
		if err != nil {
			if rerr := m.runner.Run(ctx, "restart", name); rerr == nil {
				egress, err = m.waitForEgress(ctx, index, "")
			}
		}
		if err != nil {
			m.setError(index, "egress: "+err.Error())
			return err
		}
		m.setIdentity(ctx, index, egress)
		m.mu.Lock()
		r := m.relayLocked(index)
		r.failures = 0
		r.suspect = false
		r.strikes = 0
		r.errMsg = ""
		r.lastOK = m.now()
		m.mu.Unlock()
		return nil
	case "rekey":
		return m.rotate(ctx, index, 0)
	case "remove":
		err := m.runner.Run(ctx, "rm", "-f", name)
		m.mu.Lock()
		m.relays[index] = newRelay(index)
		m.mu.Unlock()
		return err
	default:
		return fmt.Errorf("unknown warp relay action %q", action)
	}
}

// RekeyAll schedules a re-key of every relay and returns how many were
// scheduled. It runs detached from the caller's context because one relay's
// re-key already takes seconds and the pool is rotated in sequence.
func (m *Manager) RekeyAll(ctx context.Context) int {
	if m.isClosed() {
		return 0
	}
	count := m.count()
	actx := context.WithoutCancel(ctx)
	go func() {
		for i := 1; i <= count; i++ {
			_ = m.Action(actx, i, "rekey")
		}
	}()
	return count
}

// Scale grows or shrinks the pool. Shrinking removes the highest-numbered
// containers; data volumes are kept.
func (m *Manager) Scale(ctx context.Context, count int) error {
	if m.isClosed() {
		return errors.New("warpdocker manager closed")
	}
	if count < 1 {
		return errors.New("warp relay count must be at least 1")
	}
	old := m.count()
	if count == old {
		return nil
	}
	m.rotateMu.Lock()
	defer m.rotateMu.Unlock()
	if count > old {
		for i := old + 1; i <= count; i++ {
			if err := m.create(ctx, i); err != nil {
				return err
			}
			m.mu.Lock()
			m.cfg.Count = i
			m.mu.Unlock()
			egress, err := m.waitForEgress(ctx, i, "")
			if err != nil {
				m.setError(i, "egress: "+err.Error())
				continue
			}
			m.setIdentity(ctx, i, egress)
		}
	} else {
		for i := old; i > count; i-- {
			if err := m.runner.Run(ctx, "rm", "-f", m.cfg.ContainerName(i)); err != nil {
				return err
			}
			m.mu.Lock()
			delete(m.relays, i)
			m.cfg.Count = i - 1
			m.mu.Unlock()
		}
	}
	m.mu.Lock()
	m.cfg.Count = count
	m.mu.Unlock()
	return nil
}

// Observe records one free-model attempt observed by the gateway. It never
// touches docker, so it cannot block the request path.
func (m *Manager) Observe(proxyURL string, status int, quota bool) {
	i := m.indexFor(proxyURL)
	if i == 0 {
		return
	}
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.relayLocked(i)
	switch {
	case status >= 200 && status < 300:
		r.suspect = false
		r.strikes = 0
		r.failures = 0
		r.errMsg = ""
		r.lastOK = now
		r.epoch++
		r.probeBackoff = 0
		r.probeAfter = time.Time{}
	case quota && status == http.StatusTooManyRequests && !r.suspect:
		m.logger.Debug("warp relay marked suspect", "index", i)
		r.suspect = true
		r.epoch++
		r.suspectSince = now
		r.probeBackoff = 0
		r.probeAfter = time.Time{}
	}
}

// ObserveTransportFailure records a transport-level failure against a relay.
// A relay that keeps failing at the transport layer is treated exactly like a
// suspect relay, so the maintenance loop probes or rotates it.
func (m *Manager) ObserveTransportFailure(proxyURL string) {
	if m.isClosed() {
		return
	}
	i := m.indexFor(proxyURL)
	if i == 0 {
		return
	}
	now := m.now()
	m.mu.Lock()
	defer m.mu.Unlock()
	r := m.relayLocked(i)
	r.failures++
	if r.failures >= failureThreshold && !r.suspect {
		m.logger.Debug("warp relay marked suspect", "index", i, "reason", "transport")
		r.suspect = true
		r.epoch++
		r.suspectSince = now
		r.probeBackoff = 0
		r.probeAfter = time.Time{}
	}
}

// rotate re-keys relay i: drops its registration, restarts it, then waits for a
// new, unshared egress. Up to 3 attempts; a fresh egress that already refuses
// quota is pre-burned and also counts as an attempt. A non-zero expect epoch
// aborts the rotation when the relay is no longer suspect at that epoch.
func (m *Manager) rotate(ctx context.Context, i int, expect uint64) error {
	name := m.cfg.ContainerName(i)
	proxy := m.cfg.ProxyURL(i)
	m.mu.Lock()
	r := m.relayLocked(i)
	if r.rotating || (expect != 0 && (!r.suspect || r.epoch != expect)) {
		m.mu.Unlock()
		return nil
	}
	r.rotating = true
	previous := r.egress
	m.mu.Unlock()
	m.rotateMu.Lock()
	defer func() {
		m.rotateMu.Unlock()
		m.mu.Lock()
		m.relayLocked(i).rotating = false
		m.mu.Unlock()
	}()

	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if err := m.runner.Run(ctx, "exec", name, "rm", "-f", "/etc/wireguard/wg0.conf"); err != nil {
			lastErr = err
			continue
		}
		if err := m.runner.Run(ctx, "restart", name); err != nil {
			lastErr = err
			continue
		}
		egress, err := m.waitForEgress(ctx, i, previous)
		if err != nil {
			// Cloudflare registration is rate-limited, so a single restart may
			// need more than one attempt before the tunnel comes back.
			if rerr := m.runner.Run(ctx, "restart", name); rerr == nil {
				egress, err = m.waitForEgress(ctx, i, previous)
			}
			if err != nil {
				lastErr = err
				continue
			}
		}
		if m.probe != nil {
			status, quota, perr := m.probe(ctx, proxy, egress)
			if perr == nil && quota && status == http.StatusTooManyRequests {
				lastErr = errors.New("rekeyed egress already exhausted")
				previous = egress
				continue
			}
		}
		m.mu.Lock()
		if m.sharedEgressLocked(i, egress) {
			m.mu.Unlock()
			lastErr = errors.New("egress shared with another relay")
			continue
		}
		r = m.relayLocked(i)
		r.egress = egress
		r.tunnel = ""
		r.lastRotation = m.now()
		r.errMsg = ""
		r.suspect = false
		r.strikes = 0
		r.failures = 0
		r.lastOK = m.now()
		r.epoch++
		r.probeAfter = time.Time{}
		r.probeBackoff = 0
		r.probedUsed = -1
		m.mu.Unlock()
		if t := m.readTunnel(ctx, i); t != "" {
			m.mu.Lock()
			m.relayLocked(i).tunnel = t
			m.mu.Unlock()
		}
		return nil
	}

	m.mu.Lock()
	r = m.relayLocked(i)
	r.errMsg = "rekey failed: " + errString(lastErr)
	r.strikes++
	r.probeAfter = m.now().Add(time.Minute)
	strikes := r.strikes
	m.mu.Unlock()
	m.logger.Warn("warp relay rekey failed", "index", i, "err", lastErr)
	if strikes >= selfHealStrikes && isTunnelFailure(lastErr) {
		if err := m.selfHeal(ctx, i); err != nil {
			return lastErr
		}
		return nil
	}
	return lastErr
}

// selfHeal recreates a relay whose registration is beyond a re-key. The data
// volume is kept: only the WireGuard config and container are dropped.
func (m *Manager) selfHeal(ctx context.Context, i int) error {
	name := m.cfg.ContainerName(i)
	_ = m.runner.Run(ctx, "exec", name, "rm", "-f", "/etc/wireguard/wg0.conf")
	if err := m.runner.Run(ctx, "rm", "-f", name); err != nil {
		return err
	}
	if err := m.create(ctx, i); err != nil {
		return err
	}
	egress, err := m.waitForEgress(ctx, i, "")
	if err != nil {
		return err
	}
	now := m.now()
	m.mu.Lock()
	r := m.relayLocked(i)
	r.egress = egress
	r.tunnel = ""
	r.lastRotation = now
	r.errMsg = ""
	r.suspect = false
	r.strikes = 0
	r.failures = 0
	r.lastOK = now
	r.epoch++
	r.probeAfter = time.Time{}
	r.probeBackoff = 0
	r.probedUsed = -1
	m.mu.Unlock()
	if t := m.readTunnel(ctx, i); t != "" {
		m.mu.Lock()
		m.relayLocked(i).tunnel = t
		m.mu.Unlock()
	}
	m.logger.Warn("warp relay recreated", "index", i)
	return nil
}

func isTunnelFailure(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return !strings.Contains(msg, "rekeyed egress already exhausted") &&
		!strings.Contains(msg, "egress shared with another relay")
}

func (m *Manager) create(ctx context.Context, i int) error {
	args := []string{
		"run", "-d",
		"--name", m.cfg.ContainerName(i),
		"--cap-add", "NET_ADMIN",
		"--sysctl", "net.ipv4.conf.all.src_valid_mark=1",
		"--sysctl", "net.ipv6.conf.all.disable_ipv6=0",
		"--sysctl", "net.ipv6.conf.all.forwarding=1",
		"-e", "ALLOW_NO_AUTH=1",
		"-e", "ENABLE_IPV6=1",
		"-e", "ENDPOINT_IP=" + m.cfg.EndpointFor(i),
		"--restart", "unless-stopped",
		"--memory", "32m",
		"-v", m.cfg.VolumeName(i) + ":/etc/wireguard",
		"-p", fmt.Sprintf("127.0.0.1:%d:1080", m.cfg.PortBase+i),
		m.cfg.Image,
	}
	return m.runner.Run(ctx, args...)
}

func (m *Manager) waitForEgress(ctx context.Context, i int, previous string) (string, error) {
	var lastErr error
	for attempt := 0; attempt < 30; attempt++ {
		if attempt > 0 {
			if err := m.sleep(ctx, time.Second); err != nil {
				return "", err
			}
		}
		egress, err := m.egress(ctx, m.cfg.ProxyURL(i))
		if err != nil {
			lastErr = err
			continue
		}
		switch {
		case egress == "":
			lastErr = errors.New("empty egress")
		case previous != "" && egress == previous:
			lastErr = errors.New("egress unchanged")
		case m.sharedEgress(i, egress):
			lastErr = errors.New("egress shared with another relay")
		default:
			return egress, nil
		}
	}
	if lastErr == nil {
		lastErr = errors.New("no egress observed")
	}
	return "", lastErr
}

func (m *Manager) readTunnel(ctx context.Context, i int) string {
	out, err := m.runner.Output(ctx, "exec", m.cfg.ContainerName(i), "ip", "-6", "addr", "show", "wg0")
	if err != nil {
		return ""
	}
	for _, field := range strings.Fields(string(out)) {
		if !strings.HasSuffix(field, "/128") {
			continue
		}
		if net.ParseIP(strings.TrimSuffix(field, "/128")) != nil {
			return field
		}
	}
	return ""
}

func (m *Manager) stateOf(ctx context.Context, i int) string {
	out, err := m.runner.Output(ctx, "inspect", "--format", "{{.State.Status}}", m.cfg.ContainerName(i))
	if err != nil {
		msg := strings.ToLower(err.Error())
		if strings.Contains(msg, "no such object") || strings.Contains(msg, "no such container") {
			return "missing"
		}
		return "unknown"
	}
	state := strings.TrimSpace(string(out))
	if state == "" {
		return "unknown"
	}
	return state
}

// EgressFor returns the public egress observed for a relay's proxy URL, or ""
// when the relay is unknown or its identity was never discovered. Quota is
// enforced per egress IP, so callers key their accounting on this rather than
// on the container's port.
func (m *Manager) EgressFor(proxyURL string) string {
	i := m.indexFor(proxyURL)
	if i == 0 {
		return ""
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.relayLocked(i).egress
}

func (m *Manager) indexFor(proxyURL string) int {
	count := m.count()
	for i := 1; i <= count; i++ {
		if m.cfg.ProxyURL(i) == proxyURL {
			return i
		}
	}
	return 0
}

func (m *Manager) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cfg.Count
}

func (m *Manager) relayLocked(i int) *relay {
	r := m.relays[i]
	if r == nil {
		r = newRelay(i)
		m.relays[i] = r
	}
	return r
}

func (m *Manager) sharedEgress(i int, egress string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.sharedEgressLocked(i, egress)
}

func (m *Manager) sharedEgressLocked(i int, egress string) bool {
	if egress == "" {
		return true
	}
	for j, r := range m.relays {
		if j != i && r.egress == egress {
			return true
		}
	}
	return false
}

func (m *Manager) isClosed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed
}

func (m *Manager) setIdentity(ctx context.Context, i int, egress string) {
	m.mu.Lock()
	r := m.relayLocked(i)
	r.egress = egress
	r.errMsg = ""
	m.mu.Unlock()
	if t := m.readTunnel(ctx, i); t != "" {
		m.mu.Lock()
		m.relayLocked(i).tunnel = t
		m.mu.Unlock()
	}
}

func (m *Manager) setError(i int, msg string) {
	m.mu.Lock()
	m.relayLocked(i).errMsg = msg
	m.mu.Unlock()
}

func (m *Manager) confirm() time.Duration {
	return time.Duration(m.cfg.ConfirmSeconds) * time.Second
}

func nextBackoff(d time.Duration) time.Duration {
	if d <= 0 {
		return 2 * time.Second
	}
	if d *= 2; d > time.Minute {
		d = time.Minute
	}
	return d
}

func errString(err error) string {
	if err == nil {
		return "unknown error"
	}
	return err.Error()
}

type execRunner struct{}

func (execRunner) Output(ctx context.Context, args ...string) ([]byte, error) {
	out, err := exec.CommandContext(ctx, "docker", args...).Output()
	return out, wrapStderr(err)
}

// wrapStderr surfaces docker's diagnostic text: cmd.Output() keeps it in
// ExitError.Stderr, and its own Error() is only "exit status 1".
func wrapStderr(err error) error {
	var ee *exec.ExitError
	if errors.As(err, &ee) && len(ee.Stderr) > 0 {
		return fmt.Errorf("%w: %s", err, strings.TrimSpace(string(ee.Stderr)))
	}
	return err
}

func (execRunner) Run(ctx context.Context, args ...string) error {
	cmd := exec.CommandContext(ctx, "docker", args...)
	cmd.Stdout = io.Discard
	return cmd.Run()
}

// dialEgress asks api64.ipify.org which public IPv6 the relay exits from. The
// SOCKS5 dialer resolves the name at the proxy, so the request itself never
// leaves from the host's own address.
func dialEgress(ctx context.Context, proxyURL string) (string, error) {
	u, err := url.Parse(proxyURL)
	if err != nil {
		return "", err
	}
	dialer, err := xproxy.SOCKS5("tcp", u.Host, nil, &net.Dialer{Timeout: 10 * time.Second})
	if err != nil {
		return "", err
	}
	cd, ok := dialer.(xproxy.ContextDialer)
	if !ok {
		return "", errors.New("socks5 dialer lacks context support")
	}
	transport := &http.Transport{
		DialContext:           cd.DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		DisableKeepAlives:     true,
		ResponseHeaderTimeout: 15 * time.Second,
	}
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api64.ipify.org", nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256))
	if err != nil {
		return "", err
	}
	egress := strings.TrimSpace(string(body))
	ip := net.ParseIP(egress)
	if ip == nil || ip.To4() != nil {
		return "", fmt.Errorf("relay egress is not an IPv6 address: %q", egress)
	}
	return egress, nil
}

func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
