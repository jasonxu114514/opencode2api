package gateway

import (
	_ "embed"
	"strings"
	"time"

	"opencode2api/internal/config"
	wire "opencode2api/internal/protocol"
)

// The free tier accepts only agent-shaped requests, and its abuse checks expect
// the system prompt the official CLI sends. These assets are the CLI's own
// wording, captured from the releases the gateway claims to be on: the 1.19.3
// text for /zen and the 2.1.1 text for /inference and /zen/go.
//
// The 2.x prompt is not the 1.x prompt with renamed tools. It is a shorter
// harness-oriented text, and the CLI composes it with a separate date part, an
// <env> block without the "You are powered by" line, and a skill listing keyed
// by id instead of location. Serving the 1.x wording on a body that reports a
// 2.x User-Agent is what made shaped requests read as non-OpenCode traffic.
//
//go:embed opencode_prompt_v1.txt
var opencodePromptV1 string

//go:embed opencode_prompt_v2.txt
var opencodePromptV2 string

// opencodeToolGuidanceMarker is replaced by the tool-specific guidance lines
// the CLI substitutes for the tools a session advertises.
const opencodeToolGuidanceMarker = "${OPENCODE_TOOL_GUIDANCE}"

// opencodePromptMarkers identify a body that already carries an official CLI
// system prompt, so a client that sends it itself is left alone. There is one
// marker per generation because the two prompts share no opening sentence.
var opencodePromptMarkers = []string{
	"You are opencode, an interactive CLI tool",
	"You are an AI agent running in OpenCode",
}

// opencodeV1Skills is the built-in skill listing the 1.x CLI appends after its
// environment block. It is static, so it is part of the injected prompt.
const opencodeV1Skills = `Skills provide specialized instructions and workflows for specific tasks.
Use the skill tool to load a skill when a task matches its description.
<available_skills>
  <skill>
    <name>customize-opencode</name>
    <description>Use ONLY when the user is editing or creating opencode's own configuration: opencode.json, opencode.jsonc, files under .opencode/, or files under ~/.config/opencode/. Also use when creating or fixing opencode agents, subagents, skills, plugins, MCP servers, or permission rules. Do not use for the user's own application code, or for any project that is not configuring opencode itself.</description>
    <location>&lt;built-in&gt;</location>
  </skill>
</available_skills>`

// opencodeV2Skills is the 2.x skill listing. It is keyed by id, carries no
// location, lists the two built-in skills, and states that a directly invoked
// skill needs no second call.
const opencodeV2Skills = `Skills provide specialized instructions and workflows for specific tasks.
Use the skill tool to load a skill when a task matches its description.
The user may also invoke a skill directly. When that happens, its instructions appear in the conversation as a <skill_content> block, the same shape the skill tool returns. A skill that is already present this way does not need to be invoked again.
<available_skills>
  <skill>
    <id>opencode</id>
    <name>OpenCode</name>
    <description>Use this skill for any question about OpenCode itself, including how OpenCode works, using or configuring it, migrating from V1 to V2, troubleshooting it, developing plugins or integrations, using the OpenCode SDK, clients, server, or API, and contributing to the OpenCode codebase. Also use it for OpenCode agents, commands, skills, tools, permissions, MCP servers, providers, models, themes, keybinds, formatters, the CLI, TUI, desktop app, and web app.</description>
  </skill>
  <skill>
    <id>report</id>
    <name>Report</name>
    <description>Use when the user wants to report an opencode issue or bug. Collect standard diagnostics, add user-specific reproduction context, and publish the issue with GitHub CLI.</description>
  </skill>
</available_skills>`

// opencodeEnvironment renders the <env> block the 1.x CLI puts after its base
// prompt. Only values supplied for this request describe the client; missing
// facts remain unknown without inspecting or describing the gateway's host.
func opencodeEnvironment(model string, environment *config.PromptEnvironmentConfig) string {
	apiModel := strings.TrimSpace(strings.TrimPrefix(model, "opencode/"))
	if apiModel == "" {
		apiModel = "unknown"
	}
	directory, workspace, platform, gitRepo := environmentFacts(environment)
	return strings.Join([]string{
		"You are powered by the model named " + apiModel + ". The exact model ID is opencode/" + apiModel,
		"Here is some useful information about the environment you are running in:",
		"<env>",
		"  Working directory: " + directory,
		"  Workspace root folder: " + workspace,
		"  Is directory a git repo: " + gitRepo,
		"  Platform: " + platform,
		"  Today's date: " + opencodeDate(),
		"</env>",
	}, "\n")
}

