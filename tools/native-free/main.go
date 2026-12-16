// Command native-free is a small OpenAI-compatible broker for the OpenCode
// free tier. It reproduces the verified official OpenCode 2.5.1 inference
// envelope natively: the official account credential, the official 12-tool
// body template, the exact raw HTTP/1.1 header order, the Bun ClientHello, and
// a clean-exit pool that is rotated by rewriting the mihomo selector.
//
// It talks to opencode.ai over the patched httpx.BunTransport DialTLS
// primitive, one clean exit at a time. It never runs the official
// /usr/bin/opencode binary and never prints the account credential or proxy
// password.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"opencode2api/internal/httpx"
	"opencode2api/tools/native-free/pool"
)

const cleanPoolFactor = pool.ActiveIPThreshold

const (
	defaultListen     = "127.0.0.1:8790"
	defaultController = "http://127.0.0.1:17893"
	defaultCleanPool  = "./clean-exit.json"
	defaultCredDB     = "~/.local/share/opencode/opencode.db"
	defaultBody       = "tools/native-free/official-body.json"
	defaultModel      = "deepseek-v4.1-flash-free"
	defaultOrgID      = "wrk_01KSKGAD4B6YPCRFKSRCRZJ7G0"
	defaultProjectID  = "c9e1ef862a769cb4d2ee3dcdac80dcaa214897d9"

	// verifiedSession is the session captured from the official OpenCode
	// 2.5.1 request that returned HTTP 200 with HTTP/1.1 and the Bun
	// ClientHello. Live probes showed that freshly minted canonical ids can
	// time out even when the rest of the envelope is exact, so the verified
	// id is the default fallback rather than a freshly derived one.
	verifiedSession = "ses_d8ce1673dffeZtDQb0jg3zQgge"

	mihomoGroup = "ofm-outlet"

	upstreamAddr   = "opencode.ai:443"
	upstreamHost   = "opencode.ai"
	upstreamPath   = "/inference/openai/v1/chat/completions"
	officialUAPath = "opencode/latest/2.5.1/cli"

	maxResponseBytes int64 = 32 << 20
	maxErrorBytes    int64 = 64 << 10
	maxCleanTTLms    int64 = 30 * 24 * 60 * 60 * 1000

	defaultMaxRequestBytes int64 = 1 << 20
	defaultMaxConcurrency        = 4
	stateFileVersion             = 1
	defaultRetryCooldown         = 5 * time.Minute
	maxRetryCooldown             = 24 * time.Hour
	stateBurnRetention           = 7 * 24 * time.Hour

	// sessionPinTTL bounds how long a client session stays pinned to the
	// clean exit it first reached, so one conversation keeps its upstream
	// prompt cache and TTFT profile without being stuck on a stale exit
	// forever.
	sessionPinTTL = time.Hour
)

var (
	officialSessionPattern = regexp.MustCompile(`^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$`)
	projectPattern         = regexp.MustCompile(`^[0-9a-f]{40}$`)
	credentialQuery        = "SELECT value FROM credential WHERE integration_id='opencode' AND active=1 LIMIT 1;"
)

// --- configuration -------------------------------------------------------

type config struct {
	listen          string
	controller      string
	secret          string
	proxy           string
	cleanPool       string
	credentialDB    string
	orgID           string
	projectID       string
	bodyTemplate    string
	model           string
	session         string
	sessionTemplate string
	apiKey          string
	stateFile       string
	maxRequestBytes int64
	maxConcurrency  int
	maxAttempts     int
	rateRPM         int
	rateBurst       int
	timeout         time.Duration
}

func parseFlags(args []string) (config, error) {
	var cfg config
	orgDefault := strings.TrimSpace(os.Getenv("NATIVE_FREE_ORG_ID"))
	if orgDefault == "" {
		orgDefault = defaultOrgID
	}
	fs := flag.NewFlagSet("native-free", flag.ContinueOnError)
	fs.SetOutput(os.Stderr)
	fs.StringVar(&cfg.listen, "listen", defaultListen, "HTTP listen address")
	fs.StringVar(&cfg.controller, "controller", defaultController, "mihomo controller base URL")
	fs.StringVar(&cfg.secret, "secret", "", "mihomo controller secret (prefer MIHOMO_SECRET)")
	fs.StringVar(&cfg.proxy, "proxy", "", "mihomo mixed proxy URL (prefer MIHOMO_PROXY)")
	fs.StringVar(&cfg.cleanPool, "clean-pool", defaultCleanPool, "clean-exit pool JSON written by tools/clean-exit")
	fs.StringVar(&cfg.credentialDB, "credential-db", defaultCredDB, "OpenCode sqlite database holding the active credential")
	fs.StringVar(&cfg.orgID, "org-id", orgDefault, "x-opencode-org-id value (default: verified workspace)")
	fs.StringVar(&cfg.projectID, "project", defaultProjectID, "fallback x-opencode-project value (40 lowercase hex)")
	fs.StringVar(&cfg.bodyTemplate, "body-template", defaultBody, "official 2.5.1 JSON body template")
	fs.StringVar(&cfg.model, "model", defaultModel, "advertised /v1/models id and body-template model fallback")
	fs.StringVar(&cfg.session, "session", "", "official session id fallback (default: the verified 2.5.1 session; prefer NATIVE_FREE_SESSION)")
	fs.StringVar(&cfg.sessionTemplate, "session-template", "", "official-shaped session template; {{conversation}} or %s becomes a stable per-conversation suffix")
	fs.StringVar(&cfg.apiKey, "api-key", "", "local API bearer key for /v1/*; empty disables local auth (prefer NATIVE_FREE_API_KEY)")
	fs.StringVar(&cfg.stateFile, "state-file", "", "JSON state file (0600) for burned nodes and 429 cooldowns; empty keeps state in memory")
	fs.Int64Var(&cfg.maxRequestBytes, "max-request-bytes", defaultMaxRequestBytes, "maximum inbound chat request body size in bytes")
	fs.IntVar(&cfg.maxConcurrency, "max-concurrency", defaultMaxConcurrency, "maximum concurrent upstream exchanges on the selected clean exit")
	fs.IntVar(&cfg.maxAttempts, "max-attempts", 3, "bounded upstream attempts across clean exits")
	fs.IntVar(&cfg.rateRPM, "rate-rpm", 0, "local admission cap for chat requests per minute; 0 disables (500 is the 500 RPM profile)")
	fs.IntVar(&cfg.rateBurst, "rate-burst", 20, "maximum burst tokens when --rate-rpm is set")
	fs.DurationVar(&cfg.timeout, "timeout", 180*time.Second, "per-request upstream timeout")
	if err := fs.Parse(args); err != nil {
		return cfg, err
	}
	// Read environment fallbacks after parsing so flag help and parse errors
	// never echo a secret, proxy password, or session id.
	if cfg.secret == "" {
		cfg.secret = os.Getenv("MIHOMO_SECRET")
	}
	if cfg.proxy == "" {
		cfg.proxy = os.Getenv("MIHOMO_PROXY")
	}
	if cfg.session == "" {
		cfg.session = strings.TrimSpace(os.Getenv("NATIVE_FREE_SESSION"))
	}
	if cfg.apiKey == "" {
		cfg.apiKey = os.Getenv("NATIVE_FREE_API_KEY")
	}
	cfg.apiKey = strings.TrimSpace(cfg.apiKey)
	cfg.credentialDB = expandHome(cfg.credentialDB)
	cfg.stateFile = expandHome(cfg.stateFile)
	if err := cfg.validate(); err != nil {
		return cfg, err
	}
	return cfg, nil
}

func (c config) validate() error {
	if strings.TrimSpace(c.listen) == "" {
		return errors.New("--listen must not be empty")
	}
	if strings.TrimSpace(c.controller) == "" {
		return errors.New("--controller must not be empty")
	}
	cu, err := url.Parse(c.controller)
	if err != nil || cu.Host == "" || (cu.Scheme != "http" && cu.Scheme != "https") || cu.User != nil {
		return errors.New("--controller must be an http(s) URL without credentials")
	}
	if c.secretContainsControl() {
		return errors.New("--secret contains control characters")
	}
	if c.proxy != "" {
		pu, err := url.Parse(c.proxy)
		if err != nil || pu.Host == "" {
			return errors.New("--proxy must be an http(s) or socks5 URL")
		}
		switch pu.Scheme {
		case "http", "https", "socks5", "socks5h":
		default:
			return errors.New("--proxy must be an http(s) or socks5 URL")
		}
	}
	if strings.TrimSpace(c.cleanPool) == "" {
		return errors.New("--clean-pool must not be empty")
	}
	if strings.TrimSpace(c.credentialDB) == "" {
		return errors.New("--credential-db must not be empty")
	}
	if strings.TrimSpace(c.bodyTemplate) == "" {
		return errors.New("--body-template must not be empty")
	}
	if strings.TrimSpace(c.model) == "" {
		return errors.New("--model must not be empty")
	}
	if strings.TrimSpace(c.orgID) == "" || invalidHeaderValue(c.orgID) {
		return errors.New("--org-id must be a non-empty header-safe value")
	}
	if !projectPattern.MatchString(c.projectID) {
		return errors.New("--project must be 40 lowercase hex characters")
	}
	if c.session != "" && !officialSessionPattern.MatchString(c.session) {
		return errors.New("--session must be an official ses_ session id")
	}
	if c.sessionTemplate != "" {
		sample := strings.NewReplacer("{{conversation}}", "00000000000000", "%s", "00000000000000").Replace(c.sessionTemplate)
		if !officialSessionPattern.MatchString(sample) {
			return errors.New("--session-template must render an official ses_ session id")
		}
	}
	if c.maxAttempts < 1 || c.maxAttempts > 20 {
		return errors.New("--max-attempts must be between 1 and 20")
	}
	if c.maxConcurrency < 1 || c.maxConcurrency > 64 {
		return errors.New("--max-concurrency must be between 1 and 64")
	}
	if c.maxRequestBytes < 1 {
		return errors.New("--max-request-bytes must be positive")
	}
	if c.rateRPM < 0 || c.rateRPM > 60000 {
		return errors.New("--rate-rpm must be between 0 and 60000")
	}
	if c.rateBurst < 1 || c.rateBurst > 1000 {
		return errors.New("--rate-burst must be between 1 and 1000")
	}
	if c.apiKey != "" && invalidHeaderValue(c.apiKey) {
		return errors.New("--api-key contains control characters")
	}
	if strings.ContainsAny(c.stateFile, "\x00") {
		return errors.New("--state-file contains control characters")
	}
	if c.timeout <= 0 {
		return errors.New("--timeout must be positive")
	}
	return nil
}

