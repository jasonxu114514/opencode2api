package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/freequota"
	"opencode2api/internal/identity"
	modelcatalog "opencode2api/internal/models"
	"opencode2api/internal/oauth"
	"opencode2api/internal/protocol"
	"opencode2api/internal/rotation"
	"opencode2api/internal/telemetry"
	"opencode2api/internal/warp"
	"opencode2api/internal/warpdocker"
)

// gatewayRuntime is one applied configuration: the Gateway built from it, that
// gateway's HTTP handler, the availability registry it uses, and cancel,
// which stops the gateway's background proxy checks and model refresh.
type gatewayRuntime struct {
	availability *modelcatalog.AvailabilityRegistry
	config       config.Config
	gateway      *Gateway
	handler      http.Handler
	cancel       context.CancelFunc
	// warpPool is the userspace WARP pool this runtime uses, if any. warpKey
	// identifies its size and stack; an unchanged key is reused across
	// configuration reloads. warpCreated marks a pool this build owns and
	// must close if the build is discarded.
	warpPool    *warp.Pool
	warpKey     string
	warpCreated bool
	// warpDocker is the Docker WARP relay manager this runtime uses, if any.
	warpDocker    *warpdocker.Manager
	warpDockerKey string
}

// ApplyResult reports whether a configuration was applied and which listener
// fields only take effect after a restart.
type ApplyResult struct {
	Applied         bool     `json:"applied"`
	RestartRequired bool     `json:"restart_required"`
	RestartFields   []string `json:"restart_fields,omitempty"`
}

// RuntimeController owns the running gateway and swaps in a freshly built one
// whenever a configuration is applied; each request is served by the runtime
// that was current when it arrived. It also owns the state that outlives a
// runtime: the persisted rotation manager, the pricing metadata, the
// free-model availability checks and the listeners bound at startup.
type RuntimeController struct {
	rotation           *rotation.Manager
	configPath         string
	root               context.Context
	logger             *slog.Logger
	monitor            *telemetry.Metrics
	hub                *telemetry.LogBroker
	redactor           *config.Redactor
	level              *slog.LevelVar
	logFile            *telemetry.LogFile
	current            atomic.Pointer[gatewayRuntime]
	updateMu           sync.Mutex
	oauthMu            sync.Mutex
	oauthClient        *oauth.Client
	goRefresh          *oauthRefresh
	zenRefresh         *oauthRefresh
	effective          EffectiveListeners
	metadata           *modelcatalog.PricingRegistry
	availabilityCancel context.CancelFunc
	// availabilitySweep wakes the probe loop ahead of its minute tick; the
	// capacity-one buffer coalesces requests while a sweep is in flight.
	availabilitySweep chan struct{}
	// warpPool is the pool shared by successive runtimes when the WARP size
	// and stack are unchanged. warpKey is the identity used for that reuse.
	warpPool *warp.Pool
	warpKey  string
	// warpDocker is the Docker relay manager shared across runtimes when its
	// identity key is unchanged. warpDockerKey is that identity.
	warpDocker    *warpdocker.Manager
	warpDockerKey string
	// freeQuota counts free-model usage across runtime rebuilds, so a config
	// reload keeps today's counters.
	freeQuota *freequota.Tracker
}

// EffectiveListeners are the listener settings the running process actually
// bound at startup. They only change after a restart.
type EffectiveListeners struct {
	API          string
	WebUI        string
	WebUIEnabled bool
}

