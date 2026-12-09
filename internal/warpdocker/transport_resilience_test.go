package warpdocker

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func TestObserveTransportFailureThresholdAndReset(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	m := newTestManager(testConfig(1), &fakeRunner{}, nil, nil, clock)
	proxy := m.cfg.ProxyURL(1)

	for i := 0; i < failureThreshold-1; i++ {
		m.ObserveTransportFailure(proxy)
	}
	m.mu.Lock()
	if m.relays[1].suspect {
		m.mu.Unlock()
		t.Fatal("suspect before failure threshold")
	}
	if got := m.relays[1].failures; got != failureThreshold-1 {
		m.mu.Unlock()
		t.Fatalf("failures = %d, want %d", got, failureThreshold-1)
	}
	m.mu.Unlock()

	m.ObserveTransportFailure(proxy)
	m.mu.Lock()
	if !m.relays[1].suspect {
		m.mu.Unlock()
		t.Fatal("transport failures did not mark the relay suspect")
	}
	if !m.relays[1].suspectSince.Equal(now) {
		m.mu.Unlock()
		t.Fatalf("suspectSince = %v, want %v", m.relays[1].suspectSince, now)
	}
	m.mu.Unlock()

	m.Observe(proxy, 200, false)
	m.mu.Lock()
	if m.relays[1].suspect {
		m.mu.Unlock()
		t.Fatal("2xx did not clear suspect")
	}
	if m.relays[1].failures != 0 {
		m.mu.Unlock()
		t.Fatalf("failures after 2xx = %d, want 0", m.relays[1].failures)
	}
	if !m.relays[1].lastOK.Equal(now) {
		m.mu.Unlock()
		t.Fatalf("lastOK = %v, want %v", m.relays[1].lastOK, now)
	}
	m.mu.Unlock()

	m.ObserveTransportFailure("socks5h://127.0.0.1:1")
	m.mu.Lock()
	if got := m.relays[1].failures; got != 0 {
		m.mu.Unlock()
		t.Fatalf("unknown proxy changed failures to %d", got)
	}
	m.mu.Unlock()
}

func TestProcessSuspectEscalatesTransportErrorsToRotation(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	probe := func(context.Context, string, string) (int, bool, error) {
		return 0, false, errors.New("dial relay: connection refused")
	}
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, probe, nil, clock)
	m.mu.Lock()
	r := m.relayLocked(1)
	r.suspect = true
	r.suspectSince = now
	m.mu.Unlock()

	now = now.Add(m.confirm())
	m.tick(context.Background())
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart below threshold = %d, want 0", len(calls))
	}

	now = now.Add(2 * time.Second)
	m.tick(context.Background())
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart below threshold = %d, want 0", len(calls))
	}

	now = now.Add(4 * time.Second)
	m.tick(context.Background())
	if calls := fr.matching("exec", "warp-relay-warp-1", "rm", "-f"); len(calls) != 1 {
		t.Fatalf("exec rm calls = %d, want 1 after transport threshold", len(calls))
	}
	if calls := fr.matching("restart"); len(calls) != 1 {
		t.Fatalf("restart calls = %d, want 1 after transport threshold", len(calls))
	}
}

func TestRotateSelfHealsTunnelFailure(t *testing.T) {
	var recreated atomic.Bool
	fr := &fakeRunner{run: func(args []string) error {
		if args[0] == "run" {
			recreated.Store(true)
		}
		return nil
	}}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)
	m.egress = func(context.Context, string) (string, error) {
		if !recreated.Load() {
			return "", errors.New("dial relay: connection refused")
		}
		return "2001:db8::new", nil
	}
	m.mu.Lock()
	m.relays[1].strikes = selfHealStrikes - 1
	m.mu.Unlock()

	if err := m.rotate(context.Background(), 1, 0); err != nil {
		t.Fatalf("rotate: %v", err)
	}

	if calls := fr.matching("exec", "warp-relay-warp-1", "rm", "-f", "/etc/wireguard/wg0.conf"); len(calls) != 4 {
		t.Fatalf("exec rm wg0.conf calls = %d, want 4 (3 attempts + self-heal)", len(calls))
	}
	if calls := fr.matching("rm", "-f", "warp-relay-warp-1"); len(calls) != 1 {
		t.Fatalf("docker rm calls = %d, want 1", len(calls))
	}
	if calls := fr.matching("run"); len(calls) != 1 {
		t.Fatalf("docker run calls = %d, want 1", len(calls))
	}

	m.mu.Lock()
	r := m.relays[1]
	if r.egress != "2001:db8::new" || r.suspect || r.strikes != 0 || r.failures != 0 || r.errMsg != "" {
		m.mu.Unlock()
		t.Fatalf("relay after self-heal = %+v, want cleared state with new egress", r)
	}
	if r.lastRotation.IsZero() || r.lastOK.IsZero() {
		m.mu.Unlock()
		t.Fatal("self-heal did not stamp lastRotation/lastOK")
	}
	if r.probedUsed != -1 {
		m.mu.Unlock()
		t.Fatalf("probedUsed = %d, want -1", r.probedUsed)
	}
	m.mu.Unlock()
}

