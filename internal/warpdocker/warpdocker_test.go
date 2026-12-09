package warpdocker

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"opencode2api/internal/config"
)

type fakeRunner struct {
	mu     sync.Mutex
	calls  [][]string
	output func(args []string) ([]byte, error)
	run    func(args []string) error
}

func (f *fakeRunner) Output(ctx context.Context, args ...string) ([]byte, error) {
	f.record(args)
	if f.output != nil {
		return f.output(args)
	}
	return nil, errors.New("missing")
}

func (f *fakeRunner) Run(ctx context.Context, args ...string) error {
	f.record(args)
	if f.run != nil {
		return f.run(args)
	}
	return nil
}

func (f *fakeRunner) record(args []string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, append([]string(nil), args...))
}

func (f *fakeRunner) matching(prefix ...string) [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out [][]string
	for _, call := range f.calls {
		if len(call) < len(prefix) {
			continue
		}
		ok := true
		for i, p := range prefix {
			if call[i] != p {
				ok = false
				break
			}
		}
		if ok {
			out = append(out, call)
		}
	}
	return out
}

func noSleep(context.Context, time.Duration) error { return nil }

func testConfig(count int) config.WarpDockerConfig {
	return config.WarpDockerConfig{
		Enabled:         true,
		Image:           "warp-lite:latest",
		Count:           count,
		PortBase:        10800,
		ContainerPrefix: "warp-relay-warp-",
		VolumePrefix:    "warp-data-",
		Endpoints:       []string{"162.159.192.1:2408", "162.159.192.2:2408"},
		ConfirmSeconds:  5,
		NearLimitMargin: 10,
	}
}

func newTestManager(cfg config.WarpDockerConfig, runner Runner, probe ProbeFunc, usage UsageFunc, now func() time.Time) *Manager {
	egress := func(ctx context.Context, proxy string) (string, error) {
		return "2001:db8::" + strings.TrimPrefix(proxy, "socks5h://127.0.0.1:1080"), nil
	}
	return New(Options{
		Config: cfg,
		Runner: runner,
		Probe:  probe,
		Usage:  usage,
		Now:    now,
		egress: egress,
		sleep:  noSleep,
	})
}

func TestEnsureCreatesExpectedArgv(t *testing.T) {
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return nil, errors.New("no such container") }}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)

	if err := m.Ensure(context.Background()); err != nil {
		t.Fatalf("Ensure: %v", err)
	}

	want := []string{
		"run", "-d",
		"--name", "warp-relay-warp-1",
		"--cap-add", "NET_ADMIN",
		"--sysctl", "net.ipv4.conf.all.src_valid_mark=1",
		"--sysctl", "net.ipv6.conf.all.disable_ipv6=0",
		"--sysctl", "net.ipv6.conf.all.forwarding=1",
		"-e", "ALLOW_NO_AUTH=1",
		"-e", "ENABLE_IPV6=1",
		"-e", "ENDPOINT_IP=162.159.192.1:2408",
		"--restart", "unless-stopped",
		"--memory", "32m",
		"-v", "warp-data-1:/etc/wireguard",
		"-p", "127.0.0.1:10801:1080",
		"warp-lite:latest",
	}
	runs := fr.matching("run")
	if len(runs) != 1 {
		t.Fatalf("docker run calls = %d, want 1", len(runs))
	}
	if fmt.Sprint(runs[0]) != fmt.Sprint(want) {
		t.Fatalf("docker run argv:\n got %v\nwant %v", runs[0], want)
	}
}

func TestEnsureSkipsExisting(t *testing.T) {
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(2), fr, nil, nil, time.Now)

	if err := m.Ensure(context.Background()); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if calls := fr.matching("run"); len(calls) != 0 {
		t.Fatalf("docker run calls = %d, want 0", len(calls))
	}
	if calls := fr.matching("start"); len(calls) != 0 {
		t.Fatalf("docker start calls = %d, want 0", len(calls))
	}
}

func TestSingle429WaitsThenClearsOnProbe200(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 200, false, nil
	}
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(time.Second)
	m.tick(context.Background())
	if probes != 0 {
		t.Fatalf("probe before confirm = %d, want 0", probes)
	}

	now = now.Add(4 * time.Second)
	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("probe after confirm = %d, want 1", probes)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0", len(calls))
	}
	m.mu.Lock()
	suspect := m.relays[1].suspect
	m.mu.Unlock()
	if suspect {
		t.Fatal("suspect not cleared by probe 200")
	}
}