func (c config) effectiveMaxRequestBytes() int64 {
	if c.maxRequestBytes > 0 {
		return c.maxRequestBytes
	}
	return defaultMaxRequestBytes
}

func (c config) effectiveMaxConcurrency() int {
	if c.maxConcurrency > 0 {
		return c.maxConcurrency
	}
	return defaultMaxConcurrency
}

func (c config) effectiveRateBurst() int {
	if c.rateBurst > 0 {
		return c.rateBurst
	}
	return 1
}

func (c config) secretContainsControl() bool {
	return strings.ContainsAny(c.secret, "\r\n\x00")
}

func (c config) effectiveSession() string {
	if c.session != "" {
		return c.session
	}
	return verifiedSession
}

// sessionMinter returns the stable session for a conversation key. The
// template exists so operators can ask for per-conversation variation; the
// default deliberately reuses the verified official session because fresh
// ids have timed out in live probes.
func (c config) sessionMinter() func(string) string {
	fixed := c.effectiveSession()
	if c.sessionTemplate == "" {
		return func(string) string { return fixed }
	}
	tmpl := c.sessionTemplate
	return func(key string) string {
		suffix := conversationSuffix(key)
		s := strings.NewReplacer("{{conversation}}", suffix, "%s", suffix).Replace(tmpl)
		if officialSessionPattern.MatchString(s) {
			return s
		}
		return fixed
	}
}

func expandHome(path string) string {
	if path == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			return home
		}
		return path
	}
	if strings.HasPrefix(path, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, path[2:])
		}
	}
	return path
}

// --- credential ----------------------------------------------------------

type credentialRunner func(context.Context, string) ([]byte, error)

func loadCredential(ctx context.Context, dbPath string, run credentialRunner) (string, error) {
	if run == nil {
		return "", errors.New("credential runner is not configured")
	}
	raw, err := run(ctx, dbPath)
	if err != nil {
		return "", err
	}
	return parseCredential(raw)
}

func parseCredential(raw []byte) (string, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 {
		return "", errors.New("no active OpenCode credential found")
	}
	var packed struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(raw, &packed); err != nil {
		return "", errors.New("active OpenCode credential is not valid JSON")
	}
	key := strings.TrimSpace(packed.Key)
	if key == "" {
		return "", errors.New("active OpenCode credential has no key")
	}
	if invalidHeaderValue(key) {
		return "", errors.New("active OpenCode credential contains control characters")
	}
	return key, nil
}

func runSQLiteCredential(ctx context.Context, dbPath string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "sqlite3", "-readonly", dbPath, credentialQuery)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("sqlite3 credential lookup failed: %w", err)
	}
	return out, nil
}

// --- clean-exit pool -----------------------------------------------------

type cleanPool struct {
	Version   int                 `json:"version"`
	UpdatedAt string              `json:"updatedAt"`
	Nodes     map[string]poolNode `json:"nodes"`
}

type poolNode struct {
	IP         string `json:"ip"`
	Node       string `json:"node"`
	Status     string `json:"status"`
	VerifiedAt string `json:"verifiedAt"`
	TTLMs      int64  `json:"ttlMs"`
	Model      string `json:"model"`

	verified time.Time
}

func loadCleanPool(path string) (*cleanPool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var pool cleanPool
	if err := json.Unmarshal(raw, &pool); err != nil {
		return nil, errors.New("clean-exit pool is not valid JSON")
	}
	if pool.Version != 1 {
		return nil, fmt.Errorf("unsupported clean-exit pool version %d", pool.Version)
	}
	return &pool, nil
}

// cleanNodes returns the unexpired clean nodes, newest verdict per node name,
// minus anything burned in this run. The result is sorted by exit IP so
// rotation and tests are deterministic.
func cleanNodes(pool *cleanPool, now time.Time, burned map[string]bool) []poolNode {
	if pool == nil {
		return nil
	}
	byNode := make(map[string]poolNode)
	for key, node := range pool.Nodes {
		if node.IP == "" {
			node.IP = key
		}
		if node.Status != "clean" || strings.TrimSpace(node.Node) == "" {
			continue
		}
		if node.TTLMs <= 0 || node.TTLMs > maxCleanTTLms {
			continue
		}
		verified, err := time.Parse(time.RFC3339, node.VerifiedAt)
		if err != nil {
			continue
		}
		if !now.Before(verified.Add(time.Duration(node.TTLMs) * time.Millisecond)) {
			continue
		}
		if burned != nil && burned[node.Node] {
			continue
		}
		node.verified = verified
		if prev, ok := byNode[node.Node]; !ok || verified.After(prev.verified) {
			byNode[node.Node] = node
		}
	}
	nodes := make([]poolNode, 0, len(byNode))
	for _, node := range byNode {
		nodes = append(nodes, node)
	}
	sort.Slice(nodes, func(i, j int) bool {
		if nodes[i].IP != nodes[j].IP {
			return nodes[i].IP < nodes[j].IP
		}
		return nodes[i].Node < nodes[j].Node
	})
	return nodes
}

func rotateNodes(nodes []poolNode, start int) []poolNode {
	if len(nodes) == 0 {
		return nil
	}
	s := start % len(nodes)
	if s < 0 {
		s += len(nodes)
	}
	out := make([]poolNode, 0, len(nodes))
	out = append(out, nodes[s:]...)
	out = append(out, nodes[:s]...)
	return out
}

// nextCleanNodes starts the rotation after the node that was selected last.
// Nodes that left the candidate set (for example after a 429 burn) are simply
// skipped, so the next selection follows the surviving clean order instead of
// jumping an extra position.
func nextCleanNodes(nodes []poolNode, last string) []poolNode {
	if len(nodes) < 2 || last == "" {
		return nodes
	}
	for i := range nodes {
		if nodes[i].Node == last {
			return rotateNodes(nodes, i+1)
		}
	}
	return nodes
}

// --- persisted node state ------------------------------------------------

// brokerState is the 0600 JSON state file. It contains only node names and
// timestamps: no credential, controller secret, proxy password, or session id.
// Burned records the last 429 per node; Cooldowns is the effective exclusion
// time that a restarted broker honors until it expires.
type brokerState struct {
	Version   int                  `json:"version"`
	UpdatedAt string               `json:"updatedAt,omitempty"`
	Burned    map[string]time.Time `json:"burned,omitempty"`
	Cooldowns map[string]time.Time `json:"cooldowns,omitempty"`
}

func newBrokerState() brokerState {
	return brokerState{
		Version:   stateFileVersion,
		Burned:    map[string]time.Time{},
		Cooldowns: map[string]time.Time{},
	}
}

// loadBrokerState reads and prunes the state file. known is the set of node
// names currently present in the clean pool; when non-nil, entries for nodes
// that left the pool are dropped. Expired cooldowns and burns older than
// stateBurnRetention are dropped as well. The changed result reports that the
// pruned state differs from the file and should be persisted.
func loadBrokerState(path string, now time.Time, known map[string]bool) (brokerState, bool, error) {
	state := newBrokerState()
	if path == "" {
		return state, false, nil
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, false, nil
	}
	if err != nil {
		return state, false, fmt.Errorf("read state file: %w", err)
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return state, false, nil
	}
	var loaded brokerState
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return state, false, errors.New("state file is not valid JSON")
	}
	if loaded.Version != 0 && loaded.Version != stateFileVersion {
		return state, false, fmt.Errorf("unsupported state file version %d", loaded.Version)
	}
	changed := loaded.Version == 0
	for node, at := range loaded.Burned {
		if strings.TrimSpace(node) == "" || at.IsZero() {
			changed = true
			continue
		}
		if now.Sub(at) < -time.Minute || now.Sub(at) > stateBurnRetention {
			changed = true
			continue
		}
		if known != nil && !known[node] {
			changed = true
			continue
		}
		state.Burned[node] = at
	}
	for node, until := range loaded.Cooldowns {
		if strings.TrimSpace(node) == "" || !until.After(now) {
			changed = true
			continue
		}
		if known != nil && !known[node] {
			changed = true
			continue
		}
		state.Cooldowns[node] = until
	}
	state.UpdatedAt = loaded.UpdatedAt
	if changed {
		state.UpdatedAt = now.UTC().Format(time.RFC3339)
	}
	return state, changed, nil
}

func saveBrokerState(path string, state brokerState) error {
	if path == "" {
		return nil
	}
	state.Version = stateFileVersion
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".native-free-state-*")
	if err != nil {
		return fmt.Errorf("create state temp file: %w", err)
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod state temp file: %w", err)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write state file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync state file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close state file: %w", err)
	}
	if err := os.Rename(tmpName, path); err != nil {
		return fmt.Errorf("replace state file: %w", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		return fmt.Errorf("chmod state file: %w", err)
	}
	return nil
}

func poolNodeSet(path string) map[string]bool {
	pool, err := loadCleanPool(path)
	if err != nil {
		return nil
	}
	set := make(map[string]bool, len(pool.Nodes))
	for key, node := range pool.Nodes {
		if key != "" {
			set[key] = true
		}
		if node.Node != "" {
			set[node.Node] = true
		}
	}
	return set
}

// retryAfterCooldown parses Retry-After seconds or an HTTP date and clamps it
// to a sane range. An absent or invalid value gets the conservative default.
func retryAfterCooldown(value string, now time.Time) time.Duration {
	value = strings.TrimSpace(value)
	cooldown := defaultRetryCooldown
	if value != "" {
		if seconds, err := strconv.ParseInt(value, 10, 64); err == nil && seconds >= 0 {
			cooldown = time.Duration(seconds) * time.Second
		} else if when, err := http.ParseTime(value); err == nil {
			cooldown = when.Sub(now)
			if cooldown < 0 {
				cooldown = 0
			}
		}
	}
	if cooldown > maxRetryCooldown {
		cooldown = maxRetryCooldown
	}
	return cooldown
}

// --- session affinity ----------------------------------------------------

// sessionPin records the clean exit one client session reached. Upstream
// prompt caching and TTFT are best when the same conversation keeps the same
// egress, so the pin is honored until it expires or its node fails.
type sessionPin struct {
	node      string
	expiresAt time.Time
}

type sessionAffinity struct {
	mu    sync.Mutex
	byKey map[string]string
	mint  func(string) string
}

