package config

import (
	"reflect"
	"testing"
)

func TestWarpExcludeModelsNormalized(t *testing.T) {
	config := WarpConfig{
		PoolSize:      2,
		Stack:         "ipv6",
		ExcludeModels: []string{" subq-savant-1.4-free ", "", "jev-1.13-free", "subq-savant-1.4-free"},
	}
	if err := config.Normalize(); err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	want := []string{"subq-savant-1.4-free", "jev-1.13-free"}
	if !reflect.DeepEqual(config.ExcludeModels, want) {
		t.Fatalf("ExcludeModels = %#v, want %#v", config.ExcludeModels, want)
	}
}

func TestCloneCopiesWarpExcludeModels(t *testing.T) {
	original := WarpConfig{ExcludeModels: []string{"subq-savant-1.4-free"}}
	clone := Clone(Config{Warp: original})
	clone.Warp.ExcludeModels[0] = "changed"
	if original.ExcludeModels[0] != "subq-savant-1.4-free" {
		t.Fatalf("Clone mutated original exclude list: %#v", original.ExcludeModels)
	}
}
