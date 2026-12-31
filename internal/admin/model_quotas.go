package admin

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/httpx"
	"opencode2api/internal/identity"
	"opencode2api/internal/oauth"
)

// quotaWindow is one subscription-wide quota window as the Go plan reports it:
// its status ("ok" or "rate-limited"), the used percentage the upstream gave
// (it rounds), the complement the WebUI shows, and when the window resets.
type quotaWindow struct {
	Status           string    `json:"status"`
	UsedPercent      float64   `json:"used_percent"`
	RemainingPercent float64   `json:"remaining_percent"`
	ResetsAt         time.Time `json:"resets_at"`
}

// quotaAccount is one Go key's quota state. ID is the key fingerprint and
// Display its masked value; FetchedAt is when the windows were last read
// successfully, so a later failure reports "stale" rather than "unavailable".
type quotaAccount struct {
	ID        string                 `json:"id"`
	Display   string                 `json:"display"`
	Status    string                 `json:"status"`
	Error     string                 `json:"error,omitempty"`
	FetchedAt *time.Time             `json:"fetched_at,omitempty"`
	CheckedAt time.Time              `json:"checked_at"`
	Windows   map[string]quotaWindow `json:"windows,omitempty"`
}

// quotaCacheEntry is a cached quotaAccount and the time it expires; a success
// is kept for a minute, a failure for 15 seconds.
type quotaCacheEntry struct {
	Account quotaAccount
	Expires time.Time
}

// decodeQuota reads the Go plan's /v1/usage answer. All three windows
// (rolling, weekly and monthly) must be present and valid: a percentage from
// 0 to 100, a non-zero resetsAt, and a status of "ok" or "rate-limited".
// Anything else is reported as an incomplete answer rather than a partial
// quota.
//
// The first-party endpoint returns subscription-wide percentages, not balances
// for individual models. Never infer model dollars or sum keys' shared quotas.
// Reference: anomalyco/opencode packages/core/src/usage-limits.ts (GoUsage).
func decodeQuota(reader io.Reader) (map[string]quotaWindow, error) {
	var body struct {
		Usage map[string]struct {
			Status   string    `json:"status"`
			Percent  *float64  `json:"percent"`
			ResetsAt time.Time `json:"resetsAt"`
		} `json:"usage"`
	}
	if err := json.NewDecoder(io.LimitReader(reader, 1<<20)).Decode(&body); err != nil {
		return nil, errors.New("OpenCode 返回的额度格式无法识别")
	}
	result := map[string]quotaWindow{}
	for _, name := range []string{"rolling", "weekly", "monthly"} {
		item, ok := body.Usage[name]
		if !ok || item.Percent == nil || *item.Percent < 0 || *item.Percent > 100 || item.ResetsAt.IsZero() || (item.Status != "ok" && item.Status != "rate-limited") {
			return nil, errors.New("OpenCode 返回的额度窗口不完整")
		}
		result[name] = quotaWindow{Status: item.Status, UsedPercent: *item.Percent, RemainingPercent: 100 - *item.Percent, ResetsAt: item.ResetsAt}
	}
	return result, nil
}

// fetchQuota reads endpoint once with the Go key and parses it with
// decodeQuota. The statuses the operator can act on (invalid key, key not
// allowed, rate limited) get their own messages. Redirects are not followed.
func fetchQuota(ctx context.Context, endpoint, key string) (map[string]quotaWindow, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, errors.New("额度查询地址无效")
	}
	// The Go lane is a v2 lane: report the v2 CLI identity and a canonical
	// session pinned to the key instead of anything naming the gateway.
	session := identity.CanonicalSessionID("quota\x00" + config.Fingerprint(key))
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("User-Agent", httpx.V2UserAgent())
	req.Header.Set("Accept", "application/json")
	req.Header.Set("x-opencode-client", "cli")
	req.Header.Set("x-opencode-session", session)
	req.Header.Set("x-opencode-session-id", session)
	client := &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("暂时无法连接 OpenCode，请稍后刷新")
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		switch resp.StatusCode {
		case 401:
			return nil, errors.New("Go API Key 无效或已被撤销")
		case 403:
			return nil, errors.New("此 Key 未获准读取 Go 套餐额度")
		case 429:
			return nil, errors.New("额度查询过于频繁，请稍后刷新")
		default:
			return nil, fmt.Errorf("OpenCode 额度接口返回 HTTP %d", resp.StatusCode)
		}
	}
	return decodeQuota(resp.Body)
}

// refreshQuota builds the account entry for key, keeping the windows of the
// previous entry when the query fails so the WebUI can still show them as
// stale.
func refreshQuota(ctx context.Context, endpoint, key string, previous quotaCacheEntry) quotaCacheEntry {
	now := time.Now().UTC()
	account := previous.Account
	account.ID, account.Display = config.Fingerprint(key), config.MaskValue(key)
	windows, err := fetchQuota(ctx, endpoint, key)
	return quotaResult(account, now, windows, err)
}

func quotaResult(account quotaAccount, now time.Time, windows map[string]quotaWindow, err error) quotaCacheEntry {
	account.CheckedAt = now
	if err != nil {
		account.Status, account.Error = "unavailable", err.Error()
		if account.FetchedAt != nil {
			account.Status = "stale"
		}
		return quotaCacheEntry{Account: account, Expires: now.Add(15 * time.Second)}
	}
	account.Status, account.Error, account.Windows = "ok", "", windows
	account.FetchedAt = &now
	return quotaCacheEntry{Account: account, Expires: now.Add(60 * time.Second)}
}

