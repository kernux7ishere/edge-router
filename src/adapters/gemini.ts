import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
} from "@/types/openai";

function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "OBJECT", properties: {} };
  }
  const src = schema as Record<string, unknown>;
  const allowed = ["type", "description", "properties", "required", "items", "enum", "nullable", "format"];
  const clean: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!(key in src)) continue;
    const val = src[key];
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(val as Record<string, unknown>)) {
        props[propName] = sanitizeGeminiSchema(propSchema);
      }
      clean[key] = props;
    } else if (key === "items" && val && typeof val === "object") {
      clean[key] = sanitizeGeminiSchema(val);
    } else {
      clean[key] = val;
    }
  }
  if (!clean.type && clean.properties) {
    clean.type = "OBJECT";
  }
  return Object.keys(clean).length > 0 ? clean : { type: "OBJECT", properties: {} };
}

export function formatOpenAIToGemini(request: ChatCompletionRequest): Record<string, unknown> {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  let systemText = "";
  // OpenAI `tool` messages only carry `tool_call_id`; Gemini requires the
  // functionResponse name to match the originating functionCall name.
  const toolNamesById = new Map<string, string>();

  for (const msg of request.messages) {
    if (msg.role === "system") {
      const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
      systemText += (systemText ? "\n\n" : "") + text;
      continue;
    }

    const geminiRole = msg.role === "assistant" ? "model" : "user";
    const parts: Array<Record<string, unknown>> = [];

    if (msg.role === "tool") {
      const toolName = msg.name || toolNamesById.get(msg.tool_call_id || "") || "function";
      const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      parts.push({ functionResponse: { name: toolName, response: { content } } });
      contents.push({ role: geminiRole, parts });
      continue;
    }

    if (typeof msg.content === "string") {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === "text") {
          parts.push({ text: part.text });
        } else if (part.type === "image_url") {
          const url = part.image_url.url;
          if (url.startsWith("data:")) {
            const [mimePart, base64Data] = url.split(";base64,");
            const mimeType = mimePart.replace("data:", "");
            parts.push({
              inlineData: {
                mimeType,
                data: base64Data,
              },
            });
          }
        }
      }
    }

    if (msg.tool_calls && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        if (tc.id) toolNamesById.set(tc.id, tc.function.name);
        let args = {};
        try {
          args = JSON.parse(tc.function.arguments);
        } catch {}
        parts.push({
          functionCall: {
            name: tc.function.name,
            args,
          },
        });
      }
    }

    if (parts.length > 0) {
      contents.push({ role: geminiRole, parts });
    }
  }

  const payload: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: request.temperature ?? 0.7,
      topP: request.top_p ?? 0.95,
      maxOutputTokens: request.max_tokens ?? request.max_completion_tokens ?? 8192,
    },
  };

  if (systemText) {
    payload.systemInstruction = {
      parts: [{ text: systemText }],
    };
  }

  if (request.tools && request.tools.length > 0) {
    const functionDeclarations = request.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || "",
      parameters: sanitizeGeminiSchema(t.function.parameters),
    }));
    payload.tools = [{ functionDeclarations }];
  }

  return payload;
}

export function formatGeminiToOpenAI(geminiRes: any, modelName: string): ChatCompletionResponse {
  const candidate = geminiRes.candidates?.[0];
  const parts = candidate?.content?.parts || [];

  let textContent = "";
  const toolCalls: any[] = [];

  for (const part of parts) {
    if (part.text && !part.thought) {
      textContent += part.text;
    }
    if (part.functionCall) {
      toolCalls.push({
        id: `call_${Math.random().toString(36).substring(2, 10)}`,
        type: "function",
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      });
    }
  }

  const promptTokens = geminiRes.usageMetadata?.promptTokenCount || 0;
  const candidateTokens = geminiRes.usageMetadata?.candidatesTokenCount || 0;

  return {
    id: `chatcmpl-${Math.random().toString(36).substring(2, 12)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: textContent || (toolCalls.length > 0 ? null : ""),
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
        },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: candidateTokens,
      total_tokens: promptTokens + candidateTokens,
    },
  };
}

export function formatGeminiSSEChunkToOpenAI(chunkJson: any, modelName: string): string | null {
  const candidate = chunkJson.candidates?.[0];
  if (!candidate) return null;

  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const deltaText = parts
    .filter((p: any) => p && typeof p.text === "string" && !p.thought)
    .map((p: any) => p.text)
    .join("");

  if (!deltaText && candidate.finishReason !== "STOP") return null;

  const chunk: ChatCompletionChunk = {
    id: `chatcmpl-${Math.random().toString(36).substring(2, 12)}`,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [
      {
        index: 0,
        delta: {
          content: deltaText,
        },
        finish_reason: candidate.finishReason === "STOP" ? "stop" : null,
      },
    ],
  };

  return `data: ${JSON.stringify(chunk)}\n\n`;
}
