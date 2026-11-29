import type {
  AnthropicMessagesRequest,
  AnthropicMessagesResponse,
} from "@/types/anthropic";
import type {
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatMessage,
} from "@/types/openai";

/**
 * Converts an Anthropic Messages request (/v1/messages) to OpenAI Chat Completions (/v1/chat/completions).
 */
export function formatAnthropicToOpenAI(req: AnthropicMessagesRequest): ChatCompletionRequest {
  const messages: ChatMessage[] = [];

  if (req.system) {
    const sysContent =
      typeof req.system === "string"
        ? req.system
        : req.system.map((s) => s.text).join("\n\n");
    messages.push({ role: "system", content: sysContent });
  }

  for (const msg of req.messages) {
    if (typeof msg.content === "string") {
      messages.push({ role: msg.role, content: msg.content });
      continue;
    }

    let combinedText = "";
    const toolCalls: any[] = [];

    for (const block of msg.content) {
      if (block.type === "text") {
        combinedText += (combinedText ? "\n" : "") + block.text;
      } else if (block.type === "tool_use") {
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input || {}),
          },
        });
      } else if (block.type === "tool_result") {
        const textRes =
          typeof block.content === "string"
            ? block.content
            : block.content.map((b: any) => b.text || "").join("\n");
        messages.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: textRes,
        });
      }
    }

    if (combinedText || toolCalls.length > 0) {
      messages.push({
        role: msg.role,
        content: combinedText,
        tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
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

/**
 * Converts an OpenAI ChatCompletion response to an Anthropic MessagesResponse.
 */
export function formatOpenAIToAnthropic(openAiRes: ChatCompletionResponse): AnthropicMessagesResponse {
  const choice = openAiRes.choices?.[0];
  const msg = choice?.message;
  const content: any[] = [];

  if (msg?.content) {
    content.push({ type: "text", text: msg.content });
  }

  if (msg?.tool_calls && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      let parsedInput = {};
      try {
        parsedInput = JSON.parse(tc.function.arguments || "{}");
      } catch {}
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input: parsedInput,
      });
    }
  }

  let stopReason: any = "end_turn";
  if (choice?.finish_reason === "length") stopReason = "max_tokens";
  if (choice?.finish_reason === "tool_calls") stopReason = "tool_use";

  return {
    id: openAiRes.id || `msg_${Math.random().toString(36).substring(2, 12)}`,
    type: "message",
    role: "assistant",
    model: openAiRes.model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: openAiRes.usage?.prompt_tokens || 0,
      output_tokens: openAiRes.usage?.completion_tokens || 0,
    },
  };
}

/**
 * Transforms OpenAI SSE chunks into Anthropic SSE events.
 */