func newSessionAffinity(mint func(string) string) *sessionAffinity {
	if mint == nil {
		mint = func(string) string { return verifiedSession }
	}
	return &sessionAffinity{byKey: make(map[string]string), mint: mint}
}

func (s *sessionAffinity) For(key string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if session, ok := s.byKey[key]; ok {
		return session
	}
	session := s.mint(key)
	s.byKey[key] = session
	return session
}

func (s *sessionAffinity) Remember(key, session string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.byKey[key] = session
	return session
}

func headerSession(h http.Header) string {
	for _, name := range []string{"x-opencode-session", "x-opencode-session-id", "x-session-affinity", "x-session-id"} {
		if value := strings.TrimSpace(h.Get(name)); value != "" {
			return value
		}
	}
	return ""
}

func sessionKey(h http.Header, messages []json.RawMessage) string {
	if value := headerSession(h); value != "" {
		return "header\x00" + value
	}
	return "conversation\x00" + conversationSeed(messages)
}

// conversationSeed fingerprints the system/developer prelude and the first
// user turn, so later turns of a conversation keep the same session while
// separate conversations differ.
func conversationSeed(messages []json.RawMessage) string {
	type roleMessage struct {
		Role string `json:"role"`
	}
	seed := make([][]byte, 0, len(messages))
	foundUser := false
	for _, raw := range messages {
		var m roleMessage
		_ = json.Unmarshal(raw, &m)
		seed = append(seed, raw)
		if strings.EqualFold(m.Role, "user") {
			foundUser = true
			break
		}
	}
	if !foundUser {
		seed = seed[:0]
		for _, raw := range messages {
			seed = append(seed, raw)
		}
	}
	h := sha256.New()
	for _, raw := range seed {
		_, _ = h.Write(raw)
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

const base62Alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

func conversationSuffix(key string) string {
	sum := sha256.Sum256([]byte(key))
	var b strings.Builder
	b.Grow(14)
	for i := range 14 {
		b.WriteByte(base62Alphabet[int(sum[i])%len(base62Alphabet)])
	}
	return b.String()
}

// --- official request ----------------------------------------------------

func projectID(h http.Header, fallback string) string {
	if value := strings.TrimSpace(h.Get("x-opencode-project")); projectPattern.MatchString(value) {
		return value
	}
	return fallback
}

func newTraceIDs(r io.Reader) (traceID, spanID, parentSpanID string, err error) {
	buf := make([]byte, 32)
	if _, err = io.ReadFull(r, buf); err != nil {
		return "", "", "", err
	}
	return hex.EncodeToString(buf[:16]), hex.EncodeToString(buf[16:24]), hex.EncodeToString(buf[24:32]), nil
}

// buildOfficialRequest renders the exact raw OpenCode 2.5.1 inference request
// captured from the official client. Header names, order, and values are
// fixed: no Bearer prefix, no x-opencode-request, no transport-added fields.
func buildOfficialRequest(auth, org, project, session string, contentLength int, traceID, spanID, parentSpanID string) ([]byte, error) {
	if contentLength < 0 {
		return nil, errors.New("negative content length")
	}
	b3 := traceID + "-" + spanID + "-1-" + parentSpanID
	traceparent := "00-" + traceID + "-" + spanID + "-01"
	headers := []struct {
		name  string
		value string
	}{
		{"Authorization", auth},
		{"Content-Encoding", "gzip"},
		{"Content-Type", "application/json"},
		{"User-Agent", officialUAPath},
		{"b3", b3},
		{"traceparent", traceparent},
		{"x-opencode-client", "cli"},
		{"x-opencode-org-id", org},
		{"x-opencode-project", project},
		{"x-opencode-session", session},
		{"x-opencode-session-id", session},
		{"x-session-affinity", session},
		{"x-session-id", session},
	}
	for _, h := range headers {
		if h.value == "" {
			return nil, fmt.Errorf("%s header is empty", h.name)
		}
		if invalidHeaderValue(h.value) {
			return nil, fmt.Errorf("%s header contains control characters", h.name)
		}
	}
	var b strings.Builder
	b.WriteString("POST " + upstreamPath + " HTTP/1.1\r\n")
	for _, h := range headers {
		b.WriteString(h.name + ": " + h.value + "\r\n")
	}
	b.WriteString("Connection: keep-alive\r\n")
	b.WriteString("Accept: */*\r\n")
	b.WriteString("Host: " + upstreamHost + "\r\n")
	b.WriteString("Accept-Encoding: gzip, deflate, br, zstd\r\n")
	b.WriteString("Content-Length: " + strconv.Itoa(contentLength) + "\r\n\r\n")
	return []byte(b.String()), nil
}

func invalidHeaderValue(value string) bool {
	return strings.ContainsAny(value, "\r\n\x00")
}

type officialBody struct {
	Model               string            `json:"model"`
	Messages            []json.RawMessage `json:"messages"`
	Tools               json.RawMessage   `json:"tools"`
	Stream              bool              `json:"stream"`
	StreamOptions       json.RawMessage   `json:"stream_options,omitempty"`
	MaxCompletionTokens int               `json:"max_completion_tokens,omitempty"`
}

// buildOfficialBody keeps the template's model, system message, tools, stream
// flag, stream options, and max_completion_tokens, and replaces every
// non-system template message with the incoming OpenAI messages.
func buildOfficialBody(template []byte, incoming []json.RawMessage, fallbackModel string) ([]byte, error) {
	var tpl officialBody
	if err := json.Unmarshal(template, &tpl); err != nil {
		return nil, errors.New("body template is not valid JSON")
	}
	if len(tpl.Messages) == 0 {
		return nil, errors.New("body template has no messages")
	}
	system := make([]json.RawMessage, 0, len(tpl.Messages))
	for _, raw := range tpl.Messages {
		var m struct {
			Role string `json:"role"`
		}
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, errors.New("body template message is not an object")
		}
		if strings.EqualFold(m.Role, "system") || strings.EqualFold(m.Role, "developer") {
			system = append(system, raw)
		}
	}
	if len(system) == 0 {
		return nil, errors.New("body template has no system message")
	}
	out := officialBody{
		Model:               tpl.Model,
		Messages:            append(append([]json.RawMessage{}, system...), incoming...),
		Tools:               tpl.Tools,
		Stream:              tpl.Stream,
		StreamOptions:       tpl.StreamOptions,
		MaxCompletionTokens: tpl.MaxCompletionTokens,
	}
	if out.Model == "" {
		out.Model = fallbackModel
	}
	return marshalBody(out)
}

// marshalBody renders JSON without HTML escaping, so the template's system
// prompt and tool schemas keep their literal bytes instead of turning "<" and
// ">" into \u003c and \u003e.
func marshalBody(v any) ([]byte, error) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte{'\n'}), nil
}

func gzipBody(body []byte) ([]byte, error) {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(body); err != nil {
		_ = zw.Close()
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// --- mihomo selector -----------------------------------------------------

type exitSelector interface {
	Select(ctx context.Context, node string) error
}

type controllerSelector struct {
	base   string
	secret string
	client *http.Client
}

func (s *controllerSelector) Select(ctx context.Context, node string) error {
	body, err := json.Marshal(struct {
		Name string `json:"name"`
	}{Name: node})
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(s.base, "/") + "/proxies/" + mihomoGroup
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, endpoint, bytes.NewReader(body))
	if err != nil {
		return errors.New("mihomo select request could not be built")
	}
	req.Header.Set("Content-Type", "application/json")
	if s.secret != "" {
		req.Header.Set("Authorization", "Bearer "+s.secret)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return fmt.Errorf("mihomo select failed: %w", err)
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxErrorBytes))
	_ = resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("mihomo select returned HTTP %d", resp.StatusCode)
	}

	deadline := time.Now().Add(3 * time.Second)
	var lastErr error
	for {
		selected, err := s.current(ctx)
		if err == nil && selected == node {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(250 * time.Millisecond):
			}
			return nil
		}
		lastErr = err
		if time.Now().After(deadline) {
			if lastErr != nil {
				return fmt.Errorf("mihomo did not select the requested exit: %w", lastErr)
			}
			return errors.New("mihomo did not select the requested exit")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// current reads the selector's now field. Mihomo puts the full all list,
// which can be several hundred KiB for provider-backed groups, before now;
// decoding only a fixed prefix of the response truncates it and makes every
// selection look like it never stuck.
func (s *controllerSelector) current(ctx context.Context) (string, error) {
	endpoint := strings.TrimRight(s.base, "/") + "/proxies/" + mihomoGroup
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", errors.New("mihomo selector request could not be built")
	}
	if s.secret != "" {
		req.Header.Set("Authorization", "Bearer "+s.secret)
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("mihomo selector check failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("mihomo selector check returned HTTP %d", resp.StatusCode)
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, maxSelectorBytes))
	tok, err := dec.Token()
	if err != nil {
		return "", errors.New("mihomo selector returned invalid JSON")
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return "", errors.New("mihomo selector returned invalid JSON")
	}
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return "", errors.New("mihomo selector returned invalid JSON")
		}
		key, ok := keyTok.(string)
		if !ok {
			return "", errors.New("mihomo selector returned invalid JSON")
		}
		if key == "now" {
			var selected string
			if err := dec.Decode(&selected); err != nil {
				return "", errors.New("mihomo selector returned invalid JSON")
			}
			return selected, nil
		}
		if err := skipJSONValue(dec); err != nil {
			return "", errors.New("mihomo selector returned invalid JSON")
		}
	}
	return "", errors.New("mihomo selector response has no selection")
}

const maxSelectorBytes int64 = 8 << 20

func skipJSONValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok || (delim != '{' && delim != '[') {
		return nil
	}
	for dec.More() {
		if delim == '{' {
			if _, err := dec.Token(); err != nil {
				return err
			}
		}
		if err := skipJSONValue(dec); err != nil {
			return err
		}
	}
	_, err = dec.Token()
	return err
}

// --- broker --------------------------------------------------------------

type upstreamDialer func(context.Context, []byte, []byte) (*http.Response, net.Conn, func() bool, error)

type nodeLease struct {
	node    poolNode
	refs    int
	retired bool
	drained chan struct{}
}