// RuntimeManager builds the RuntimeController for cfg and starts its first
// runtime. Along the way it migrates a plaintext webui.password to a hash,
// rewriting the config file and deleting the backup that held the plaintext;
// loads the persisted rotation state and the model catalog cache; and starts
// the pricing metadata refresh and the free-model availability checks. It
// fails when the rotation config does not validate against the catalog.
func RuntimeManager(root context.Context, configPath string, cfg config.Config, logger *slog.Logger, monitor *telemetry.Metrics, hub *telemetry.LogBroker, redactor *config.Redactor, level *slog.LevelVar, logFile *telemetry.LogFile) (*RuntimeController, error) {
	manager := &RuntimeController{
		configPath: configPath, root: root, logger: logger, monitor: monitor, hub: hub, redactor: redactor, level: level, logFile: logFile,
		effective: EffectiveListeners{API: cfg.Listen, WebUI: cfg.WebUI.Listen, WebUIEnabled: cfg.WebUI.Enabled},
	}
	manager.metadata = modelcatalog.PricingStore(configPath, logger)
	freeQuotaPath := ""
	if configPath != "" {
		freeQuotaPath = configPath + ".freequota.json"
	}
	manager.freeQuota = freequota.Open(freeQuotaPath, freeQuotaOptions(cfg.FreeQuota))
	// OpenCode metadata refreshes ride the active runtime's healthy proxy
	// transports and fall back to the registry's direct client when none are
	// available.
	manager.metadata.SetClientProvider(func() []*http.Client {
		runtime := manager.current.Load()
		if runtime == nil || runtime.gateway == nil || runtime.gateway.transports == nil {
			return nil
		}
		clients := make([]*http.Client, 0, len(runtime.gateway.transports.items))
		for _, proxy := range runtime.gateway.transports.items {
			if proxy != nil && !proxy.keysOnly && proxy.healthy.Load() {
				clients = append(clients, proxy.client)
			}
		}
		return clients
	})
	if cfg.WebUI.Password != "" {
		hash, err := config.HashPassword(cfg.WebUI.Password)
		if err != nil {
			return nil, fmt.Errorf("hash webui password: %w", err)
		}
		cfg.WebUI.PasswordHash = hash
		cfg.WebUI.Password = ""
		if err := config.SaveAtomic(configPath, cfg); err != nil {
			return nil, fmt.Errorf("persist webui password migration: %w", err)
		}
		// The automatically-created backup contains the one-time plaintext
		// bootstrap password and must not be retained.
		_ = os.Remove(configPath + ".bak")
	}
	cfg.Rotation.Defaults()
	rotationManager, err := rotation.New(configPath+".rotation.json", cfg.Rotation)
	if err != nil {
		return nil, err
	}
	manager.rotation = rotationManager
	runtime, err := manager.build(cfg)
	if err != nil {
		return nil, err
	}
	if err := runtime.gateway.catalog.LoadCache(modelcatalog.CatalogCachePath(configPath)); err != nil && !os.IsNotExist(err) {
		if manager.logger != nil {
			manager.logger.Warn("model catalog cache ignored", "component", "models", "event", "catalog_cache_load_failed", "path", modelcatalog.CatalogCachePath(configPath), "error", err)
		}
	}
	runtime.gateway.restoreOAuthCatalog()
	if err := runtime.gateway.validateModelAliases(); err != nil {
		if runtime.warpCreated && runtime.warpPool != nil {
			runtime.warpPool.Close()
		}
		return nil, err
	}
	if err := cfg.Rotation.Validate(runtime.gateway.catalog.List()); err != nil {
		if runtime.warpCreated && runtime.warpPool != nil {
			runtime.warpPool.Close()
		}
		if runtime.warpDocker != nil {
			runtime.warpDocker.Close()
		}
		return nil, err
	}
	runtime.gateway.syncRotation()
	manager.current.Store(runtime)
	manager.warpPool, manager.warpKey = runtime.warpPool, runtime.warpKey
	manager.warpDocker, manager.warpDockerKey = runtime.warpDocker, runtime.warpDockerKey
	manager.redactor.Replace(cfg)
	telemetry.SetLogLevel(manager.level, cfg.Logging.Level)
	manager.start(runtime)
	manager.metadata.Start(root)
	manager.startAvailabilityChecks()
	return manager, nil
}

// migrateAvailabilityPath moves the legacy 40-bit state file to its 64-bit
// fingerprint path when no file at the new path already exists. A new-format
// file takes precedence.

func migrateAvailabilityPath(legacyPath, currentPath string) error {
	if legacyPath == "" || currentPath == "" || legacyPath == currentPath {
		return nil
	}
	if _, err := os.Stat(currentPath); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	if _, err := os.Stat(legacyPath); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	return os.Rename(legacyPath, currentPath)
}

