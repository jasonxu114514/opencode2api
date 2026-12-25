package pool

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"
)

var base = time.Date(2026, 12, 15, 12, 0, 0, 0, time.UTC)

func fixedNow(now time.Time) func() time.Time {
	return func() time.Time { return now }
}

func writePool(t *testing.T, doc any) string {
	t.Helper()
	data, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "clean-exit.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func storeDoc(nodes map[string]Entry) Store {
	for ip, entry := range nodes {
		entry.IP = ip
		nodes[ip] = entry
	}
	return Store{Version: PoolVersion, UpdatedAt: base.Format(time.RFC3339), Nodes: nodes}
}

// A usable pool keeps exactly the unexpired clean entries. Burned, unknown,
// expired, and mis-keyed nodes must never be selectable.
func TestLoadKeepsOnlyValidatedUnexpiredNodes(t *testing.T) {
	valid := base.Add(-time.Hour).Format(time.RFC3339)
	path := writePool(t, Store{Version: PoolVersion, UpdatedAt: base.Format(time.RFC3339), Nodes: map[string]Entry{
		"1.1.1.1": {IP: "1.1.1.1", Node: "clean", Status: StatusClean, VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		// The decoder drops an entry whose embedded ip disagrees with its key:
		// the Node harness keys by IP and always embeds the same value.
		"2.2.2.2": {Node: "mis-keyed", Status: StatusClean, VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"3.3.3.3": {IP: "3.3.3.3", Node: "expired", Status: StatusClean, VerifiedAt: base.Add(-7 * time.Hour).Format(time.RFC3339), TTLMs: 6 * 3600 * 1000},
		"4.4.4.4": {IP: "4.4.4.4", Node: "burned", Status: StatusBurned, VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
		"5.5.5.5": {IP: "5.5.5.5", Node: "unknown", Status: StatusUnknown, VerifiedAt: valid, TTLMs: 6 * 3600 * 1000},
	}})
	p, err := Load(path, Options{Now: fixedNow(base)})
	if err != nil {
		t.Fatal(err)
	}
	nodes := p.Nodes()
	if len(nodes) != 1 || nodes[0].Node != "clean" {
		t.Fatalf("validated nodes = %+v", nodes)
	}
	if s := p.Stats(); s.Usable != 1 || s.Validated != 1 || s.Burned != 1 {
		t.Fatalf("stats = %+v", s)
	}
}

// A wrong version, invalid JSON, or an unreadable pool is a hard failure so the
// broker serves 503 instead of guessing exits.
func TestLoadRejectsBadStores(t *testing.T) {
	for name, raw := range map[string]string{
		"bad version": `{"version":99,"nodes":{}}`,
		"bad json":    `{"version":`,
	} {
		path := filepath.Join(t.TempDir(), "clean-exit.json")
		if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(path, Options{}); err == nil {
			t.Fatalf("%s: load accepted a malformed pool", name)
		}
	}
	if _, err := Load(filepath.Join(t.TempDir(), "absent.json"), Options{}); err == nil {
		t.Fatal("missing pool file was accepted")
	}
}

// 429 is a rate limit: the exit cools down for the Retry-After window and
// returns to selection once it decays.
func TestRateLimitCoolsTheNodeAndDecays(t *testing.T) {
	now := base
	p, err := newMemPool(t, now, 1)
	if err != nil {
		t.Fatal(err)
	}
	nodes := p.Nodes()
	if len(nodes) == 0 {
		t.Fatal("no selectable nodes")
	}
	lease, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Report(lease, Event{Status: http.StatusTooManyRequests, RetryAfter: "600"})
	p.Release(lease)
	if len(p.Nodes()) != 0 {
		t.Fatal("rate-limited node stayed selectable immediately")
	}
	if s := p.Stats(); s.Cooling != 1 {
		t.Fatalf("cooling count = %+v", s)
	}

	next := now.Add(601 * time.Second)
	setNow(p, next)
	if len(p.Nodes()) != 1 {
		t.Fatal("rate-limit cooldown did not decay")
	}
}

// A burned verdict is quota exhaustion: the exit IP is locked until its
// verification TTL lapses, not merely until a cooldown passes.
func TestBurnedVerdictLocksExitForVerificationTTL(t *testing.T) {
	now := base
	p, err := newMemPool(t, now, 1)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Report(lease, Event{Verdict: StatusBurned, VerdictAt: now})
	p.Release(lease)
	if s := p.Stats(); s.Burned != 1 || s.Usable != 0 {
		t.Fatalf("burn stats = %+v", s)
	}
	setNow(p, now.Add(3*time.Hour))
	if len(p.Nodes()) != 0 {
		t.Fatal("burned exit was selectable before its TTL lapsed")
	}
	// A burn consumes the verification: when its TTL lapses the entry expires
	// instead of silently becoming selectable again.
	setNow(p, now.Add(8*time.Hour+time.Second))
	if len(p.Nodes()) != 0 {
		t.Fatal("burned exit became selectable again without a fresh verdict")
	}
	if s := p.Stats(); s.Burned != 0 || s.Validated != 0 || s.Usable != 0 {
		t.Fatalf("post-burn stats = %+v", s)
	}
}

// The threshold trigger is usable < 10x active, so a pool with 40 usable exits
// and 4 active leases is healthy while 9 usable exits with 1 active lease is
// not.
func TestTenTimesActiveIPThreshold(t *testing.T) {
	now := base
	p, err := New(Options{Now: fixedNow(now)})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 40 {
		ip := "10.0.0." + itoa(i+1)
		if err := insert(p, ip, "node-"+itoa(i), now, 8*time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	if p.NeedsValidationFor(4) {
		t.Fatal("40 usable exits with 4 active leases triggered validation")
	}
	if !p.NeedsValidationFor(5) {
		t.Fatal("40 usable exits with 5 active leases did not trigger validation")
	}
	setNow(p, base)
	if got := p.Threshold(0); got != ActiveIPThreshold {
		t.Fatalf("threshold at zero active = %d", got)
	}
	if got := p.Threshold(3); got != 30 {
		t.Fatalf("threshold at 3 active = %d", got)
	}
}

// A growing active count drives NeedsValidation once usable exits fall under
// 10x, which is the on-demand clean-exit trigger.
func TestNeedsValidationReflectsActiveAndUsable(t *testing.T) {
	now := base
	p, err := New(Options{Now: fixedNow(now)})
	if err != nil {
		t.Fatal(err)
	}
	for i := range 9 {
		if err := insert(p, "10.0.1."+itoa(i+1), "node-"+itoa(i), now, 8*time.Hour); err != nil {
			t.Fatal(err)
		}
	}
	if !p.NeedsValidationFor(1) {
		t.Fatal("9 usable exits against 1 active did not trigger validation")
	}
	lease, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Report(lease, Event{Status: http.StatusTooManyRequests, RetryAfter: "1"})
	p.Release(lease)
	if !p.NeedsValidation() {
		t.Fatal("a cooling pool reported no refill need")
	}
}

// Refresh is mtime-driven: a judge run that adds fresh verdicts is picked up
// without a restart, and carries the observed cooldowns across the reload.
func TestReloadPicksUpFreshVerdicts(t *testing.T) {
	now := base
	doc := storeDoc(map[string]Entry{
		"1.1.1.1": {Node: "first", Status: StatusClean, VerifiedAt: now.Add(-time.Hour).Format(time.RFC3339), TTLMs: 6 * 3600 * 1000},
	})
	path := writePool(t, doc)
	p, err := Load(path, Options{Now: fixedNow(now)})
	if err != nil {
		t.Fatal(err)
	}
	lease, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Report(lease, Event{Status: http.StatusTooManyRequests, RetryAfter: "3600"})
	p.Release(lease)
	if len(p.Nodes()) != 0 {
		t.Fatal("cooldown not applied before reload")
	}

	doc.Nodes["2.2.2.2"] = Entry{IP: "2.2.2.2", Node: "second", Status: StatusClean, VerifiedAt: now.Add(-time.Hour).Format(time.RFC3339), TTLMs: 6 * 3600 * 1000}
	if err := touchPool(t, path, doc); err != nil {
		t.Fatal(err)
	}
	nodes := p.Nodes()
	if len(nodes) != 1 || nodes[0].Node != "second" {
		t.Fatalf("reloaded nodes = %+v", nodes)
	}
	setNow(p, now.Add(2*time.Hour))
	nodes = p.Nodes()
	if len(nodes) != 2 {
		t.Fatalf("cooldown did not survive reload: %+v", nodes)
	}
}

// Acquire rotates past the node used last so a burst spreads over exits.
func TestAcquireRotatesPastLastNode(t *testing.T) {
	now := base
	p, err := newMemPool(t, now, 3)
	if err != nil {
		t.Fatal(err)
	}
	first, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Release(first)
	second, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	defer p.Release(second)
	if first.node.Node == second.node.Node {
		t.Fatal("acquire repeated the previous node")
	}
}

func TestCloseThenAcquireFails(t *testing.T) {
	p, err := New(Options{})
	if err != nil {
		t.Fatal(err)
	}
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Acquire(); err != ErrClosed {
		t.Fatalf("acquire after close = %v", err)
	}
}

func TestReportIgnoresNeutralEvents(t *testing.T) {
	now := base
	p, err := newMemPool(t, now, 1)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := p.Acquire()
	if err != nil {
		t.Fatal(err)
	}
	p.Report(lease, Event{Status: http.StatusInternalServerError})
	p.Release(lease)
	if len(p.Nodes()) != 1 {
		t.Fatal("a 5xx cooled the node; 5xx is a selection problem, not a rate limit")
	}
}

// --- helpers -------------------------------------------------------------

func mustJSON(t *testing.T, v any) []byte {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func touchPool(t *testing.T, path string, doc Store) error {
	t.Helper()
	if err := os.WriteFile(path, mustJSON(t, doc), 0o600); err != nil {
		return err
	}
	// mtime resolution is coarse; force the next stat to differ.
	stamp := time.Now().Add(time.Second)
	return os.Chtimes(path, stamp, stamp)
}

func setNow(p *Pool, now time.Time) {
	p.mu.Lock()
	p.nowFn = fixedNow(now)
	p.mu.Unlock()
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var digits []byte
	for i > 0 {
		digits = append([]byte{byte('0' + i%10)}, digits...)
		i /= 10
	}
	return string(digits)
}

func insert(p *Pool, ip, node string, verified time.Time, ttl time.Duration) error {
	entry := Entry{
		IP:         ip,
		Node:       node,
		Status:     StatusClean,
		VerifiedAt: verified.Format(time.RFC3339),
		TTLMs:      ttl.Milliseconds(),
	}
	canonical, ok := canonicalEntry(entry)
	if !ok {
		return errInvalidEntry
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.nodes[ip] = canonical
	return nil
}

var errInvalidEntry = errEntry("invalid entry")

type errEntry string

func (e errEntry) Error() string { return string(e) }

func newMemPool(t *testing.T, now time.Time, size int) (*Pool, error) {
	t.Helper()
	p, err := New(Options{Now: fixedNow(now)})
	if err != nil {
		return nil, err
	}
	for i := range size {
		if err := insert(p, "10.0.0."+itoa(i+1), "node-"+itoa(i), now, 8*time.Hour); err != nil {
			return nil, err
		}
	}
	return p, nil
}

func TestPoolV2ModelScopedLoadAndProxy(t *testing.T) {
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	path := filepath.Join(t.TempDir(), "clean-v2.json")
	doc := Store{
		Version:   PoolVersionV2,
		UpdatedAt: now.Format(time.RFC3339),
		Nodes: map[string]Entry{
			"10.0.0.1|deepseek-v4.1-flash-free": {
				IP: "10.0.0.1", Node: "node-ds", Status: StatusClean,
				VerifiedAt: now.Format(time.RFC3339), TTLMs: int64(6 * time.Hour / time.Millisecond),
				Model: "deepseek-v4.1-flash-free", Proxy: "socks5h://127.0.0.1:53000",
			},
			"10.0.0.1|muse-ember-1.1-free": {
				IP: "10.0.0.1", Node: "node-muse", Status: StatusClean,
				VerifiedAt: now.Format(time.RFC3339), TTLMs: int64(6 * time.Hour / time.Millisecond),
				Model: "muse-ember-1.1-free", Proxy: "socks5h://127.0.0.1:53001",
			},
		},
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	p, err := Load(path, Options{Now: fixedNow(now)})
	if err != nil {
		t.Fatalf("Load v2: %v", err)
	}
	ds := p.NodesForModel("deepseek-v4.1-flash-free")
	muse := p.NodesForModel("opencode/muse-ember-1.1-free")
	if len(ds) != 1 || ds[0].Node != "node-ds" || ds[0].Proxy != "socks5h://127.0.0.1:53000" {
		t.Fatalf("ds nodes = %+v", ds)
	}
	if len(muse) != 1 || muse[0].Node != "node-muse" || muse[0].Proxy != "socks5h://127.0.0.1:53001" {
		t.Fatalf("muse nodes = %+v", muse)
	}
}
