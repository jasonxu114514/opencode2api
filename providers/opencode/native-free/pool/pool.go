// Package pool carries the clean-exit pool written by providers/opencode/clean-exit into
// the native broker. It owns every read of that file, the verdict it accepts
// from the official-client judge, and the decay between a rate limit (which a
// node can recover from) and a quota burn (which locks the exit IP for the
// rest of the verification TTL). It never contacts the mihomo controller, the
// upstream, or the official client: selection is pure state so unit tests need
// no network.
package pool

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
)

// PoolVersion is the v1 on-disk schema of clean-exit.json; PoolVersionV2 is
// the model-scoped v2 schema keyed by "<ip>|<model>".
const (
	PoolVersion   = 1
	PoolVersionV2 = 2
)

// MaxCleanTTLMs is the longest clean verification TTL the broker honors. It
// matches the clean-exit TTL ceiling so a hand-edited pool cannot keep a stale
// verdict alive indefinitely.
const MaxCleanTTLMs int64 = 30 * 24 * 60 * 60 * 1000

// ActiveIPThreshold is the minimum number of usable clean exits the broker
// wants per concurrently active exit. Reaching 500 RPM through one IP invites
// quota and rate limits, so a pool whose usable exits dropped under 10x the
// active count is the signal to run the clean-exit judge again.
const ActiveIPThreshold = 10

// DefaultCooldown is the fallback rate-limit cooldown, matching the preserved
// broker's conservative default.
const DefaultCooldown = 5 * time.Minute

const maxRetryAfter = 24 * time.Hour

var (
	// ErrClosed reports a pool that has been shut down.
	ErrClosed = errors.New("pool: closed")
	// ErrNoCleanExit reports that no usable exit survived the filters.
	ErrNoCleanExit = errors.New("pool: no clean exit available")
)

// Status is the clean-exit judge verdict for one exit.
type Status string

const (
	// StatusClean means the official client exited 0 with a non-empty text
	// event through this exit: only such exits are selectable.
	StatusClean Status = "clean"
	// StatusBurned means this exit hit the free usage limit.
	StatusBurned Status = "burned"
	// StatusUnknown means the probe failed without proof of a burn.
	StatusUnknown Status = "unknown"
)

// Event is one classified upstream observation for a selected exit. A 429 is
// a rate limit: the exit is recoverable and its cooldown decays. A burned
// verdict is quota exhaustion: the exit IP is locked until its stored
// verification TTL lapses. Any other status is neutral and leaves state alone.
type Event struct {
	Status      int
	RetryAfter  string
	Verdict     Status
	VerdictAt   time.Time
	CooldownDur time.Duration
}

// Entry is one clean-exit pool entry as written by providers/opencode/clean-exit.
type Entry struct {
	IP         string `json:"ip"`
	Node       string `json:"node"`
	Status     Status `json:"status"`
	VerifiedAt string `json:"verifiedAt"`
	TTLMs      int64  `json:"ttlMs"`
	Model      string `json:"model"`
	Proxy      string `json:"proxy,omitempty"`
}

// Store is the parsed clean-exit.json document. Nodes is keyed by exit IP (v1)
// or "<ip>|<model>" (v2).
type Store struct {
	Version   int              `json:"version"`
	UpdatedAt string           `json:"updatedAt"`
	Nodes     map[string]Entry `json:"nodes"`
}

// Node is one selectable exit with its decoded verification time.
type Node struct {
	IP        string
	Node      string
	Model     string
	Proxy     string
	Status    Status
	Verified  time.Time
	TTLMs     int64
	Cooldown  time.Time
	BurnUntil time.Time
}

// Lease hands one exit to exactly one caller's current request burst. The
// caller must report the observed upstream event through Report before it
// stops using the exit, and Release when the hold ends.
type Lease struct {
	pool *Pool
	node *Node
	once sync.Once
}

// Options configure a Pool.
type Options struct {
	// Factor bounds usable exits against concurrently active exits. Zero
	// selects ActiveIPThreshold. It must be >= 1.
	Factor int
	// Cooldown is how long a rate-limited node stays out of selection when the
	// upstream gives no Retry-After hint. Zero selects DefaultCooldown.
	Cooldown time.Duration
	// MaxCooldown caps Retry-After and configured cooldowns.
	MaxCooldown time.Duration
	// Now, when set, supplies the clock. Tests use it.
	Now func() time.Time
}