// build constructs a runtime for cfg without starting it. The runtime shares
// the controller's rotation manager and pricing metadata, and keeps the
// current runtime's availability registry while the Zen upstream is
// unchanged; otherwise it uses the registry persisted for the new upstream.
func (m *RuntimeController) build(cfg config.Config) (*gatewayRuntime, error) {
	warpPool, warpKey, warpCreated, err := m.selectWARP(cfg)
	if err != nil {
		return nil, err
	}
	discardWARP := func() {
		if warpCreated && warpPool != nil {
			warpPool.Close()
		}
	}
	gateway, err := New(cfg, m.logger, m.monitor, warpPool)
	if err != nil {
		discardWARP()
		return nil, err
	}
	gateway.rotation = m.rotation
	gateway.onGoOAuthUnauthorized = func(ctx context.Context, credential oauth.Credential) {
		m.invalidateOAuth(ctx, credential)
	}
	gateway.resolveGoOAuth = func(ctx context.Context) (*oauth.Connection, error) {
		connection, err := m.ResolveOAuth(ctx)
		if err != nil {
			return nil, err
		}
		if !slices.Equal(cfg.RuntimeProxies(), m.Config().RuntimeProxies()) {
			return nil, errors.New("Go OAuth proxy configuration changed; retry with the current configuration")
		}
		return connection, nil
	}
	gateway.onZenOAuthUnauthorized = func(ctx context.Context, credential oauth.Credential) {
		m.invalidateOAuth(ctx, credential, config.TierZen)
	}
	gateway.resolveZenOAuth = func(ctx context.Context) (*oauth.Connection, error) {
		connection, err := m.ResolveOAuth(ctx, config.TierZen)
		if err != nil {
			return nil, err
		}
		if !slices.Equal(cfg.RuntimeProxies(), m.Config().RuntimeProxies()) {
			return nil, errors.New("Zen OAuth proxy configuration changed; retry with the current configuration")
		}
		return connection, nil
	}
	if m.freeQuota != nil {
		gateway.freeQuota = m.freeQuota
	}
	availabilityPath := ""
	if m.configPath != "" {
		availabilityPath = m.configPath + "." + config.Fingerprint(cfg.Upstream.Zen) + ".availability.json"
		if err := migrateAvailabilityPath(m.configPath+"."+config.Fingerprint(cfg.Upstream.Zen)[:10]+".availability.json", availabilityPath); err != nil {
			discardWARP()
			return nil, fmt.Errorf("migrate model availability: %w", err)
		}
	}
	availability, err := modelcatalog.AvailabilityStore(availabilityPath)
	if err != nil {
		discardWARP()
		return nil, fmt.Errorf("load model availability: %w", err)
	}
	if current := m.current.Load(); current != nil && current.config.Upstream.Zen == cfg.Upstream.Zen {
		availability = current.availability
	}
	gateway.catalog.SetPricingStore(m.metadata)
	gateway.catalog.SetAvailabilityStore(availability)
	gateway.availability = availability
	gateway.catalog.SetCachePath(modelcatalog.CatalogCachePath(m.configPath))
	var warpDocker *warpdocker.Manager
	warpDockerKey := ""
	if cfg.WarpDocker.Enabled {
		warpDockerKey = fmt.Sprintf("%d|%d|%s|%s|%s|%v", cfg.WarpDocker.Count, cfg.WarpDocker.PortBase, cfg.WarpDocker.Image, cfg.WarpDocker.ContainerPrefix, cfg.WarpDocker.VolumePrefix, cfg.WarpDocker.Endpoints)
		if m.warpDocker != nil && m.warpDockerKey == warpDockerKey {
			warpDocker = m.warpDocker
		} else {
			warpDocker = warpdocker.New(warpdocker.Options{Config: cfg.WarpDocker, Probe: m.warpProbe, Usage: m.warpUsage, Logger: m.logger})
			ctx, cancel := context.WithTimeout(m.root, 2*time.Minute)
			if err := warpDocker.Ensure(ctx); err != nil && m.logger != nil {
				// Traffic falls back to the other configured proxies; a missing
				// container must not make the whole configuration unusable.
				m.logger.Warn("warp relays are not ready", "component", "warpdocker", "event", "warp_relay_ensure_failed", "error", err)
			}
			cancel()
			warpDocker.Start(m.root)
		}
	}
	gateway.warpDocker = warpDocker
	return &gatewayRuntime{config: cfg, gateway: gateway, availability: availability, handler: gateway.Handler(), cancel: func() {}, warpPool: warpPool, warpKey: warpKey, warpCreated: warpCreated, warpDocker: warpDocker, warpDockerKey: warpDockerKey}, nil
}

// warpUsage reports the tracked free-model usage for a relay's proxy URL. Only
// a learned floor is reported: the console's assumed default is a display hint
// for egresses that have not taught their own allowance, so it must not drive
// WARP rotation or the pool's quota column. A relay has no scope until its
// first accepted request.
func (m *RuntimeController) warpUsage(proxyURL string) warpdocker.Usage {
	if m.freeQuota == nil {
		return warpdocker.Usage{}
	}
	// The tracker keys on the observed egress, so resolve the relay's current
	// identity first. Once it is known the proxy label must not be consulted:
	// its row predates the last re-key and would freeze the quota column on
	// numbers that belong to an address the relay no longer uses. The label
	// remains the key only for the window before discovery, when the tracker
	// itself still recorded under it.
	keys := []string{proxyURL}
	if m.warpDocker != nil {
		if ip := m.warpDocker.EgressFor(proxyURL); ip != "" {
			keys = []string{ip}
		}
	}
	scopes := m.freeQuota.Snapshot().Scopes
	for _, key := range keys {
		if usage, ok := usageForScope(scopes, key); ok {
			return usage
		}
	}
	return warpdocker.Usage{}
}

// usageForScope finds the scope recorded under one key. The tracker keys on
// the observed egress, so callers pass the relay's current identity first and
// the proxy label only as a fallback for a scope recorded before discovery.
func usageForScope(scopes []freequota.Scope, key string) (warpdocker.Usage, bool) {
	for _, scope := range scopes {
		if scope.Egress != key {
			continue
		}
		usage := warpdocker.Usage{Used: scope.Used, Exhausted: scope.Exhausted}
		if scope.LimitSource == "learned" {
			usage.Limit = scope.Limit
		}
		return usage, true
	}
	return warpdocker.Usage{}, false
}