export function createOpenAIToAnthropicTransformStream(modelName: string): TransformStream {
  let messageStarted = false;
  let textBlockOpen = false;
  let lineBuffer = "";
  const pendingToolInputs: Record<number, string> = {};
  let blockIndex = 0;
  let tokenCount = 0;
  const msgId = `msg_${Math.random().toString(36).substring(2, 12)}`;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function enq(controller: TransformStreamDefaultController, data: string) {
    controller.enqueue(encoder.encode(data));
  }

  function ensureMessageStart(controller: TransformStreamDefaultController) {
    if (!messageStarted) {
      enq(
        controller,
        `event: message_start\ndata: {"type":"message_start","message":{"id":"${msgId}","type":"message","role":"assistant","content":[],"model":"${modelName}","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":0}}}\n\n`
      );
      messageStarted = true;
    }
  }

  function openTextBlock(controller: TransformStreamDefaultController) {
    if (!textBlockOpen) {
      enq(
        controller,
        `event: content_block_start\ndata: {"type":"content_block_start","index":${blockIndex},"content_block":{"type":"text","text":""}}\n\n`
      );
      textBlockOpen = true;
    }
  }

  function closeTextBlock(controller: TransformStreamDefaultController) {
    if (textBlockOpen) {
      enq(controller, `event: content_block_stop\ndata: {"type":"content_block_stop","index":${blockIndex}}\n\n`);
      blockIndex++;
      textBlockOpen = false;
    }
  }

  return new TransformStream({
    transform(chunk, controller) {
      lineBuffer += decoder.decode(chunk, { stream: true });
      const lines = lineBuffer.split("\n");
      lineBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.replace(/^data:\s*/, "");

        if (dataStr === "[DONE]") {
          closeTextBlock(controller);
          enq(
            controller,
            `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":${tokenCount}}}\n\n`
          );
          enq(controller, `event: message_stop\ndata: {"type":"message_stop"}\n\n`);
          continue;
        }

        try {
          const parsed = JSON.parse(dataStr) as ChatCompletionChunk;
          const delta = parsed.choices?.[0]?.delta;
          if (!delta) continue;

          ensureMessageStart(controller);

          if (Array.isArray((delta as any).tool_calls) && (delta as any).tool_calls.length > 0) {
            closeTextBlock(controller);
            for (const tc of (delta as any).tool_calls) {
              const tcIdx = tc.index ?? 0;
              if (tc.function?.name) {
                const toolId = tc.id ?? `toolu_${Math.random().toString(36).slice(2, 10)}`;
                enq(
                  controller,
                  `event: content_block_start\ndata: {"type":"content_block_start","index":${blockIndex + tcIdx},"content_block":{"type":"tool_use","id":"${toolId}","name":${JSON.stringify(tc.function.name)},"input":{}}}\n\n`
                );
                pendingToolInputs[tcIdx] = "";
              }
              if (tc.function?.arguments) {
                pendingToolInputs[tcIdx] = (pendingToolInputs[tcIdx] ?? "") + tc.function.arguments;
                enq(
                  controller,
                  `event: content_block_delta\ndata: {"type":"content_block_delta","index":${blockIndex + tcIdx},"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(tc.function.arguments)}}}\n\n`
                );
              }
            }
            continue;
          }

          if (delta.content) {
            openTextBlock(controller);
            tokenCount++;
            enq(
              controller,
              `event: content_block_delta\ndata: {"type":"content_block_delta","index":${blockIndex},"delta":{"type":"text_delta","text":${JSON.stringify(delta.content)}}}\n\n`
            );
          }
        } catch {}
      }
    },

    flush(controller) {
      if (lineBuffer.trim().startsWith("data:")) {
        const dataStr = lineBuffer.trim().replace(/^data:\s*/, "");
        try {
          const parsed = JSON.parse(dataStr) as ChatCompletionChunk;
          const delta = parsed.choices?.[0]?.delta;
          if (delta?.content) {
            ensureMessageStart(controller);
            openTextBlock(controller);
            tokenCount++;
            enq(
              controller,
              `event: content_block_delta\ndata: {"type":"content_block_delta","index":${blockIndex},"delta":{"type":"text_delta","text":${JSON.stringify(delta.content)}}}\n\n`
            );
          }
        } catch {}
      }
      closeTextBlock(controller);
    },
  });
}

function parseDataUri(url: string): { mimeType: string; base64: string } | null {
  if (typeof url !== "string" || !url.startsWith("data:")) return null;
  const commaIdx = url.indexOf(",");
  if (commaIdx === -1) return null;
  const meta = url.slice(5, commaIdx);
  const base64 = url.slice(commaIdx + 1);
  const mimeType = meta.split(";")[0] || "image/png";
  return { mimeType, base64 };
}

function safeParseJsonObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

function convertOpenAIToolChoiceToAnthropic(choice: unknown): Record<string, unknown> | undefined {
  if (!choice) return undefined;
  if (typeof choice === "string") {
    if (choice === "required") return { type: "any" };
    if (choice === "none") return { type: "none" };
    return { type: "auto" };
  }
  if (typeof choice === "object" && !Array.isArray(choice)) {
    const c = choice as Record<string, any>;
    if (c.function?.name) return { type: "tool", name: c.function.name };
    if (c.type === "auto" || c.type === "any" || c.type === "tool" || c.type === "none") return c;
  }
  return { type: "auto" };
}