// Pool is the concurrency-safe, on-disk-backed clean-exit pool. It caches the
// parsed store and refreshes it when the file's mtime changes, so a judge run
// that appends fresh verdicts is picked up without a restart.
type Pool struct {
	path     string
	opts     Options
	mu       sync.Mutex
	mod      time.Time
	nodes    map[string]*Node
	lastNode string
	active   map[string]*leaseRef
	closed   bool
	nowFn    func() time.Time
}

type leaseRef struct {
	refs int
}

// NewOptions normalizes opts without touching disk: Factor defaults to
// ActiveIPThreshold, Cooldown to DefaultCooldown, MaxCooldown to 24h, and Now
// to time.Now. Negative values are rejected.
func NewOptions(opts Options) (Options, error) {
	if opts.Factor < 0 {
		return Options{}, errors.New("pool: factor must not be negative")
	}
	if opts.Cooldown < 0 || opts.MaxCooldown < 0 {
		return Options{}, errors.New("pool: cooldowns must not be negative")
	}
	if opts.Factor == 0 {
		opts.Factor = ActiveIPThreshold
	}
	if opts.Cooldown == 0 {
		opts.Cooldown = DefaultCooldown
	}
	if opts.MaxCooldown == 0 {
		opts.MaxCooldown = maxRetryAfter
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return opts, nil
}

// New builds an empty in-memory pool for tests and hosts that supply exits
// through another channel.
func New(opts Options) (*Pool, error) {
	normalized, err := NewOptions(opts)
	if err != nil {
		return nil, err
	}
	return &Pool{
		opts:   normalized,
		nodes:  map[string]*Node{},
		active: map[string]*leaseRef{},
		nowFn:  normalized.Now,
	}, nil
}

// Load parses one clean-exit store, keeps only well-formed entries, and feeds
// them to the pool. Wrong versions, invalid JSON, or a missing nodes table are
// rejected: the broker fails closed rather than inventing exits.
func Load(path string, opts Options) (*Pool, error) {
	normalized, err := NewOptions(opts)
	if err != nil {
		return nil, err
	}
	p := &Pool{
		path:   path,
		opts:   normalized,
		nodes:  map[string]*Node{},
		active: map[string]*leaseRef{},
		nowFn:  normalized.Now,
	}
	if err := p.reloadLocked(); err != nil {
		return nil, err
	}
	return p, nil
}

// Close releases the pool's held state. Further acquires fail.
func (p *Pool) Close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	return nil
}

// Path reports the backing clean-exit store, or the empty string.
func (p *Pool) Path() string {
	return p.path
}

// Nodes returns every exit the pool currently considers usable, sorted by
// exit IP and rotated past last so a caller that selects head-of-list still
// spreads load across runs.
func (p *Pool) Nodes() []Node {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.reloadLocked(); err != nil {
		return nil
	}
	nodes := p.usableLocked(p.nowFn())
	if len(nodes) == 0 {
		return nil
	}
	nodes = rotate(nodes, p.lastNode)
	return nodes
}

// NodesForModel returns every usable exit matching model (ignoring an optional
// "opencode/" prefix). An empty model matches every usable exit.
func (p *Pool) NodesForModel(model string) []Node {
	want := strings.TrimPrefix(strings.TrimSpace(model), "opencode/")
	all := p.Nodes()
	if want == "" {
		return all
	}
	out := make([]Node, 0, len(all))
	for _, n := range all {
		if n.Model == "" || strings.TrimPrefix(strings.TrimSpace(n.Model), "opencode/") == want {
			out = append(out, n)
		}
	}
	return out
}

// Stats summarizes the pool for health endpoints and the load harness.
type Stats struct {
	Entries     int
	Validated   int
	Usable      int
	Cooling     int
	Burned      int
	ActiveIPs   int
	TargetIPs   int
	NeedsRefill bool
}

// Stats reports current pool counts. ActiveIPs counts the exits currently held
// by leases, which is the demand side of the 10x threshold.
func (p *Pool) Stats() Stats {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.reloadLocked(); err != nil {
		return Stats{TargetIPs: p.thresholdLocked(0)}
	}
	now := p.nowFn()
	s := Stats{Entries: len(p.nodes), ActiveIPs: len(p.active), TargetIPs: p.thresholdLocked(len(p.active))}
	for _, node := range p.nodes {
		if node.Status == StatusBurned || node.BurnUntil.After(now) {
			s.Burned++
			continue
		}
		if node.Status != StatusClean || !node.Verified.Add(durationMs(node.TTLMs)).After(now) {
			continue
		}
		s.Validated++
		if node.Cooldown.After(now) {
			s.Cooling++
		}
	}
	s.Usable = len(p.usableLocked(now))
	s.NeedsRefill = s.Usable < s.TargetIPs
	return s
}