type broker struct {
	cfg       config
	template  []byte
	transport *httpx.BunTransport
	selector  exitSelector

	// Per-request exits supplied by the stablepool via X-Native-Proxy.
	transportMu    sync.Mutex
	transports     map[string]*httpx.BunTransport
	transportOrder []string
	dial           upstreamDialer
	credential     string
	credMu         sync.RWMutex
	reloadCred     func(context.Context) (string, error)
	sessions       *sessionAffinity
	logger         *slog.Logger
	rnd            io.Reader
	now            func() time.Time

	rateMu     sync.Mutex
	rateTokens float64
	rateLast   time.Time
	rateSleep  func(context.Context, time.Duration) error

	// selMu serializes only clean-node selection/rotation, lease state, and
	// the per-session node pins. Upstream exchanges run concurrently up to
	// --max-concurrency.
	selMu     sync.Mutex
	active    *nodeLease
	lastNode  string
	burned    map[string]bool
	cooldowns map[string]time.Time
	pins      map[string]sessionPin
	sem       chan struct{}

	stateMu sync.Mutex
	state   brokerState

	requests       atomic.Int64
	successes      atomic.Int64
	upstream429s   atomic.Int64
	quotaExhausted atomic.Int64
	rateLimited    atomic.Int64
	rotations      atomic.Int64
	activeLeases   atomic.Int64
	latencyMs      atomic.Int64
	latencySamples atomic.Int64
}

func newBroker(cfg config, credential string, logger *slog.Logger) (*broker, error) {
	cfg.session = cfg.effectiveSession()
	if logger == nil {
		logger = slog.Default()
	}
	template, err := os.ReadFile(cfg.bodyTemplate)
	if err != nil {
		return nil, fmt.Errorf("read body template: %w", err)
	}
	if _, err := buildOfficialBody(template, nil, cfg.model); err != nil {
		return nil, err
	}
	var proxyURL *url.URL
	if cfg.proxy != "" {
		proxyURL, err = url.Parse(cfg.proxy)
		if err != nil {
			return nil, errors.New("invalid proxy URL")
		}
	}
	transport, err := httpx.NewBunTransport(httpx.BunOptions{
		Proxy:               proxyURL,
		ConnectTimeout:      10 * time.Second,
		IdleConnTimeout:     90 * time.Second,
		MaxIdleConnsPerHost: 1,
		DisableKeepAlives:   true,
	})
	if err != nil {
		return nil, err
	}

	now := time.Now()
	known := poolNodeSet(cfg.cleanPool)
	state, stateChanged, err := loadBrokerState(cfg.stateFile, now, known)
	if err != nil {
		return nil, err
	}
	b := &broker{
		cfg:        cfg,
		template:   template,
		transport:  transport,
		transports: map[string]*httpx.BunTransport{},
		selector:   &controllerSelector{base: cfg.controller, secret: cfg.secret, client: &http.Client{Timeout: 5 * time.Second}},
		credential: credential,
		reloadCred: func(ctx context.Context) (string, error) {
			return loadCredential(ctx, cfg.credentialDB, runSQLiteCredential)
		},
		sessions:  newSessionAffinity(cfg.sessionMinter()),
		logger:    logger,
		rnd:       rand.Reader,
		now:       time.Now,
		rateSleep: sleepContext,
		burned:    map[string]bool{},
		cooldowns: map[string]time.Time{},
		pins:      map[string]sessionPin{},
		sem:       make(chan struct{}, cfg.effectiveMaxConcurrency()),
		state:     state,
	}
	if cfg.rateRPM > 0 {
		b.rateTokens = float64(cfg.effectiveRateBurst())
		b.rateLast = now
	}
	for node, until := range state.Cooldowns {
		b.cooldowns[node] = until
	}
	b.dial = b.doUpstreamRequest
	if stateChanged && cfg.stateFile != "" {
		if err := saveBrokerState(cfg.stateFile, state); err != nil {
			b.logError("state file could not be pruned", err)
		}
	}
	return b, nil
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

// waitRate reserves one request token in the local token bucket. Concurrent
// callers receive staggered wait durations through their negative token debt,
// so a burst cannot exceed --rate-burst and sustained traffic stays at
// --rate-rpm. With --rate-rpm 0 it is a no-op.
func (b *broker) waitRate(ctx context.Context) error {
	if b.cfg.rateRPM <= 0 {
		return nil
	}
	burst := float64(b.cfg.effectiveRateBurst())
	perSec := float64(b.cfg.rateRPM) / 60.0
	b.rateMu.Lock()
	now := b.now()
	if b.rateLast.IsZero() {
		b.rateLast = now
	}
	if elapsed := now.Sub(b.rateLast).Seconds(); elapsed > 0 {
		b.rateTokens += elapsed * perSec
		if b.rateTokens > burst {
			b.rateTokens = burst
		}
		b.rateLast = now
	}
	b.rateTokens -= 1
	deficit := -b.rateTokens
	b.rateMu.Unlock()
	if deficit <= 0 {
		return nil
	}
	wait := time.Duration(deficit / perSec * float64(time.Second))
	return b.rateSleep(ctx, wait)
}

func (b *broker) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", b.health)
	mux.HandleFunc("GET /metrics", b.metrics)
	mux.Handle("/v1/", b.requireAPIKey(http.HandlerFunc(b.api)))
	return b.withRequestID(mux)
}

func (b *broker) api(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/models":
		if r.Method != http.MethodGet {
			methodNotAllowed(w, r, http.MethodGet)
			return
		}
		b.models(w, r)
	case "/v1/chat/completions":
		if r.Method != http.MethodPost {
			methodNotAllowed(w, r, http.MethodPost)
			return
		}
		b.chatCompletions(w, r)
	default:
		writeJSONErrorRequest(w, http.StatusNotFound, "unknown API path", requestIDFrom(r))
	}
}

func methodNotAllowed(w http.ResponseWriter, r *http.Request, allow string) {
	w.Header().Set("Allow", allow)
	writeJSONErrorRequest(w, http.StatusMethodNotAllowed, "method not allowed", requestIDFrom(r))
}

type requestIDKey struct{}

func requestIDFrom(r *http.Request) string {
	if r == nil {
		return ""
	}
	value, _ := r.Context().Value(requestIDKey{}).(string)
	return value
}

func newRequestID(source io.Reader) string {
	buf := make([]byte, 8)
	if source != nil {
		if _, err := io.ReadFull(source, buf); err == nil {
			return "req_" + hex.EncodeToString(buf)
		}
	}
	return "req_" + strconv.FormatInt(time.Now().UnixNano(), 16)
}

func sanitizeRequestID(value string) string {
	value = strings.TrimSpace(value)
	if value == "" || len(value) > 128 || invalidHeaderValue(value) {
		return ""
	}
	for _, r := range value {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '-', r == '_', r == '.', r == ':':
		default:
			return ""
		}
	}
	return value
}

func (b *broker) withRequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestID := sanitizeRequestID(r.Header.Get("X-Request-Id"))
		if requestID == "" {
			requestID = newRequestID(b.rnd)
		}
		w.Header().Set("X-Request-Id", requestID)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestIDKey{}, requestID)))
	})
}

func (b *broker) requireAPIKey(next http.Handler) http.Handler {
	if b.cfg.apiKey == "" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !secureEqual(bearerToken(r.Header), b.cfg.apiKey) {
			b.logger.Info("rejected local API request without a valid key", "request_id", requestIDFrom(r), "path", r.URL.Path)
			w.Header().Set("WWW-Authenticate", `Bearer realm="native-free"`)
			writeJSONErrorRequest(w, http.StatusUnauthorized, "missing or invalid API key", requestIDFrom(r))
			return
		}
		next.ServeHTTP(w, r)
	})
}