function convertOpenAIMessageBlocksToAnthropic(msg: ChatMessage): any[] {
  const blocks: any[] = [];
  if (msg.role === "tool") {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n")
          : JSON.stringify(msg.content ?? "");
    blocks.push({
      type: "tool_result",
      tool_use_id: msg.tool_call_id || "tool_call",
      content,
      is_error: Boolean((msg as any).is_error || (msg as any).status === "error"),
    });
    return blocks;
  }

  if (typeof msg.content === "string") {
    if (msg.content) blocks.push({ type: "text", text: msg.content });
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content as any[]) {
      if (!part || typeof part !== "object") continue;
      if (part.type === "text" && typeof part.text === "string" && part.text) {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "image_url") {
        const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
        if (typeof url === "string") {
          const parsed = parseDataUri(url);
          if (parsed) {
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: parsed.mimeType, data: parsed.base64 },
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
    for (const tc of msg.tool_calls) {
      if (!tc?.function?.name) continue;
      blocks.push({
        type: "tool_use",
        id: tc.id || `toolu_${Math.random().toString(36).slice(2, 10)}`,
        name: tc.function.name,
        input: safeParseJsonObj(tc.function.arguments),
      });
    }
  }

  return blocks;
}

/**
 * Converts an OpenAI Chat Completions request into an Anthropic Messages API request.
 */
export function formatOpenAIToAnthropicRequest(
  req: ChatCompletionRequest,
  modelName: string,
  opts?: { includeClaudeCodePrompt?: boolean; dropOutputConfig?: boolean }
): Record<string, unknown> {
  const systemParts: string[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: any[] }> = [];

  for (const msg of req.messages || []) {
    if (msg.role === "system" || (msg.role as string) === "developer") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? (msg.content as any[]).map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n")
            : "";
      if (text.trim()) systemParts.push(text.trim());
      continue;
    }

    const role: "user" | "assistant" = msg.role === "assistant" ? "assistant" : "user";
    const blocks = convertOpenAIMessageBlocksToAnthropic(msg);
    if (blocks.length === 0) continue;

    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: blocks });
    }
  }

  if (messages.length === 0) {
    messages.push({ role: "user", content: [{ type: "text", text: "Hello" }] });
  }

  const maxTokens = Number(req.max_tokens ?? req.max_completion_tokens ?? 8192) || 8192;
  const payload: Record<string, unknown> = {
    model: modelName,
    max_tokens: maxTokens,
    messages,
    stream: req.stream ?? false,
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
    if (systemParts.length > 0) {
      sysBlocks.push({ type: "text", text: systemParts.join("\n\n") });
    }
    payload.system = sysBlocks;
  } else if (systemParts.length > 0) {
    payload.system = systemParts.join("\n\n");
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

  const toolChoice = convertOpenAIToolChoiceToAnthropic(req.tool_choice);
  if (toolChoice) payload.tool_choice = toolChoice;

  if (req.reasoning_effort && req.reasoning_effort !== "none" && !opts?.dropOutputConfig) {
    const effort = String(req.reasoning_effort).toLowerCase();
    const budget = effort === "low" ? 2048 : effort === "medium" ? 8192 : 16384;
    if (maxTokens > budget) {
      payload.thinking = { type: "enabled", budget_tokens: budget };
    }
  }

  return payload;
}

function mapAnthropicStopReason(reason: string | null | undefined): "stop" | "length" | "tool_calls" {
  if (reason === "max_tokens") return "length";
  if (reason === "tool_use") return "tool_calls";
  return "stop";
}

/**
 * Converts a non-streaming Anthropic Messages response into an OpenAI ChatCompletionResponse.
 */