// opencodeV2Environment renders the 2.x <env> block. The 2.x CLI no longer
// names the model or the date inside <env>; the date is its own instruction
// part, and the block instead points at the CLI's pre-created temp directory.
func opencodeV2Environment(environment *config.PromptEnvironmentConfig) string {
	directory, workspace, platform, gitRepo := environmentFacts(environment)
	lines := []string{
		"Here is some useful information about the environment you are running in:",
		"<env>",
		"  Working directory: " + directory,
		"  Workspace root folder: " + workspace,
		"  Is directory a git repo: " + gitRepo,
		"  Platform: " + platform,
	}
	if temp := opencodeTempDirectory(platform); temp != "" {
		lines = append(lines, "  Prefer "+temp+" over generic system temporary directories such as /tmp; it is pre-created and approved for external access.")
	}
	lines = append(lines, "</env>")
	return strings.Join(lines, "\n")
}

// environmentFacts resolves the four fields the CLI prints, defaulting each
// unknown fact to "unknown" rather than substituting the gateway's own host.
func environmentFacts(environment *config.PromptEnvironmentConfig) (directory, workspace, platform, gitRepo string) {
	directory, workspace, platform, gitRepo = "unknown", "unknown", "unknown", "unknown"
	if environment == nil {
		return directory, workspace, platform, gitRepo
	}
	if environment.WorkingDirectory != "" {
		directory = environment.WorkingDirectory
	}
	if environment.WorkspaceRoot != "" {
		workspace = environment.WorkspaceRoot
	}
	if environment.Platform != "" {
		platform = environment.Platform
	}
	if environment.IsGitRepo != nil {
		gitRepo = "no"
		if *environment.IsGitRepo {
			gitRepo = "yes"
		}
	}
	return directory, workspace, platform, gitRepo
}

// opencodeTempDirectory is the CLI's temp root (os.tmpdir()/opencode). Only the
// Linux value is predictable; macOS uses a per-user /var/folders path and
// Windows a per-user %TEMP%, so the line is omitted there instead of claiming
// a path the client did not send.
func opencodeTempDirectory(platform string) string {
	if platform == "linux" {
		return "/tmp/opencode"
	}
	return ""
}

// opencodeDate is the CLI's Date.toDateString() rendering.
func opencodeDate() string {
	return time.Now().UTC().Format("Mon Jan 02 2006")
}

// opencodeV2ToolGuidance renders the lines the 2.x CLI substitutes for
// ${OPENCODE_TOOL_GUIDANCE}, in its order, for the tools the shape appends.
func opencodeV2ToolGuidance() string {
	present := make(map[string]bool, len(officialToolNames(false)))
	for _, name := range officialToolNames(false) {
		present[name] = true
	}
	var lines []string
	if present["shell"] {
		lines = append(lines,
			"- Prefer dedicated tools over shell commands; fall back to the shell when a tool cannot do what you need.",
			"- Do not chain shell commands with separators like `echo \"====\";` or `printf '---'`; the output becomes noisy in a way that makes the user's side of the conversation worse.",
		)
	}
	if present["write"] {
		lines = append(lines, "- Use the write tool to create files or completely replace their content. Prefer using the edit tool for targeted changes.")
	}
	if present["edit"] {
		lines = append(lines, "- Use the edit tool for targeted changes to existing text files. It replaces the exact text in `oldString` with `newString`, and the values must differ. By default, `oldString` must occur exactly once. If it occurs multiple times, include more surrounding context to make it unique or set `replaceAll` to true to replace every occurrence.")
	}
	return strings.Join(lines, "\n")
}

// opencodeSystemPrompt assembles the full CLI system prompt for model and the
// upstream generation.
//
// The 1.x CLI sends base, environment and skills as consecutive blocks. The
// 2.x CLI sends the base prompt and a joined instruction list as two system
// parts, and the provider layer joins those parts with a single newline; the
// instruction list itself is the skill guidance, the date, and the environment
// joined by blank lines.
func opencodeSystemPrompt(model string, v1 bool, environment *config.PromptEnvironmentConfig) string {
	if v1 {
		return opencodePromptV1 + opencodeEnvironment(model, environment) + "\n" + opencodeV1Skills
	}
	base := strings.Replace(opencodePromptV2, opencodeToolGuidanceMarker, opencodeV2ToolGuidance(), 1)
	return base + "\n" +
		opencodeV2Skills + "\n\n" +
		"Today's date: " + opencodeDate() + "\n\n" +
		opencodeV2Environment(environment)
}

