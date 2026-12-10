// Bidirectional OpenAI Chat Completions <-> Anthropic Messages translators & SSE pipelines.

import type {
  AnthropicContentBlock,
  AnthropicMessagesRequest,
  AnthropicMessagesResponse,
  AnthropicStopReason,
} from "@/types/anthropic";
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
  ToolCall,
} from "@/types/openai";
import {
  createSseDataTransformStream,
  encodeSseData,
  encodeSseEvent,
  randomShortId,
} from "./sseStream";

function parseBase64DataUri(url: string): { mimeType: string; base64: string } | null {
  if (!url.startsWith("data:")) return null;
  const commaPos = url.indexOf(",");
  if (commaPos === -1) return null;
  const header = url.slice(5, commaPos);
  const semiPos = header.indexOf(";");
  return {
    mimeType: (semiPos === -1 ? header : header.slice(0, semiPos)) || "image/png",
    base64: url.slice(commaPos + 1),
  };
}

function coerceJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { value: parsed };
  } catch {
    return {};
  }
}

function flattenTextParts(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (let i = 0; i < content.length; i++) {
      const text = (content[i] as { text?: unknown } | null)?.text;
      if (typeof text === "string") parts.push(text);
    }
    return parts.join("\n");
  }
  return JSON.stringify(content ?? "");
}

function toAnthropicStopReason(finishReason: string | null | undefined): AnthropicStopReason {
  if (finishReason === "length") return "max_tokens";
  if (finishReason === "tool_calls") return "tool_use";
  return "end_turn";
}

function toOpenAIFinishReason(stopReason: string | null | undefined): "stop" | "length" | "tool_calls" {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "tool_use") return "tool_calls";
  return "stop";
}

function sumAnthropicInputTokens(usage: Record<string, unknown> | undefined): number {
  if (!usage) return 0;
  return (
    (Number(usage.input_tokens) || 0) +
    (Number(usage.cache_read_input_tokens) || 0) +
    (Number(usage.cache_creation_input_tokens) || 0)
  );
}

/** Converts an incoming `/v1/messages` Anthropic payload into an internal OpenAI chat request. */
export function formatAnthropicToOpenAI(req: AnthropicMessagesRequest): ChatCompletionRequest {
  const messages: ChatMessage[] = [];

  if (req.system) {
    const systemText =
      typeof req.system === "string"
        ? req.system
        : req.system.map((block) => block.text).join("\n\n");
    messages.push({ role: "system", content: systemText });
  }

  for (let i = 0; i < req.messages.length; i++) {
    const msg = req.messages[i];
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    const textParts: string[] = [];
    const calls: ToolCall[] = [];

    for (let j = 0; j < msg.content.length; j++) {
      const block = msg.content[j];
      if (block.type === "text") {
        textParts.push(block.text);
      } else if (block.type === "tool_use") {
        calls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input || {}),
          },
        });
      } else if (block.type === "tool_result") {
        messages.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: flattenTextParts(block.content),
        });
      }
    }

    if (textParts.length > 0 || calls.length > 0) {
      messages.push({
        role: msg.role,
        content: textParts.join("\n"),
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
    }
  }

  const tools = req.tools?.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));

  return {
    model: req.model,
    messages,
    stream: req.stream ?? false,
    temperature: req.temperature,
    top_p: req.top_p,
    max_tokens: req.max_tokens,
    tools,
  };
}

/** Converts an OpenAI ChatCompletion response into an Anthropic Messages response. */
export function formatOpenAIToAnthropic(openAiRes: ChatCompletionResponse): AnthropicMessagesResponse {
  const choice = openAiRes.choices?.[0];
  const msg = choice?.message;
  const blocks: AnthropicContentBlock[] = [];

  if (msg?.content) {
    blocks.push({ type: "text", text: msg.content });
  }

  if (msg?.tool_calls?.length) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i];
      blocks.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: coerceJsonObject(tc.function.arguments),
      });
    }
  }

  return {
    id: openAiRes.id || randomShortId("msg_"),
    type: "message",
    role: "assistant",
    model: openAiRes.model,
    content: blocks,
    stop_reason: toAnthropicStopReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: openAiRes.usage?.prompt_tokens || 0,
      output_tokens: openAiRes.usage?.completion_tokens || 0,
    },
  };
}

