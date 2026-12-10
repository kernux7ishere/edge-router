// OpenAI <-> Google Gemini REST payload & SSE chunk formatters.

import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ToolCall,
} from "@/types/openai";
import { createSseDataTransformStream, randomShortId } from "./sseStream";

const GEMINI_SCHEMA_KEYS = [
  "type",
  "description",
  "properties",
  "required",
  "items",
  "enum",
  "nullable",
  "format",
] as const;

function stripUnsupportedSchemaFields(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { type: "OBJECT", properties: {} };
  }
  const source = raw as Record<string, unknown>;
  const pruned: Record<string, unknown> = {};
  let hasAny = false;

  for (let i = 0; i < GEMINI_SCHEMA_KEYS.length; i++) {
    const key = GEMINI_SCHEMA_KEYS[i];
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const val = source[key];
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [propKey, propVal] of Object.entries(val as Record<string, unknown>)) {
        cleanedProps[propKey] = stripUnsupportedSchemaFields(propVal);
      }
      pruned.properties = cleanedProps;
    } else if (key === "items" && val && typeof val === "object") {
      pruned.items = stripUnsupportedSchemaFields(val);
    } else {
      pruned[key] = val;
    }
    hasAny = true;
  }

  if (!pruned.type && pruned.properties) pruned.type = "OBJECT";
  return hasAny ? pruned : { type: "OBJECT", properties: {} };
}

function parseInlineImageUrl(url: string): { mimeType: string; data: string } | null {
  if (!url.startsWith("data:")) return null;
  const marker = ";base64,";
  const splitIdx = url.indexOf(marker);
  if (splitIdx === -1) return null;
  return {
    mimeType: url.slice(5, splitIdx),
    data: url.slice(splitIdx + marker.length),
  };
}

export function formatOpenAIToGemini(request: ChatCompletionRequest): Record<string, unknown> {
  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  const systemChunks: string[] = [];
  const callNamesById = new Map<string, string>();

  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i];
    if (msg.role === "system") {
      systemChunks.push(typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content));
      continue;
    }

    if (msg.role === "tool") {
      const fnName = msg.name || callNamesById.get(msg.tool_call_id || "") || "function";
      const content = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      contents.push({
        role: "user",
        parts: [{ functionResponse: { name: fnName, response: { content } } }],
      });
      continue;
    }

    const parts: Array<Record<string, unknown>> = [];
    if (typeof msg.content === "string") {
      if (msg.content) parts.push({ text: msg.content });
    } else if (Array.isArray(msg.content)) {
      for (let j = 0; j < msg.content.length; j++) {
        const item = msg.content[j];
        if (item.type === "text") {
          parts.push({ text: item.text });
        } else if (item.type === "image_url") {
          const inline = parseInlineImageUrl(item.image_url.url);
          if (inline) parts.push({ inlineData: inline });
        }
      }
    }

    if (msg.tool_calls?.length) {
      for (let j = 0; j < msg.tool_calls.length; j++) {
        const tc = msg.tool_calls[j];
        if (tc.id) callNamesById.set(tc.id, tc.function.name);
        let args: unknown = {};
        try {
          args = JSON.parse(tc.function.arguments);
        } catch {
          // Keep empty object when arguments string is malformed
        }
        parts.push({ functionCall: { name: tc.function.name, args } });
      }
    }

    if (parts.length > 0) {
      contents.push({ role: msg.role === "assistant" ? "model" : "user", parts });
    }
  }

  const body: Record<string, unknown> = {
    contents,
    generationConfig: {
      temperature: request.temperature ?? 0.7,
      topP: request.top_p ?? 0.95,
      maxOutputTokens: request.max_tokens ?? request.max_completion_tokens ?? 8192,
    },
  };

  if (systemChunks.length > 0) {
    body.systemInstruction = { parts: [{ text: systemChunks.join("\n\n") }] };
  }

  if (request.tools?.length) {
    body.tools = [
      {
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.function.name,
          description: tool.function.description || "",
          parameters: stripUnsupportedSchemaFields(tool.function.parameters),
        })),
      },
    ];
  }

  return body;
}

export function formatGeminiToOpenAI(geminiRes: any, modelName: string): ChatCompletionResponse {
  const parts = geminiRes?.candidates?.[0]?.content?.parts;
  let contentText = "";
  const toolCalls: ToolCall[] = [];

  if (Array.isArray(parts)) {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part) continue;
      if (typeof part.text === "string" && !part.thought) {
        contentText += part.text;
      }
      if (part.functionCall) {
        toolCalls.push({
          id: randomShortId("call_"),
          type: "function",
          function: {
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args || {}),
          },
        });
      }
    }
  }

  const promptTokens = geminiRes?.usageMetadata?.promptTokenCount || 0;
  const completionTokens = geminiRes?.usageMetadata?.candidatesTokenCount || 0;
  const hasCalls = toolCalls.length > 0;

  return {
    id: randomShortId("chatcmpl-"),
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: contentText || (hasCalls ? null : ""),
          ...(hasCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: hasCalls ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function formatGeminiSSEChunkToOpenAI(chunkJson: any, modelName: string): string | null {
  const candidate = chunkJson?.candidates?.[0];
  if (!candidate) return null;

  const parts = candidate.content?.parts;
  let deltaText = "";
  if (Array.isArray(parts)) {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part && typeof part.text === "string" && !part.thought) {
        deltaText += part.text;
      }
    }
  }

  const stopped = candidate.finishReason === "STOP";
  if (!deltaText && !stopped) return null;

  const chunk: ChatCompletionChunk = {
    id: randomShortId("chatcmpl-"),
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: modelName,
    choices: [
      {
        index: 0,
        delta: { content: deltaText },
        finish_reason: stopped ? "stop" : null,
      },
    ],
  };

  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** Shared backpressure-aware TransformStream converting Gemini/Antigravity SSE into OpenAI SSE. */
export function createGeminiToOpenAISseStream(
  modelName: string,
  unwrapEnvelope = false,
): TransformStream<Uint8Array, Uint8Array> {
  return createSseDataTransformStream({
    onData(payload, emit) {
      try {
        const parsed = JSON.parse(payload);
        const candidateObj = unwrapEnvelope ? parsed?.response || parsed : parsed;
        const frame = formatGeminiSSEChunkToOpenAI(candidateObj, modelName);
        if (frame) emit(frame);
      } catch {
        // Ignore malformed upstream SSE frames
      }
    },
  });
}