func bearerToken(h http.Header) string {
	value := strings.TrimSpace(h.Get("Authorization"))
	const prefix = "bearer "
	if len(value) < len(prefix) || !strings.EqualFold(value[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(value[len(prefix):])
}

func secureEqual(a, b string) bool {
	ha := sha256.Sum256([]byte(a))
	hb := sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(ha[:], hb[:]) == 1
}

func (b *broker) health(w http.ResponseWriter, _ *http.Request) {
	now := b.now()
	burned, cooldowns, current := b.nodeSnapshot()
	cooldownCount := 0
	for _, until := range cooldowns {
		if now.Before(until) {
			cooldownCount++
		}
	}
	cleanCount := 0
	poolOK := true
	pool, err := loadCleanPool(b.cfg.cleanPool)
	if err != nil {
		poolOK = false
	} else {
		for _, node := range cleanNodes(pool, now, burned) {
			if until, ok := cooldowns[node.Node]; ok && now.Before(until) {
				continue
			}
			cleanCount++
		}
	}
	ready := poolOK && cleanCount > 0
	status := "ok"
	if !ready {
		status = "degraded"
	}
	activeIPs := int64(0)
	if b.activeLeases.Load() > 0 {
		activeIPs = 1
	}
	targetIPs := int(activeIPs) * cleanPoolFactor
	if targetIPs < cleanPoolFactor {
		targetIPs = cleanPoolFactor
	}
	needsRefill := !poolOK || cleanCount < targetIPs
	payload := struct {
		Status       string `json:"status"`
		Ready        bool   `json:"ready"`
		PoolOK       bool   `json:"pool_ok"`
		CleanNodes   int    `json:"clean_nodes"`
		ActiveIPs    int64  `json:"active_ips"`
		TargetIPs    int    `json:"target_ips"`
		NeedsRefill  bool   `json:"needs_refill"`
		CurrentNode  string `json:"current_node"`
		Burned       int    `json:"burned"`
		Cooldowns    int    `json:"cooldowns"`
		ActiveLeases int64  `json:"active_leases"`
	}{
		Status:       status,
		Ready:        ready,
		PoolOK:       poolOK,
		CleanNodes:   cleanCount,
		ActiveIPs:    activeIPs,
		TargetIPs:    targetIPs,
		NeedsRefill:  needsRefill,
		CurrentNode:  current,
		Burned:       len(burned),
		Cooldowns:    cooldownCount,
		ActiveLeases: b.activeLeases.Load(),
	}
	body, _ := json.Marshal(payload)
	writeJSONBody(w, http.StatusOK, body)
}

func (b *broker) metrics(w http.ResponseWriter, _ *http.Request) {
	samples := b.latencySamples.Load()
	totalMs := b.latencyMs.Load()
	var average int64
	if samples > 0 {
		average = totalMs / samples
	}
	payload := struct {
		RequestsTotal               int64 `json:"requests_total"`
		SuccessesTotal              int64 `json:"successes_total"`
		Upstream429Total            int64 `json:"upstream_429_total"`
		QuotaExhaustedTotal         int64 `json:"upstream_quota_exhausted_total"`
		RateLimitedTotal            int64 `json:"upstream_rate_limited_total"`
		NodeRotationsTotal          int64 `json:"node_rotations_total"`
		ActiveLeases                int64 `json:"active_leases"`
		UpstreamLatencyMsTotal      int64 `json:"upstream_latency_ms_total"`
		UpstreamLatencySamplesTotal int64 `json:"upstream_latency_samples_total"`
		UpstreamLatencyMsAverage    int64 `json:"upstream_latency_ms_average"`
	}{
		RequestsTotal:               b.requests.Load(),
		SuccessesTotal:              b.successes.Load(),
		Upstream429Total:            b.upstream429s.Load(),
		QuotaExhaustedTotal:         b.quotaExhausted.Load(),
		RateLimitedTotal:            b.rateLimited.Load(),
		NodeRotationsTotal:          b.rotations.Load(),
		ActiveLeases:                b.activeLeases.Load(),
		UpstreamLatencyMsTotal:      totalMs,
		UpstreamLatencySamplesTotal: samples,
		UpstreamLatencyMsAverage:    average,
	}
	body, _ := json.Marshal(payload)
	writeJSONBody(w, http.StatusOK, body)
}

func (b *broker) models(w http.ResponseWriter, _ *http.Request) {
	payload := struct {
		Object string `json:"object"`
		Data   []struct {
			ID      string `json:"id"`
			Object  string `json:"object"`
			Created int64  `json:"created"`
			OwnedBy string `json:"owned_by"`
		} `json:"data"`
	}{Object: "list"}
	payload.Data = append(payload.Data, struct {
		ID      string `json:"id"`
		Object  string `json:"object"`
		Created int64  `json:"created"`
		OwnedBy string `json:"owned_by"`
	}{ID: b.cfg.model, Object: "model", Created: 0, OwnedBy: "opencode"})
	body, _ := json.Marshal(payload)
	writeJSONBody(w, http.StatusOK, body)
}

type incomingChatRequest struct {
	Model    string            `json:"model"`
	Messages []json.RawMessage `json:"messages"`
	Stream   bool              `json:"stream"`
}

func (b *broker) chatCompletions(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	requestID := requestIDFrom(r)
	b.requests.Add(1)

	limit := b.cfg.effectiveMaxRequestBytes()
	if r.ContentLength > limit {
		writeJSONErrorRequest(w, http.StatusRequestEntityTooLarge, "request body is too large", requestID)
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeJSONErrorRequest(w, http.StatusBadRequest, "request body could not be read", requestID)
		return
	}
	if int64(len(raw)) > limit {
		writeJSONErrorRequest(w, http.StatusRequestEntityTooLarge, "request body is too large", requestID)
		return
	}
	var incoming incomingChatRequest
	if err := json.Unmarshal(raw, &incoming); err != nil {
		writeJSONErrorRequest(w, http.StatusBadRequest, "request body is not valid JSON", requestID)
		return
	}
	if len(incoming.Messages) == 0 {
		writeJSONErrorRequest(w, http.StatusBadRequest, "messages must not be empty", requestID)
		return
	}

	session := b.sessionFor(r.Header, incoming.Messages)
	project := projectID(r.Header, b.cfg.projectID)
	body, err := buildOfficialBody(b.template, incoming.Messages, b.cfg.model)
	if err != nil {
		b.logError("body template failed", err, requestID)
		writeJSONErrorRequest(w, http.StatusInternalServerError, "official body template failed", requestID)
		return
	}
	compressed, err := gzipBody(body)
	if err != nil {
		writeJSONErrorRequest(w, http.StatusInternalServerError, "request could not be compressed", requestID)
		return
	}
	traceID, spanID, parentSpanID, err := newTraceIDs(b.rnd)
	if err != nil {
		writeJSONErrorRequest(w, http.StatusInternalServerError, "trace id could not be minted", requestID)
		return
	}
	proxy := strings.TrimSpace(r.Header.Get("X-Native-Proxy"))
	if proxy != "" {
		if err := validateNativeProxy(proxy); err != nil {
			writeJSONErrorRequest(w, http.StatusBadRequest, "invalid X-Native-Proxy", requestID)
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), b.cfg.timeout)
	defer cancel()
	if err := b.waitRate(ctx); err != nil {
		w.Header().Set("Retry-After", "1")
		writeJSONErrorRequest(w, http.StatusTooManyRequests, "local rate limit wait exceeded request timeout", requestID)
		b.logger.Info("chat request rate-limited locally", "request_id", requestID, "stream", incoming.Stream, "duration_ms", time.Since(started).Milliseconds())
		return
	}

	var upstream *upstreamResponse
	for attempt := 1; attempt <= 2; attempt++ {
		credential := b.currentCredential()
		head, buildErr := buildOfficialRequest(credential, b.cfg.orgID, project, session, len(compressed), traceID, spanID, parentSpanID)
		if buildErr != nil {
			b.logError("official request failed", buildErr, requestID)
			writeJSONErrorRequest(w, http.StatusInternalServerError, "official request could not be built", requestID)
			return
		}
		if proxy != "" {
			upstream, err = b.roundTripProxy(ctx, requestID, head, compressed, proxy)
		} else {
			upstream, err = b.roundTrip(ctx, requestID, session, head, compressed)
		}
		if err == nil {
			break
		}
		if attempt == 1 && credentialRejected(err) {
			fresh, reloadErr := b.refreshCredential(ctx)
			if reloadErr != nil {
				b.logError("official credential reload failed", reloadErr, requestID)
				break
			}
			if fresh != credential {
				b.logger.Info("official credential reloaded after upstream rejection", "request_id", requestID)
				continue
			}
		}
		break
	}
	if err != nil {
		b.writeUpstreamError(w, err, requestID)
		b.logger.Info("chat request failed", "request_id", requestID, "status", statusForError(err), "stream", incoming.Stream, "duration_ms", time.Since(started).Milliseconds())
		return
	}
	if upstream.resp.StatusCode/100 == 2 {
		b.successes.Add(1)
	}
	defer upstream.Close()
	b.writeUpstream(w, incoming.Stream, upstream, requestID)
	b.logger.Info("chat request completed", "request_id", requestID, "stream", incoming.Stream, "node", upstream.node.Node, "duration_ms", time.Since(started).Milliseconds())
}

func (b *broker) sessionFor(h http.Header, messages []json.RawMessage) string {
	key := sessionKey(h, messages)
	if value := headerSession(h); value != "" && officialSessionPattern.MatchString(value) {
		return b.sessions.Remember(key, value)
	}
	return b.sessions.For(key)
}

func (b *broker) currentCredential() string {
	b.credMu.RLock()
	defer b.credMu.RUnlock()
	return b.credential
}

func (b *broker) refreshCredential(ctx context.Context) (string, error) {
	if b.reloadCred == nil {
		return b.currentCredential(), nil
	}
	fresh, err := b.reloadCred(ctx)
	if err != nil {
		return "", err
	}
	b.credMu.Lock()
	b.credential = fresh
	b.credMu.Unlock()
	return fresh, nil
}

func (b *broker) redact(text string) string {
	return redactSecrets(text, b.currentCredential(), b.cfg.apiKey, b.cfg.secret, proxyPassword(b.cfg.proxy))
}

func (b *broker) logError(message string, err error, requestIDs ...string) {
	logger := b.logger
	if logger == nil {
		logger = slog.Default()
	}
	attrs := make([]any, 0, 4)
	if len(requestIDs) > 0 && requestIDs[0] != "" {
		attrs = append(attrs, "request_id", requestIDs[0])
	}
	attrs = append(attrs, "error", b.redact(err.Error()))
	logger.Error(message, attrs...)
}

func statusForError(err error) int {
	var status *upstreamStatusError
	switch {
	case errors.As(err, &status):
		return status.Status
	case errors.Is(err, errNoCleanExit):
		return http.StatusServiceUnavailable
	default:
		return http.StatusBadGateway
	}
}

func credentialRejected(err error) bool {
	var status *upstreamStatusError
	return errors.As(err, &status) && (status.Status == http.StatusUnauthorized || status.Status == http.StatusForbidden)
}

func (b *broker) writeUpstreamError(w http.ResponseWriter, err error, requestID string) {
	var status *upstreamStatusError
	if errors.As(err, &status) {
		if status.Status == http.StatusUnauthorized || status.Status == http.StatusForbidden {
			// The credential or organization is invalid: fail closed and do
			// not burn or rotate the exit.
			b.logError("upstream rejected the official credential or organization", status, requestID)
			writeJSONErrorRequest(w, status.Status,
				"upstream rejected the official credential or organization; re-login with the official client and retry", requestID)
			return
		}
		if status.RetryAfter != "" {
			w.Header().Set("Retry-After", status.RetryAfter)
		}
		contentType := status.ContentType
		if contentType == "" {
			contentType = "application/json"
		}
		body := withRequestID(status.Body, requestID)
		w.Header().Set("Content-Type", contentType)
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status.Status)
		_, _ = w.Write(body)
		return
	}
	if errors.Is(err, errNoCleanExit) {
		writeJSONErrorRequest(w, http.StatusServiceUnavailable, "no clean exit available", requestID)
		return
	}
	if errors.Is(err, errMalformedUpstream) {
		b.logError("upstream response was malformed", err, requestID)
		writeJSONErrorRequest(w, http.StatusBadGateway, "upstream response was malformed", requestID)
		return
	}
	b.logError("upstream request failed", err, requestID)
	writeJSONErrorRequest(w, http.StatusBadGateway, "upstream request failed", requestID)
}

// --- node leases ---------------------------------------------------------

func (b *broker) acquireLease(ctx context.Context) (*nodeLease, error) {
	return b.acquireLeaseFor(ctx, "")
}

// acquireLeaseFor acquires a lease for one client session (empty when the
// request carries no session affinity). A session with a live pin returns to
// its recorded clean exit while that node is still a candidate; otherwise the
// selected node is pinned to the session for sessionPinTTL.
func (b *broker) acquireLeaseFor(ctx context.Context, session string) (*nodeLease, error) {
	select {
	case b.sem <- struct{}{}:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	lease, err := b.acquireLeaseForLocked(ctx, session)
	if err != nil {
		<-b.sem
		return nil, err
	}
	b.activeLeases.Add(1)
	return lease, nil
}

func (b *broker) acquireLeaseForLocked(ctx context.Context, session string) (*nodeLease, error) {
	b.selMu.Lock()
	defer b.selMu.Unlock()

	now := b.now()
	b.prunePinsLocked(now)
	maxConcurrency := b.cfg.effectiveMaxConcurrency()
	pinned := ""
	if session != "" {
		if pin, ok := b.pins[session]; ok {
			pinned = pin.node
		}
	}
	if b.active != nil && b.leaseReusableLocked(b.active, now, maxConcurrency) {
		activeNode := b.active.node.Node
		// Stay on the active exit when the session has no pin, the pin names
		// it, or another request is still using it; switching mid-flight
		// would move the shared selector under an open exchange.
		if pinned == "" || pinned == activeNode || b.active.refs > 0 {
			b.active.refs++
			if pinned != activeNode {
				b.pinSessionLocked(session, activeNode, now)
			}
			return b.active, nil
		}
	}
	if b.active != nil {
		b.retireLocked(b.active)
	}

	nodes, err := b.candidateNodesLocked(now)
	if err != nil {
		return nil, err
	}
	if pinned != "" {
		index := -1
		for i, node := range nodes {
			if node.Node == pinned {
				index = i
				break
			}
		}
		if index < 0 {
			delete(b.pins, session)
			pinned = ""
		} else if index > 0 {
			nodes[0], nodes[index] = nodes[index], nodes[0]
		}
	}
	if len(nodes) == 0 {
		return nil, errNoCleanExit
	}
	var lastErr error
	for _, node := range nodes {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := b.selector.Select(ctx, node.Node); err != nil {
			if node.Node == pinned {
				delete(b.pins, session)
			}
			lastErr = err
			continue
		}
		lease := &nodeLease{node: node, refs: 1, drained: make(chan struct{})}
		b.active = lease
		if b.lastNode != "" && b.lastNode != node.Node {
			b.rotations.Add(1)
		}
		b.lastNode = node.Node
		b.pinSessionLocked(session, node.Node, now)
		return lease, nil
	}
	if lastErr != nil {
		b.logError("clean exit could not be selected", lastErr)
		return nil, fmt.Errorf("select clean exit: %w", lastErr)
	}
	return nil, errNoCleanExit
}

// pinSessionLocked records that session reached node until sessionPinTTL has
// elapsed. The caller must hold selMu.
func (b *broker) pinSessionLocked(session, node string, now time.Time) {
	if session == "" {
		return
	}
	if b.pins == nil {
		b.pins = map[string]sessionPin{}
	}
	b.pins[session] = sessionPin{node: node, expiresAt: now.Add(sessionPinTTL)}
}

// prunePinsLocked drops every pin whose affinity window has elapsed. The
// caller must hold selMu.
func (b *broker) prunePinsLocked(now time.Time) {
	for session, pin := range b.pins {
		if !now.Before(pin.expiresAt) {
			delete(b.pins, session)
		}
	}
}

// dropPinsForNodeLocked forgets every session pinned to node, so a failed
// exit never drags its sessions along. The caller must hold selMu.
func (b *broker) dropPinsForNodeLocked(node string) {
	if node == "" {
		return
	}
	for session, pin := range b.pins {
		if pin.node == node {
			delete(b.pins, session)
		}
	}
}

func (b *broker) leaseReusableLocked(lease *nodeLease, now time.Time, maxConcurrency int) bool {
	if lease == nil || lease.retired || lease.refs >= maxConcurrency {
		return false
	}
	if b.burned[lease.node.Node] {
		return false
	}
	if until, ok := b.cooldowns[lease.node.Node]; ok && now.Before(until) {
		return false
	}
	if lease.node.verified.IsZero() || !now.Before(lease.node.verified.Add(time.Duration(lease.node.TTLMs)*time.Millisecond)) {
		return false
	}
	return true
}

func (b *broker) candidateNodesLocked(now time.Time) ([]poolNode, error) {
	pool, err := loadCleanPool(b.cfg.cleanPool)
	if err != nil {
		return nil, fmt.Errorf("load clean-exit pool: %w", err)
	}
	nodes := cleanNodes(pool, now, b.burned)
	filtered := make([]poolNode, 0, len(nodes))
	for _, node := range nodes {
		if until, ok := b.cooldowns[node.Node]; ok && now.Before(until) {
			continue
		}
		filtered = append(filtered, node)
	}
	return nextCleanNodes(filtered, b.lastNode), nil
}

func (b *broker) retireLocked(lease *nodeLease) {
	if lease == nil || lease.retired {
		return
	}
	lease.retired = true
	if b.active == lease {
		b.active = nil
	}
	if lease.refs == 0 && lease.drained != nil {
		close(lease.drained)
		lease.drained = nil
	}
}

func (b *broker) retireLease(lease *nodeLease) bool {
	b.selMu.Lock()
	defer b.selMu.Unlock()
	node := ""
	if lease != nil {
		node = lease.node.Node
	}
	if lease == nil || lease.retired {
		b.dropPinsForNodeLocked(node)
		return false
	}
	b.retireLocked(lease)
	b.dropPinsForNodeLocked(node)
	return true
}

func (b *broker) releaseLease(lease *nodeLease) {
	if lease == nil {
		return
	}
	b.selMu.Lock()
	if lease.refs > 0 {
		lease.refs--
	}
	if lease.retired && lease.refs == 0 && lease.drained != nil {
		close(lease.drained)
		lease.drained = nil
	}
	b.selMu.Unlock()
	b.activeLeases.Add(-1)
	<-b.sem
}

func (b *broker) burnLease(lease *nodeLease, retryAfter string) {
	now := b.now()
	until := now.Add(retryAfterCooldown(retryAfter, now))
	node := ""
	b.selMu.Lock()
	if lease != nil {
		node = lease.node.Node
	}
	if node != "" {
		b.burned[node] = true
		b.cooldowns[node] = until
		b.dropPinsForNodeLocked(node)
	}
	b.retireLocked(lease)
	b.selMu.Unlock()
	if node != "" {
		b.recordBurn(node, now.UTC(), until.UTC())
	}
}

func (b *broker) recordBurn(node string, burnedAt, until time.Time) {
	b.stateMu.Lock()
	defer b.stateMu.Unlock()
	if b.state.Burned == nil {
		b.state.Burned = map[string]time.Time{}
	}
	if b.state.Cooldowns == nil {
		b.state.Cooldowns = map[string]time.Time{}
	}
	b.state.Version = stateFileVersion
	b.state.Burned[node] = burnedAt
	b.state.Cooldowns[node] = until
	b.state.UpdatedAt = burnedAt.UTC().Format(time.RFC3339)
	if b.cfg.stateFile == "" {
		return
	}
	if err := saveBrokerState(b.cfg.stateFile, b.state); err != nil {
		b.logError("state file could not be saved", err)
	}
}

func (b *broker) nodeSnapshot() (map[string]bool, map[string]time.Time, string) {
	b.selMu.Lock()
	defer b.selMu.Unlock()
	burned := make(map[string]bool, len(b.burned))
	for node := range b.burned {
		burned[node] = true
	}
	cooldowns := make(map[string]time.Time, len(b.cooldowns))
	for node, until := range b.cooldowns {
		cooldowns[node] = until
	}
	current := ""
	if b.active != nil && !b.active.retired {
		current = b.active.node.Node
	}
	return burned, cooldowns, current
}

func (b *broker) observeUpstreamLatency(d time.Duration) {
	ms := d.Milliseconds()
	if ms < 0 {
		ms = 0
	}
	b.latencyMs.Add(ms)
	b.latencySamples.Add(1)
}

// --- upstream exchange ---------------------------------------------------

type upstreamResponse struct {
	resp      *http.Response
	conn      net.Conn
	stop      func() bool
	node      poolNode
	release   func()
	closeOnce sync.Once
}

func (u *upstreamResponse) Close() {
	if u == nil {
		return
	}
	u.closeOnce.Do(func() {
		if u.stop != nil {
			u.stop()
		}
		if u.conn != nil {
			_ = u.conn.Close()
		}
		if u.resp != nil && u.resp.Body != nil {
			_ = u.resp.Body.Close()
		}
		if u.release != nil {
			u.release()
		}
	})
}

var (
	errNoCleanExit       = errors.New("no clean exit available")
	errMalformedUpstream = errors.New("upstream response was malformed")
)

type upstreamStatusError struct {
	Status      int
	Body        []byte
	ContentType string
	RetryAfter  string
	// QuotaExhausted marks a 429 caused by the credential's usage quota or
	// billing state: every clean exit shares it, so the broker fails fast
	// instead of burning exits. RateLimited marks a transient 429 that
	// warrants bounded rotation.
	QuotaExhausted bool
	RateLimited    bool
}

func (e *upstreamStatusError) Error() string {
	return fmt.Sprintf("upstream returned HTTP %d", e.Status)
}

// classify429 separates a quota-exhausted 429 from a rate-limited one. The
// free tier answers both with the same status, and the body carries the only
// reliable signal: usage/quota/billing text is terminal for the credential,
// while rate-limit wording (or a bare 429) is transient and safe to rotate.
func classify429(body []byte) (quota, rate bool) {
	text := strings.ToLower(string(body))
	for _, marker := range []string{
		"quota", "usage limit", "usage_limit", "billing",
		"insufficient credit", "credit balance", "free tier limit", "subscription required",
	} {
		if strings.Contains(text, marker) {
			return true, false
		}
	}
	for _, marker := range []string{
		"rate limit", "rate_limit", "ratelimit", "too many requests", "slow down", "throttl",
	} {
		if strings.Contains(text, marker) {
			return false, true
		}
	}
	return false, true
}

func closeUpstreamAttempt(resp *http.Response, conn net.Conn, stop func() bool) {
	if stop != nil {
		stop()
	}
	if conn != nil {
		_ = conn.Close()
	}
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
}

func (b *broker) roundTrip(ctx context.Context, requestID, session string, head, body []byte) (*upstreamResponse, error) {
	limit := b.cfg.maxAttempts
	if limit < 1 {
		limit = 1
	}
	dial := b.dial
	if dial == nil {
		dial = b.doUpstreamRequest
	}
	var lastStatus *upstreamStatusError
	var lastErr error
	for attempt := 1; attempt <= limit; attempt++ {
		lease, err := b.acquireLeaseFor(ctx, session)
		if err != nil {
			if lastStatus != nil {
				return nil, lastStatus
			}
			return nil, err
		}
		started := time.Now()
		resp, conn, stop, err := dial(ctx, head, body)
		b.observeUpstreamLatency(time.Since(started))
		if err != nil {
			b.retireLease(lease)
			b.releaseLease(lease)
			lastErr = err
			b.logger.Info("upstream attempt failed",
				"request_id", requestID,
				"attempt", attempt,
				"node", lease.node.Node,
				"error", b.redact(err.Error()))
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}

		switch {
		case resp.StatusCode == http.StatusTooManyRequests:
			errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
			contentType := resp.Header.Get("Content-Type")
			retryAfter := resp.Header.Get("Retry-After")
			closeUpstreamAttempt(resp, conn, stop)
			quota, rate := classify429(errBody)
			b.upstream429s.Add(1)
			statusErr := &upstreamStatusError{
				Status:         http.StatusTooManyRequests,
				Body:           errBody,
				ContentType:    contentType,
				RetryAfter:     retryAfter,
				QuotaExhausted: quota,
				RateLimited:    rate,
			}
			if quota {
				// The quota signal is not reliable across exits: free-tier
				// quota follows the exit as well as the account, so burn this
				// exit and rotate rather than failing fast on a clean node.
				b.quotaExhausted.Add(1)
				lastStatus = statusErr
				b.burnLease(lease, retryAfter)
				b.releaseLease(lease)
				b.logger.Info("upstream quota exhausted; burned and rotating",
					"request_id", requestID,
					"attempt", attempt,
					"node", lease.node.Node,
					"retry_after", retryAfter)
				continue
			}
			b.rateLimited.Add(1)
			lastStatus = statusErr
			b.burnLease(lease, retryAfter)
			b.releaseLease(lease)
			b.logger.Info("exit rate limited; burned and rotating",
				"request_id", requestID,
				"attempt", attempt,
				"node", lease.node.Node,
				"retry_after", retryAfter)
			continue

		case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
			errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
			contentType := resp.Header.Get("Content-Type")
			closeUpstreamAttempt(resp, conn, stop)
			// The credential or organization is invalid for every exit: fail
			// closed without burning or rotating the node.
			b.releaseLease(lease)
			return nil, &upstreamStatusError{
				Status:      resp.StatusCode,
				Body:        errBody,
				ContentType: contentType,
			}

		case resp.StatusCode >= 500:
			errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
			contentType := resp.Header.Get("Content-Type")
			retryAfter := resp.Header.Get("Retry-After")
			closeUpstreamAttempt(resp, conn, stop)
			b.retireLease(lease)
			b.releaseLease(lease)
			lastStatus = &upstreamStatusError{
				Status:      resp.StatusCode,
				Body:        errBody,
				ContentType: contentType,
				RetryAfter:  retryAfter,
			}
			b.logger.Info("upstream returned 5xx; rotating",
				"request_id", requestID,
				"attempt", attempt,
				"node", lease.node.Node,
				"status", resp.StatusCode)
			continue

		default:
			return &upstreamResponse{
				resp:    resp,
				conn:    conn,
				stop:    stop,
				node:    lease.node,
				release: func() { b.releaseLease(lease) },
			}, nil
		}
	}
	if lastStatus != nil {
		return nil, lastStatus
	}
	if lastErr != nil {
		return nil, lastErr
	}
	return nil, errNoCleanExit
}

func (b *broker) doUpstreamRequest(ctx context.Context, head, body []byte) (*http.Response, net.Conn, func() bool, error) {
	return b.doUpstreamRequestWithTransport(ctx, head, body, b.transport)
}

func (b *broker) doUpstreamRequestWithTransport(ctx context.Context, head, body []byte, transport *httpx.BunTransport) (*http.Response, net.Conn, func() bool, error) {
	conn, err := transport.DialTLS(ctx, upstreamAddr, upstreamHost)
	if err != nil {
		return nil, nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	deadline := time.Now().Add(b.cfg.timeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	if err := conn.SetDeadline(deadline); err != nil {
		stop()
		_ = conn.Close()
		return nil, nil, nil, err
	}
	if err := writeAll(conn, head); err != nil {
		stop()
		_ = conn.Close()
		return nil, nil, nil, err
	}
	if err := writeAll(conn, body); err != nil {
		stop()
		_ = conn.Close()
		return nil, nil, nil, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		stop()
		_ = conn.Close()
		return nil, nil, nil, fmt.Errorf("%w: %v", errMalformedUpstream, err)
	}
	_ = conn.SetDeadline(time.Time{})
	return resp, conn, stop, nil
}

const maxProxyTransports = 4096

func validateNativeProxy(raw string) error {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return errors.New("empty proxy")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return errors.New("invalid proxy URL")
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "socks5", "socks5h":
		return nil
	default:
		return errors.New("invalid proxy scheme")
	}
}

// transportFor returns the in-process BunTransport for one exit. The exact
// ClientHello and the HTTP/1.1 writer are the same as the default transport;
// only the proxy differs. The pool is bounded so a large fleet cannot grow
// transports without limit.
func (b *broker) transportFor(raw string) (*httpx.BunTransport, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return b.transport, nil
	}
	if err := validateNativeProxy(raw); err != nil {
		return nil, err
	}
	if b.cfg.proxy != "" && raw == b.cfg.proxy {
		return b.transport, nil
	}
	b.transportMu.Lock()
	defer b.transportMu.Unlock()
	if transport, ok := b.transports[raw]; ok {
		return transport, nil
	}
	u, _ := url.Parse(raw)
	transport, err := httpx.NewBunTransport(httpx.BunOptions{
		Proxy:               u,
		ConnectTimeout:      10 * time.Second,
		IdleConnTimeout:     90 * time.Second,
		MaxIdleConnsPerHost: 1,
		DisableKeepAlives:   true,
	})
	if err != nil {
		return nil, err
	}
	if b.transports == nil {
		b.transports = map[string]*httpx.BunTransport{}
	}
	b.transports[raw] = transport
	b.transportOrder = append(b.transportOrder, raw)
	if len(b.transportOrder) > maxProxyTransports {
		oldest := b.transportOrder[0]
		b.transportOrder = b.transportOrder[1:]
		delete(b.transports, oldest)
	}
	return transport, nil
}

// roundTripProxy uses the exit requested by the stablepool instead of the
// mihomo ofm-outlet selector. It does not acquire a clean lease or burn nodes;
// the selector owner (stablepool) owns exit health and quota policy.
func (b *broker) roundTripProxy(ctx context.Context, requestID string, head, body []byte, proxy string) (*upstreamResponse, error) {
	transport, err := b.transportFor(proxy)
	if err != nil {
		return nil, fmt.Errorf("proxy transport: %w", err)
	}
	resp, conn, stop, err := b.doUpstreamRequestWithTransport(ctx, head, body, transport)
	if err != nil {
		return nil, err
	}
	switch {
	case resp.StatusCode == http.StatusTooManyRequests:
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
		contentType := resp.Header.Get("Content-Type")
		retryAfter := resp.Header.Get("Retry-After")
		closeUpstreamAttempt(resp, conn, stop)
		quota, rate := classify429(errBody)
		b.upstream429s.Add(1)
		if quota {
			b.quotaExhausted.Add(1)
		} else {
			b.rateLimited.Add(1)
		}
		return nil, &upstreamStatusError{
			Status:         http.StatusTooManyRequests,
			Body:           errBody,
			ContentType:    contentType,
			RetryAfter:     retryAfter,
			QuotaExhausted: quota,
			RateLimited:    rate,
		}
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
		contentType := resp.Header.Get("Content-Type")
		closeUpstreamAttempt(resp, conn, stop)
		return nil, &upstreamStatusError{
			Status:      resp.StatusCode,
			Body:        errBody,
			ContentType: contentType,
		}
	case resp.StatusCode >= 500:
		errBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxErrorBytes))
		contentType := resp.Header.Get("Content-Type")
		retryAfter := resp.Header.Get("Retry-After")
		closeUpstreamAttempt(resp, conn, stop)
		return nil, &upstreamStatusError{
			Status:      resp.StatusCode,
			Body:        errBody,
			ContentType: contentType,
			RetryAfter:  retryAfter,
		}
	default:
		return &upstreamResponse{resp: resp, conn: conn, stop: stop}, nil
	}
}