type quotaRuntime interface {
	Config() config.Config
	ResolveOAuth(context.Context, ...config.Tier) (*oauth.Connection, error)
}

// readOAuthQuota uses the runtime's existing refresh path, never a saved
// manual key. A concurrent account switch must not populate the old cache.
func (a *Server) readOAuthQuota(ctx context.Context, runtime quotaRuntime, expected oauth.Credential) (map[string]quotaWindow, error) {
	current, err := runtime.ResolveOAuth(ctx, config.TierGo)
	if err != nil {
		return nil, errors.New("无法刷新 Go OAuth 授权，请检查登录状态")
	}
	credential := current.Credential
	if credential.AccountID != expected.AccountID || credential.OrganizationID != expected.OrganizationID {
		return nil, errors.New("Go OAuth 工作区已变更，请刷新额度")
	}
	body, err := a.oauthClient.GoUsage(ctx, credential)
	if err != nil {
		var failure *oauth.OAuthError
		if errors.As(err, &failure) {
			switch failure.Code {
			case "access_denied":
				return nil, errors.New("当前工作区未开通 Go 或无权读取套餐额度")
			case "rate_limited":
				return nil, errors.New("额度查询过于频繁，请稍后刷新")
			case "unauthorized", "expired_token", "invalid_grant", "sso_required":
				return nil, errors.New("Go OAuth 授权已失效，请重新登录")
			}
		}
		return nil, errors.New("暂时无法读取 Go OAuth 套餐额度，请稍后刷新")
	}
	return decodeQuota(bytes.NewReader(body))
}

// quotaAccounts serializes refreshes across tabs. A connected Go account
// always shadows manual Go keys, including on failures and during re-login.
func (a *Server) quotaAccounts(ctx context.Context, runtime quotaRuntime) ([]quotaAccount, string, string) {
	a.quotaMu.Lock()
	defer a.quotaMu.Unlock()
	cfg := runtime.Config()
	if connection := cfg.GoOAuth; connection != nil {
		const note = "Go OAuth 额度来自当前工作区的共享套餐，不查询手动 Go Key 或按量计费余额。"
		credential := connection.Credential
		id := config.Fingerprint(credential.AccountID + "\x00" + credential.OrganizationID)
		cacheID := "go-oauth:" + id
		entry := a.quotaCache[cacheID]
		now := time.Now().UTC()
		if connection.NeedsLogin || credential.OrganizationID == "" || credential.AccountID == "" {
			a.quotaCache = nil
			return []quotaAccount{{ID: id, Display: "Go OAuth", Status: "unavailable", CheckedAt: now,
				Error: "请重新登录 Go OAuth 并选择已订阅的工作区"}}, "", note
		}
		if !now.Before(entry.Expires) {
			account := entry.Account
			account.ID, account.Display = id, "Go OAuth"
			windows, err := a.readOAuthQuota(ctx, runtime, credential)
			entry = quotaResult(account, now, windows, err)
			a.quotaCache = map[string]quotaCacheEntry{cacheID: entry}
		}
		// The WebUI uses an empty source to distinguish OAuth from manual keys.
		return []quotaAccount{entry.Account}, "", note
	}
	endpoint := strings.TrimRight(cfg.Upstream.Go, "/") + "/v1/usage"
	keys := cfg.GoKeys
	accounts := make([]quotaAccount, len(keys))
	entries := make([]quotaCacheEntry, len(keys))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)
	for i, key := range keys {
		cacheID := endpoint + "|" + config.Fingerprint(key)
		previous := a.quotaCache[cacheID]
		if time.Now().Before(previous.Expires) {
			entries[i] = previous
			continue
		}
		wg.Add(1)
		go func(i int, key string, previous quotaCacheEntry) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				entries[i] = previous
				return
			}
			entries[i] = refreshQuota(ctx, endpoint, key, previous)
		}(i, key, previous)
	}
	wg.Wait()
	cache := map[string]quotaCacheEntry{}
	for i, key := range keys {
		cache[endpoint+"|"+config.Fingerprint(key)] = entries[i]
		accounts[i] = entries[i].Account
	}
	a.quotaCache = cache
	return accounts, endpoint, "OpenCode 返回套餐共享额度，未提供逐模型独立余额；多个 Go Key 可能属于同一套餐，不能相加。百分比由上游取整。"
}

func (a *Server) handleModelQuotas(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	accounts, endpoint, note := a.quotaAccounts(r.Context(), a.manager)
	all, _ := a.manager.DebugModels()
	type modelView struct {
		ID       string `json:"id"`
		Protocol string `json:"protocol"`
	}
	models := []modelView{}
	for _, model := range all {
		if model.AvailableGo && model.RouteError == "" {
			protocol := model.NativeProtocols[config.TierGo]
			models = append(models, modelView{ID: model.Model, Protocol: string(protocol)})
		}
	}
	httpx.WriteJSON(w, 200, map[string]any{
		"models": models, "accounts": accounts, "scope": "shared_subscription", "source": endpoint,
		"cache_seconds": 60, "catalog": a.manager.Resources().Models,
		"note": note,
	})
}
