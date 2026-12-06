package gateway

import (
	"strings"
	"testing"

	"opencode2api/internal/config"
)

// The two lanes must each carry the prompt of the release their User-Agent
// claims. A 2.x body with 1.x wording is what the free-tier gate started
// rejecting, so these assertions pin the composed shape rather than the asset
// files alone.
func TestOpencodeSystemPromptGenerations(t *testing.T) {
	git := true
	environment := &config.PromptEnvironmentConfig{
		WorkingDirectory: "/home/u/proj",
		WorkspaceRoot:    "/home/u/proj",
		Platform:         "linux",
		IsGitRepo:        &git,
	}

	v1 := opencodeSystemPrompt("tinsel-alpha-free", true, environment)
	for _, want := range []string{
		"You are opencode, an interactive CLI tool",
		"You are powered by the model named tinsel-alpha-free. The exact model ID is opencode/tinsel-alpha-free",
		"  Today's date: ",
		"<location>&lt;built-in&gt;</location>",
		"customize-opencode",
	} {
		if !strings.Contains(v1, want) {
			t.Errorf("v1 prompt missing %q", want)
		}
	}

	v2 := opencodeSystemPrompt("tinsel-alpha-free", false, environment)
	for _, want := range []string{
		"You are an AI agent running in OpenCode, a coding agent harness.",
		"# Harness",
		"- Prefer parallelizing independent tool calls.",
		"- Prefer dedicated tools over shell commands",
		"<id>opencode</id>",
		"<id>report</id>",
		"\n\nToday's date: ",
		"\n\nHere is some useful information about the environment you are running in:\n<env>\n",
		"  Working directory: /home/u/proj",
		"  Workspace root folder: /home/u/proj",
		"  Is directory a git repo: yes",
		"  Platform: linux",
		"  Prefer /tmp/opencode over generic system temporary directories such as /tmp",
	} {
		if !strings.Contains(v2, want) {
			t.Errorf("v2 prompt missing %q", want)
		}
	}
	for _, unwanted := range []string{
		"You are powered by the model named",
		"<location>",
		opencodeToolGuidanceMarker,
	} {
		if strings.Contains(v2, unwanted) {
			t.Errorf("v2 prompt still contains %q", unwanted)
		}
	}
	if !strings.HasSuffix(v2, "</env>") {
		t.Errorf("v2 prompt must end with the environment block, got %q", tail(v2, 40))
	}
	if !strings.Contains(v2, "them.\n\nSkills provide") {
		t.Error("v2 base prompt must be separated from the instruction list by a blank line")
	}
}

// A body that already carries either generation's prompt must not be shaped
// twice.
func TestCarriesOpenCodePromptGenerations(t *testing.T) {
	for _, marker := range opencodePromptMarkers {
		if !carriesOpenCodePrompt(marker + " and the rest") {
			t.Errorf("marker %q not recognized", marker)
		}
	}
	if carriesOpenCodePrompt("an unrelated system prompt") {
		t.Error("unrelated text recognized as an OpenCode prompt")
	}
}

func tail(value string, n int) string {
	if len(value) <= n {
		return value
	}
	return value[len(value)-n:]
}
