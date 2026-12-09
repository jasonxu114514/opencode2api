// Package config loads, validates, persists, and redacts service configuration.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"

	"opencode2api/internal/jsonutil"
	"opencode2api/internal/oauth"
	wire "opencode2api/internal/protocol"
	"opencode2api/internal/warp"
)

// Config is the service configuration stored in config.json.
//
// ServerKeys are the local keys clients present to the gateway; ZenKeys and
// GoKeys are the upstream keys of the two keyed tiers, and Anonymous enables
// the keyless free tier. Proxies lists the configured proxy entries; the
// entries read from ProxyFile join them only in the resolved list that
// RuntimeProxies returns, which is never saved. Prefer picks the keyed tier
// that is tried first when both serve a model.
type Config struct {
	Rotation          RotationConfig               `json:"rotation"`
	Listen            string                       `json:"listen"`
	ServerKeys        []string                     `json:"server_keys"`
	ServerKeyMetadata map[string]ServerKeyMetadata `json:"server_key_metadata,omitempty"`
	ZenKeys           []string                     `json:"zen_keys"`
	GoKeys            []string                     `json:"go_keys"`
	GoOAuth           *oauth.Connection            `json:"go_oauth,omitempty"`
	ZenOAuth          *oauth.Connection            `json:"zen_oauth,omitempty"`
	Anonymous         bool                         `json:"anonymous"`
	KeysDirect        bool                         `json:"keys_direct"`
	Warp              WarpConfig                   `json:"warp"`
	WarpDocker        WarpDockerConfig             `json:"warp_docker"`
	Proxies           []string                     `json:"proxies"`
	ProxyFile         string                       `json:"proxyfile"`
	ProxyBindings     map[string]string            `json:"proxy_bindings,omitempty"`
	Upstream          UpstreamConfig               `json:"upstream"`
	Retry             RetryConfig                  `json:"retry"`
	Models            ModelsConfig                 `json:"models"`
	FreeQuota         FreeQuotaConfig              `json:"free_quota"`
	Performance       PerformanceConfig            `json:"performance"`
	Logging           LoggingConfig                `json:"logging"`
	WebUI             WebUIConfig                  `json:"webui"`
	Prefer            Tier                         `json:"prefer"`
	Reasoning         ReasoningConfig              `json:"reasoning"`

	effectiveProxies []string
}

// ReasoningConfig forces a thinking level for requests that do not state one.
//
// Effort is the default for every model; EffortByModel overrides it for the
// model IDs it names. A level a client sends explicitly (Anthropic's
// output_config.effort / top-level effort, Chat's reasoning_effort, or
// Responses' reasoning.effort) always wins, so a forced level only replaces a
// value that would otherwise have been derived from thinking.budget_tokens or
// left unset. Besides the levels themselves, "none" strips reasoning from the
// request, and "auto" applies, for free models on the Zen tier only, the
// highest level the availability probe found the model to accept.
type ReasoningConfig struct {
	// omitempty keeps a saved configuration free of the fields the operator
	// never set, matching how the rest of the optional surface is persisted.
	Effort        string            `json:"effort,omitempty"`
	EffortByModel map[string]string `json:"effort_by_model,omitempty"`
}

// WarpConfig controls the optional Cloudflare WARP egress. While enabled,
// free-model traffic on the anonymous lane and the free Zen-key fallback is
// sent through a userspace WireGuard tunnel instead of any configured proxy.
// PoolSize is the number of registered WARP exits kept warm (the last one is
// held as hot standby); Stack selects the tunnel's address family. Initialization
// is fail-closed: a configuration that enables WARP is rejected when no exit
// can be established.
type WarpConfig struct {
	Enabled       bool   `json:"enabled"`
	PoolSize      int    `json:"pool_size,omitempty"`
	Stack         string `json:"stack,omitempty"`
	ProxyFallback bool   `json:"proxy_fallback,omitempty"`
	// SourceIPv6 is an outer IPv6 prefix (usually a routed /64) each WARP exit
	// binds its WireGuard socket to. Rotating the source is what gives a
	// replacement exit a new public egress; without it, exits share one
	// address and an egress-scoped free quota stays exhausted.
	SourceIPv6 string `json:"source_ipv6,omitempty"`
}