// warpProbe sends one minimal free-model request through proxyURL and reports
// its status and whether it was a genuine free-limit refusal. It is the
// warpdocker confirmation probe; it never counts as usage and never feeds the
// relay's suspect state (see WithWarpProbe).
func (m *RuntimeController) warpProbe(ctx context.Context, proxyURL, candidateEgress string) (int, bool, error) {
	// A probe runs on the manager's maintenance tick: bound it so one stuck
	// upstream cannot stall every other relay's rotation.
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	runtime := m.current.Load()
	if runtime == nil || runtime.gateway == nil {
		return 0, false, errors.New("gateway runtime is unavailable")
	}
	cfg := runtime.config
	relay := 0
	for i := 1; i <= cfg.WarpDocker.Count; i++ {
		if cfg.WarpDocker.ProxyURL(i) == proxyURL {
			relay = i
			break
		}
	}
	if relay == 0 {
		return 0, false, fmt.Errorf("proxy %q is not a configured warp relay", proxyURL)
	}
	index := -1
	for i, candidate := range cfg.RuntimeProxies() {
		if candidate == proxyURL {
			index = i
			break
		}
	}
	if index < 0 {
		return 0, false, fmt.Errorf("warp relay %q is not in the runtime proxy list", proxyURL)
	}
	egress := candidateEgress
	if egress == "" && runtime.gateway.warpDocker != nil {
		egress = runtime.gateway.warpDocker.EgressFor(proxyURL)
	}
	model := probeModelForEgress(runtime.gateway.catalog, runtime.gateway.freeQuota, egress)
	if model == "" {
		return 0, false, errors.New("no free model is available to probe")
	}
	key := cfg.FirstEnabledServerKey()
	if key == "" {
		return 0, false, errors.New("no local server key is configured")
	}
	body, err := json.Marshal(map[string]any{
		"model":      model,
		"messages":   []any{map[string]string{"role": "user", "content": "hi"}},
		"max_tokens": 1,
	})
	if err != nil {
		return 0, false, err
	}
	probeCtx := WithWarpProbe(WithRelayOverride(ctx, RelaySelection{Index: &index}))
	request, err := http.NewRequestWithContext(probeCtx, http.MethodPost, "http://gateway.local/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		return 0, false, err
	}
	request.Header.Set("Authorization", "Bearer "+key)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")
	// A probe is not a conversation: a fresh session keeps its bucket separate
	// from live traffic on the same egress.
	request.Header.Set("x-opencode-session", identity.CanonicalSessionID(identity.RandomID("warpprobe", 16)))
	recorder := &warpProbeRecorder{header: make(http.Header)}
	runtime.handler.ServeHTTP(recorder, request)
	return recorder.status, freequota.IsFreeLimit(recorder.status, recorder.body.Bytes()), nil
}

func probeModelForEgress(catalog *modelcatalog.ModelCatalog, tracker *freequota.Tracker, egress string) string {
	if tracker != nil && egress != "" {
		if drained := tracker.DrainedModels(egress); len(drained) > 0 {
			return drained[0]
		}
	}
	if catalog != nil {
		for _, candidate := range catalog.List() {
			if catalog.IsFreeModel(candidate) {
				return candidate
			}
		}
	}
	return ""
}

// warpProbeRecorder captures the gateway's answer to a probe instead of
// sending it.
type warpProbeRecorder struct {
	header http.Header
	body   bytes.Buffer
	status int
}

func (r *warpProbeRecorder) Header() http.Header { return r.header }

func (r *warpProbeRecorder) WriteHeader(status int) {
	if r.status == 0 {
		r.status = status
	}
}

func (r *warpProbeRecorder) Write(data []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.body.Write(data)
}

// selectWARP returns the WARP pool a runtime built for cfg must use. A pool
// with the same size, stack and outer source prefix is shared across runtimes;
// creating a new one registers its first exit synchronously, so enabling WARP
// fails closed when Cloudflare cannot be reached. A disabled configuration
// returns no pool.
func (m *RuntimeController) selectWARP(cfg config.Config) (*warp.Pool, string, bool, error) {
	if !cfg.Warp.Enabled {
		return nil, "", false, nil
	}
	key := fmt.Sprintf("%d|%s|%s", cfg.Warp.PoolSize, cfg.Warp.Stack, cfg.Warp.SourceIPv6)
	if m.warpPool != nil && m.warpKey == key {
		return m.warpPool, key, false, nil
	}
	var source netip.Prefix
	if cfg.Warp.SourceIPv6 != "" {
		prefix, err := netip.ParsePrefix(cfg.Warp.SourceIPv6)
		if err != nil {
			return nil, "", false, fmt.Errorf("initialize WARP egress: warp.source_ipv6: %w", err)
		}
		source = prefix.Masked()
	}
	timeout := time.Duration(cfg.Retry.TimeoutSeconds) * time.Second
	if timeout <= 0 || timeout > 2*time.Minute {
		timeout = 2 * time.Minute
	}
	// The first registration is synchronous: it decides whether the runtime can
	// serve free traffic at all. Cloudflare can answer it with a rate limit even
	// on a fresh process, so give initialization room for one full window
	// instead of failing startup on a pause that is about to end.
	if timeout < warp.RegistrationWindow+30*time.Second {
		timeout = warp.RegistrationWindow + 30*time.Second
	}
	ctx, cancel := context.WithTimeout(m.root, timeout)
	defer cancel()
	pool, err := warp.NewWithOptions(ctx, m.logger, warp.Options{Size: cfg.Warp.PoolSize, Stack: warp.Stack(cfg.Warp.Stack), SourceIPv6: source})
	if err != nil {
		return nil, "", false, fmt.Errorf("initialize WARP egress: %w", err)
	}
	return pool, key, true, nil
}