// Acquire hands out one usable exit, ordered after the node used last so a
// burst rotates instead of hammering the head of the list. It returns
// ErrNoCleanExit when nothing is usable and ErrClosed after Close.
func (p *Pool) Acquire() (*Lease, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, ErrClosed
	}
	if err := p.reloadLocked(); err != nil {
		return nil, err
	}
	nodes := p.usableLocked(p.nowFn())
	if len(nodes) == 0 {
		return nil, ErrNoCleanExit
	}
	nodes = rotate(nodes, p.lastNode)
	node := nodes[0]
	p.lastNode = node.Node
	ref := p.active[node.IP]
	if ref == nil {
		ref = &leaseRef{}
		p.active[node.IP] = ref
	}
	ref.refs++
	return &Lease{pool: p, node: &node}, nil
}

// Release ends one lease hold. The exit stays in rotation: a rate limit or a
// burn is recorded through Report, not inferred from a request ending.
func (p *Pool) Release(lease *Lease) {
	if lease == nil || lease.pool == nil {
		return
	}
	lease.once.Do(func() {
		p := lease.pool
		p.mu.Lock()
		defer p.mu.Unlock()
		ref := p.active[lease.node.IP]
		if ref == nil {
			return
		}
		ref.refs--
		if ref.refs <= 0 {
			delete(p.active, lease.node.IP)
		}
	})
}

// Report classifies one upstream observation against a leased exit.
//
// 429 is a rate limit: the node cools down for the Retry-After hint (or the
// configured cooldown) and returns to selection when it expires. A burned
// verdict is quota exhaustion: the exit IP is locked until its stored
// verification TTL lapses, because quota is keyed by exit IP, not by request.
// Everything else leaves the node selectable.
func (p *Pool) Report(lease *Lease, ev Event) {
	if lease == nil || lease.pool == nil {
		return
	}
	owner := lease.pool
	owner.mu.Lock()
	defer owner.mu.Unlock()
	node := owner.nodes[lease.node.IP]
	if node == nil {
		return
	}
	now := owner.nowFn()
	if ev.Status == http.StatusTooManyRequests {
		wait := owner.opts.Cooldown
		if hint := owner.retryAfter(ev.RetryAfter, now); hint > wait {
			wait = hint
		}
		if ev.CooldownDur > wait {
			wait = ev.CooldownDur
		}
		if wait > owner.opts.MaxCooldown {
			wait = owner.opts.MaxCooldown
		}
		if wait > 0 {
			node.Cooldown = now.Add(wait)
		}
		return
	}
	if ev.Verdict == StatusBurned {
		at := ev.VerdictAt
		if at.IsZero() {
			at = now
		}
		node.BurnUntil = at.Add(durationMs(node.TTLMs))
	}
}

func (p *Pool) retryAfter(value string, now time.Time) time.Duration {
	v := strings.TrimSpace(value)
	if v == "" {
		return 0
	}
	if secs, err := time.ParseDuration(v + "s"); err == nil && secs > 0 {
		return secs
	}
	if when, err := http.ParseTime(v); err == nil {
		if d := when.Sub(now); d > 0 {
			return d
		}
	}
	return 0
}

// Threshold reports Factor*max(active,1), the usable-exit count the pool wants
// in front of the given number of concurrently active exits.
func (p *Pool) Threshold(active int) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.thresholdLocked(active)
}

// NeedsValidation reports whether the pool has fewer usable exits than the
// 10x active-IP threshold. The broker triggers an on-demand clean-exit run
// when this is true.
func (p *Pool) NeedsValidation() bool {
	s := p.Stats()
	return s.Usable < s.TargetIPs
}

// NeedsValidationFor applies the threshold rule against an observed active
// count, for a caller that tracks its own concurrent demand.
func (p *Pool) NeedsValidationFor(active int) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := p.reloadLocked(); err != nil {
		return true
	}
	return len(p.usableLocked(p.nowFn())) < p.thresholdLocked(active)
}

func (p *Pool) thresholdLocked(active int) int {
	if active < 0 {
		active = 0
	}
	factor := p.opts.Factor
	if factor < 1 {
		factor = 1
	}
	// One active exit still needs a full factor of standby exits, otherwise an
	// idle broker would never refill.
	if active == 0 {
		active = 1
	}
	return factor * active
}

