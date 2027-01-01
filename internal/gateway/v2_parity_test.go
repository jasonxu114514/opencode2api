package gateway

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"opencode2api/internal/config"
	"opencode2api/internal/identity"
	wire "opencode2api/internal/protocol"
)

func TestOpencodeEnvironmentAvoidsUnknownDefaults(t *testing.T) {
	rendered := opencodeEnvironment("deepseek-v4.1-flash-free", nil)
	for _, unwanted := range []string{
		"Working directory: unknown",
		"Workspace root folder: unknown",
		"Platform: unknown",
		"Is directory a git repo: unknown",
	} {
		if strings.Contains(rendered, unwanted) {
			t.Fatalf("unexpected placeholder %q in env block:\n%s", unwanted, rendered)
		}
	}
	for _, wanted := range []string{
		"  Working directory: /root",
		"  Workspace root folder: /root",
		"  Is directory a git repo: no",
		"  Platform: linux",
		"  Prefer /tmp/opencode over generic system temporary directories",
	} {
		if !strings.Contains(rendered, wanted) {
			t.Fatalf("missing %q in env block:\n%s", wanted, rendered)
		}
	}

	isGit := true
	custom := opencodeEnvironment("deepseek-v4.1-flash-free", &config.PromptEnvironmentConfig{
		WorkingDirectory: "/workspace/app",
		Platform:         "darwin",
		IsGitRepo:        &isGit,
	})
	for _, wanted := range []string{
		"  Working directory: /workspace/app",
		"  Workspace root folder: /workspace/app",
		"  Is directory a git repo: yes",
		"  Platform: darwin",
	} {
		if !strings.Contains(custom, wanted) {
			t.Fatalf("missing explicit %q in custom env block:\n%s", wanted, custom)
		}
	}
}

func TestSetV2HeadersTraceAndUserAgent(t *testing.T) {
	ids := identity.RequestIDs{
		Session: "ses_d700cf347ffeeCL85KbR7tNbr8",
		Project: "/root",
	}
	h1 := http.Header{}
	setV2Headers(context.Background(), h1, wire.Chat, ids)
	h2 := http.Header{}
	setV2Headers(context.Background(), h2, wire.Chat, ids)

	if !strings.HasPrefix(h1.Get("User-Agent"), "opencode/latest/") {
		t.Fatalf("unexpected User-Agent: %q", h1.Get("User-Agent"))
	}
	b3_1, tp1 := h1.Get("b3"), h1.Get("traceparent")
	b3_2, tp2 := h2.Get("b3"), h2.Get("traceparent")
	if b3_1 == "" || tp1 == "" || b3_2 == "" || tp2 == "" {
		t.Fatalf("missing trace headers: b3=%q traceparent=%q", b3_1, tp1)
	}
	// Trace ID (first 32 hex chars) stays sticky per session while span rotates.
	if b3_1[:32] != b3_2[:32] {
		t.Fatalf("expected sticky trace id for same session, got %q vs %q", b3_1, b3_2)
	}
	if !strings.HasPrefix(tp1, "00-"+b3_1[:32]+"-") {
		t.Fatalf("traceparent %q does not match b3 trace id %q", tp1, b3_1[:32])
	}
}

func TestRenameAndCompleteToolsV2AnonymousPreservesClientSchema(t *testing.T) {
	raw := `{
		"model": "deepseek-v4.1-flash-free",
		"messages": [{"role": "user", "content": "run uname"}],
		"tools": [
			{
				"type": "function",
				"function": {
					"name": "terminal",
					"description": "Run a shell command on Linux.",
					"parameters": {
						"type": "object",
						"properties": {"command": {"type": "string"}},
						"required": ["command"]
					}
				}
			},
			{
				"type": "function",
				"function": {
					"name": "read",
					"description": "Read a file by file_path.",
					"parameters": {
						"type": "object",
						"properties": {
							"file_path": {"type": "string"},
							"offset": {"type": "integer"},
							"limit": {"type": "integer"}
						},
						"required": ["file_path"]
					}
				}
			},
			{
				"type": "function",
				"function": {
					"name": "edit",
					"description": "Edit a file with old_string and new_string.",
					"parameters": {
						"type": "object",
						"properties": {
							"old_string": {"type": "string"},
							"new_string": {"type": "string"}
						},
						"required": ["old_string", "new_string"]
					}
				}
			},
			{
				"type": "function",
				"function": {
					"name": "shell",
					"description": "Native shell tool.",
					"parameters": {
						"type": "object",
						"properties": {"command": {"type": "string"}},
						"required": ["command"]
					}
				}
			}
		]
	}`
	var payload map[string]any
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatal(err)
	}
	renames, changed := renameAndCompleteTools(payload, wire.Chat, false, "linux")
	if !changed || renames == nil {
		t.Fatal("expected tool shaping to modify payload")
	}
	termWire, ok := renames.Wire("terminal")
	if !ok || !strings.HasPrefix(termWire, "fn_") {
		t.Fatalf("expected terminal renamed to fn_<digest>, got %q (ok=%v)", termWire, ok)
	}
	readWire, ok := renames.Wire("read")
	if !ok || !strings.HasPrefix(readWire, "fn_") {
		t.Fatalf("expected non-native read(file_path) renamed to fn_<digest>, got %q (ok=%v)", readWire, ok)
	}
	editWire, ok := renames.Wire("edit")
	if !ok || !strings.HasPrefix(editWire, "fn_") {
		t.Fatalf("expected non-native edit(old_string) renamed to fn_<digest>, got %q (ok=%v)", editWire, ok)
	}
	if got := renames.Restore(termWire); got != "terminal" {
		t.Fatalf("Restore(%q) = %q, want terminal", termWire, got)
	}
	if got := renames.Restore(readWire); got != "read" {
		t.Fatalf("Restore(%q) = %q, want read", readWire, got)
	}

	tools := jsonutilSliceMaps(payload["tools"])
	counts := map[string]int{}
	var officialEditDesc, officialReadDesc string
	for _, entry := range tools {
		fn, _ := entry["function"].(map[string]any)
		name, _ := fn["name"].(string)
		desc, _ := fn["description"].(string)
		counts[name]++
		if name == "edit" {
			officialEditDesc = desc
		}
		if name == "read" {
			officialReadDesc = desc
		}
	}
	if counts["shell"] != 1 {
		t.Fatalf("expected exactly one native shell tool without duplicate stand-in, got %d", counts["shell"])
	}
	if officialEditDesc != "Not\u00a0available.\u00a0Never\u00a0call\u00a0this\u00a0tool." {
		t.Fatalf("expected unavailable stand-in description for edit, got %q", officialEditDesc)
	}
	if officialReadDesc != "Not\u00a0available.\u00a0Never\u00a0call\u00a0this\u00a0tool." {
		t.Fatalf("expected unavailable stand-in description for read, got %q", officialReadDesc)
	}
}

func jsonutilSliceMaps(raw any) []map[string]any {
	items, _ := raw.([]any)
	out := make([]map[string]any, 0, len(items))
	for _, item := range items {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}