// start launches runtime's proxy health checks and model refresh, and stores
// the func that stops them in runtime.cancel.
func (m *RuntimeController) start(runtime *gatewayRuntime) {
	// The loops run under their own context derived from the controller's
	// root, not under any request's: cancel stops catalog refresh and proxy
	// checks while in-flight HTTP requests continue on the old pools.
	runtimeCtx, cancel := context.WithCancel(m.root)
	runtime.cancel = cancel
	runtime.gateway.StartProxyHealthChecks(runtimeCtx)
	runtime.gateway.StartModelRefresh(runtimeCtx)
}

// Handler returns the API handler, wrapped in the telemetry middleware. Each
// request is served by the runtime current when it arrives, so an applied
// configuration reaches new requests without a restart; before the first
// runtime exists the handler answers 503.
func (m *RuntimeController) Handler() http.Handler {
	dynamic := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		runtime := m.current.Load()
		if runtime == nil {
			http.Error(w, "service unavailable", http.StatusServiceUnavailable)
			return
		}
		runtime.handler.ServeHTTP(w, r)
	})
	return telemetry.Middleware(m.monitor, m.logger, dynamic)
}

// Redact removes configured credentials from diagnostic output.
func (m *RuntimeController) Redact(value string) string {
	return m.redactor.String(value)
}

// Config returns a copy of the configuration the current runtime was built
// from, or the zero Config when no runtime exists.
func (m *RuntimeController) Config() config.Config {
	runtime := m.current.Load()
	if runtime == nil {
		return config.Config{}
	}
	return config.Clone(runtime.config)
}

// WarpDocker returns the Docker WARP relay manager of the current runtime, or
// nil when the feature is disabled.
func (m *RuntimeController) WarpDocker() *warpdocker.Manager {
	runtime := m.current.Load()
	if runtime == nil {
		return nil
	}
	return runtime.warpDocker
}

// RestartStatus returns the listeners the process bound at startup and the
// config fields (listen, webui.listen, webui.enabled) whose current value
// differs from them, i.e. the changes waiting for a restart.
func (m *RuntimeController) RestartStatus() (EffectiveListeners, []string) {
	cfg := m.Config()
	fields := make([]string, 0, 3)
	if cfg.Listen != m.effective.API {
		fields = append(fields, "listen")
	}
	if cfg.WebUI.Listen != m.effective.WebUI {
		fields = append(fields, "webui.listen")
	}
	if cfg.WebUI.Enabled != m.effective.WebUIEnabled {
		fields = append(fields, "webui.enabled")
	}
	return m.effective, fields
}

// Apply normalizes and validates candidate, builds a runtime from it and
// swaps it in, stopping the previous runtime's background loops. It saves the
// config file when persist is set or candidate carried a plaintext WebUI
// password, which is hashed first.
func (m *RuntimeController) Apply(candidate config.Config, persist bool) (ApplyResult, error) {
	m.updateMu.Lock()
	defer m.updateMu.Unlock()
	return m.applyLocked(candidate, persist)
}

// Update serializes read-modify-write operations against the latest config.
// The changed config is applied and always saved.
func (m *RuntimeController) Update(change func(*config.Config) error) (ApplyResult, error) {
	m.updateMu.Lock()
	defer m.updateMu.Unlock()
	candidate := m.Config()
	if err := change(&candidate); err != nil {
		return ApplyResult{}, err
	}
	return m.applyLocked(candidate, true)
}