func (p *Pool) reloadLocked() error {
	if p.path == "" {
		return nil
	}
	info, err := os.Stat(p.path)
	if err != nil {
		return fmt.Errorf("read clean-exit pool %s: %w", p.path, err)
	}
	if !p.mod.IsZero() && info.ModTime().Equal(p.mod) {
		return nil
	}
	raw, err := os.ReadFile(p.path)
	if err != nil {
		return fmt.Errorf("read clean-exit pool %s: %w", p.path, err)
	}
	next, err := decodeStore(raw)
	if err != nil {
		return fmt.Errorf("clean-exit pool %s: %w", p.path, err)
	}
	// Carry runtime decay state across reloads; the on-disk file never holds
	// observed 429 cooldowns.
	for ip, node := range next {
		if prev, ok := p.nodes[ip]; ok {
			node.Cooldown = prev.Cooldown
			node.BurnUntil = prev.BurnUntil
		}
	}
	p.nodes = next
	p.mod = info.ModTime()
	return nil
}

func decodeStore(raw []byte) (map[string]*Node, error) {
	var store Store
	if err := json.Unmarshal(raw, &store); err != nil {
		return nil, errors.New("not valid JSON")
	}
	if store.Version != PoolVersion && store.Version != PoolVersionV2 {
		return nil, fmt.Errorf("unsupported version %d", store.Version)
	}
	next := make(map[string]*Node, len(store.Nodes))
	for key, entry := range store.Nodes {
		if entry.IP != key && (entry.Model == "" || key != entry.IP+"|"+entry.Model) {
			continue
		}
		node, ok := canonicalEntry(entry)
		if !ok {
			continue
		}
		if prev, exists := next[key]; exists && prev.Verified.After(node.Verified) {
			continue
		}
		next[key] = node
	}
	return next, nil
}

func canonicalEntry(entry Entry) (*Node, bool) {
	ip := strings.TrimSpace(entry.IP)
	nodeName := strings.TrimSpace(entry.Node)
	if ip == "" || nodeName == "" || strings.ContainsAny(entry.IP+entry.Node, "\x00\r\n") {
		return nil, false
	}
	if entry.Status != StatusClean && entry.Status != StatusBurned && entry.Status != StatusUnknown {
		return nil, false
	}
	if entry.TTLMs <= 0 || entry.TTLMs > MaxCleanTTLMs {
		return nil, false
	}
	verified, err := time.Parse(time.RFC3339, entry.VerifiedAt)
	if err != nil {
		return nil, false
	}
	return &Node{
		IP:       entry.IP,
		Node:     entry.Node,
		Model:    entry.Model,
		Proxy:    strings.TrimSpace(entry.Proxy),
		Status:   entry.Status,
		Verified: verified,
		TTLMs:    entry.TTLMs,
	}, true
}

func (p *Pool) usableLocked(now time.Time) []Node {
	out := make([]Node, 0, len(p.nodes))
	for _, node := range p.nodes {
		if node.Status != StatusClean || node.TTLMs <= 0 || node.TTLMs > MaxCleanTTLMs {
			continue
		}
		if !node.Verified.Add(durationMs(node.TTLMs)).After(now) {
			continue
		}
		if node.BurnUntil.After(now) || node.Cooldown.After(now) {
			continue
		}
		out = append(out, *node)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IP != out[j].IP {
			return out[i].IP < out[j].IP
		}
		return out[i].Node < out[j].Node
	})
	return out
}

func durationMs(ms int64) time.Duration {
	if ms <= 0 {
		return 0
	}
	return time.Duration(ms) * time.Millisecond
}

func rotate(nodes []Node, last string) []Node {
	if len(nodes) < 2 || last == "" {
		return nodes
	}
	for i := range nodes {
		if nodes[i].Node == last {
			out := make([]Node, 0, len(nodes))
			out = append(out, nodes[i+1:]...)
			out = append(out, nodes[:i+1]...)
			return out
		}
	}
	return nodes
}

// ParseStore decodes a clean-exit store document without touching disk. It
// lets tests and the Node harness agree on the schema shape.
func ParseStore(raw []byte) (Store, error) {
	var store Store
	if err := json.Unmarshal(raw, &store); err != nil {
		return Store{}, fmt.Errorf("clean-exit pool is not valid JSON: %w", err)
	}
	return store, nil
}