func TestGenuine429RotatesOnce(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		if probes == 1 {
			return 429, true, nil
		}
		return 200, false, nil
	}
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(5 * time.Second)
	m.tick(context.Background())

	if calls := fr.matching("exec", "warp-relay-warp-1", "rm", "-f"); len(calls) != 1 {
		t.Fatalf("exec rm calls = %d, want 1", len(calls))
	}
	if calls := fr.matching("restart"); len(calls) != 1 {
		t.Fatalf("restart calls = %d, want 1", len(calls))
	}
	if probes != 2 {
		t.Fatalf("probes = %d, want 2 (confirm + post-rekey)", probes)
	}
}

func TestNonQuotaNeverRotates(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 500, false, nil
	}
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, false)
	now = now.Add(5 * time.Second)
	m.tick(context.Background())
	if probes != 0 {
		t.Fatalf("probe for non-quota 429 = %d, want 0", probes)
	}

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(5 * time.Second)
	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("probe for suspect = %d, want 1", probes)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0 (5xx is a hiccup)", len(calls))
	}
}

func TestRekeyRetriesThenGivesUp(t *testing.T) {
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)
	m.mu.Lock()
	m.relays[1].egress = "2001:db8::1"
	m.mu.Unlock()

	err := m.rotate(context.Background(), 1, 0)
	if err == nil {
		t.Fatal("rotate succeeded with unchanged egress")
	}
	if calls := fr.matching("exec"); len(calls) != 3 {
		t.Fatalf("exec rm calls = %d, want 3", len(calls))
	}
	if calls := fr.matching("restart"); len(calls) != 6 {
		t.Fatalf("restart calls = %d, want 6 (one retry per attempt)", len(calls))
	}
	m.mu.Lock()
	strikes := m.relays[1].strikes
	m.mu.Unlock()
	if strikes != 1 {
		t.Fatalf("strikes = %d, want 1", strikes)
	}
}

func TestNearLimitProbesOncePerMargin(t *testing.T) {
	used := 89
	usage := func(string) Usage { return Usage{Used: used, Limit: 100} }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 200, false, nil
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, usage, time.Now)

	m.tick(context.Background())
	if probes != 0 {
		t.Fatalf("probe below threshold = %d, want 0", probes)
	}

	used = 90
	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("probe at threshold = %d, want 1", probes)
	}

	m.tick(context.Background())
	used = 99
	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("probe before margin advance = %d, want 1", probes)
	}

	used = 100
	m.tick(context.Background())
	if probes != 2 {
		t.Fatalf("probe after margin advance = %d, want 2", probes)
	}
}

func TestScaleGrowsAndShrinks(t *testing.T) {
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return nil, errors.New("No such object") }}
	m := newTestManager(testConfig(2), fr, nil, nil, time.Now)

	if err := m.Scale(context.Background(), 4); err != nil {
		t.Fatalf("grow: %v", err)
	}
	runs := fr.matching("run")
	if len(runs) != 2 {
		t.Fatalf("grow docker run calls = %d, want 2", len(runs))
	}
	if runs[0][3] != "warp-relay-warp-3" || runs[1][3] != "warp-relay-warp-4" {
		t.Fatalf("grow names = %q,%q, want 3,4", runs[0][3], runs[1][3])
	}
	if got := m.count(); got != 4 {
		t.Fatalf("count after grow = %d, want 4", got)
	}

	fr.calls = nil
	if err := m.Scale(context.Background(), 1); err != nil {
		t.Fatalf("shrink: %v", err)
	}
	removes := fr.matching("rm", "-f")
	if len(removes) != 3 {
		t.Fatalf("shrink rm calls = %d, want 3", len(removes))
	}
	for i, want := range []string{"warp-relay-warp-4", "warp-relay-warp-3", "warp-relay-warp-2"} {
		if removes[i][2] != want {
			t.Fatalf("shrink rm[%d] = %q, want %q", i, removes[i][2], want)
		}
	}
	if got := m.count(); got != 1 {
		t.Fatalf("count after shrink = %d, want 1", got)
	}
	if calls := fr.matching("volume"); len(calls) != 0 {
		t.Fatalf("volume commands = %d, want 0 (volume kept)", len(calls))
	}
}