func writeAll(w io.Writer, p []byte) error {
	for len(p) > 0 {
		n, err := w.Write(p)
		if err != nil {
			return err
		}
		p = p[n:]
	}
	return nil
}

// --- response forwarding -------------------------------------------------

func (b *broker) writeUpstream(w http.ResponseWriter, wantStream bool, up *upstreamResponse, requestID string) {
	resp := up.resp
	contentType := resp.Header.Get("Content-Type")
	isSSE := strings.Contains(strings.ToLower(contentType), "text/event-stream")

	if resp.StatusCode == http.StatusOK && isSSE && wantStream {
		b.streamSSE(w, up, requestID)
		return
	}

	raw, err := readLimited(resp.Body, maxResponseBytes)
	if err != nil {
		writeJSONErrorRequest(w, http.StatusBadGateway, "upstream response could not be read", requestID)
		return
	}
	decoded, wasEncoded, err := decodeBody(raw, resp.Header.Get("Content-Encoding"))
	if err != nil {
		// Unknown or broken encoding: forward the bytes and their header.
		decoded, wasEncoded = raw, false
	}
	if resp.StatusCode == http.StatusOK && isSSE && !wantStream {
		collapsed, cerr := collapseSSE(decoded)
		if cerr != nil {
			b.logError("upstream SSE could not be collapsed", fmt.Errorf("%w: %v", errMalformedUpstream, cerr), requestID)
			writeJSONErrorRequest(w, http.StatusBadGateway, "upstream response was malformed", requestID)
			return
		}
		writeJSONBody(w, http.StatusOK, collapsed)
		return
	}
	copyResponseHeaders(w.Header(), resp.Header)
	w.Header().Set("X-Request-Id", requestID)
	if wasEncoded {
		w.Header().Del("Content-Encoding")
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(decoded)))
	w.WriteHeader(resp.StatusCode)
	_, _ = w.Write(decoded)
}