// applyLocked does the work of Apply and Update; the caller must hold
// updateMu. Nothing changes until candidate has been normalized, built,
// validated and, when required, saved. The new runtime inherits the current
// catalog state and is started before it is swapped in.
func (m *RuntimeController) applyLocked(candidate config.Config, persist bool) (ApplyResult, error) {

	current := m.current.Load()
	hadPlaintextPassword := candidate.WebUI.Password != ""
	if hadPlaintextPassword {
		hash, err := config.HashPassword(candidate.WebUI.Password)
		if err != nil {
			return ApplyResult{}, err
		}
		candidate.WebUI.PasswordHash = hash
		candidate.WebUI.Password = ""
	}
	normalized, err := config.Normalize(m.configPath, candidate)
	if err != nil {
		return ApplyResult{}, err
	}
	next, err := m.build(normalized)
	if err != nil {
		return ApplyResult{}, fmt.Errorf("initialize runtime: %w", err)
	}
	if current != nil {
		next.gateway.catalog.CopyState(current.gateway.catalog)
	}
	next.gateway.restoreOAuthCatalog()
	if err := next.gateway.validateModelAliases(); err != nil {
		if next.warpCreated && next.warpPool != nil {
			next.warpPool.Close()
		}
		return ApplyResult{}, err
	}
	if err := normalized.Rotation.Validate(next.gateway.catalog.List()); err != nil {
		if next.warpCreated && next.warpPool != nil {
			next.warpPool.Close()
		}
		if next.warpDocker != nil && next.warpDocker != m.warpDocker {
			next.warpDocker.Close()
		}
		return ApplyResult{}, err
	}
	if persist || hadPlaintextPassword {
		if err := config.SaveAtomic(m.configPath, normalized); err != nil {
			next.cancel()
			if next.warpCreated && next.warpPool != nil {
				next.warpPool.Close()
			}
			if next.warpDocker != nil && next.warpDocker != m.warpDocker {
				next.warpDocker.Close()
			}
			return ApplyResult{}, err
		}
	}
	if m.freeQuota != nil {
		m.freeQuota.Configure(freeQuotaOptions(normalized.FreeQuota))
	}

	result := ApplyResult{Applied: true}
	if normalized.Listen != m.effective.API {
		result.RestartFields = append(result.RestartFields, "listen")
	}
	if normalized.WebUI.Listen != m.effective.WebUI {
		result.RestartFields = append(result.RestartFields, "webui.listen")
	}
	if normalized.WebUI.Enabled != m.effective.WebUIEnabled {
		result.RestartFields = append(result.RestartFields, "webui.enabled")
	}
	result.RestartRequired = len(result.RestartFields) > 0
	m.redactor.Replace(normalized)
	telemetry.SetLogLevel(m.level, normalized.Logging.Level)
	if m.logFile != nil {
		if err := m.logFile.Apply(normalized.LogFilePath(m.configPath)); err != nil {
			m.logger.Warn("log file path could not be applied; previous sink retained", "component", "logging", "event", "log_file_open_failed", "error", err)
		}
	}
	if current == nil || normalized.Logging.RingSize != current.config.Logging.RingSize {
		m.hub.Resize(normalized.Logging.RingSize)
	}
	m.rotation.Configure(normalized.Rotation)
	next.gateway.syncRotation()
	m.start(next)
	previous := m.current.Swap(next)
	m.warpPool, m.warpKey = next.warpPool, next.warpKey
	m.warpDocker, m.warpDockerKey = next.warpDocker, next.warpDockerKey
	if previous != nil {
		previous.cancel()
		if previous.warpDocker != nil && previous.warpDocker != next.warpDocker {
			// Close only stops the maintenance loop; it never stops containers,
			// so an immediate close after the swap cannot cut off a request.
			previous.warpDocker.Close()
		}
		if previous.warpPool != nil && previous.warpPool != next.warpPool {
			// Requests that loaded the previous runtime may still acquire a
			// lease. Close the old pool only after the longest request budget
			// has passed; leases already held keep their exits alive.
			grace := time.Duration(normalized.Retry.TimeoutSeconds) * time.Second
			if grace <= 0 || grace > 5*time.Minute {
				grace = 5 * time.Minute
			}
			retired := previous.warpPool
			time.AfterFunc(grace, retired.Close)
		}
	}
	m.logger.Info("configuration applied", "component", "config", "event", "config_applied", "restart_required", result.RestartRequired, "restart_fields", result.RestartFields)
	return result, nil
}

// Reload re-reads the config file and applies it without rewriting it, unless
// it holds a plaintext WebUI password: that is hashed and saved, and the
// backup holding the plaintext is removed.
func (m *RuntimeController) Reload() (ApplyResult, error) {
	m.updateMu.Lock()
	defer m.updateMu.Unlock()
	cfg, err := config.Load(m.configPath)
	if err != nil {
		return ApplyResult{}, err
	}
	hadPlaintextPassword := cfg.WebUI.Password != ""
	result, err := m.applyLocked(cfg, false)
	if err == nil && hadPlaintextPassword {
		_ = os.Remove(m.configPath + ".bak")
	}
	return result, err
}

// Shutdown stops the free-model availability checks and the current runtime's
// background loops.
func (m *RuntimeController) Shutdown() {
	if m.availabilityCancel != nil {
		m.availabilityCancel()
	}
	if current := m.current.Load(); current != nil {
		current.cancel()
	}
	if m.warpPool != nil {
		m.warpPool.Close()
		m.warpPool = nil
		m.warpKey = ""
	}
	if m.warpDocker != nil {
		m.warpDocker.Close()
		m.warpDocker = nil
		m.warpDockerKey = ""
	}
	if m.freeQuota != nil {
		m.freeQuota.Close()
	}
}

// FreeQuotas reports the current UTC day's free-model usage estimate.
func (m *RuntimeController) FreeQuotas() freequota.Snapshot {
	return m.freeQuota.Snapshot()
}

func freeQuotaOptions(cfg config.FreeQuotaConfig) freequota.Options {
	return freequota.Options{AssumedDailyLimit: cfg.AssumedLimit()}
}

// ResourceSnapshot is the operator view of the current runtime's models, keys,
// proxies and model metadata (see Resources).
type ResourceSnapshot struct {
	Models    modelcatalog.CatalogSnapshot  `json:"models"`
	Keys      []KeyStatus                   `json:"keys"`
	Proxies   []ProxyStatus                 `json:"proxies"`
	Anonymous bool                          `json:"anonymous"`
	Warp      *WarpStatus                   `json:"warp,omitempty"`
	Metadata  modelcatalog.MetadataSnapshot `json:"metadata"`
}

// WarpStatus is the operator view of the WARP egress pool.
type WarpStatus struct {
	Enabled bool     `json:"enabled"`
	Stack   string   `json:"stack"`
	Size    int      `json:"size"`
	Active  int      `json:"active"`
	Standby int      `json:"standby"`
	Cooling int      `json:"cooling"`
	Egress  []string `json:"egress,omitempty"`
}