func TestObserve2xxBeforeDeadlineClears(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 200, false, nil
	}
	m := newTestManager(testConfig(1), &fakeRunner{}, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(2 * time.Second)
	m.Observe("socks5h://127.0.0.1:10801", 200, false)
	now = now.Add(10 * time.Second)
	m.tick(context.Background())

	if probes != 0 {
		t.Fatalf("probe = %d, want 0 (success cleared suspect)", probes)
	}
	m.mu.Lock()
	suspect := m.relays[1].suspect
	m.mu.Unlock()
	if suspect {
		t.Fatal("suspect not cleared")
	}
}

func TestSuccessDuringProbeAbortsRotation(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var m *Manager
	probe := func(_ context.Context, proxy, _ string) (int, bool, error) {
		m.Observe(proxy, 200, false)
		return 429, true, nil
	}
	fr := &fakeRunner{}
	m = newTestManager(testConfig(1), fr, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(5 * time.Second)
	m.tick(context.Background())

	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0 (success during probe must abort)", len(calls))
	}
	if calls := fr.matching("exec", "warp-relay-warp-1", "rm", "-f"); len(calls) != 0 {
		t.Fatalf("exec rm calls = %d, want 0", len(calls))
	}
	m.mu.Lock()
	suspect := m.relays[1].suspect
	m.mu.Unlock()
	if suspect {
		t.Fatal("suspect not cleared by in-probe success")
	}
}

func TestRepeat429KeepsConfirmClock(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 200, false, nil
	}
	m := newTestManager(testConfig(1), &fakeRunner{}, probe, nil, clock)

	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(3 * time.Second)
	m.Observe("socks5h://127.0.0.1:10801", 429, true)
	now = now.Add(2 * time.Second)
	m.tick(context.Background())

	if probes != 1 {
		t.Fatalf("probe = %d, want 1 (confirm clock from first 429)", probes)
	}
}

func TestPostRekey429ExhaustsAttempts(t *testing.T) {
	fr := &fakeRunner{}
	var n int
	var probedEgress []string
	m := newTestManager(testConfig(1), fr, func(_ context.Context, _, egress string) (int, bool, error) {
		probedEgress = append(probedEgress, egress)
		return 429, true, nil
	}, nil, time.Now)
	m.egress = func(context.Context, string) (string, error) {
		n++
		return fmt.Sprintf("2001:db8::%d", n), nil
	}

	err := m.rotate(context.Background(), 1, 0)
	if err == nil {
		t.Fatal("rotate succeeded despite always-exhausted egress")
	}
	if calls := fr.matching("exec", "warp-relay-warp-1", "rm", "-f"); len(calls) != 3 {
		t.Fatalf("exec rm calls = %d, want 3", len(calls))
	}
	if calls := fr.matching("restart"); len(calls) != 3 {
		t.Fatalf("restart calls = %d, want 3", len(calls))
	}
	if fmt.Sprint(probedEgress) != "[2001:db8::1 2001:db8::2 2001:db8::3]" {
		t.Fatalf("probe egresses = %v, want each observed candidate", probedEgress)
	}
	m.mu.Lock()
	strikes := m.relays[1].strikes
	m.mu.Unlock()
	if strikes != 1 {
		t.Fatalf("strikes = %d, want 1", strikes)
	}
}

func TestSharedEgressSecondNotCommitted(t *testing.T) {
	fr := &fakeRunner{}
	m := newTestManager(testConfig(2), fr, nil, nil, time.Now)
	m.egress = func(context.Context, string) (string, error) { return "2001:db8::shared", nil }

	if err := m.rotate(context.Background(), 1, 0); err != nil {
		t.Fatalf("first rotate: %v", err)
	}
	if err := m.rotate(context.Background(), 2, 0); err == nil {
		t.Fatal("second rotate committed a shared egress")
	}
	m.mu.Lock()
	first, second := m.relays[1].egress, m.relays[2].egress
	m.mu.Unlock()
	if first != "2001:db8::shared" {
		t.Fatalf("relay 1 egress = %q", first)
	}
	if second != "" {
		t.Fatalf("relay 2 egress = %q, want empty", second)
	}
}

func TestNearLimit429Rotates(t *testing.T) {
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		if probes == 1 {
			return 429, true, nil
		}
		return 200, false, nil
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, func(string) Usage { return Usage{Used: 95, Limit: 100} }, time.Now)

	m.tick(context.Background())

	if calls := fr.matching("restart"); len(calls) != 1 {
		t.Fatalf("restart calls = %d, want 1", len(calls))
	}
	if probes != 2 {
		t.Fatalf("probes = %d, want 2 (near-limit + post-rekey)", probes)
	}
}