/** Transforms OpenAI Chat Completions SSE frames into Anthropic Messages SSE events. */
export function createOpenAIToAnthropicTransformStream(modelName: string): TransformStream {
  const msgId = randomShortId("msg_");
  let started = false;
  let textOpen = false;
  let blockIdx = 0;
  let outputChunks = 0;
  let stopped = false;

  const ensureStart = (emit: (chunk: string | Uint8Array) => void) => {
    if (started) return;
    started = true;
    emit(
      encodeSseEvent("message_start", {
        type: "message_start",
        message: {
          id: msgId,
          type: "message",
          role: "assistant",
          content: [],
          model: modelName,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      }),
    );
  };

  const openText = (emit: (chunk: string | Uint8Array) => void) => {
    if (textOpen) return;
    textOpen = true;
    emit(
      encodeSseEvent("content_block_start", {
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "text", text: "" },
      }),
    );
  };

  const closeText = (emit: (chunk: string | Uint8Array) => void) => {
    if (!textOpen) return;
    emit(encodeSseEvent("content_block_stop", { type: "content_block_stop", index: blockIdx }));
    blockIdx++;
    textOpen = false;
  };

  return createSseDataTransformStream({
    autoDone: false,
    onData(payload, emit) {
      let parsed: ChatCompletionChunk;
      try {
        parsed = JSON.parse(payload) as ChatCompletionChunk;
      } catch {
        return;
      }
      const delta = parsed.choices?.[0]?.delta;
      if (!delta) return;

      ensureStart(emit);

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) {
        closeText(emit);
        for (let i = 0; i < delta.tool_calls.length; i++) {
          const tc = delta.tool_calls[i];
          const targetIdx = blockIdx + (tc.index ?? 0);
          if (tc.function?.name) {
            emit(
              encodeSseEvent("content_block_start", {
                type: "content_block_start",
                index: targetIdx,
                content_block: {
                  type: "tool_use",
                  id: tc.id ?? randomShortId("toolu_"),
                  name: tc.function.name,
                  input: {},
                },
              }),
            );
          }
          if (tc.function?.arguments) {
            emit(
              encodeSseEvent("content_block_delta", {
                type: "content_block_delta",
                index: targetIdx,
                delta: { type: "input_json_delta", partial_json: tc.function.arguments },
              }),
            );
          }
        }
        return;
      }

      if (delta.content) {
        openText(emit);
        outputChunks++;
        emit(
          encodeSseEvent("content_block_delta", {
            type: "content_block_delta",
            index: blockIdx,
            delta: { type: "text_delta", text: delta.content },
          }),
        );
      }
    },
    onDone(emit) {
      if (stopped) return true;
      stopped = true;
      closeText(emit);
      emit(
        encodeSseEvent("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: outputChunks },
        }),
      );
      emit(encodeSseEvent("message_stop", { type: "message_stop" }));
      return true;
    },
    onFlush(emit) {
      closeText(emit);
    },
  });
}

function mapToolChoiceForAnthropic(choice: unknown): Record<string, unknown> | undefined {
  if (!choice) return undefined;
  if (typeof choice === "string") {
    if (choice === "required") return { type: "any" };
    if (choice === "none") return { type: "none" };
    return { type: "auto" };
  }
  if (typeof choice === "object" && !Array.isArray(choice)) {
    const obj = choice as Record<string, any>;
    if (obj.function?.name) return { type: "tool", name: obj.function.name };
    if (obj.type === "auto" || obj.type === "any" || obj.type === "tool" || obj.type === "none") {
      return obj;
    }
  }
  return { type: "auto" };
}

function toAnthropicMessageBlocks(msg: ChatMessage): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];

  if (msg.role === "tool") {
    const meta = msg as ChatMessage & { is_error?: boolean; status?: string };
    blocks.push({
      type: "tool_result",
      tool_use_id: msg.tool_call_id || "tool_call",
      content: flattenTextParts(msg.content),
      is_error: Boolean(meta.is_error || meta.status === "error"),
    });
    return blocks;
  }

  if (typeof msg.content === "string") {
    if (msg.content) blocks.push({ type: "text", text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (let i = 0; i < msg.content.length; i++) {
      const part = msg.content[i] as any;
      if (!part || typeof part !== "object") continue;

      if (part.type === "text" && typeof part.text === "string" && part.text) {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        if (typeof url === "string") {
          const inline = parseBase64DataUri(url);
          if (inline) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: inline.mimeType, data: inline.base64 },
            });
          } else if (url.startsWith("http://") || url.startsWith("https://")) {
            blocks.push({ type: "image", source: { type: "url", url } });
          }
        }
      } else if (part.type === "image" && part.source) {
        blocks.push({ type: "image", source: part.source });
      } else if (part.type === "tool_use" || part.type === "tool_result" || part.type === "thinking") {
        blocks.push(part);
      }
    }
  }

  if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i];
      if (!tc?.function?.name) continue;
      blocks.push({
        type: "tool_use",
        id: tc.id || randomShortId("toolu_"),
        name: tc.function.name,
        input: coerceJsonObject(tc.function.arguments),
      });
    }
  }

  return blocks;
}