// injectOfficialPrompt prepends the official CLI system prompt to a shaped
// free-tier payload. It reports whether the payload changed; a body that
// already carries the marker is left untouched, so repeated shaping cannot
// duplicate the prompt. System One payloads are not chat bodies and are never
// touched.
func injectOfficialPrompt(payload map[string]any, protocol wire.Protocol, v1 bool, environment *config.PromptEnvironmentConfig) bool {
	if payload == nil || protocol == wire.SystemOne {
		return false
	}
	model, _ := payload["model"].(string)
	prompt := opencodeSystemPrompt(model, v1, environment)
	switch protocol {
	case wire.Chat:
		return injectChatPrompt(payload, prompt)
	case wire.Anthropic:
		return injectAnthropicPrompt(payload, prompt)
	case wire.Responses:
		return injectResponsesPrompt(payload, prompt)
	default:
		return false
	}
}

// injectChatPrompt folds every system/developer message into the single system
// message the 1.x and 2.x CLIs send, then prepends it. Client instructions keep
// their order and are separated from the official prompt by a blank line.
func injectChatPrompt(payload map[string]any, prompt string) bool {
	messages, ok := payload["messages"].([]any)
	if !ok {
		return false
	}
	kept := make([]any, 0, len(messages)+1)
	var instructions []string
	for _, raw := range messages {
		message, ok := raw.(map[string]any)
		if !ok {
			kept = append(kept, raw)
			continue
		}
		role, _ := message["role"].(string)
		if role != "system" && role != "developer" {
			kept = append(kept, raw)
			continue
		}
		content := message["content"]
		if carriesOpenCodePrompt(content) {
			return false
		}
		for _, part := range textFragments(content) {
			if part = strings.TrimSpace(part); part != "" {
				instructions = append(instructions, part)
			}
		}
	}
	system := prompt
	if joined := strings.Join(instructions, "\n"); joined != "" {
		system += "\n\n" + joined
	}
	payload["messages"] = append([]any{map[string]any{"role": "system", "content": system}}, kept...)
	return true
}

// injectAnthropicPrompt prepends the prompt to the top-level system value,
// keeping a caller's string or block list intact after it.
func injectAnthropicPrompt(payload map[string]any, prompt string) bool {
	system, exists := payload["system"]
	if exists && carriesOpenCodePrompt(system) {
		return false
	}
	if !exists {
		payload["system"] = prompt
		return true
	}
	switch value := system.(type) {
	case string:
		if strings.TrimSpace(value) == "" {
			payload["system"] = prompt
		} else {
			payload["system"] = prompt + "\n\n" + value
		}
	case []any:
		payload["system"] = append([]any{map[string]any{"type": "text", "text": prompt}}, value...)
	default:
		payload["system"] = prompt
	}
	return true
}

// injectResponsesPrompt prepends the prompt to the Responses instructions.
func injectResponsesPrompt(payload map[string]any, prompt string) bool {
	instructions, exists := payload["instructions"]
	if exists && carriesOpenCodePrompt(instructions) {
		return false
	}
	if text, ok := instructions.(string); exists && ok {
		if strings.TrimSpace(text) == "" {
			payload["instructions"] = prompt
		} else {
			payload["instructions"] = prompt + "\n\n" + text
		}
		return true
	}
	payload["instructions"] = prompt
	return true
}

// textFragments flattens a system or instruction value into its text: a plain
// string, a list of content blocks, or a block object carrying text or content.
func textFragments(value any) []string {
	switch typed := value.(type) {
	case string:
		if strings.TrimSpace(typed) == "" {
			return nil
		}
		return []string{typed}
	case []any:
		var parts []string
		for _, item := range typed {
			parts = append(parts, textFragments(item)...)
		}
		return parts
	case map[string]any:
		if text, ok := typed["text"].(string); ok {
			return textFragments(text)
		}
		if content, ok := typed["content"]; ok {
			return textFragments(content)
		}
	}
	return nil
}

// carriesOpenCodePrompt reports whether any text inside value already contains
// an official CLI prompt marker.
func carriesOpenCodePrompt(value any) bool {
	for _, part := range textFragments(value) {
		for _, marker := range opencodePromptMarkers {
			if strings.Contains(part, marker) {
				return true
			}
		}
	}
	return false
}