func TestNearLimitErrorKeepsWatermark(t *testing.T) {
	now := time.Unix(1000, 0)
	clock := func() time.Time { return now }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 0, false, errors.New("probe transport error")
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, func(string) Usage { return Usage{Used: 95, Limit: 100} }, clock)

	m.tick(context.Background())
	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("probes while backing off = %d, want 1", probes)
	}

	now = now.Add(2 * time.Second)
	m.tick(context.Background())
	if probes != 2 {
		t.Fatalf("probes after backoff = %d, want 2 (error must not advance watermark)", probes)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0", len(calls))
	}
}

// An assumed or unknown allowance must never trigger a pre-emptive probe: only
// a floor a relay actually taught can, otherwise the pool spends real quota on
// a guess.
func TestNearLimitSkipsWithoutLearnedFloor(t *testing.T) {
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 429, true, nil
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, func(string) Usage { return Usage{Used: 195, Limit: 0} }, time.Now)

	m.tick(context.Background())

	if probes != 0 {
		t.Fatalf("probes = %d, want 0 without a learned floor", probes)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0", len(calls))
	}
}

// A relay already refused today is left to the observed-429 path, so the
// near-limit trigger must not spend another request on it.
func TestNearLimitSkipsWhenExhausted(t *testing.T) {
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 429, true, nil
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, func(string) Usage {
		return Usage{Used: 196, Limit: 196, Exhausted: true}
	}, time.Now)

	m.tick(context.Background())

	if probes != 0 {
		t.Fatalf("probes = %d, want 0 when already exhausted", probes)
	}
	if calls := fr.matching("restart"); len(calls) != 0 {
		t.Fatalf("restart calls = %d, want 0", len(calls))
	}
}

func TestEnsureStartsExited(t *testing.T) {
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("exited\n"), nil }}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)

	if err := m.Ensure(context.Background()); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if calls := fr.matching("start", "warp-relay-warp-1"); len(calls) != 1 {
		t.Fatalf("docker start calls = %d, want 1", len(calls))
	}
	m.mu.Lock()
	egress := m.relays[1].egress
	m.mu.Unlock()
	if egress == "" {
		t.Fatal("identity not set after start")
	}
}

func TestCloseIdempotentAndGated(t *testing.T) {
	fr := &fakeRunner{}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)

	m.Close()
	m.Close()

	if err := m.Ensure(context.Background()); err == nil {
		t.Fatal("Ensure after Close returned nil")
	}
	if err := m.Action(context.Background(), 1, "start"); err == nil {
		t.Fatal("Action after Close returned nil")
	}
	if err := m.Scale(context.Background(), 2); err == nil {
		t.Fatal("Scale after Close returned nil")
	}
	if got := m.Relays(context.Background()); len(got) != 0 {
		t.Fatalf("Relays after Close = %d, want 0", len(got))
	}
	if calls := fr.matching("run", "start", "rm", "restart"); len(calls) != 0 {
		t.Fatalf("runner calls after Close = %d, want 0", len(calls))
	}
}

func dockerExitError(t *testing.T, text string) error {
	t.Helper()
	_, err := exec.Command("sh", "-c", "printf '%s' \"$1\" >&2; exit 1", "sh", text).Output()
	if err == nil {
		t.Fatal("expected a failing command")
	}
	return err
}

func TestWrapStderr(t *testing.T) {
	err := dockerExitError(t, "Error: No such object: warp-relay-warp-1\n")
	wrapped := wrapStderr(err)
	if !strings.Contains(wrapped.Error(), "No such object: warp-relay-warp-1") {
		t.Fatalf("wrapped error = %q, want docker stderr text", wrapped.Error())
	}
	if !errors.Is(wrapped, err) {
		t.Fatal("wrapped error does not preserve the original")
	}

	plain := errors.New("boom")
	if wrapStderr(plain) != plain {
		t.Fatal("non-ExitError was wrapped")
	}
}

