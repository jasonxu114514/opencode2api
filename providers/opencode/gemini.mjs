export function geminiToOpenAIRequest(model, geminiBody, stream = false) {
  if (!geminiBody || typeof geminiBody !== "object") {
    throw Object.assign(new Error("Gemini request body must be a JSON object"), { statusCode: 400 });
  }
  const contents = Array.isArray(geminiBody.contents) ? geminiBody.contents : [];
  if (contents.length === 0) {
    throw Object.assign(new Error("contents must be a non-empty array"), { statusCode: 400 });
  }

  const messages = [];
  const sysInst = geminiBody.systemInstruction || geminiBody.system_instruction;
  if (sysInst) {
    const sysParts = Array.isArray(sysInst.parts)
      ? sysInst.parts.map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean)
      : typeof sysInst === "string"
        ? [sysInst]
        : [];
    if (sysParts.length > 0) {
      messages.push({ role: "system", content: sysParts.join("\n") });
    }
  }

  for (const item of contents) {
    if (!item || typeof item !== "object") continue;
    const role = item.role === "model" ? "assistant" : item.role === "system" ? "system" : "user";
    const parts = Array.isArray(item.parts) ? item.parts : [];
    const textChunks = [];
    const toolCalls = [];
    const toolResponses = [];

    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") {
        textChunks.push({ type: "text", text: part.text });
      } else if (part.inlineData?.data && part.inlineData?.mimeType) {
        textChunks.push({
          type: "image_url",
          image_url: {
            url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`,
          },
        });
      } else if (part.inline_data?.data && part.inline_data?.mime_type) {
        textChunks.push({
          type: "image_url",
          image_url: {
            url: `data:${part.inline_data.mime_type};base64,${part.inline_data.data}`,
          },
        });
      } else if (part.fileData?.fileUri) {
        textChunks.push({
          type: "image_url",
          image_url: { url: String(part.fileData.fileUri) },
        });
      } else if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id || `call_${toolCalls.length + 1}`,
          type: "function",
          function: {
            name: String(part.functionCall.name || ""),
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        });
      } else if (part.functionResponse) {
        toolResponses.push({
          role: "tool",
          tool_call_id: part.functionResponse.id || `call_${toolResponses.length + 1}`,
          name: String(part.functionResponse.name || ""),
          content: JSON.stringify(part.functionResponse.response ?? {}),
        });
      }
    }

    const collapseParts = (arr) => {
      if (arr.every((p) => p.type === "text")) {
        return arr.map((p) => p.text).join("\n");
      }
      return arr;
    };

    if (toolResponses.length > 0) {
      for (const tr of toolResponses) messages.push(tr);
      if (textChunks.length > 0) {
        messages.push({ role: "user", content: collapseParts(textChunks) });
      }
    } else if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: textChunks.length > 0 ? collapseParts(textChunks) : null,
        tool_calls: toolCalls,
      });
    } else if (textChunks.length > 0) {
      messages.push({ role, content: collapseParts(textChunks) });
    }
  }

  if (messages.length === 0) {
    throw Object.assign(new Error("contents yielded no valid messages"), { statusCode: 400 });
  }

  const out = {
    model,
    messages,
    stream: Boolean(stream),
  };

  const gen = geminiBody.generationConfig || geminiBody.generation_config || {};
  if (typeof gen.temperature === "number") out.temperature = gen.temperature;
  if (typeof gen.topP === "number") out.top_p = gen.topP;
  if (typeof gen.topK === "number" && Number.isInteger(gen.topK) && gen.topK > 0) {
    out.top_k = gen.topK;
  }
  if (typeof gen.maxOutputTokens === "number" && gen.maxOutputTokens > 0) {
    out.max_tokens = Math.floor(gen.maxOutputTokens);
  }
  if (Array.isArray(gen.stopSequences) && gen.stopSequences.length > 0) {
    out.stop = gen.stopSequences;
  }
  if (gen.responseMimeType === "application/json") {
    out.response_format = gen.responseSchema
      ? { type: "json_schema", json_schema: { name: "response", schema: gen.responseSchema } }
      : { type: "json_object" };
  }
  const thinking = gen.thinkingConfig || gen.thinking_config;
  if (thinking && typeof thinking === "object") {
    const budget = Number(thinking.thinkingBudget ?? thinking.thinking_budget);
    const level = typeof thinking.thinkingLevel === "string" ? thinking.thinkingLevel.toLowerCase() : "";
    if (level && ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(level)) {
      out.reasoning_effort = level;
    } else if (Number.isFinite(budget)) {
      if (budget <= 0) out.reasoning_effort = "none";
      else if (budget <= 2048) out.reasoning_effort = "low";
      else if (budget <= 8192) out.reasoning_effort = "high";
      else out.reasoning_effort = "max";
    } else if (thinking.includeThoughts === true) {
      out.reasoning_effort = "max";
    }
  }

  if (Array.isArray(geminiBody.tools)) {
    const openaiTools = [];
    for (const toolGroup of geminiBody.tools) {
      const decls = Array.isArray(toolGroup?.functionDeclarations)
        ? toolGroup.functionDeclarations
        : [];
      for (const decl of decls) {
        if (!decl?.name) continue;
        openaiTools.push({
          type: "function",
          function: {
            name: String(decl.name),
            description: decl.description ? String(decl.description) : undefined,
            parameters: decl.parameters || { type: "object", properties: {} },
          },
        });
      }
    }
    if (openaiTools.length > 0) out.tools = openaiTools;
  }

  return out;
}

function mapFinishReason(openaiReason) {
  switch (openaiReason) {
    case "stop":
    case "tool_calls":
      return "STOP";
    case "length":
      return "MAX_TOKENS";
    case "content_filter":
      return "SAFETY";
    default:
      return undefined;
  }
}

function mapUsageMetadata(usage) {
  if (!usage || typeof usage !== "object") return undefined;
  const promptTokenCount = Number(usage.prompt_tokens ?? 0);
  const candidatesTokenCount = Number(usage.completion_tokens ?? 0);
  const totalTokenCount = Number(usage.total_tokens ?? promptTokenCount + candidatesTokenCount);
  const out = { promptTokenCount, candidatesTokenCount, totalTokenCount };
  const thoughts = Number(usage.completion_tokens_details?.reasoning_tokens ?? 0);
  if (thoughts > 0) out.thoughtsTokenCount = thoughts;
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? 0);
  if (cached > 0) out.cachedContentTokenCount = cached;
  return out;
}

export function openAIResponseToGemini(openaiJson, modelName = "", options = {}) {
  const includeThoughts = options.includeThoughts !== false;
  const choice = Array.isArray(openaiJson?.choices) ? openaiJson.choices[0] : null;
  const msg = choice?.message || {};
  const parts = [];
  if (includeThoughts && typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
    parts.push({ text: msg.reasoning_content, thought: true });
  }
  if (typeof msg.content === "string" && msg.content.length > 0) {
    parts.push({ text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let args = {};
      try {
        args = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {}
      parts.push({
        functionCall: {
          name: tc?.function?.name || "",
          args,
        },
      });
    }
  }
  if (parts.length === 0) parts.push({ text: "" });

  const candidate = {
    content: { role: "model", parts },
    index: 0,
  };
  const finishReason = mapFinishReason(choice?.finish_reason);
  if (finishReason) candidate.finishReason = finishReason;

  const out = {
    candidates: [candidate],
    modelVersion: openaiJson?.model || modelName || undefined,
  };
  const usageMetadata = mapUsageMetadata(openaiJson?.usage);
  if (usageMetadata) out.usageMetadata = usageMetadata;
  return out;
}

export function openAIChunkToGemini(chunkJson, modelName = "", options = {}) {
  const includeThoughts = options.includeThoughts !== false;
  const choice = Array.isArray(chunkJson?.choices) ? chunkJson.choices[0] : null;
  const delta = choice?.delta || {};
  const parts = [];
  if (includeThoughts && typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
    parts.push({ text: delta.reasoning_content, thought: true });
  }
  if (typeof delta.content === "string" && delta.content.length > 0) {
    parts.push({ text: delta.content });
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      if (tc?.function?.name) {
        let args = {};
        try {
          args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
        } catch {}
        parts.push({ functionCall: { name: tc.function.name, args } });
      }
    }
  }
  const finishReason = mapFinishReason(choice?.finish_reason);
  const usageMetadata = mapUsageMetadata(chunkJson?.usage);
  if (parts.length === 0 && !finishReason && !usageMetadata) return null;

  const candidate = {
    content: { role: "model", parts },
    index: 0,
  };
  if (finishReason) candidate.finishReason = finishReason;

  const out = {
    candidates: [candidate],
    modelVersion: chunkJson?.model || modelName || undefined,
  };
  if (usageMetadata) out.usageMetadata = usageMetadata;
  return out;
}
