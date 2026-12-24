import test from "node:test";
import assert from "node:assert/strict";
import {
  geminiToOpenAIRequest,
  openAIChunkToGemini,
  openAIResponseToGemini,
} from "./gemini.mjs";

test("geminiToOpenAIRequest maps contents, systemInstruction, and thinkingConfig cleanly", () => {
  const req = geminiToOpenAIRequest(
    "deepseek-v4.1-flash-free",
    {
      systemInstruction: { parts: [{ text: "Be concise" }] },
      contents: [
        { role: "user", parts: [{ text: "Hi" }] },
        { role: "model", parts: [{ text: "Hello" }] },
        { role: "user", parts: [{ text: "2+2?" }] },
      ],
      generationConfig: {
        temperature: 0.2,
        topP: 0.9,
        maxOutputTokens: 512,
        thinkingConfig: { thinkingBudget: 10000 },
      },
    },
    true
  );
  assert.equal(req.model, "deepseek-v4.1-flash-free");
  assert.equal(req.stream, true);
  assert.equal(req.temperature, 0.2);
  assert.equal(req.top_p, 0.9);
  assert.equal(req.max_tokens, 512);
  assert.equal(req.reasoning_effort, "max");
  assert.equal(req.messages.length, 4);
  assert.equal(req.messages[0].role, "system");
  assert.equal(req.messages[2].role, "assistant");

  const vision = geminiToOpenAIRequest("deepseek-v4.1-flash-free", {
    contents: [
      {
        role: "user",
        parts: [
          { text: "What color is this?" },
          { inlineData: { mimeType: "image/png", data: "AAAA" } },
        ],
      },
    ],
    generationConfig: { topK: 40, responseMimeType: "application/json" },
  });
  assert.deepEqual(vision.messages[0].content, [
    { type: "text", text: "What color is this?" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
  ]);
  assert.equal(vision.top_k, 40);
  assert.deepEqual(vision.response_format, { type: "json_object" });
});

test("openAIResponseToGemini and openAIChunkToGemini preserve thinking parts and usage metadata", () => {
  const gem = openAIResponseToGemini(
    {
      model: "deepseek-v4.1-flash-free",
      choices: [
        {
          message: {
            role: "assistant",
            reasoning_content: "thinking...",
            content: "4",
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    },
    "deepseek-v4.1-flash-free"
  );
  assert.deepEqual(gem.candidates[0].content.parts, [
    { text: "thinking...", thought: true },
    { text: "4" },
  ]);
  assert.equal(gem.candidates[0].finishReason, "STOP");
  assert.equal(gem.usageMetadata.thoughtsTokenCount, 3);

  const chunk = openAIChunkToGemini({
    model: "deepseek-v4.1-flash-free",
    choices: [{ delta: { reasoning_content: "step 1", content: "ok" }, finish_reason: null }],
  });
  assert.deepEqual(chunk.candidates[0].content.parts, [
    { text: "step 1", thought: true },
    { text: "ok" },
  ]);

  const hidden = openAIResponseToGemini(
    {
      model: "deepseek-v4.1-flash-free",
      choices: [{ message: { role: "assistant", reasoning_content: "secret", content: "answer" }, finish_reason: "stop" }],
    },
    "deepseek-v4.1-flash-free",
    { includeThoughts: false }
  );
  assert.deepEqual(hidden.candidates[0].content.parts, [{ text: "answer" }]);

  const withTools = geminiToOpenAIRequest("deepseek-v4.1-flash-free", {
    contents: [{ role: "user", parts: [{ text: "weather?" }] }],
    tools: [{ functionDeclarations: [{ name: "get_weather", description: "city weather", parameters: { type: "object" } }] }],
  });
  assert.equal(withTools.tools.length, 1);
  assert.equal(withTools.tools[0].function.name, "get_weather");
});
