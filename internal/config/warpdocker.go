package config

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// WarpDockerConfig makes the gateway own a pool of Docker containers, each
// running Cloudflare WARP in userspace. Every container registers its own
// device, so every relay gets its own public egress and its own free-model
// allowance. This is the only way to get more than one quota bucket from a
// host with a single routed prefix: the in-process warp.Pool binds all exits
// to one source address and therefore one egress.
type WarpDockerConfig struct {
	Enabled         bool     `json:"enabled"`
	Image           string   `json:"image,omitempty"`
	Count           int      `json:"count,omitempty"`
	PortBase        int      `json:"port_base,omitempty"`
	ContainerPrefix string   `json:"container_prefix,omitempty"`
	VolumePrefix    string   `json:"volume_prefix,omitempty"`
	Endpoints       []string `json:"endpoints,omitempty"`
	// ConfirmSeconds is how long an observed quota 429 must go unrefuted
	// before a confirmation probe runs. Relays often refuse one request and
	// serve the next, so a bare 429 never rotates.
	ConfirmSeconds int `json:"confirm_seconds,omitempty"`
	// NearLimitMargin is how far below the assumed daily allowance a relay may
	// count before it is probed once to see whether it is actually exhausted.
	NearLimitMargin int `json:"near_limit_margin,omitempty"`
}

// DefaultWarpEndpoints is the pool's endpoint table, used when the config does
// not name its own. The relay index selects one round-robin.
var DefaultWarpEndpoints = []string{
	"162.159.192.1:2408", "162.159.192.2:2408", "162.159.192.3:2408",
	"162.159.192.4:2408", "162.159.192.5:2408", "162.159.192.6:2408",
	"162.159.192.7:2408", "162.159.192.8:2408", "162.159.193.1:2408",
	"188.114.96.1:2408",
}

func (w *WarpDockerConfig) Normalize() error {
	if !w.Enabled {
		return nil
	}
	if strings.TrimSpace(w.Image) == "" {
		w.Image = "warp-lite:latest"
	}
	if w.Count == 0 {
		w.Count = 20
	}
	if w.PortBase == 0 {
		w.PortBase = 10800
	}
	if strings.TrimSpace(w.ContainerPrefix) == "" {
		w.ContainerPrefix = "warp-relay-warp-"
	}
	if strings.TrimSpace(w.VolumePrefix) == "" {
		w.VolumePrefix = "warp-data-"
	}
	if w.ConfirmSeconds <= 0 {
		w.ConfirmSeconds = 5
	}
	if w.NearLimitMargin <= 0 {
		w.NearLimitMargin = 10
	}
	if w.Count < 1 || w.Count > 64 {
		return errors.New("warp_docker.count must be between 1 and 64")
	}
	if w.PortBase < 1024 || w.PortBase+w.Count > 65535 {
		return fmt.Errorf("warp_docker.port_base must leave room for %d SOCKS ports below 65535", w.Count)
	}
	trimList(&w.Endpoints)
	if len(w.Endpoints) == 0 {
		w.Endpoints = append([]string(nil), DefaultWarpEndpoints...)
	}
	return nil
}

// EndpointFor returns the WARP endpoint relay i uses.
func (w WarpDockerConfig) EndpointFor(i int) string {
	if len(w.Endpoints) == 0 {
		return DefaultWarpEndpoints[(i-1)%len(DefaultWarpEndpoints)]
	}
	return w.Endpoints[(i-1)%len(w.Endpoints)]
}

// ContainerName returns the Docker container name of relay i (1-based).
func (w WarpDockerConfig) ContainerName(i int) string {
	return w.ContainerPrefix + strconv.Itoa(i)
}

// VolumeName returns the WARP data volume name of relay i (1-based).
func (w WarpDockerConfig) VolumeName(i int) string {
	return w.VolumePrefix + strconv.Itoa(i)
}

// ProxyURL returns the SOCKS URL of relay i (1-based).
func (w WarpDockerConfig) ProxyURL(i int) string {
	return fmt.Sprintf("socks5h://127.0.0.1:%d", w.PortBase+i)
}

// ProxyURLs returns every relay's SOCKS URL, or nil when disabled.
func (w WarpDockerConfig) ProxyURLs() []string {
	if !w.Enabled {
		return nil
	}
	urls := make([]string, 0, w.Count)
	for i := 1; i <= w.Count; i++ {
		urls = append(urls, w.ProxyURL(i))
	}
	return urls
}