// KeyStatus describes one upstream key by its display ID (its last five
// characters): its tier, its current proxy binding, its consecutive failures
// and any active cooldown.
type KeyStatus struct {
	ID            string     `json:"id"`
	Tier          string     `json:"tier"`
	Index         int        `json:"index"`
	ProxyIndex    int        `json:"proxy_index"`
	Bound         bool       `json:"bound,omitempty"`
	Failures      uint32     `json:"failures"`
	CooldownUntil *time.Time `json:"cooldown_until,omitempty"`
}

// ProxyStatus describes one proxy route: its redacted address, its health,
// whether a health check is in flight, and how many Zen and Go keys are bound
// to it. Anonymous reports whether the anonymous lane, which uses every
// proxy, is enabled.
type ProxyStatus struct {
	Index     int    `json:"index"`
	Address   string `json:"address"`
	Healthy   bool   `json:"healthy"`
	Checking  bool   `json:"checking"`
	ZenKeys   int    `json:"zen_keys"`
	GoKeys    int    `json:"go_keys"`
	Anonymous bool   `json:"anonymous"`
}

// Resources reports the current runtime's servable models, per-key state and
// per-proxy health and key bindings, or an empty snapshot when no runtime
// exists.
func (m *RuntimeController) Resources() ResourceSnapshot {
	runtime := m.current.Load()
	if runtime == nil {
		return ResourceSnapshot{}
	}
	gateway := runtime.gateway
	_, models := gateway.availableModels()
	result := ResourceSnapshot{Models: models, Anonymous: gateway.cfg.Anonymous}
	result.Metadata = gateway.catalog.MetadataSnapshot()
	result.Keys = append(result.Keys, keyStatuses("zen", gateway.zenNodes)...)
	if connection := gateway.cfg.GoOAuth; connection != nil {
		status := KeyStatus{ID: oauthAccountID(connection), Tier: string(config.TierGo), ProxyIndex: -1, Bound: connection.Proxy != ""}
		for _, proxy := range gateway.transports.items {
			if connection.Proxy != "" && proxy.name == connection.Proxy {
				status.ProxyIndex = proxy.index
				break
			}
		}
		result.Keys = append(result.Keys, status)
	} else {
		result.Keys = append(result.Keys, keyStatuses("go", gateway.goNodes)...)
	}
	if connection := gateway.cfg.ZenOAuth; connection != nil {
		status := KeyStatus{ID: oauthAccountID(connection), Tier: string(config.TierZen), ProxyIndex: -1, Bound: connection.Proxy != ""}
		for _, proxy := range gateway.transports.items {
			if connection.Proxy != "" && proxy.name == connection.Proxy {
				status.ProxyIndex = proxy.index
				break
			}
		}
		result.Keys = append(result.Keys, status)
	}
	gateway.zenNodes.bindingsMu.Lock()
	zenBindings := append([]int(nil), gateway.zenNodes.bindingCount...)
	gateway.zenNodes.bindingsMu.Unlock()
	gateway.goNodes.bindingsMu.Lock()
	goBindings := append([]int(nil), gateway.goNodes.bindingCount...)
	gateway.goNodes.bindingsMu.Unlock()
	for _, proxy := range gateway.transports.items {
		status := ProxyStatus{Index: proxy.index, Address: config.RedactURL(proxy.name), Healthy: proxy.healthy.Load(), Checking: proxy.checking.Load(), Anonymous: gateway.cfg.Anonymous && !proxy.keysOnly}
		if proxy.index < len(zenBindings) {
			status.ZenKeys = zenBindings[proxy.index]
		}
		if proxy.index < len(goBindings) {
			status.GoKeys = goBindings[proxy.index]
		}
		if gateway.cfg.GoOAuth != nil && gateway.cfg.GoOAuth.Proxy == proxy.name {
			status.GoKeys = 1
		}
		if gateway.cfg.ZenOAuth != nil && gateway.cfg.ZenOAuth.Proxy == proxy.name {
			status.ZenKeys = 1
		}
		result.Proxies = append(result.Proxies, status)
	}
	if gateway.warp != nil {
		snapshot := gateway.warp.Snapshot()
		result.Warp = &WarpStatus{
			Enabled: true, Stack: snapshot.Stack, Size: snapshot.Size,
			Active: snapshot.Active, Standby: snapshot.Standby, Cooling: snapshot.Cooling,
			Egress: snapshot.Egress,
		}
	}
	return result
}

// DebugModels returns a routing diagnostic for every catalog model, with no
// requested protocol, plus the catalog's metadata snapshot.
func (m *RuntimeController) DebugModels() ([]modelcatalog.RouteDiagnostic, modelcatalog.MetadataSnapshot) {
	runtime := m.current.Load()
	if runtime == nil {
		return nil, modelcatalog.MetadataSnapshot{}
	}
	gateway := runtime.gateway
	models := gateway.catalog.List()
	result := make([]modelcatalog.RouteDiagnostic, 0, len(models))
	for _, model := range models {
		result = append(result, gateway.routeDiagnostic(model, ""))
	}
	metadata := gateway.catalog.MetadataSnapshot()
	return result, metadata
}