func TestEnsureMissingFromDockerStderr(t *testing.T) {
	err := wrapStderr(dockerExitError(t, "Error: No such object: warp-relay-warp-1\n"))
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return nil, err }}
	m := newTestManager(testConfig(1), fr, nil, nil, time.Now)

	if got := m.stateOf(context.Background(), 1); got != "missing" {
		t.Fatalf("stateOf = %q, want missing", got)
	}
	if err := m.Ensure(context.Background()); err != nil {
		t.Fatalf("Ensure: %v", err)
	}
	if calls := fr.matching("run"); len(calls) != 1 {
		t.Fatalf("docker run calls = %d, want 1", len(calls))
	}
}

func TestNearLimitDailyDropResetsWatermark(t *testing.T) {
	used := 95
	usage := func(string) Usage { return Usage{Used: used, Limit: 100} }
	var probes int
	probe := func(context.Context, string, string) (int, bool, error) {
		probes++
		return 200, false, nil
	}
	fr := &fakeRunner{output: func([]string) ([]byte, error) { return []byte("running\n"), nil }}
	m := newTestManager(testConfig(1), fr, probe, usage, time.Now)

	m.tick(context.Background())
	if probes != 1 {
		t.Fatalf("first threshold probe = %d, want 1", probes)
	}

	used = 91
	m.tick(context.Background())
	if probes != 2 {
		t.Fatalf("probe after daily drop = %d, want 2", probes)
	}

	used = 100
	m.tick(context.Background())
	if probes != 2 {
		t.Fatalf("probe before margin advance = %d, want 2", probes)
	}

	used = 101
	m.tick(context.Background())
	if probes != 3 {
		t.Fatalf("later threshold crossing probe = %d, want 3", probes)
	}
}

// The console polls this every few seconds, so a discovered egress and tunnel
// must be cached: re-tracing each relay per poll is what made the page take 15s.
func TestRelaysCachesIdentityAndKeepsOrder(t *testing.T) {
	fr := &fakeRunner{output: func(args []string) ([]byte, error) {
		switch args[0] {
		case "inspect":
			return []byte("running\n"), nil
		case "exec":
			return []byte("inet6 2001:db8::9/128 scope global\n"), nil
		}
		return nil, errors.New("unexpected docker call")
	}}
	var traces atomic.Int32
	m := New(Options{
		Config: testConfig(3),
		Runner: fr,
		Now:    time.Now,
		egress: func(_ context.Context, proxy string) (string, error) {
			traces.Add(1)
			return "2001:db8::" + proxy, nil
		},
		sleep: noSleep,
	})

	first := m.Relays(context.Background())
	if len(first) != 3 || first[0].Index != 1 || first[2].Index != 3 {
		t.Fatalf("relays = %+v, want three ordered by index", first)
	}
	if got := traces.Load(); got != 3 {
		t.Fatalf("egress traces = %d, want one per relay", got)
	}
	for _, s := range first {
		if s.Egress == "" || s.Tunnel == "" {
			t.Fatalf("relay %d = %+v, want a cached egress and tunnel", s.Index, s)
		}
	}

	traces.Store(0)
	fr.mu.Lock()
	fr.calls = nil
	fr.mu.Unlock()
	second := m.Relays(context.Background())
	if got := traces.Load(); got != 0 {
		t.Fatalf("egress traces on the second call = %d, want 0", got)
	}
	for _, call := range fr.matching("exec") {
		t.Fatalf("second call re-read the tunnel: %v", call)
	}
	if len(second) != 3 || second[1].Tunnel != first[1].Tunnel || second[1].Egress != first[1].Egress {
		t.Fatalf("second call = %+v, want the cached identity of %+v", second, first)
	}
}

// Quota is enforced per public IP, so callers must key their accounting on the
// discovered egress rather than the relay's port: a rekey keeps the port and
// changes the IP.
func TestEgressForTracksTheObservedIdentity(t *testing.T) {
	cfg := testConfig(2)
	m := New(Options{Config: cfg, Runner: &fakeRunner{}, Now: time.Now, sleep: noSleep})
	m.mu.Lock()
	m.relayLocked(2).egress = "2001:db8::2"
	m.mu.Unlock()

	if got := m.EgressFor(cfg.ProxyURL(2)); got != "2001:db8::2" {
		t.Fatalf("EgressFor(relay 2) = %q, want the discovered egress", got)
	}
	if got := m.EgressFor(cfg.ProxyURL(1)); got != "" {
		t.Fatalf("EgressFor(relay 1) = %q, want empty before discovery", got)
	}
	if got := m.EgressFor("socks5h://127.0.0.1:1"); got != "" {
		t.Fatalf("EgressFor(unknown) = %q, want empty", got)
	}
}