/** Converts an OpenAI Chat Completions request into an Anthropic Messages API request body. */
export function formatOpenAIToAnthropicRequest(
  req: ChatCompletionRequest,
  modelName: string,
  opts?: { includeClaudeCodePrompt?: boolean; dropOutputConfig?: boolean },
): Record<string, unknown> {
  const systemTexts: string[] = [];
  const mergedMessages: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];

  for (const msg of req.messages || []) {
    if (msg.role === "system" || (msg.role as string) === "developer") {
      const text = flattenTextParts(msg.content).trim();
      if (text) systemTexts.push(text);
      continue;
    }

    const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
    const blocks = toAnthropicMessageBlocks(msg);
    if (blocks.length === 0) continue;

    const tail = mergedMessages[mergedMessages.length - 1];
    if (tail && tail.role === role) {
      tail.content.push(...blocks);
    } else {
      mergedMessages.push({ role, content: blocks });
    }
  }

  if (mergedMessages.length === 0) {
    mergedMessages.push({ role: "user", content: [{ type: "text", text: "Hello" }] });
  }

  const maxTokens = Number(req.max_tokens ?? req.max_completion_tokens ?? 8192) || 8192;
  const payload: Record<string, unknown> = {
    model: modelName,
    max_tokens: maxTokens,
    messages: mergedMessages,
    stream: Boolean(req.stream),
  };

  if (req.temperature !== undefined) payload.temperature = req.temperature;
  if (req.top_p !== undefined) payload.top_p = req.top_p;
  if (req.stop !== undefined) {
    payload.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop];
  }

  if (opts?.includeClaudeCodePrompt) {
    const sysBlocks: Array<Record<string, unknown>> = [
      { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
    ];
    if (systemTexts.length > 0) {
      sysBlocks.push({ type: "text", text: systemTexts.join("\n\n") });
    }
    payload.system = sysBlocks;
  } else if (systemTexts.length > 0) {
    payload.system = systemTexts.join("\n\n");
  }

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    payload.tools = req.tools.map((t: any) => {
      if (t.type && t.type !== "function" && !t.function) return t;
      const fn = t.function ?? t;
      return {
        name: fn.name,
        description: fn.description || "",
        input_schema: fn.parameters || fn.input_schema || { type: "object", properties: {} },
      };
    });
  }

  const mappedChoice = mapToolChoiceForAnthropic(req.tool_choice);
  if (mappedChoice) payload.tool_choice = mappedChoice;

  if (req.reasoning_effort && req.reasoning_effort !== "none" && !opts?.dropOutputConfig) {
    const effort = String(req.reasoning_effort).toLowerCase();
    const budget = effort === "low" ? 2048 : effort === "medium" ? 8192 : 16384;
    if (maxTokens > budget) {
      payload.thinking = { type: "enabled", budget_tokens: budget };
    }
  }

  return payload;
}