export function formatAnthropicToOpenAIResponse(
  anthropicRes: any,
  modelName: string
): ChatCompletionResponse {
  const blocks = Array.isArray(anthropicRes?.content) ? anthropicRes.content : [];
  let textContent = "";
  let reasoningContent = "";
  const toolCalls: any[] = [];

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textContent += block.text;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      reasoningContent += block.thinking;
    } else if (block.type === "tool_use") {
      toolCalls.push({
        id: block.id || `call_${Math.random().toString(36).slice(2, 10)}`,
        type: "function",
        function: {
          name: block.name || "",
          arguments: JSON.stringify(block.input ?? {}),
        },
      });
    }
  }

  const usage = anthropicRes?.usage || {};
  const inputTokens =
    (Number(usage.input_tokens) || 0) +
    (Number(usage.cache_read_input_tokens) || 0) +
    (Number(usage.cache_creation_input_tokens) || 0);
  const outputTokens = Number(usage.output_tokens) || 0;

  const message: Record<string, unknown> = {
    role: "assistant",
    content: textContent || (toolCalls.length > 0 ? null : ""),
  };
  if (reasoningContent) message.reasoning_content = reasoningContent;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: anthropicRes?.id ? `chatcmpl-${anthropicRes.id}` : `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: anthropicRes?.model || modelName,
    choices: [
      {
        index: 0,
        message: message as any,
        finish_reason: mapAnthropicStopReason(anthropicRes?.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: inputTokens + outputTokens,
    },
  };
}

/**
 * Transforms an upstream Anthropic Messages SSE stream into OpenAI Chat Completions SSE.
 */
export function createAnthropicToOpenAITransformStream(modelName: string): TransformStream {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  let messageId = `chatcmpl-${Date.now()}`;
  let resolvedModel = modelName;
  const created = Math.floor(Date.now() / 1000);
  let toolCallIndex = 0;
  const blockToToolIdx = new Map<number, number>();
  let inputTokens = 0;
  let outputTokens = 0;
  let finishReasonSent = false;
  let lastStopReason: string | null = null;

  const emit = (controller: TransformStreamDefaultController, payload: unknown) => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
  };

  const makeChunk = (delta: Record<string, unknown>, finishReason: string | null = null, usage?: any) => ({
    id: messageId,
    object: "chat.completion.chunk",
    created,
    model: resolvedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  });

  const processEvent = (dataStr: string, controller: TransformStreamDefaultController) => {
    if (!dataStr || dataStr === "[DONE]") return;
    let ev: any;
    try {
      ev = JSON.parse(dataStr);
    } catch {
      return;
    }

    switch (ev.type) {
      case "message_start": {
        if (ev.message?.id) messageId = `chatcmpl-${ev.message.id}`;
        if (ev.message?.model) resolvedModel = ev.message.model;
        const u = ev.message?.usage;
        if (u) {
          inputTokens =
            (Number(u.input_tokens) || 0) +
            (Number(u.cache_read_input_tokens) || 0) +
            (Number(u.cache_creation_input_tokens) || 0);
        }
        emit(controller, makeChunk({ role: "assistant" }));
        break;
      }
      case "content_block_start": {
        const block = ev.content_block;
        if (block?.type === "tool_use") {
          const idx = toolCallIndex++;
          blockToToolIdx.set(ev.index ?? idx, idx);
          emit(
            controller,
            makeChunk({
              tool_calls: [
                {
                  index: idx,
                  id: block.id || `call_${idx}`,
                  type: "function",
                  function: { name: block.name || "", arguments: "" },
                },
              ],
            })
          );
        }
        break;
      }
      case "content_block_delta": {
        const d = ev.delta;
        if (d?.type === "text_delta" && d.text) {
          emit(controller, makeChunk({ content: d.text }));
        } else if (d?.type === "thinking_delta" && d.thinking) {
          emit(controller, makeChunk({ reasoning_content: d.thinking }));
        } else if (d?.type === "input_json_delta" && d.partial_json) {
          const idx = blockToToolIdx.get(ev.index ?? 0) ?? 0;
          emit(
            controller,
            makeChunk({
              tool_calls: [{ index: idx, function: { arguments: d.partial_json } }],
            })
          );
        }
        break;
      }
      case "message_delta": {
        if (ev.usage) {
          if (typeof ev.usage.input_tokens === "number") inputTokens = ev.usage.input_tokens;
          if (typeof ev.usage.output_tokens === "number") outputTokens = ev.usage.output_tokens;
        }
        if (ev.delta?.stop_reason) {
          lastStopReason = ev.delta.stop_reason;
          finishReasonSent = true;
          emit(
            controller,
            makeChunk({}, mapAnthropicStopReason(lastStopReason), {
              prompt_tokens: inputTokens,
              completion_tokens: outputTokens,
              total_tokens: inputTokens + outputTokens,
            })
          );
        }
        break;
      }
      case "message_stop": {
        if (!finishReasonSent) {
          finishReasonSent = true;
          emit(
            controller,
            makeChunk(
              {},
              mapAnthropicStopReason(lastStopReason || (toolCallIndex > 0 ? "tool_use" : "end_turn")),
              {
                prompt_tokens: inputTokens,
                completion_tokens: outputTokens,
                total_tokens: inputTokens + outputTokens,
              }
            )
          );
        }
        break;
      }
      case "error": {
        emit(controller, { error: ev.error || { message: "Anthropic stream error" } });
        break;
      }
    }
  };

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith("data:")) {
          processEvent(trimmed.slice(5).trim(), controller);
        }
      }
    },
    flush(controller) {
      const trimmed = buffer.trim();
      if (trimmed.startsWith("data:")) {
        processEvent(trimmed.slice(5).trim(), controller);
      }
      if (!finishReasonSent) {
        emit(
          controller,
          makeChunk({}, toolCallIndex > 0 ? "tool_calls" : "stop", {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          })
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}