func (b *broker) streamSSE(w http.ResponseWriter, up *upstreamResponse, requestID string) {
	resp := up.resp
	reader := io.Reader(resp.Body)
	var gz *gzip.Reader
	encoding := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	if encoding == "gzip" {
		zr, err := gzip.NewReader(resp.Body)
		if err != nil {
			writeJSONErrorRequest(w, http.StatusBadGateway, "upstream response could not be decoded", requestID)
			return
		}
		gz = zr
		reader = zr
	}
	copyResponseHeaders(w.Header(), resp.Header)
	w.Header().Set("X-Request-Id", requestID)
	w.Header().Del("Content-Length")
	w.Header().Del("Transfer-Encoding")
	w.Header().Set("Cache-Control", "no-cache")
	if gz != nil {
		w.Header().Del("Content-Encoding")
		defer gz.Close()
	}
	w.WriteHeader(resp.StatusCode)
	flusher, _ := w.(http.Flusher)
	buf := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}

func readLimited(r io.Reader, limit int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, errors.New("response body is too large")
	}
	return raw, nil
}

func decodeBody(raw []byte, encoding string) (data []byte, decoded bool, err error) {
	switch strings.ToLower(strings.TrimSpace(encoding)) {
	case "", "identity":
		return raw, false, nil
	case "gzip":
		zr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, false, err
		}
		defer zr.Close()
		out, err := io.ReadAll(zr)
		if err != nil {
			return nil, false, err
		}
		return out, true, nil
	default:
		return raw, false, nil
	}
}

