package config

import "testing"

func TestWarpDockerDefaultsAndProxyURLs(t *testing.T) {
	w := WarpDockerConfig{Enabled: true}
	if err := w.Normalize(); err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	if w.Count != 20 || w.PortBase != 10800 || w.Image != "warp-lite:latest" {
		t.Fatalf("defaults = %+v", w)
	}
	urls := w.ProxyURLs()
	if len(urls) != 20 || urls[0] != "socks5h://127.0.0.1:10801" || urls[19] != "socks5h://127.0.0.1:10820" {
		t.Fatalf("ProxyURLs = %v", urls)
	}
	if w.ContainerName(3) != "warp-relay-warp-3" || w.VolumeName(3) != "warp-data-3" {
		t.Fatalf("names = %s %s", w.ContainerName(3), w.VolumeName(3))
	}
}

func TestWarpDockerDisabledHasNoProxyURLs(t *testing.T) {
	if urls := (WarpDockerConfig{}).ProxyURLs(); urls != nil {
		t.Fatalf("ProxyURLs on disabled config = %v, want nil", urls)
	}
}

func TestWarpDockerEndpointCycles(t *testing.T) {
	w := WarpDockerConfig{Enabled: true}
	if err := w.Normalize(); err != nil {
		t.Fatal(err)
	}
	if got := w.EndpointFor(1); got != w.Endpoints[0] {
		t.Fatalf("EndpointFor(1) = %s", got)
	}
	if got := w.EndpointFor(len(w.Endpoints) + 1); got != w.Endpoints[0] {
		t.Fatalf("EndpointFor wraps: %s", got)
	}
}

func TestWarpDockerValidation(t *testing.T) {
	for _, w := range []WarpDockerConfig{
		{Enabled: true, Count: 65},
		{Enabled: true, Count: 20, PortBase: 65530},
	} {
		if err := w.Normalize(); err == nil {
			t.Fatalf("Normalize accepted %+v", w)
		}
	}
}