// Normalize fills the defaults and canonicalizes the stack name.
func (w *WarpConfig) Normalize() error {
	if w.PoolSize == 0 {
		w.PoolSize = 2
	}
	if strings.TrimSpace(w.Stack) == "" {
		w.Stack = string(warp.DefaultStack)
	}
	stack, err := warp.ParseStack(w.Stack)
	if err != nil {
		return fmt.Errorf("warp.stack: %w", err)
	}
	w.Stack = string(stack)
	if w.PoolSize < 1 || w.PoolSize > 32 {
		return errors.New("warp.pool_size must be between 1 and 32")
	}
	w.SourceIPv6 = strings.TrimSpace(w.SourceIPv6)
	if w.SourceIPv6 != "" {
		prefix, err := netip.ParsePrefix(w.SourceIPv6)
		if err != nil || !prefix.Addr().Is6() || prefix.Addr().Is4In6() {
			return fmt.Errorf("warp.source_ipv6: %q is not an IPv6 prefix", w.SourceIPv6)
		}
		if prefix.Bits() > 64 {
			return fmt.Errorf("warp.source_ipv6: %s must be /64 or shorter", prefix)
		}
		if stack != warp.StackIPv6 {
			return errors.New("warp.source_ipv6 requires warp.stack to be \"ipv6\"; an IPv4 stack cannot present an IPv6 egress")
		}
		w.SourceIPv6 = prefix.Masked().String()
	}
	return nil
}

// UpstreamConfig holds the base URLs of the OpenCode origins. The gateway
// picks the request shape from the base URL (models.IsV1Upstream): one ending
// in /zen is the v1 lane, any other a v2 lane.
type UpstreamConfig struct {
	// Zen is the base URL of the keyed Zen tier. Its default,
	// https://opencode.ai/zen, is the v1 lane, which expects the OpenCode 1.x
	// client request shape.
	Zen string `json:"zen"`
	// Go is the base URL of the keyed Go plan tier. Its default,
	// https://opencode.ai/zen/go, is a v2 lane, which expects the OpenCode 2.x
	// CLI shape. The WebUI also reads the plan's quota from its /v1/usage.
	Go string `json:"go"`
	// Anonymous is the v2 /inference origin of the keyless free tier. The
	// anonymous lane uses only this origin: the v1 /zen fallback is retired for
	// free models and its call site is commented out. Empty means
	// https://opencode.ai/inference.
	Anonymous         string                   `json:"anonymous"`
	PromptEnvironment *PromptEnvironmentConfig `json:"prompt_environment,omitempty"`
}

type PromptEnvironmentConfig struct {
	WorkingDirectory string `json:"working_directory,omitempty"`
	WorkspaceRoot    string `json:"workspace_root,omitempty"`
	Platform         string `json:"platform,omitempty"`
	IsGitRepo        *bool  `json:"is_git_repo,omitempty"`
}

func (environment *PromptEnvironmentConfig) Normalize() error {
	if environment == nil {
		return nil
	}
	for name, value := range map[string]string{
		"working_directory": environment.WorkingDirectory,
		"workspace_root":    environment.WorkspaceRoot,
	} {
		for _, character := range value {
			if unicode.IsControl(character) || character == '\u2028' || character == '\u2029' || character == '<' || character == '>' {
				return fmt.Errorf("upstream.prompt_environment.%s must not contain control characters, line separators, or angle brackets", name)
			}
		}
	}
	platform := strings.ToLower(strings.TrimSpace(environment.Platform))
	if platform == "windows" {
		platform = "win32"
	}
	switch platform {
	case "", "linux", "darwin", "win32":
	default:
		return errors.New("upstream.prompt_environment.platform must be linux, darwin, win32, windows, or empty")
	}
	environment.WorkingDirectory = strings.TrimSpace(environment.WorkingDirectory)
	environment.WorkspaceRoot = strings.TrimSpace(environment.WorkspaceRoot)
	environment.Platform = platform
	return nil
}

// RetryConfig bounds the upstream retries. MaxAttempts caps the attempts of a
// retry loop: the keyed attempts of a client request outside the rotation
// path, and the catalog refresh. For the anonymous lane it is instead a floor
// for how many rotating proxies may be drawn. TimeoutSeconds is the deadline
// of the whole client request, retries included.
type RetryConfig struct {
	MaxAttempts             int  `json:"max_attempts"`
	TimeoutSeconds          int  `json:"timeout_seconds"`
	StreamResumeEnabled     bool `json:"stream_resume_enabled"`
	StreamResumeMaxAttempts int  `json:"stream_resume_max_attempts"`
	StreamResumeTimeout     int  `json:"stream_resume_timeout"`
}

// ModelsConfig controls model discovery and routing. RefreshSeconds is the
// catalog refresh interval, and Protocols maps a model ID to the wire protocol
// used upstream, overriding the one the catalog reports.
type ModelsConfig struct {
	RefreshSeconds  int               `json:"refresh_seconds"`
	Protocols       map[string]string `json:"protocols"`
	Aliases         map[string]string `json:"aliases,omitempty"`
	StripFreeSuffix bool              `json:"strip_free_suffix,omitempty"`
	// FreeOnly limits discovery and routing to free models, even when Zen or
	// Go keys could serve paid ones. Free models may still fall back to keys.
	FreeOnly bool `json:"free_only"`
	// ActiveProbes enables background active inference requests for free model
	// health checks. When false (default), availability is learned passively
	// from actual user requests, eliminating quota consumption from synthetic probes.
	ActiveProbes bool `json:"active_probes,omitempty"`
	// AnonymousBackoff configures a circuit breaker for the keyless lane:
	// after Threshold consecutive failed attempts, or when every exit is under
	// the free tier's IP block, the lane pauses for BaseHours, doubling on
	// every further trip up to MaxHours. An absent block leaves the lane
	// unpaused, which is the previous behavior.
	AnonymousBackoff *AnonymousBackoffConfig `json:"anonymous_backoff,omitempty"`
}