/** Converts a non-streaming Anthropic Messages response into an OpenAI ChatCompletionResponse. */
export function formatAnthropicToOpenAIResponse(
  anthropicRes: any,
  modelName: string,
): ChatCompletionResponse {
  const blocks = Array.isArray(anthropicRes?.content) ? anthropicRes.content : [];
  let text = "";
  let reasoning = "";
  const calls: ToolCall[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      reasoning += block.thinking;
    } else if (block.type === "tool_use") {
      calls.push({
        id: block.id || randomShortId("call_"),
        type: "function",
        function: {
          name: block.name || "",
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const inputTokens = sumAnthropicInputTokens(anthropicRes?.usage);
  const outputTokens = Number(anthropicRes?.usage?.output_tokens) || 0;

  const message: Record<string, unknown> = {
    role: "assistant",
    content: text || (calls.length > 0 ? null : ""),
  };
  if (reasoning) message.reasoning_content = reasoning;
  if (calls.length > 0) message.tool_calls = calls;

  return {
    id: anthropicRes?.id ? `chatcmpl-${anthropicRes.id}` : `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: anthropicRes?.model || modelName,
    choices: [
      {
        index: 0,
        message: message as any,
        finish_reason: toOpenAIFinishReason(anthropicRes?.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

/** Transforms an upstream Anthropic Messages SSE stream into OpenAI Chat Completions SSE. */
export function createAnthropicToOpenAITransformStream(modelName: string): TransformStream {
  let msgId = `chatcmpl-${Date.now()}`;
  let resolvedModel = modelName;
  const created = Math.floor(Date.now() / 1000);
  let nextToolIdx = 0;
  const blockIndexToToolIndex = new Map<number, number>();
  let promptTokens = 0;
  let completionTokens = 0;
  let emittedFinish = false;
  let lastStopReason: string | null = null;

  const buildChunk = (
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    includeUsage = false,
  ) => ({
    id: msgId,
    object: "chat.completion.chunk",
    created,
    model: resolvedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(includeUsage
      ? {
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
          },
        }
      : {}),
  });

  const emitChunk = (
    emit: (chunk: string | Uint8Array) => void,
    delta: Record<string, unknown>,
    finishReason: string | null = null,
    includeUsage = false,
  ) => {
    emit(encodeSseData(JSON.stringify(buildChunk(delta, finishReason, includeUsage))));
  };

  return createSseDataTransformStream({
    onData(payload, emit) {
      let ev: any;
      try {
        ev = JSON.parse(payload);
      } catch {
        return;
      }

      switch (ev.type) {
        case "message_start": {
          if (ev.message?.id) msgId = `chatcmpl-${ev.message.id}`;
          if (ev.message?.model) resolvedModel = ev.message.model;
          if (ev.message?.usage) promptTokens = sumAnthropicInputTokens(ev.message.usage);
          emitChunk(emit, { role: "assistant" });
          break;
        }
        case "content_block_start": {
          const block = ev.content_block;
          if (block?.type === "tool_use") {
            const idx = nextToolIdx++;
            blockIndexToToolIndex.set(ev.index ?? idx, idx);
            emitChunk(emit, {
              tool_calls: [
                {
                  index: idx,
                  id: block.id || `call_${idx}`,
                  type: "function",
                  function: { name: block.name || "", arguments: "" },
                },
              ],
            });
          }
          break;
        }
        case "content_block_delta": {
          const d = ev.delta;
          if (d?.type === "text_delta" && d.text) {
            emitChunk(emit, { content: d.text });
          } else if (d?.type === "thinking_delta" && d.thinking) {
            emitChunk(emit, { reasoning_content: d.thinking });
          } else if (d?.type === "input_json_delta" && d.partial_json) {
            const idx = blockIndexToToolIndex.get(ev.index ?? 0) ?? 0;
            emitChunk(emit, {
              tool_calls: [{ index: idx, function: { arguments: d.partial_json } }],
            });
          }
          break;
        }
        case "message_delta": {
          if (ev.usage) {
            if (typeof ev.usage.input_tokens === "number") promptTokens = ev.usage.input_tokens;
            if (typeof ev.usage.output_tokens === "number") completionTokens = ev.usage.output_tokens;
          }
          if (ev.delta?.stop_reason) {
            lastStopReason = ev.delta.stop_reason;
            emittedFinish = true;
            emitChunk(emit, {}, toOpenAIFinishReason(lastStopReason), true);
          }
          break;
        }
        case "message_stop": {
          if (!emittedFinish) {
            emittedFinish = true;
            const reason = lastStopReason || (nextToolIdx > 0 ? "tool_use" : "end_turn");
            emitChunk(emit, {}, toOpenAIFinishReason(reason), true);
          }
          break;
        }
        case "error": {
          emit(encodeSseData(JSON.stringify({ error: ev.error || { message: "Anthropic stream error" } })));
          break;
        }
      }
    },
    onFlush(emit) {
      if (!emittedFinish) {
        emittedFinish = true;
        emitChunk(emit, {}, nextToolIdx > 0 ? "tool_calls" : "stop", true);
      }
    },
  });
}