func TestActionRestartWaitsAndRetriesRestart(t *testing.T) {
	var dials atomic.Int32
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)
	m.egress = func(context.Context, string) (string, error) {
		if dials.Add(1) <= 30 {
			return "", errors.New("egress not ready")
		}
		return "2001:db8::restarted", nil
	}
	m.mu.Lock()
	r := m.relayLocked(1)
	r.suspect = true
	r.strikes = 2
	r.failures = 2
	r.errMsg = "stale"
	m.mu.Unlock()

	if err := m.Action(context.Background(), 1, "restart"); err != nil {
		t.Fatalf("restart: %v", err)
	}
	if calls := fr.matching("restart", "warp-relay-warp-1"); len(calls) != 2 {
		t.Fatalf("docker restart calls = %d, want 2", len(calls))
	}
	m.mu.Lock()
	r = m.relays[1]
	if r.egress != "2001:db8::restarted" || r.suspect || r.strikes != 0 || r.failures != 0 || r.errMsg != "" {
		m.mu.Unlock()
		t.Fatalf("relay after restart = %+v, want cleared state and identity", r)
	}
	if r.lastOK.IsZero() {
		m.mu.Unlock()
		t.Fatal("restart did not stamp lastOK")
	}
	m.mu.Unlock()
}

func TestActionStartReturnsEgressError(t *testing.T) {
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("exited\n"), nil }}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)
	m.egress = func(context.Context, string) (string, error) {
		return "", errors.New("egress never came up")
	}

	if err := m.Action(context.Background(), 1, "start"); err == nil {
		t.Fatal("start returned nil on egress failure")
	}
	m.mu.Lock()
	if m.relays[1].errMsg == "" {
		m.mu.Unlock()
		t.Fatal("start did not record the egress error")
	}
	m.mu.Unlock()
}

func TestLivenessMarksSuspectOnDialFailure(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, nil, nil, clock)
	m.egress = func(context.Context, string) (string, error) {
		return "", errors.New("dial relay: connection refused")
	}

	for i := 0; i < failureThreshold; i++ {
		m.processLiveness(context.Background(), 1, now)
		now = now.Add(livenessInterval)
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.relays[1].suspect {
		t.Fatal("liveness dial failure did not mark the relay suspect")
	}
	if m.relays[1].failures < failureThreshold {
		t.Fatalf("failures = %d, want >= %d", m.relays[1].failures, failureThreshold)
	}
}

func TestLivenessSetsIdentityOnSuccess(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	var egress atomic.Value
	egress.Store("2001:db8::7")
	m := newTestManager(testConfig(1), fr, nil, nil, clock)
	m.egress = func(context.Context, string) (string, error) {
		return egress.Load().(string), nil
	}

	m.processLiveness(context.Background(), 1, now)
	m.mu.Lock()
	if got := m.relays[1].egress; got != "2001:db8::7" {
		m.mu.Unlock()
		t.Fatalf("egress = %q, want the dialled identity", got)
	}
	m.mu.Unlock()

	now = now.Add(livenessInterval)
	egress.Store("2001:db8::8")
	m.processLiveness(context.Background(), 1, now)
	m.mu.Lock()
	defer m.mu.Unlock()
	if got := m.relays[1].egress; got != "2001:db8::7" {
		t.Fatalf("known identity overwritten to %q", got)
	}
}