var hopByHopHeaders = map[string]bool{
	"connection":          true,
	"proxy-connection":    true,
	"keep-alive":          true,
	"proxy-authenticate":  true,
	"proxy-authorization": true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
	"content-length":      true,
}

func copyResponseHeaders(dst, src http.Header) {
	for name, values := range src {
		lower := strings.ToLower(name)
		if hopByHopHeaders[lower] {
			continue
		}
		for _, value := range values {
			dst.Add(name, value)
		}
	}
}

func writeJSONBody(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSONErrorRequest(w, status, message, "")
}

func writeJSONErrorRequest(w http.ResponseWriter, status int, message, requestID string) {
	body, _ := json.Marshal(struct {
		Error struct {
			Message   string `json:"message"`
			Type      string `json:"type"`
			RequestID string `json:"request_id,omitempty"`
		} `json:"error"`
	}{Error: struct {
		Message   string `json:"message"`
		Type      string `json:"type"`
		RequestID string `json:"request_id,omitempty"`
	}{Message: message, Type: "native_free_error", RequestID: requestID}})
	writeJSONBody(w, status, body)
}

// withRequestID merges the broker request id into a JSON error body forwarded
// from upstream. Non-JSON bodies and bodies without an object-valued "error"
// field are returned unchanged.
func withRequestID(body []byte, requestID string) []byte {
	if requestID == "" || len(body) == 0 {
		return body
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(body, &payload); err != nil {
		return body
	}
	rawError, ok := payload["error"]
	if !ok {
		return body
	}
	var errObject map[string]json.RawMessage
	if err := json.Unmarshal(rawError, &errObject); err != nil {
		return body
	}
	if _, exists := errObject["request_id"]; exists {
		return body
	}
	id, err := json.Marshal(requestID)
	if err != nil {
		return body
	}
	errObject["request_id"] = id
	merged, err := marshalBody(errObject)
	if err != nil {
		return body
	}
	payload["error"] = merged
	out, err := marshalBody(payload)
	if err != nil {
		return body
	}
	return out
}

// --- SSE collapse --------------------------------------------------------

type sseChunk struct {
	ID      string `json:"id"`
	Created int64  `json:"created"`
	Model   string `json:"model"`
	Choices []struct {
		Index int `json:"index"`
		Delta struct {
			Role             string `json:"role"`
			Content          string `json:"content"`
			ReasoningContent string `json:"reasoning_content"`
			ToolCalls        []struct {
				Index    int    `json:"index"`
				ID       string `json:"id"`
				Type     string `json:"type"`
				Function struct {
					Name      string `json:"name"`
					Arguments string `json:"arguments"`
				} `json:"function"`
			} `json:"tool_calls"`
		} `json:"delta"`
		FinishReason *string `json:"finish_reason"`
	} `json:"choices"`
	Usage json.RawMessage `json:"usage"`
}

type completionResponse struct {
	ID      string             `json:"id"`
	Object  string             `json:"object"`
	Created int64              `json:"created"`
	Model   string             `json:"model"`
	Choices []completionChoice `json:"choices"`
	Usage   json.RawMessage    `json:"usage,omitempty"`
}

type completionChoice struct {
	Index        int               `json:"index"`
	Message      completionMessage `json:"message"`
	FinishReason string            `json:"finish_reason"`
}

type completionMessage struct {
	Role             string           `json:"role"`
	Content          string           `json:"content"`
	ReasoningContent string           `json:"reasoning_content,omitempty"`
	ToolCalls        []completionTool `json:"tool_calls,omitempty"`
}

type completionTool struct {
	ID       string             `json:"id"`
	Type     string             `json:"type"`
	Function completionFunction `json:"function"`
}

type completionFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type accChoice struct {
	role             string
	content          strings.Builder
	reasoningContent strings.Builder
	tools            map[int]*accTool
	finishReason     string
}

type accTool struct {
	id        string
	typ       string
	name      string
	arguments strings.Builder
}

func collapseSSE(data []byte) ([]byte, error) {
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	var payload strings.Builder
	var payloads []string
	sawData := false
	flush := func() error {
		if payload.Len() == 0 {
			return nil
		}
		text := payload.String()
		payload.Reset()
		if text == "[DONE]" {
			return nil
		}
		payloads = append(payloads, text)
		return nil
	}
	for scanner.Scan() {
		line := strings.TrimSuffix(scanner.Text(), "\r")
		if line == "" {
			if err := flush(); err != nil {
				return nil, err
			}
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		sawData = true
		value := strings.TrimPrefix(line, "data:")
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		if payload.Len() > 0 {
			payload.WriteByte('\n')
		}
		payload.WriteString(value)
	}
	if err := scanner.Err(); err != nil {
		return nil, err
	}
	if err := flush(); err != nil {
		return nil, err
	}
	if !sawData || len(payloads) == 0 {
		return nil, errors.New("response contains no SSE data")
	}

	result := completionResponse{Object: "chat.completion"}
	choices := map[int]*accChoice{}
	for _, payload := range payloads {
		var chunk sseChunk
		if err := json.Unmarshal([]byte(payload), &chunk); err != nil {
			return nil, err
		}
		if result.ID == "" {
			result.ID = chunk.ID
		}
		if result.Created == 0 {
			result.Created = chunk.Created
		}
		if result.Model == "" {
			result.Model = chunk.Model
		}
		if len(chunk.Usage) > 0 && string(chunk.Usage) != "null" {
			result.Usage = chunk.Usage
		}
		for _, choice := range chunk.Choices {
			acc := choices[choice.Index]
			if acc == nil {
				acc = &accChoice{tools: map[int]*accTool{}}
				choices[choice.Index] = acc
			}
			if choice.Delta.Role != "" {
				acc.role = choice.Delta.Role
			}
			acc.content.WriteString(choice.Delta.Content)
			acc.reasoningContent.WriteString(choice.Delta.ReasoningContent)
			for _, call := range choice.Delta.ToolCalls {
				tool := acc.tools[call.Index]
				if tool == nil {
					tool = &accTool{}
					acc.tools[call.Index] = tool
				}
				if call.ID != "" {
					tool.id = call.ID
				}
				if call.Type != "" {
					tool.typ = call.Type
				}
				if call.Function.Name != "" {
					tool.name += call.Function.Name
				}
				tool.arguments.WriteString(call.Function.Arguments)
			}
			if choice.FinishReason != nil && *choice.FinishReason != "" {
				acc.finishReason = *choice.FinishReason
			}
		}
	}
	if len(choices) == 0 {
		return nil, errors.New("response contains no choices")
	}
	indices := make([]int, 0, len(choices))
	for index := range choices {
		indices = append(indices, index)
	}
	sort.Ints(indices)
	for _, index := range indices {
		acc := choices[index]
		message := completionMessage{
			Role:             acc.role,
			Content:          acc.content.String(),
			ReasoningContent: acc.reasoningContent.String(),
		}
		if message.Role == "" {
			message.Role = "assistant"
		}
		if len(acc.tools) > 0 {
			toolIndices := make([]int, 0, len(acc.tools))
			for index := range acc.tools {
				toolIndices = append(toolIndices, index)
			}
			sort.Ints(toolIndices)
			for _, toolIndex := range toolIndices {
				tool := acc.tools[toolIndex]
				message.ToolCalls = append(message.ToolCalls, completionTool{
					ID:       tool.id,
					Type:     tool.typ,
					Function: completionFunction{Name: tool.name, Arguments: tool.arguments.String()},
				})
			}
		}
		finish := acc.finishReason
		if finish == "" {
			finish = "stop"
		}
		result.Choices = append(result.Choices, completionChoice{Index: index, Message: message, FinishReason: finish})
	}
	if result.ID == "" {
		result.ID = "chatcmpl-native-free"
	}
	return json.Marshal(result)
}

// --- secrets and endpoints -----------------------------------------------

func redactSecrets(text string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, "[redacted]")
		}
	}
	return text
}

func safeEndpoint(raw string) string {
	if raw == "" {
		return "direct"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return "configured"
	}
	return parsed.Scheme + "://" + parsed.Host
}

func proxyPassword(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.User == nil {
		return ""
	}
	password, _ := parsed.User.Password()
	return password
}

func main() {
	cfg, err := parseFlags(os.Args[1:])
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, "native-free:", err)
		os.Exit(2)
	}
	logger := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx := context.Background()
	credential, err := loadCredential(ctx, cfg.credentialDB, runSQLiteCredential)
	if err != nil {
		logger.Error("active credential is unavailable", "error", redactSecrets(err.Error(), cfg.secret, cfg.apiKey))
		os.Exit(1)
	}
	b, err := newBroker(cfg, credential, logger)
	if err != nil {
		logger.Error("broker could not start", "error", redactSecrets(err.Error(), credential, cfg.apiKey, cfg.secret, proxyPassword(cfg.proxy)))
		os.Exit(1)
	}
	server := &http.Server{
		Addr:              cfg.listen,
		Handler:           b.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	logger.Info("native free broker listening",
		"addr", cfg.listen,
		"controller", safeEndpoint(cfg.controller),
		"proxy", safeEndpoint(cfg.proxy),
		"pool", cfg.cleanPool,
		"model", cfg.model,
		"local_auth", cfg.apiKey != "",
		"max_concurrency", cfg.effectiveMaxConcurrency(),
		"max_request_bytes", cfg.effectiveMaxRequestBytes(),
		"state_file", cfg.stateFile,
	)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logger.Error("server failed", "error", redactSecrets(err.Error(), credential, cfg.apiKey, cfg.secret, proxyPassword(cfg.proxy)))
		os.Exit(1)
	}
}