// AnonymousBackoffConfig tunes the keyless lane's circuit breaker. Zero fields
// take the defaults shown in Normalize.
type AnonymousBackoffConfig struct {
	Threshold int `json:"threshold,omitempty"`
	BaseHours int `json:"base_hours,omitempty"`
	MaxHours  int `json:"max_hours,omitempty"`
}

// DefaultAssumedFreeQuotaLimit is the per-egress free-model allowance the
// console shows until an egress teaches its own.
const DefaultAssumedFreeQuotaLimit = 200

// FreeQuotaConfig tunes the passive free-model usage estimate. An absent
// AssumedDailyLimit uses DefaultAssumedFreeQuotaLimit; zero shows unknown.
type FreeQuotaConfig struct {
	AssumedDailyLimit *int `json:"assumed_daily_limit,omitempty"`
}

// AssumedLimit returns the configured starting allowance, or the default when
// the pointer is nil.
func (f FreeQuotaConfig) AssumedLimit() int {
	if f.AssumedDailyLimit == nil {
		return DefaultAssumedFreeQuotaLimit
	}
	return *f.AssumedDailyLimit
}

// Normalize fills the defaults and rejects nonsensical windows.
func (b *AnonymousBackoffConfig) Normalize() error {
	if b == nil {
		return nil
	}
	if b.Threshold == 0 {
		b.Threshold = 6
	}
	if b.BaseHours == 0 {
		b.BaseHours = 1
	}
	if b.MaxHours == 0 {
		b.MaxHours = 24
	}
	if b.Threshold < 1 {
		return errors.New("models.anonymous_backoff.threshold must be at least 1")
	}
	if b.BaseHours < 1 {
		return errors.New("models.anonymous_backoff.base_hours must be at least 1")
	}
	if b.MaxHours < b.BaseHours {
		return errors.New("models.anonymous_backoff.max_hours must not be smaller than base_hours")
	}
	return nil
}

// LoggingConfig sets the minimum log level (debug, info, warn or error) and
// RingSize, the number of recent log events kept in memory for the WebUI.
type LoggingConfig struct {
	Level    string `json:"level"`
	RingSize int    `json:"ring_size"`
	FilePath string `json:"file_path,omitempty"`
	// DumpRequestBodies logs the exact bytes sent upstream (redacted, capped)
	// so retry and translation problems can be diagnosed without patching the
	// binary. Off by default: the bodies contain conversation content.
	DumpRequestBodies bool `json:"dump_request_bodies"`
}

// WebUIConfig configures the management WebUI. Password is a plaintext
// password supplied only to set one: it is hashed into PasswordHash and
// cleared before the configuration is saved. SessionTTLMinutes is the
// lifetime of a login session. Changes to Enabled and Listen take effect only
// after a restart.
type WebUIConfig struct {
	Enabled           bool   `json:"enabled"`
	Listen            string `json:"listen"`
	Username          string `json:"username"`
	Password          string `json:"password,omitempty"`
	PasswordHash      string `json:"password_hash,omitempty"`
	SessionTTLMinutes int    `json:"session_ttl_minutes"`
}

// PerformanceConfig tunes the shared upstream transports and failure
// handling: the connection pool limits (MaxConnsPerHost 0 means unlimited),
// the dial timeout, the base cooldown after an upstream key or anonymous
// proxy fails, and the per-attempt and first-event timeouts.
// AttemptTimeoutSeconds 0 leaves only the request-level timeout in place,
// FirstEventTimeoutSeconds 0 disables the first-event wait, MaxAnonymousExits
// 0 uses the built-in cap, and FreeTierBlockSeconds 0 uses the built-in
// cool-down for an exit the free tier flagged.
type PerformanceConfig struct {
	MaxIdleConns             int `json:"max_idle_conns"`
	MaxIdleConnsPerHost      int `json:"max_idle_conns_per_host"`
	MaxConnsPerHost          int `json:"max_conns_per_host"`
	IdleConnTimeoutSeconds   int `json:"idle_conn_timeout_seconds"`
	ConnectTimeoutSeconds    int `json:"connect_timeout_seconds"`
	FailureCooldownSeconds   int `json:"failure_cooldown_seconds"`
	AttemptTimeoutSeconds    int `json:"attempt_timeout_seconds"`
	FirstEventTimeoutSeconds int `json:"first_event_timeout_seconds"`
	// MaxAnonymousExits bounds how many distinct static proxy exits one
	// anonymous request may walk. Each exit may still try the v2 /inference
	// lane and the v1 /zen lane, so the upstream request count can be twice
	// this value; a rotating #pool entry is drawn once per retry.max_attempts
	// instead.
	MaxAnonymousExits int `json:"max_anonymous_exits"`
	// FreeTierBlockSeconds is how long an exit the free tier flagged as
	// abusive stays out of the anonymous cursor. Upstream does not publish
	// the block duration, so the default is a conservative 15 minutes.
	FreeTierBlockSeconds int `json:"free_tier_block_seconds"`
}