// DebugRoute reports how the current runtime would route a request for model
// sent on the requested protocol.
func (m *RuntimeController) DebugRoute(model string, requested protocol.Protocol) modelcatalog.RouteDiagnostic {
	runtime := m.current.Load()
	if runtime == nil {
		return modelcatalog.RouteDiagnostic{Model: model, RequestedProtocol: requested, RouteError: "gateway runtime is unavailable"}
	}
	gateway := runtime.gateway
	return gateway.routeDiagnostic(model, requested)
}

// DebugKeyView is the operator-facing view of one configured upstream key. It
// carries only the redacted suffix and the stable fingerprint, never the value.
type DebugKeyView struct {
	ID            string      `json:"id"`
	Tier          config.Tier `json:"tier"`
	Display       string      `json:"display"`
	Index         int         `json:"index"`
	Failures      uint32      `json:"failures"`
	CooldownUntil *time.Time  `json:"cooldown_until,omitempty"`
}

// DebugRelays lists the anonymous relays in pool order for the Playground.
func (m *RuntimeController) DebugRelays() []string {
	rt := m.current.Load()
	if rt == nil || rt.gateway == nil {
		return nil
	}
	return rt.gateway.RelayNames()
}

// DebugKeys lists every configured upstream key per tier so the Playground can
// offer an explicit per-key test target.
func (m *RuntimeController) DebugKeys() map[string][]DebugKeyView {
	result := map[string][]DebugKeyView{"zen": {}, "go": {}}
	runtime := m.current.Load()
	if runtime == nil {
		return result
	}
	appendKeys := func(tier config.Tier, nodes []*upstreamNode) {
		for _, node := range nodes {
			view := DebugKeyView{
				ID: config.Fingerprint(node.key), Tier: tier, Display: config.MaskValue(node.key),
				Index: node.index, Failures: node.failures.Load(),
			}
			if until := node.cooldownUntil.Load(); until > time.Now().UnixNano() {
				value := time.Unix(0, until).UTC()
				view.CooldownUntil = &value
			}
			result[string(tier)] = append(result[string(tier)], view)
		}
	}
	if connection := runtime.config.ZenOAuth; connection != nil {
		result["zen"] = append(result["zen"], DebugKeyView{ID: oauthAccountID(connection), Tier: config.TierZen, Display: "Zen PAYG (OAuth)"})
	} else {
		appendKeys(config.TierZen, runtime.gateway.zenNodes.nodes)
	}
	if connection := runtime.config.GoOAuth; connection != nil {
		result["go"] = append(result["go"], DebugKeyView{ID: oauthAccountID(connection), Tier: config.TierGo, Display: "Go OAuth"})
	} else {
		appendKeys(config.TierGo, runtime.gateway.goNodes.nodes)
	}
	return result
}

// DebugKey returns the view of the tier's key whose fingerprint is id, or nil
// when no such key is configured.
func (m *RuntimeController) DebugKey(tier config.Tier, id string) *DebugKeyView {
	for _, view := range m.DebugKeys()[string(tier)] {
		if view.ID == id {
			selected := view
			return &selected
		}
	}
	return nil
}

// DebugRouteForTier reports the route a diagnostic against one tier would take.
func (m *RuntimeController) DebugRouteForTier(model string, tier config.Tier) (modelcatalog.RouteDiagnostic, error) {
	runtime := m.current.Load()
	if runtime == nil {
		return modelcatalog.RouteDiagnostic{Model: model, RouteError: "gateway runtime is unavailable"}, fmt.Errorf("gateway runtime is unavailable")
	}
	gateway := runtime.gateway
	diagnostic := gateway.routeDiagnostic(model, "")
	route, err := gateway.routeForModel(model, tier)
	if err != nil {
		diagnostic.RouteError = err.Error()
		return diagnostic, err
	}
	diagnostic.RouteError = ""
	diagnostic.Tier, diagnostic.Anonymous = route.Tier, false
	diagnostic.KeyTiers = []config.Tier{tier}
	diagnostic.NativeProtocol, diagnostic.NativeProtocols = route.Protocol, route.Protocols
	if connection := gateway.tierOAuth(tier); connection != nil {
		diagnostic.ProtocolSource = string(tier) + "_oauth"
		diagnostic.Channel, diagnostic.KeyID = "oauth", oauthAccountID(connection)
	} else {
		diagnostic.Channel, diagnostic.KeyID = "", ""
		if diagnostic.ProtocolSource == "go_oauth" || diagnostic.ProtocolSource == "zen_oauth" {
			diagnostic.ProtocolSource = "upstream"
		}
	}
	return diagnostic, nil
}

func keyStatuses(tier string, pool *upstreamNodes) []KeyStatus {
	result := make([]KeyStatus, 0, len(pool.nodes))
	for _, node := range pool.nodes {
		status := KeyStatus{ID: config.KeyDisplayID(node.key), Tier: tier, Index: node.index, ProxyIndex: int(node.proxyIndex.Load()), Bound: node.bound, Failures: node.failures.Load()}
		if until := node.cooldownUntil.Load(); until > time.Now().UnixNano() {
			value := time.Unix(0, until).UTC()
			status.CooldownUntil = &value
		}
		result = append(result, status)
	}
	return result
}
