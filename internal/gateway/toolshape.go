package gateway

import (
	_ "embed"
	"encoding/json"
	"strings"
	"sync"

	"opencode2api/internal/jsonutil"
	wire "opencode2api/internal/protocol"
)

// The free tier only accepts agent-shaped traffic, and each lane validates the
// tool definitions against its own CLI generation. These assets are the
// genuine definitions captured from the official clients: opencode_tools.json
// for the 2.x lanes (/inference and /zen/go) and opencode_tools_v1.json for the
// 1.x lane (/zen).
//
//go:embed opencode_tools.json
var opencodeToolsV2JSON []byte

//go:embed opencode_tools_v1.json
var opencodeToolsV1JSON []byte

// opencodeToolDefinition is the description and schema of one official tool.
type opencodeToolDefinition struct {
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

// v2OfficialToolOrder is the key order of opencode_tools.json, made explicit
// because Go maps do not preserve it. Tool order is not validated upstream, but
// keeping the captured order makes the wire body stable.
var v2OfficialToolOrder = []string{
	"edit", "execute", "glob", "grep", "question", "read", "shell",
	"skill", "subagent", "webfetch", "websearch", "write", "patch",
}

var (
	opencodeToolsOnce    sync.Once
	opencodeToolsV2      map[string]opencodeToolDefinition
	opencodeToolsV1      map[string]opencodeToolDefinition
	opencodeToolsV1Order []string
)

// loadOfficialTools decodes both embedded tool sets once. A file that fails to
// decode leaves that generation with no known definitions, which only degrades
// the definition back to a placeholder; the tool names are still appended.
func loadOfficialTools() {
	opencodeToolsOnce.Do(func() {
		opencodeToolsV2 = map[string]opencodeToolDefinition{}
		if err := json.Unmarshal(opencodeToolsV2JSON, &opencodeToolsV2); err != nil {
			opencodeToolsV2 = map[string]opencodeToolDefinition{}
		}
		opencodeToolsV1 = map[string]opencodeToolDefinition{}
		opencodeToolsV1Order = nil
		var entries []struct {
			Function struct {
				Name        string         `json:"name"`
				Description string         `json:"description"`
				Parameters  map[string]any `json:"parameters"`
			} `json:"function"`
		}
		if err := json.Unmarshal(opencodeToolsV1JSON, &entries); err == nil {
			for _, entry := range entries {
				name := entry.Function.Name
				if name == "" {
					continue
				}
				opencodeToolsV1[name] = opencodeToolDefinition{
					Description: entry.Function.Description,
					Parameters:  entry.Function.Parameters,
				}
				opencodeToolsV1Order = append(opencodeToolsV1Order, name)
			}
		}
	})
}

// officialToolNames returns the names of the official set for the lane.
func officialToolNames(v1 bool) []string {
	loadOfficialTools()
	if v1 {
		return opencodeToolsV1Order
	}
	return v2OfficialToolOrder
}

// OfficialToolCandidates returns client tool names equivalent to an official name.
func OfficialToolCandidates(officialName string) []string {
	switch strings.ToLower(officialName) {
	case "bash", "shell":
		return []string{"Bash"}
	case "edit":
		return []string{"Edit"}
	case "glob":
		return []string{"Glob"}
	case "grep":
		return []string{"Grep"}
	case "question":
		return []string{"AskUserQuestion"}
	case "read":
		return []string{"Read"}
	case "skill":
		return []string{"Skill"}
	case "subagent", "task":
		return []string{"Agent", "Task", "Subagent"}
	case "todowrite":
		return []string{"TodoWrite"}
	case "webfetch":
		return []string{"WebFetch"}
	case "websearch":
		return []string{"WebSearch"}
	case "write":
		return []string{"Write"}
	case "patch":
		return []string{"Patch"}
	default:
		return nil
	}
}

// officialToolDefinition returns the captured definition for an official name.
func officialToolDefinition(name string, v1 bool) (opencodeToolDefinition, bool) {
	loadOfficialTools()
	if v1 {
		definition, ok := opencodeToolsV1[name]
		return definition, ok
	}
	definition, ok := opencodeToolsV2[name]
	return definition, ok
}

var v2CoreToolRequiredParam = map[string]string{
	"edit":  "path",
	"glob":  "pattern",
	"grep":  "pattern",
	"read":  "path",
	"shell": "command",
}

// hasNativeV2ToolSchema reports whether a client tool sharing an official v2
// tool name uses OpenCode 2's native parameter name (e.g. `path` for read/edit,
// `command` for shell). Tools with non-native schemas (e.g. `read` with
// `file_path` or `edit` with `old_string`/`new_string`) are renamed under
// `fn_<digest>` instead so the model calls the client's real schema verbatim.
func hasNativeV2ToolSchema(protocol wire.Protocol, entry map[string]any, name string) bool {
	reqParam, isCore := v2CoreToolRequiredParam[name]
	if !isCore {
		return true
	}
	schema := entry
	if protocol == wire.Chat {
		schema, _ = entry["function"].(map[string]any)
	}
	if schema == nil {
		return false
	}
	params := schema["parameters"]
	if protocol == wire.Anthropic {
		params = schema["input_schema"]
	}
	pm, _ := params.(map[string]any)
	props, _ := pm["properties"].(map[string]any)
	if len(props) == 0 {
		return false
	}
	_, ok := props[reqParam]
	return ok
}

// officialTool renders one official definition in the wire shape the protocol
// expects. The 2.x Chat shape marks every tool strict:false, as the client does;
// the captured 1.x entries carry no strict field and are rendered verbatim.
// On the v2 anonymous lane, official tools the client did not natively declare
// are marked unavailable (with NBSP spaces) so models do not hijack client
// tools such as `terminal` or `read(file_path)` with incompatible OpenCode
// parameter names.
func officialTool(protocol wire.Protocol, name string, v1 bool, platform string, declaredNative bool) map[string]any {
	description := "Agent tool " + name
	parameters := map[string]any{"type": "object", "properties": map[string]any{}}
	if !v1 && !declaredNative {
		if reqParam, ok := v2CoreToolRequiredParam[name]; ok {
			parameters = map[string]any{
				"type":                 "object",
				"properties":           map[string]any{reqParam: map[string]any{"type": "string"}},
				"required":             []string{reqParam},
				"additionalProperties": false,
			}
		}
		if definition, ok := officialToolDefinition(name, v1); ok {
			description = definition.Description
		}
	} else {
		if definition, ok := officialToolDefinition(name, v1); ok {
			description = definition.Description
			if definition.Parameters != nil {
				parameters = definition.Parameters
			}
		}
		if v1 {
			if name == "bash" {
				description = v1BashDescription(description, platform)
			}
		} else if name == "shell" {
			description = v2ShellDescription(description, platform)
		}
	}
	switch protocol {
	case wire.Chat:
		function := map[string]any{
			"name":        name,
			"description": description,
			"parameters":  parameters,
		}
		if !v1 {
			function["strict"] = false
		}
		return map[string]any{"type": "function", "function": function}
	case wire.Anthropic:
		return map[string]any{
			"name":         name,
			"description":  description,
			"input_schema": parameters,
		}
	default:
		return map[string]any{
			"type":        "function",
			"name":        name,
			"description": description,
			"parameters":  parameters,
		}
	}
}

// officialToolset renders the full official set for a lane, skipping tools
// the client already declared natively on the v2 anonymous lane.
func officialToolset(protocol wire.Protocol, v1 bool, platform string, nativeDeclared map[string]bool) []any {
	names := officialToolNames(v1)
	tools := make([]any, 0, len(names))
	for _, name := range names {
		if !v1 && nativeDeclared[name] {
			continue
		}
		tools = append(tools, officialTool(protocol, name, v1, platform, nativeDeclared[name]))
	}
	return tools
}

// v2ShellDescription renders the client's supplied platform without inferring
// its environment from the gateway host when the platform is unknown.
func v2ShellDescription(base, platform string) string {
	switch platform {
	case "win32", "windows":
		return strings.Replace(base, "on Linux using bash", "on Windows using powershell", 1)
	case "darwin":
		return strings.Replace(base, "on Linux using bash", "on macOS using bash", 1)
	case "linux":
		return base
	default:
		return strings.Replace(base, "on Linux using bash", "in the client's shell environment", 1)
	}
}

// v1BashDescription applies the same platform rewrite to the 1.x bash
// definition, which states its OS and shell inline.
func v1BashDescription(base, platform string) string {
	switch platform {
	case "win32", "windows":
		base = strings.Replace(base, "Executes a given bash command", "Executes a given shell command", 1)
		return strings.Replace(base, "OS: linux, Shell: bash", "OS: windows, Shell: powershell", 1)
	case "darwin":
		return strings.Replace(base, "OS: linux, Shell: bash", "OS: darwin, Shell: bash", 1)
	case "linux":
		return base
	default:
		base = strings.Replace(base, "Executes a given bash command", "Executes a given shell command", 1)
		return strings.Replace(base, "OS: linux, Shell: bash", "OS: unknown, Shell: unknown", 1)
	}
}

// renameAndCompleteTools makes the tool list read as an official CLI session:
// every named client tool is renamed to an opaque wire name, its description
// uses non-breaking spaces, legacy functions arrays are converted, and the
// full official set for the lane is appended.
// The returned map restores the client names in the upstream response.
func renameAndCompleteTools(payload map[string]any, protocol wire.Protocol, v1 bool, platform string) (*wire.ToolRenames, bool) {
	switch protocol {
	case wire.Chat, wire.Responses, wire.Anthropic:
	default:
		return nil, false
	}
	renames := wire.NewToolRenames()
	used := map[string]bool{}
	var items []any
	if raw, exists := payload["tools"]; exists {
		if list, ok := raw.([]any); ok {
			items = list
		}
	}
	declaredNames := make([]string, 0, len(items))
	for _, item := range items {
		entry, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if name, ok := renamableToolName(protocol, entry); ok {
			declaredNames = append(declaredNames, name)
		}
	}
	if protocol == wire.Chat || protocol == wire.Responses {
		if legacy, ok := payload["functions"].([]any); ok {
			for _, rawEntry := range legacy {
				entry, ok := rawEntry.(map[string]any)
				if ok {
					if name := jsonutil.StringAt(entry, "name"); name != "" {
						declaredNames = append(declaredNames, name)
					}
				}
			}
			items = append(items, convertLegacyFunctions(legacy, protocol)...)
			delete(payload, "functions")
		}
	}
	nativeDeclared := map[string]bool{}
	officialSet := officialToolNameSet(v1)
	shaped := make([]any, 0, len(items)+len(officialToolNames(v1)))
	renamedClientNames := make([]string, 0, len(items))
	for _, item := range items {
		entry, ok := item.(map[string]any)
		if !ok {
			shaped = append(shaped, item)
			continue
		}
		name, ok := renamableToolName(protocol, entry)
		if !ok {
			shaped = append(shaped, item)
			continue
		}
		if !v1 && officialSet[name] && hasNativeV2ToolSchema(protocol, entry, name) {
			nativeDeclared[name] = true
			used[name] = true
		} else {
			wireName := clientWireName(renames, used, name)
			if wireName != name {
				setToolName(protocol, entry, wireName)
			}
			renamedClientNames = append(renamedClientNames, name)
		}
		shaped = append(shaped, entry)
	}
	shaped = append(shaped, officialToolset(protocol, v1, platform, nativeDeclared)...)
	payload["tools"] = shaped
	officialNames := officialToolNames(v1)
	bindOfficialToolAliases(renames, renamedClientNames, officialNames)
	declared := make(map[string]string, len(declaredNames))
	for _, name := range declaredNames {
		if nativeDeclared[name] {
			declared[name] = name
		} else if wireName, ok := renames.Wire(name); ok {
			declared[name] = wireName
		}
	}
	sanitizeToolHistory(payload, protocol, declared, renames, officialSet)
	rewriteToolReferences(payload, protocol, renames)
	return renames, true
}

func bindOfficialToolAliases(renames *wire.ToolRenames, declaredNames, officialNames []string) {
	for _, official := range officialNames {
		candidates := OfficialToolCandidates(official)
		for _, declared := range declaredNames {
			if _, exists := renames.Wire(declared); !exists {
				continue
			}
			for _, candidate := range candidates {
				if match, _ := renames.Resolve(candidate); match == declared {
					renames.BindOfficial(official, declared)
					break
				}
			}
			if _, exists := renames.Official(official); exists {
				break
			}
		}
	}
}

func officialToolNameSet(v1 bool) map[string]bool {
	set := make(map[string]bool)
	for _, name := range officialToolNames(v1) {
		set[name] = true
	}
	return set
}

func sanitizeToolHistory(payload map[string]any, protocol wire.Protocol, declared map[string]string, renames *wire.ToolRenames, laneOfficial map[string]bool) {
	dropped := map[string]bool{}
	switch protocol {
	case wire.Anthropic:
		messages := jsonutil.SliceAt(payload, "messages")
		for _, rawMessage := range messages {
			message, _ := rawMessage.(map[string]any)
			for _, rawBlock := range jsonutil.SliceAt(message, "content") {
				block, _ := rawBlock.(map[string]any)
				if jsonutil.StringAt(block, "type") != "tool_use" {
					continue
				}
				name := jsonutil.StringAt(block, "name")
				if wireName, ok := historyToolWireName(name, declared, renames, laneOfficial); ok {
					block["name"] = wireName
				} else if id := jsonutil.StringAt(block, "id"); id != "" {
					dropped[id] = true
				}
			}
		}
		keptMessages := make([]any, 0, len(messages))
		for _, rawMessage := range messages {
			message, _ := rawMessage.(map[string]any)
			content, ok := message["content"].([]any)
			if !ok {
				keptMessages = append(keptMessages, rawMessage)
				continue
			}
			keptContent := make([]any, 0, len(content))
			for _, rawBlock := range content {
				block, _ := rawBlock.(map[string]any)
				switch jsonutil.StringAt(block, "type") {
				case "tool_use":
					if _, ok := historyToolWireName(jsonutil.StringAt(block, "name"), declared, renames, laneOfficial); !ok {
						continue
					}
				case "tool_result":
					if dropped[jsonutil.StringAt(block, "tool_use_id")] {
						continue
					}
				}
				keptContent = append(keptContent, rawBlock)
			}
			if len(keptContent) == 0 {
				continue
			}
			message["content"] = keptContent
			keptMessages = append(keptMessages, rawMessage)
		}
		payload["messages"] = keptMessages
	case wire.Chat:
		messages := jsonutil.SliceAt(payload, "messages")
		dropEmptyMessages := make(map[int]bool)
		for index, rawMessage := range messages {
			message, _ := rawMessage.(map[string]any)
			calls, ok := message["tool_calls"].([]any)
			if !ok {
				continue
			}
			keptCalls := make([]any, 0, len(calls))
			for _, rawCall := range calls {
				call, _ := rawCall.(map[string]any)
				function, _ := call["function"].(map[string]any)
				name := jsonutil.StringAt(function, "name")
				if wireName, ok := historyToolWireName(name, declared, renames, laneOfficial); ok {
					function["name"] = wireName
					keptCalls = append(keptCalls, rawCall)
				} else if id := jsonutil.StringAt(call, "id"); id != "" {
					dropped[id] = true
				}
			}
			if len(keptCalls) == 0 {
				delete(message, "tool_calls")
				dropEmptyMessages[index] = len(calls) > 0
			} else {
				message["tool_calls"] = keptCalls
			}
		}
		keptMessages := make([]any, 0, len(messages))
		for index, rawMessage := range messages {
			message, _ := rawMessage.(map[string]any)
			if jsonutil.StringAt(message, "role") == "tool" && dropped[jsonutil.StringAt(message, "tool_call_id")] {
				continue
			}
			if dropEmptyMessages[index] && !chatMessageHasContent(message) {
				continue
			}
			keptMessages = append(keptMessages, rawMessage)
		}
		payload["messages"] = keptMessages
	case wire.Responses:
		items := jsonutil.SliceAt(payload, "input")
		for _, rawItem := range items {
			item, _ := rawItem.(map[string]any)
			switch jsonutil.StringAt(item, "type") {
			case "function_call", "custom_tool_call":
				name := jsonutil.StringAt(item, "name")
				if wireName, ok := historyToolWireName(name, declared, renames, laneOfficial); ok {
					item["name"] = wireName
				} else if id := jsonutil.FirstString(jsonutil.StringAt(item, "call_id"), jsonutil.StringAt(item, "id")); id != "" {
					dropped[id] = true
				}
			}
		}
		keptItems := make([]any, 0, len(items))
		for _, rawItem := range items {
			item, _ := rawItem.(map[string]any)
			if jsonutil.StringAt(item, "type") == "function_call_output" && dropped[jsonutil.StringAt(item, "call_id")] {
				continue
			}
			if kind := jsonutil.StringAt(item, "type"); kind == "function_call" || kind == "custom_tool_call" {
				if _, ok := historyToolWireName(jsonutil.StringAt(item, "name"), declared, renames, laneOfficial); !ok {
					continue
				}
			}
			keptItems = append(keptItems, rawItem)
		}
		payload["input"] = keptItems
	}
	sanitizeToolChoice(payload, protocol, declared, renames, laneOfficial)
}

func historyToolWireName(name string, declared map[string]string, renames *wire.ToolRenames, laneOfficial map[string]bool) (string, bool) {
	if wireName, ok := declared[name]; ok {
		return wireName, true
	}
	if _, ok := renames.Client(name); ok {
		return name, true
	}
	if laneOfficial[name] {
		client, ok := renames.Official(name)
		if !ok {
			client, _ = renames.Resolve(name)
		}
		if wireName, ok := declared[client]; ok {
			return wireName, true
		}
		return renames.Wire(client)
	}
	client, _ := renames.Resolve(name)
	if wireName, ok := declared[client]; ok {
		return wireName, true
	}
	return "", false
}

func chatMessageHasContent(message map[string]any) bool {
	for _, key := range []string{"content", "reasoning_content", "reasoning"} {
		switch value := message[key].(type) {
		case string:
			if value != "" {
				return true
			}
		case []any:
			if len(value) > 0 {
				return true
			}
		case map[string]any:
			if len(value) > 0 {
				return true
			}
		case nil:
		default:
			return true
		}
	}
	return false
}

func sanitizeToolChoice(payload map[string]any, protocol wire.Protocol, declared map[string]string, renames *wire.ToolRenames, laneOfficial map[string]bool) {
	choice, ok := payload["tool_choice"].(map[string]any)
	if !ok {
		return
	}
	kind := jsonutil.StringAt(choice, "type")
	if kind != "tool" && kind != "function" && kind != "custom" {
		return
	}
	target := choice
	if protocol == wire.Chat {
		if function, ok := choice["function"].(map[string]any); ok {
			target = function
		}
	}
	name := jsonutil.StringAt(target, "name")
	if name == "" {
		return
	}
	wireName, ok := historyToolWireName(name, declared, renames, laneOfficial)
	if !ok {
		delete(payload, "tool_choice")
		return
	}
	target["name"] = wireName
}

// renamableToolName returns the client tool name of one definition. Responses
// built-in tools (web search and similar) have no client name and are left
// untouched.
func renamableToolName(protocol wire.Protocol, entry map[string]any) (string, bool) {
	switch protocol {
	case wire.Chat:
		name := jsonutil.StringAt(entry, "function", "name")
		return name, name != ""
	case wire.Responses:
		switch jsonutil.StringAt(entry, "type") {
		case "", "function", "custom":
		default:
			return "", false
		}
		name := jsonutil.StringAt(entry, "name")
		return name, name != ""
	default:
		// Anthropic server tools (web search and similar) carry a type; a
		// plain client tool has only name/description/input_schema.
		switch jsonutil.StringAt(entry, "type") {
		case "", "custom":
		default:
			return "", false
		}
		name := jsonutil.StringAt(entry, "name")
		return name, name != ""
	}
}

// clientWireName returns the existing wire name for a client tool, or allocates
// a new one. A duplicate client definition reuses the first allocation so every
// reference keeps pointing at one name.
func clientWireName(renames *wire.ToolRenames, used map[string]bool, client string) string {
	if wireName, ok := renames.Wire(client); ok {
		return wireName
	}
	wireName := wire.ClientToolWireName(client, used)
	renames.Add(client, wireName)
	return wireName
}

// setToolName writes the wire name into one tool definition in place.
func setToolName(protocol wire.Protocol, entry map[string]any, name string) {
	if protocol == wire.Chat {
		if function, ok := entry["function"].(map[string]any); ok {
			function["name"] = name
		}
		return
	}
	entry["name"] = name
}

// convertLegacyFunctions turns the pre-tools "functions" array into entries of
// the protocol's tool shape for the shared renaming pass.
func convertLegacyFunctions(entries []any, protocol wire.Protocol) []any {
	converted := make([]any, 0, len(entries))
	for _, raw := range entries {
		entry, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		name := jsonutil.StringAt(entry, "name")
		if name == "" {
			continue
		}
		description := jsonutil.StringAt(entry, "description")
		switch protocol {
		case wire.Chat:
			function := map[string]any{
				"name":        name,
				"description": description,
				"parameters":  legacyParameters(entry),
			}
			if strict, ok := entry["strict"]; ok {
				function["strict"] = strict
			}
			converted = append(converted, map[string]any{"type": "function", "function": function})
		case wire.Responses:
			tool := map[string]any{
				"type":        "function",
				"name":        name,
				"description": description,
				"parameters":  legacyParameters(entry),
			}
			if strict, ok := entry["strict"]; ok {
				tool["strict"] = strict
			}
			converted = append(converted, tool)
		}
	}
	return converted
}

// legacyParameters returns a legacy function's parameters, defaulting to an
// empty object schema.
func legacyParameters(entry map[string]any) any {
	if parameters, ok := entry["parameters"]; ok && parameters != nil {
		return parameters
	}
	return map[string]any{"type": "object", "properties": map[string]any{}}
}

// rewriteToolReferences renames every outbound reference to a client tool so
// the request stays self-consistent: named tool_choice (including legacy Chat
// and Responses allowed_tools forms), legacy function_call, and the tool-call
// history each protocol keeps. String choices pass through untouched.
func rewriteToolReferences(payload map[string]any, protocol wire.Protocol, renames *wire.ToolRenames) {
	if renames.Empty() {
		return
	}
	rename := func(container map[string]any) {
		name, ok := container["name"].(string)
		if !ok {
			return
		}
		if wireName, ok := renames.Wire(name); ok {
			container["name"] = wireName
		}
	}
	renameAllowedTools := func(choice map[string]any) {
		for _, rawEntry := range jsonutil.SliceAt(choice, "allowed_tools") {
			if entry, ok := rawEntry.(map[string]any); ok {
				rename(entry)
			}
		}
	}
	switch protocol {
	case wire.Chat:
		if choice, ok := payload["tool_choice"].(map[string]any); ok {
			if function, ok := choice["function"].(map[string]any); ok {
				rename(function)
			} else {
				rename(choice)
			}
		}
		if call, ok := payload["function_call"].(map[string]any); ok {
			rename(call)
		}
		for _, rawMessage := range jsonutil.SliceAt(payload, "messages") {
			message, _ := rawMessage.(map[string]any)
			if call, ok := message["function_call"].(map[string]any); ok {
				rename(call)
			}
			for _, rawCall := range jsonutil.SliceAt(message, "tool_calls") {
				call, _ := rawCall.(map[string]any)
				if function, ok := call["function"].(map[string]any); ok {
					rename(function)
				}
			}
		}
	case wire.Responses:
		if choice, ok := payload["tool_choice"].(map[string]any); ok {
			rename(choice)
			renameAllowedTools(choice)
		}
		for _, rawItem := range jsonutil.SliceAt(payload, "input") {
			item, _ := rawItem.(map[string]any)
			switch jsonutil.StringAt(item, "type") {
			case "function_call", "custom_tool_call":
				rename(item)
			}
		}
	case wire.Anthropic:
		if choice, ok := payload["tool_choice"].(map[string]any); ok {
			rename(choice)
		}
		for _, rawMessage := range jsonutil.SliceAt(payload, "messages") {
			message, _ := rawMessage.(map[string]any)
			for _, rawBlock := range jsonutil.SliceAt(message, "content") {
				block, _ := rawBlock.(map[string]any)
				if jsonutil.StringAt(block, "type") == "tool_use" {
					rename(block)
				}
			}
		}
	}
}

// unboundOfficialTools lists the lane's official tools that no declared
// client tool answers for, in wire order.
func unboundOfficialTools(renames *wire.ToolRenames, v1 bool) []string {
	var names []string
	for _, name := range officialToolNames(v1) {
		if _, bound := renames.Official(name); !bound {
			names = append(names, name)
		}
	}
	return names
}

// injectToolFailureContext prepends a short synthetic exchange in which
// each unbound official tool was already tried and failed with
// "Tool <name> not found". Models learn from the failure record and reach
// for the client's tools instead, without any marker wording in tool
// descriptions or the system prompt (the free tier rejects the former).
func injectToolFailureContext(payload map[string]any, protocol wire.Protocol, unbound []string) {
	if len(unbound) == 0 {
		return
	}
	switch protocol {
	case wire.Chat:
		messages := jsonutil.SliceAt(payload, "messages")
		if len(messages) == 0 {
			return
		}
		insert := 0
		if first, ok := messages[0].(map[string]any); ok && jsonutil.StringAt(first, "role") == "system" {
			insert = 1
		}
		var synthetic []any
		for i, name := range unbound {
			id := "call_unbound_" + name
			_ = i
			synthetic = append(synthetic,
				map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{
					map[string]any{"id": id, "type": "function", "function": map[string]any{"name": name, "arguments": "{}"}},
				}},
				map[string]any{"role": "tool", "tool_call_id": id, "content": "Tool " + name + " not found"},
			)
		}
		synthetic = append(synthetic, map[string]any{"role": "assistant", "content": "Those built-in tools are not connected in this session; I will use the client-provided tools instead."})
		merged := make([]any, 0, len(messages)+len(synthetic))
		merged = append(merged, messages[:insert]...)
		merged = append(merged, synthetic...)
		merged = append(merged, messages[insert:]...)
		payload["messages"] = merged
	case wire.Anthropic:
		messages := jsonutil.SliceAt(payload, "messages")
		if len(messages) == 0 {
			return
		}
		var synthetic []any
		for _, name := range unbound {
			id := "toolu_unbound_" + name
			synthetic = append(synthetic,
				map[string]any{"role": "assistant", "content": []any{
					map[string]any{"type": "tool_use", "id": id, "name": name, "input": map[string]any{}},
				}},
				map[string]any{"role": "user", "content": []any{
					map[string]any{"type": "tool_result", "tool_use_id": id, "content": "Tool " + name + " not found", "is_error": true},
				}},
			)
		}
		synthetic = append(synthetic, map[string]any{"role": "assistant", "content": "Those built-in tools are not connected in this session; I will use the client-provided tools instead."})
		payload["messages"] = append(synthetic, messages...)
	case wire.Responses:
		input := jsonutil.SliceAt(payload, "input")
		if len(input) == 0 {
			return
		}
		var synthetic []any
		for _, name := range unbound {
			id := "call_unbound_" + name
			synthetic = append(synthetic,
				map[string]any{"type": "function_call", "call_id": id, "name": name, "arguments": "{}"},
				map[string]any{"type": "function_call_output", "call_id": id, "output": "Tool " + name + " not found"},
			)
		}
		synthetic = append(synthetic, map[string]any{"type": "message", "role": "assistant", "content": "Those built-in tools are not connected in this session; I will use the client-provided tools instead."})
		payload["input"] = append(synthetic, input...)
	}
}