// AttemptTimeout returns the bound for a single upstream attempt. When
// attempt_timeout_seconds is positive the result is that setting, capped at
// requestTimeout only when requestTimeout is positive. Otherwise the result is
// requestTimeout unchanged, so a config without the setting keeps using the
// request-level retry timeout.
//
// The gateway installs the result on the shared transports as the
// response-header wait. When the setting is positive, the inference attempts
// except /systemone also arm it as a context deadline (the rotation path keeps
// only the header wait, since it has its own first-output timer), covering the
// whole attempt up to the response being released (dial, request write,
// headers and, when enabled, the first SSE event); an established stream
// keeps flowing under the request-level timeout. Without that deadline, one
// hung exit can consume the entire request budget by itself, and the attempts
// that follow are fired against an already-expired context.
func (cfg PerformanceConfig) AttemptTimeout(requestTimeout time.Duration) time.Duration {
	if cfg.AttemptTimeoutSeconds > 0 {
		attempt := time.Duration(cfg.AttemptTimeoutSeconds) * time.Second
		if requestTimeout > 0 && attempt > requestTimeout {
			return requestTimeout
		}
		return attempt
	}
	return requestTimeout
}

// Load reads the config file at path, strips its // and /* */ comments, and
// decodes it over the built-in defaults. Decoding is strict: unknown fields
// and anything after the first JSON value are errors. The result is then
// checked by Normalize.
func Load(path string) (Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("read %s: %w", path, err)
	}
	data, err = stripJSONComments(data)
	if err != nil {
		return Config{}, fmt.Errorf("parse %s: %w", path, err)
	}
	data, err = migrateOAuthFields(data)
	if err != nil {
		return Config{}, fmt.Errorf("parse %s: %w", path, err)
	}
	cfg := Config{
		Listen:      "127.0.0.1:8080",
		Anonymous:   false,
		Warp:        WarpConfig{PoolSize: 2, Stack: string(warp.DefaultStack)},
		Upstream:    UpstreamConfig{Zen: "https://opencode.ai/zen", Go: "https://opencode.ai/zen/go", Anonymous: "https://opencode.ai/inference"},
		Retry:       RetryConfig{MaxAttempts: 3, TimeoutSeconds: 300, StreamResumeMaxAttempts: 1, StreamResumeTimeout: 60},
		Models:      ModelsConfig{RefreshSeconds: 300, Protocols: map[string]string{}},
		Performance: PerformanceConfig{MaxIdleConns: 2048, MaxIdleConnsPerHost: 256, MaxConnsPerHost: 0, IdleConnTimeoutSeconds: 120, ConnectTimeoutSeconds: 5, FailureCooldownSeconds: 15},
		Logging:     LoggingConfig{Level: "info", RingSize: 2000},
		WebUI:       WebUIConfig{Listen: "0.0.0.0:8081", SessionTTLMinutes: 720},
		Prefer:      TierGo,
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cfg); err != nil {
		return Config{}, fmt.Errorf("parse %s: %w", path, err)
	}
	if err := jsonutil.EnsureEOF(dec); err != nil {
		return Config{}, fmt.Errorf("parse %s: %w", path, err)
	}
	return Normalize(path, cfg)
}

