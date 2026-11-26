package admin

import (
	"context"
	"net/http"
	"time"

	"opencode2api/internal/config"
	"opencode2api/internal/httpx"
)

// warpRelaysView is the admin view of the Docker WARP relay pool. The shape is
// documented in docs/warp-relays.md.
type warpRelaysView struct {
	Enabled bool            `json:"enabled"`
	Count   int             `json:"count"`
	Image   string          `json:"image"`
	Relays  []warpRelayView `json:"relays"`
}

type warpRelayView struct {
	Index        int    `json:"index"`
	Name         string `json:"name"`
	Proxy        string `json:"proxy"`
	State        string `json:"state"`
	Tunnel       string `json:"tunnel"`
	Egress       string `json:"egress"`
	Used         int    `json:"used"`
	Limit        int    `json:"limit"`
	LimitSource  string `json:"limit_source"`
	Remaining    int    `json:"remaining"`
	Exhausted    bool   `json:"exhausted"`
	Strikes      int    `json:"strikes"`
	Suspect      bool   `json:"suspect"`
	LastRotation string `json:"last_rotation"`
	Error        string `json:"error"`
}

// handleWarpRelays answers with the current relay pool, or enabled:false and an
// empty list when the feature is off.
func (a *Server) handleWarpRelays(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, a.warpRelays(r.Context()))
}

// handleEnsureWarpRelays creates missing relay containers and starts stopped
// ones, then answers with the refreshed pool.
func (a *Server) handleEnsureWarpRelays(w http.ResponseWriter, r *http.Request) {
	if manager := a.manager.WarpDocker(); manager != nil {
		_ = manager.Ensure(r.Context())
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, a.warpRelays(r.Context()))
}

// handleWarpRelayAction runs one lifecycle action against one relay.
func (a *Server) handleWarpRelayAction(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Index  int    `json:"index"`
		Action string `json:"action"`
	}
	if err := decodeAdminJSON(w, r, &input); err != nil {
		writeAdminError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	cfg := a.manager.Config()
	manager := a.manager.WarpDocker()
	if !cfg.WarpDocker.Enabled || manager == nil {
		writeAdminError(w, http.StatusBadRequest, "warp_relays_disabled", "warp_docker is not enabled")
		return
	}
	if input.Action != "rekey_all" && (input.Index < 1 || input.Index > len(manager.Relays(r.Context()))) {
		writeAdminError(w, http.StatusBadRequest, "invalid_index", "index is outside the current relay range")
		return
	}
	switch input.Action {
	case "start", "stop", "restart", "rekey", "remove", "rekey_all":
	default:
		writeAdminError(w, http.StatusBadRequest, "invalid_action", "action must be start, stop, restart, rekey, remove or rekey_all")
		return
	}
	if input.Action == "rekey_all" {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true, "total": manager.RekeyAll(r.Context())})
		return
	}
	if err := manager.Action(r.Context(), input.Index, input.Action); err != nil {
		writeAdminError(w, http.StatusBadRequest, "action_failed", err.Error())
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleScaleWarpRelays grows or shrinks the pool and answers with its new
// shape.
func (a *Server) handleScaleWarpRelays(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Count int `json:"count"`
	}
	if err := decodeAdminJSON(w, r, &input); err != nil {
		writeAdminError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if input.Count < 1 || input.Count > 64 {
		writeAdminError(w, http.StatusBadRequest, "invalid_count", "count must be between 1 and 64")
		return
	}
	manager := a.manager.WarpDocker()
	if manager == nil || !a.manager.Config().WarpDocker.Enabled {
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, a.warpRelays(r.Context()))
		return
	}
	// Containers first, while the manager still knows the old size: shrinking
	// removes the highest-numbered relays. Then persist the new count and apply
	// it, which rebuilds the runtime proxy list so grown relays are routable.
	if err := manager.Scale(r.Context(), input.Count); err != nil {
		writeAdminError(w, http.StatusBadRequest, "scale_failed", err.Error())
		return
	}
	if _, err := a.manager.Update(func(cfg *config.Config) error {
		cfg.WarpDocker.Count = input.Count
		return nil
	}); err != nil {
		writeAdminError(w, http.StatusBadRequest, "scale_failed", err.Error())
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, a.warpRelays(r.Context()))
}

func (a *Server) warpRelays(ctx context.Context) warpRelaysView {
	cfg := a.manager.Config()
	view := warpRelaysView{Enabled: cfg.WarpDocker.Enabled, Count: cfg.WarpDocker.Count, Image: cfg.WarpDocker.Image, Relays: []warpRelayView{}}
	manager := a.manager.WarpDocker()
	if !cfg.WarpDocker.Enabled || manager == nil {
		return view
	}
	for _, status := range manager.Relays(ctx) {
		lastRotation := ""
		if !status.LastRotation.IsZero() {
			lastRotation = status.LastRotation.UTC().Format(time.RFC3339)
		}
		view.Relays = append(view.Relays, warpRelayView{
			Index: status.Index, Name: status.Name, Proxy: status.Proxy, State: status.State,
			Tunnel: status.Tunnel, Egress: status.Egress, Used: status.Used, Limit: status.Limit,
			LimitSource: status.LimitSource, Remaining: status.Remaining, Exhausted: status.Exhausted,
			Strikes: status.Strikes,
			Suspect: status.Suspect, LastRotation: lastRotation, Error: status.Error,
		})
	}
	view.Count = len(view.Relays)
	return view
}