// Normalize resolves external inputs and validates a Config supplied by
// either the JSON file or the authenticated management API. A relative
// proxyfile is resolved against the directory of path.
func Normalize(path string, cfg Config) (Config, error) {
	cfg.Rotation.Defaults()
	if err := cfg.Rotation.Validate(nil); err != nil {
		return Config{}, err
	}
	if err := cfg.Warp.Normalize(); err != nil {
		return Config{}, err
	}
	if err := cfg.WarpDocker.Normalize(); err != nil {
		return Config{}, err
	}
	if cfg.Warp.Enabled && cfg.WarpDocker.Enabled {
		return Config{}, errors.New("warp.enabled and warp_docker.enabled are mutually exclusive")
	}
	trimList(&cfg.ServerKeys)
	remapServerKeyMetadata(&cfg)

	trimList(&cfg.ZenKeys)
	trimList(&cfg.GoKeys)
	// A placeholder copied from the documentation is not a credential. Treating
	// it as one routes every free-model failure into a 401 from the keyed tier.
	cfg = DropPlaceholderKeys(cfg)
	cfg.ProxyFile = strings.TrimSpace(cfg.ProxyFile)
	if err := resolveProxyFiles(path, &cfg); err != nil {
		return Config{}, err
	}
	for _, account := range []struct {
		name       string
		plan       oauth.Plan
		connection **oauth.Connection
	}{
		{"go_oauth", oauth.PlanGo, &cfg.GoOAuth},
		{"zen_oauth", oauth.PlanZen, &cfg.ZenOAuth},
	} {
		if *account.connection == nil {
			continue
		}
		connection := cloneOAuth(*account.connection)
		if err := connection.ValidateForPlan(account.plan); err != nil {
			return Config{}, fmt.Errorf("%s contains an invalid credential or unsupported OAuth route", account.name)
		}
		connection.Proxy = strings.TrimSpace(connection.Proxy)
		if connection.Proxy != "" {
			matched := false
			for _, proxy := range cfg.RuntimeProxies() {
				if proxy == connection.Proxy {
					matched = true
					break
				}
			}
			if !matched {
				return Config{}, fmt.Errorf("%s.proxy must name a configured proxy", account.name)
			}
		}
		*account.connection = connection
	}
	if cfg.Prefer != TierZen && cfg.Prefer != TierGo {
		return Config{}, errors.New("prefer must be \"zen\" or \"go\"")
	}
	if cfg.Listen == "" {
		return Config{}, errors.New("listen must not be empty")
	}
	if cfg.Upstream.PromptEnvironment != nil {
		environment := *cfg.Upstream.PromptEnvironment
		if err := environment.Normalize(); err != nil {
			return Config{}, err
		}
		if environment.IsGitRepo != nil {
			isGitRepo := *environment.IsGitRepo
			environment.IsGitRepo = &isGitRepo
		}
		cfg.Upstream.PromptEnvironment = &environment
	}
	cfg.Upstream.Zen = strings.TrimSpace(cfg.Upstream.Zen)
	cfg.Upstream.Go = strings.TrimSpace(cfg.Upstream.Go)
	cfg.Upstream.Anonymous = strings.TrimSpace(cfg.Upstream.Anonymous)
	if cfg.Upstream.Anonymous == "" {
		cfg.Upstream.Anonymous = "https://opencode.ai/inference"
	}
	for name, raw := range map[string]string{"upstream.zen": cfg.Upstream.Zen, "upstream.go": cfg.Upstream.Go, "upstream.anonymous": cfg.Upstream.Anonymous} {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil || u.Host == "" || (strings.ToLower(u.Scheme) != "http" && strings.ToLower(u.Scheme) != "https") {
			return Config{}, fmt.Errorf("%s must be an http or https URL", name)
		}
	}
	if len(cfg.ServerKeys) == 0 {
		return Config{}, errors.New("server_keys must contain at least one local key")
	}
	if cfg.FirstEnabledServerKey() == "" {
		return Config{}, errors.New("at least one server key must remain enabled")
	}
	if !cfg.Anonymous && len(cfg.ZenKeys) == 0 && len(cfg.GoKeys) == 0 && cfg.GoOAuth == nil && cfg.ZenOAuth == nil {
		return Config{}, errors.New("configure a Zen API Key (zen_keys), a Go key (go_keys), or a saved Go/Zen OAuth connection; anonymous access is disabled by default and may be blocked upstream")
	}
	if cfg.Retry.MaxAttempts < 1 {
		return Config{}, errors.New("retry.max_attempts must be at least 1")
	}
	if cfg.Retry.TimeoutSeconds < 1 {
		return Config{}, errors.New("retry.timeout_seconds must be at least 1")
	}
	if cfg.Retry.StreamResumeMaxAttempts == 0 {
		cfg.Retry.StreamResumeMaxAttempts = 1
	}
	if cfg.Retry.StreamResumeMaxAttempts < 1 || cfg.Retry.StreamResumeMaxAttempts > 10 {
		return Config{}, errors.New("retry.stream_resume_max_attempts must be between 1 and 10")
	}
	if cfg.Retry.StreamResumeTimeout == 0 {
		cfg.Retry.StreamResumeTimeout = 60
	}
	if cfg.Retry.StreamResumeTimeout < 1 || cfg.Retry.StreamResumeTimeout > 86400 {
		return Config{}, errors.New("retry.stream_resume_timeout must be between 1 and 86400 seconds")
	}
	if cfg.Models.RefreshSeconds < 1 {
		return Config{}, errors.New("models.refresh_seconds must be at least 1")
	}
	if limit := cfg.FreeQuota.AssumedDailyLimit; limit != nil && (*limit < 0 || *limit > 1000000) {
		return Config{}, errors.New("free_quota.assumed_daily_limit must be between 0 and 1000000")
	}
	if cfg.Performance.MaxIdleConns < 1 || cfg.Performance.MaxIdleConnsPerHost < 1 || cfg.Performance.MaxConnsPerHost < 0 || cfg.Performance.IdleConnTimeoutSeconds < 1 || cfg.Performance.ConnectTimeoutSeconds < 1 || cfg.Performance.FailureCooldownSeconds < 1 {
		return Config{}, errors.New("performance values must be positive (max_conns_per_host may be zero for unlimited)")
	}
	if cfg.Performance.AttemptTimeoutSeconds < 0 {
		return Config{}, errors.New("performance.attempt_timeout_seconds must not be negative (0 keeps the retry timeout)")
	}
	if cfg.Performance.FirstEventTimeoutSeconds < 0 || cfg.Performance.FirstEventTimeoutSeconds > 86400 {
		return Config{}, errors.New("performance.first_event_timeout_seconds must be between 0 and 86400 (0 disables the first-event timeout)")
	}
	if cfg.Performance.MaxAnonymousExits < 0 {
		return Config{}, errors.New("performance.max_anonymous_exits must not be negative (0 uses the built-in cap)")
	}
	if cfg.Performance.FreeTierBlockSeconds < 0 {
		return Config{}, errors.New("performance.free_tier_block_seconds must not be negative (0 uses the built-in cool-down)")
	}
	if cfg.Logging.Level != "debug" && cfg.Logging.Level != "info" && cfg.Logging.Level != "warn" && cfg.Logging.Level != "error" {
		return Config{}, errors.New("logging.level must be debug, info, warn, or error")
	}
	if cfg.Logging.RingSize < 100 || cfg.Logging.RingSize > 50000 {
		return Config{}, errors.New("logging.ring_size must be between 100 and 50000")
	}
	cfg.Logging.FilePath = strings.TrimSpace(cfg.Logging.FilePath)
	if err := cfg.validateLogFilePath(path); err != nil {
		return Config{}, err
	}
	if cfg.WebUI.Password != "" && len(cfg.WebUI.Password) < 10 {
		return Config{}, errors.New("webui.password must contain at least 10 characters")
	}
	if cfg.WebUI.Enabled {
		cfg.WebUI.Listen = strings.TrimSpace(cfg.WebUI.Listen)
		cfg.WebUI.Username = strings.TrimSpace(cfg.WebUI.Username)
		if cfg.WebUI.Listen == "" {
			return Config{}, errors.New("webui.listen must not be empty when webui is enabled")
		}
		if cfg.WebUI.Username == "" {
			return Config{}, errors.New("webui.username must not be empty when webui is enabled")
		}
		if cfg.WebUI.Password == "" && cfg.WebUI.PasswordHash == "" {
			return Config{}, errors.New("webui.password is required for first-time setup")
		}
		if cfg.WebUI.SessionTTLMinutes < 5 || cfg.WebUI.SessionTTLMinutes > 10080 {
			return Config{}, errors.New("webui.session_ttl_minutes must be between 5 and 10080")
		}
	}
	for _, raw := range cfg.RuntimeProxies() {
		if err := ValidateProxyEntry(raw); err != nil {
			return Config{}, err
		}
	}
	if err := cfg.Models.AnonymousBackoff.Normalize(); err != nil {
		return Config{}, err
	}
	if err := normalizeModelAliases(&cfg); err != nil {
		return Config{}, err
	}
	for model, protocol := range cfg.Models.Protocols {
		if model == "" || !wire.Valid(wire.Protocol(protocol)) {
			return Config{}, fmt.Errorf("models.protocols contains invalid mapping %q: %q", model, protocol)
		}
	}
	if err := normalizeReasoning(&cfg); err != nil {
		return Config{}, err
	}
	if err := normalizeProxyBindings(&cfg); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

func remapServerKeyMetadata(cfg *Config) {
	if len(cfg.ServerKeyMetadata) == 0 {
		return
	}
	for _, key := range cfg.ServerKeys {
		oldID := Fingerprint(key)[:10]
		metadata, exists := cfg.ServerKeyMetadata[oldID]
		if !exists {
			continue
		}
		newID := Fingerprint(key)
		if _, alreadyPresent := cfg.ServerKeyMetadata[newID]; !alreadyPresent {
			cfg.ServerKeyMetadata[newID] = metadata
		}
		delete(cfg.ServerKeyMetadata, oldID)
	}
}

func (cfg Config) LogFilePath(configPath string) string {
	if cfg.Logging.FilePath == "" || filepath.IsAbs(cfg.Logging.FilePath) {
		return cfg.Logging.FilePath
	}
	return filepath.Join(filepath.Dir(configPath), cfg.Logging.FilePath)
}

func (cfg Config) validateLogFilePath(configPath string) error {
	if cfg.Logging.FilePath == "" || configPath == "" {
		return nil
	}
	target, err := filepath.Abs(cfg.LogFilePath(configPath))
	if err != nil {
		return errors.New("logging.file_path could not be resolved")
	}
	base, err := filepath.Abs(configPath)
	if err != nil {
		return errors.New("configuration path could not be resolved")
	}
	protected := []string{base, base + ".bak", base + ".rotation.json", base + ".models.catalog.json", base + ".models.dev.json"}
	fingerprint := Fingerprint(cfg.Upstream.Zen)
	protected = append(protected, base+"."+fingerprint+".availability.json", base+"."+fingerprint[:10]+".availability.json")
	if cfg.ProxyFile != "" {
		proxyPath := cfg.ProxyFile
		if !filepath.IsAbs(proxyPath) {
			proxyPath = filepath.Join(filepath.Dir(base), proxyPath)
		}
		protected = append(protected, filepath.Clean(proxyPath))
	}
	for _, reserved := range protected {
		for _, candidate := range []string{target, target + ".1"} {
			if candidate == reserved || runtime.GOOS == "windows" && strings.EqualFold(candidate, reserved) {
				return errors.New("logging.file_path and its rotation backup must not overwrite configuration or runtime data files")
			}
		}
	}
	return nil
}

// normalizeReasoning validates and canonicalizes the forced thinking level.
//
// Levels are stored lowercased so the hot path can compare them without
// allocating. An empty value means "not forced", which is the default and keeps
// the feature absent for existing configurations.
func normalizeReasoning(cfg *Config) error {
	cfg.Reasoning.Effort = strings.ToLower(strings.TrimSpace(cfg.Reasoning.Effort))
	if err := validateEffort("reasoning.effort", cfg.Reasoning.Effort); err != nil {
		return err
	}
	if cfg.Reasoning.EffortByModel == nil {
		return nil
	}
	// An empty map is the same as an absent one, and writing nil back keeps a
	// saved configuration free of a field the user never set.
	if len(cfg.Reasoning.EffortByModel) == 0 {
		cfg.Reasoning.EffortByModel = nil
		return nil
	}
	normalized := make(map[string]string, len(cfg.Reasoning.EffortByModel))
	for model, effort := range cfg.Reasoning.EffortByModel {
		key := strings.TrimSpace(model)
		if key == "" {
			return errors.New("reasoning.effort_by_model must not contain an empty model ID")
		}
		level := strings.ToLower(strings.TrimSpace(effort))
		if err := validateEffort(fmt.Sprintf("reasoning.effort_by_model[%q]", key), level); err != nil {
			return err
		}
		if existing, exists := normalized[key]; exists && existing != level {
			return errors.New("reasoning.effort_by_model contains conflicting entries for the same model ID")
		}
		normalized[key] = level
	}
	cfg.Reasoning.EffortByModel = normalized
	return nil
}

// validateEffort accepts the levels the OpenAI and Anthropic surfaces define
// (minimal through max), the gateway controls "auto" and "none", and an empty
// string, which means "not forced".
func validateEffort(name, value string) error {
	switch value {
	case "", "auto", "minimal", "low", "medium", "high", "xhigh", "max", "none":
		return nil
	default:
		return fmt.Errorf("%s must be one of auto, minimal, low, medium, high, xhigh, max, none, or empty to disable the override", name)
	}
}

// ForcedEffort returns the level the operator forced for a model, or an empty
// string when none applies. A per-model entry, even an empty one, takes
// precedence over the default. A stored level is already lowercase.
func (cfg Config) ForcedEffort(model string) string {
	if effort, ok := cfg.Reasoning.EffortByModel[model]; ok {
		return effort
	}
	return cfg.Reasoning.Effort
}

// RuntimeProxies returns the resolved proxy list, including proxyfile entries,
// or ["direct"] when there are none. Config.Proxies intentionally remains the
// list stored in config.json so a save never duplicates values loaded from
// proxyfile.
func (cfg Config) RuntimeProxies() []string {
	if len(cfg.effectiveProxies) > 0 {
		return cfg.effectiveProxies
	}
	if len(cfg.Proxies) > 0 {
		return cfg.Proxies
	}
	return []string{"direct"}
}

// Clone returns a copy of cfg whose slices and maps, including the rotation
// orders and the resolved proxy list, no longer share storage with cfg.
func Clone(cfg Config) Config {
	cfg.Rotation.SOTA.Order = append([]string(nil), cfg.Rotation.SOTA.Order...)
	cfg.Rotation.Sweet.Order = append([]string(nil), cfg.Rotation.Sweet.Order...)
	cfg.ServerKeys = append([]string(nil), cfg.ServerKeys...)
	metadata := make(map[string]ServerKeyMetadata, len(cfg.ServerKeyMetadata))
	for id, item := range cfg.ServerKeyMetadata {
		metadata[id] = item
	}
	cfg.ServerKeyMetadata = metadata
	cfg.ZenKeys = append([]string(nil), cfg.ZenKeys...)
	cfg.GoKeys = append([]string(nil), cfg.GoKeys...)
	cfg.GoOAuth = cloneOAuth(cfg.GoOAuth)
	cfg.ZenOAuth = cloneOAuth(cfg.ZenOAuth)
	cfg.Proxies = append([]string(nil), cfg.Proxies...)
	cfg.WarpDocker.Endpoints = append([]string(nil), cfg.WarpDocker.Endpoints...)
	cfg.effectiveProxies = append([]string(nil), cfg.effectiveProxies...)
	if cfg.Upstream.PromptEnvironment != nil {
		environment := *cfg.Upstream.PromptEnvironment
		if environment.IsGitRepo != nil {
			isGitRepo := *environment.IsGitRepo
			environment.IsGitRepo = &isGitRepo
		}
		cfg.Upstream.PromptEnvironment = &environment
	}
	if cfg.Models.Protocols != nil {
		protocols := make(map[string]string, len(cfg.Models.Protocols))
		for key, value := range cfg.Models.Protocols {
			protocols[key] = value
		}
		cfg.Models.Protocols = protocols
	}
	if cfg.Models.Aliases != nil {
		aliases := make(map[string]string, len(cfg.Models.Aliases))
		for public, model := range cfg.Models.Aliases {
			aliases[public] = model
		}
		cfg.Models.Aliases = aliases
	}
	if cfg.Reasoning.EffortByModel != nil {
		efforts := make(map[string]string, len(cfg.Reasoning.EffortByModel))
		for model, effort := range cfg.Reasoning.EffortByModel {
			efforts[model] = effort
		}
		cfg.Reasoning.EffortByModel = efforts
	}
	if cfg.ProxyBindings != nil {
		bindings := make(map[string]string, len(cfg.ProxyBindings))
		for k, v := range cfg.ProxyBindings {
			bindings[k] = v
		}
		cfg.ProxyBindings = bindings
	}
	return cfg
}

func cloneOAuth(source *oauth.Connection) *oauth.Connection {
	if source == nil {
		return nil
	}
	connection := *source
	connection.Routes = make(map[string]oauth.Route, len(source.Routes))
	for model, route := range source.Routes {
		connection.Routes[model] = route
	}
	return &connection
}

// normalizeProxyBindings validates and canonicalizes explicit per-key proxy
// bindings. Keys are mapped to their 16-hex fingerprint so secrets are never
// stored twice, and target proxies must match a valid runtime proxy (or "direct").
// Bound credentials fail closed: when their assigned proxy becomes unavailable,
// they do not migrate to another route.
//
// NOTE: Binding to a proxy route with a #pool fragment or an external rotator
// does not guarantee a static public egress IP; it pins traffic to that proxy transport.
func normalizeProxyBindings(cfg *Config) error {
	if len(cfg.ProxyBindings) == 0 {
		return nil
	}
	keyMap := make(map[string]string, len(cfg.ZenKeys)+len(cfg.GoKeys))
	for _, key := range cfg.ZenKeys {
		fingerprint := Fingerprint(key)
		keyMap[key] = fingerprint
		keyMap[fingerprint] = fingerprint
	}
	for _, key := range cfg.GoKeys {
		fingerprint := Fingerprint(key)
		keyMap[key] = fingerprint
		keyMap[fingerprint] = fingerprint
	}

	knownProxies := make(map[string]string)
	for _, raw := range cfg.RuntimeProxies() {
		knownProxies[raw] = raw
	}
	for _, raw := range cfg.RuntimeProxies() {
		clean, _ := ParseProxyEntry(raw)
		// An explicitly configured static route wins over the clean alias of
		// a pool route that happens to dial the same endpoint.
		if _, exists := knownProxies[clean]; !exists {
			knownProxies[clean] = raw
		}
	}

	normalized := make(map[string]string, len(cfg.ProxyBindings))
	for keyRef, proxyRef := range cfg.ProxyBindings {
		trimmedKey := strings.TrimSpace(keyRef)
		trimmedProxy := strings.TrimSpace(proxyRef)
		fingerprint, ok := keyMap[trimmedKey]
		if !ok {
			return fmt.Errorf("proxy_bindings contains reference to unknown key %q", MaskValue(trimmedKey))
		}
		canonicalProxy, ok := knownProxies[trimmedProxy]
		if !ok {
			return fmt.Errorf("proxy_bindings references unknown proxy %q", RedactURL(trimmedProxy))
		}
		if existing, exists := normalized[fingerprint]; exists && existing != canonicalProxy {
			return errors.New("proxy_bindings contains conflicting entries for the same key")
		}
		normalized[fingerprint] = canonicalProxy
	}
	cfg.ProxyBindings = normalized
	return nil
}
