import type { ChatCompletionRequest, ChatCompletionResponse } from "@/types/openai";
import { proxiedFetch } from "@/config/upstreamProxy";
import { aggregateOpenAISseToJson } from "./sseAggregate";

const CODEX_DEFAULT_INSTRUCTIONS =
  "You are Codex, a helpful coding assistant. Follow user instructions carefully and concisely.";

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p: any) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function clampCallId(id: unknown): string {
  const raw = typeof id === "string" && id.trim() ? id.trim() : `call_${Math.random().toString(36).slice(2, 10)}`;
  return raw.length > 64 ? raw.slice(0, 64) : raw;
}

export function formatOpenAIToResponsesRequest(
  req: ChatCompletionRequest,
  modelName: string,
  opts?: {
    defaultInstructions?: string;
    forceStream?: boolean;
    includeTemperature?: boolean;
    includeMaxOutputTokens?: boolean;
  }
): Record<string, unknown> {
  const input: any[] = [];
  const instructionsParts: string[] = [];

  for (const msg of req.messages || []) {
    const role = msg.role as string;
    if (role === "system" || role === "developer") {
      const txt = extractText(msg.content);
      if (txt) instructionsParts.push(txt);
      continue;
    }

    if (role === "user" || role === "assistant") {
      const contentType = role === "user" ? "input_text" : "output_text";
      const parts: any[] = [];
      if (typeof msg.content === "string") {
        if (msg.content) parts.push({ type: contentType, text: msg.content });
      } else if (Array.isArray(msg.content)) {
        for (const c of msg.content as any[]) {
          if (!c || typeof c !== "object") continue;
          if (c.type === "text" && typeof c.text === "string") {
            parts.push({ type: contentType, text: c.text });
          } else if (c.type === "image_url") {
            const url = typeof c.image_url === "string" ? c.image_url : c.image_url?.url;
            if (url) parts.push({ type: "input_image", image_url: url, detail: c.image_url?.detail || "auto" });
          } else if (c.type === "input_image") {
            parts.push(c);
          } else if (typeof c.text === "string") {
            parts.push({ type: contentType, text: c.text });
          }
        }
      }
      if (parts.length > 0) {
        input.push({ type: "message", role, content: parts });
      }

      if (role === "assistant" && Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const name = typeof tc?.function?.name === "string" ? tc.function.name.trim() : "";
          if (!name) continue;
          input.push({
            type: "function_call",
            call_id: clampCallId(tc.id),
            name: name.slice(0, 128),
            arguments:
              typeof tc.function.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function.arguments ?? {}),
          });
        }
      }
      continue;
    }

    if (role === "tool") {
      const output =
        typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      input.push({
        type: "function_call_output",
        call_id: clampCallId(msg.tool_call_id),
        output,
      });
    }
  }

  const payload: Record<string, unknown> = {
    model: modelName,
    input,
    instructions: instructionsParts.join("\n\n") || opts?.defaultInstructions || "",
    stream: opts?.forceStream ? true : (req.stream ?? false),
    store: false,
  };

  if (Array.isArray(req.tools) && req.tools.length > 0) {
    payload.tools = req.tools
      .map((tool: any) => {
        if (!tool || typeof tool !== "object") return null;
        if (tool.type && tool.type !== "function" && !tool.function) return tool;
        const fn = tool.function ?? tool;
        const name = typeof fn?.name === "string" ? fn.name.trim() : "";
        if (!name) return null;
        const params =
          fn.parameters && typeof fn.parameters === "object"
            ? fn.parameters.type === "object" && !fn.parameters.properties
              ? { ...fn.parameters, properties: {} }
              : fn.parameters
            : { type: "object", properties: {} };
        return {
          type: "function",
          name: name.slice(0, 128),
          description: String(fn.description || ""),
          parameters: params,
          ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
        };
      })
      .filter(Boolean);
  }

  if (req.tool_choice !== undefined) {
    if (typeof req.tool_choice === "object" && (req.tool_choice as any)?.function?.name) {
      payload.tool_choice = { type: "function", name: (req.tool_choice as any).function.name };
    } else {
      payload.tool_choice = req.tool_choice;
    }
  }

  if (opts?.includeTemperature !== false && req.temperature !== undefined) {
    payload.temperature = req.temperature;
  }
  if (opts?.includeTemperature !== false && req.top_p !== undefined) {
    payload.top_p = req.top_p;
  }
  if (opts?.includeMaxOutputTokens !== false) {
    const maxOut = req.max_completion_tokens ?? req.max_tokens;
    if (maxOut !== undefined) payload.max_output_tokens = maxOut;
  }
  if (req.reasoning_effort && req.reasoning_effort !== "none") {
    payload.reasoning = { effort: req.reasoning_effort, summary: "auto" };
  }

  return payload;
}

export function formatResponsesJsonToOpenAI(resp: any, modelName: string): ChatCompletionResponse {
  const outputItems = Array.isArray(resp?.output) ? resp.output : [];
  let textContent = typeof resp?.output_text === "string" ? resp.output_text : "";
  let reasoningContent = "";
  const toolCalls: any[] = [];

  for (const item of outputItems) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if ((part?.type === "output_text" || part?.type === "text") && typeof part.text === "string") {
          textContent += part.text;
        }
      }
    } else if (item.type === "reasoning" && Array.isArray(item.summary)) {
      reasoningContent += item.summary.map((s: any) => s?.text || "").filter(Boolean).join("\n");
    } else if (item.type === "function_call" || item.type === "custom_tool_call") {
      toolCalls.push({
        id: item.call_id || item.id || `call_${toolCalls.length}`,
        type: "function",
        function: {
          name: item.name || "",
          arguments:
            typeof item.arguments === "string"
              ? item.arguments
              : typeof item.input === "string"
                ? item.input
                : JSON.stringify(item.arguments ?? item.input ?? {}),
        },
      });
    }
  }

  const u = resp?.usage || {};
  const promptTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0;

  const message: Record<string, unknown> = {
    role: "assistant",
    content: textContent || (toolCalls.length > 0 ? null : ""),
  };
  if (reasoningContent) message.reasoning_content = reasoningContent;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  return {
    id: resp?.id ? `chatcmpl-${resp.id}` : `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: resp?.model || modelName,
    choices: [
      {
        index: 0,
        message: message as any,
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function createResponsesToOpenAITransformStream(modelName: string): TransformStream {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const chatId = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let resolvedModel = modelName;
  let toolCallIndex = 0;
  const itemToToolIdx = new Map<string, number>();
  const argsEmitted = new Set<number>();
  let finishSent = false;
  let usage: any = null;

  const emit = (controller: TransformStreamDefaultController, payload: unknown) => {
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
  };

  const makeChunk = (delta: Record<string, unknown>, finishReason: string | null = null, u?: any) => ({
    id: chatId,
    object: "chat.completion.chunk",
    created,
    model: resolvedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(u ? { usage: u } : {}),
  });

  const processData = (dataStr: string, controller: TransformStreamDefaultController) => {
    if (!dataStr || dataStr === "[DONE]") return;
    let ev: any;
    try {
      ev = JSON.parse(dataStr);
    } catch {
      return;
    }

    const type = ev.type || ev.event;
    const data = ev.data || ev;
    if (data?.response?.model) resolvedModel = data.response.model;

    if (type === "response.output_text.delta" && data.delta) {
      emit(controller, makeChunk({ content: data.delta }));
    } else if (type === "response.reasoning_summary_text.delta" && data.delta) {
      emit(controller, makeChunk({ reasoning_content: data.delta }));
    } else if (
      type === "response.output_item.added" &&
      (data.item?.type === "function_call" || data.item?.type === "custom_tool_call")
    ) {
      const item = data.item;
      const key = item.id || data.item_id || item.call_id || String(toolCallIndex);
      let idx = itemToToolIdx.get(key);
      if (idx === undefined) {
        idx = toolCallIndex++;
        itemToToolIdx.set(key, idx);
      }
      emit(
        controller,
        makeChunk({
          tool_calls: [
            {
              index: idx,
              id: item.call_id || `call_${idx}`,
              type: "function",
              function: { name: item.name || "", arguments: "" },
            },
          ],
        })
      );
    } else if (
      (type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") &&
      data.delta
    ) {
      const idx = (data.item_id && itemToToolIdx.get(data.item_id)) ?? Math.max(0, toolCallIndex - 1);
      argsEmitted.add(idx);
      emit(controller, makeChunk({ tool_calls: [{ index: idx, function: { arguments: data.delta } }] }));
    } else if (
      type === "response.output_item.done" &&
      (data.item?.type === "function_call" || data.item?.type === "custom_tool_call")
    ) {
      const key = data.item?.id || data.item_id;
      const idx = (key && itemToToolIdx.get(key)) ?? Math.max(0, toolCallIndex - 1);
      const fullArgs = data.item?.arguments ?? data.item?.input;
      if (typeof fullArgs === "string" && fullArgs && !argsEmitted.has(idx)) {
        argsEmitted.add(idx);
        emit(controller, makeChunk({ tool_calls: [{ index: idx, function: { arguments: fullArgs } }] }));
      }
    } else if (type === "response.completed" || type === "response.done") {
      const u = data.response?.usage;
      if (u) {
        const promptTokens = Number(u.input_tokens ?? u.prompt_tokens ?? 0) || 0;
        const completionTokens = Number(u.output_tokens ?? u.completion_tokens ?? 0) || 0;
        usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        };
      }
      if (!finishSent) {
        finishSent = true;
        emit(controller, makeChunk({}, toolCallIndex > 0 ? "tool_calls" : "stop", usage || undefined));
      }
    } else if (type === "error" || type === "response.failed") {
      if (!finishSent) {
        finishSent = true;
        const err = data.error || data.response?.error || { message: "Responses API error" };
        emit(controller, { error: err });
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
        if (trimmed.startsWith("data:")) processData(trimmed.slice(5).trim(), controller);
      }
    },
    flush(controller) {
      const trimmed = buffer.trim();
      if (trimmed.startsWith("data:")) processData(trimmed.slice(5).trim(), controller);
      if (!finishSent) {
        emit(controller, makeChunk({}, toolCallIndex > 0 ? "tool_calls" : "stop", usage || undefined));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}

export async function executeResponsesUpstream(opts: {
  url: string;
  headers: Record<string, string>;
  request: ChatCompletionRequest;
  modelName: string;
  forceStream?: boolean;
  defaultInstructions?: string;
  includeTemperature?: boolean;
  includeMaxOutputTokens?: boolean;
  signal?: AbortSignal;
  proxyUrl?: string;
  upstreamProxyUrl?: string;
}): Promise<Response> {
  const body = formatOpenAIToResponsesRequest(opts.request, opts.modelName, {
    defaultInstructions: opts.defaultInstructions ?? CODEX_DEFAULT_INSTRUCTIONS,
    forceStream: opts.forceStream,
    includeTemperature: opts.includeTemperature,
    includeMaxOutputTokens: opts.includeMaxOutputTokens,
  });

  const upstreamRes = await proxiedFetch(opts.url, {
    method: "POST",
    headers: {
      ...opts.headers,
      Accept: body.stream ? "text/event-stream" : "application/json",
    },
    body: JSON.stringify(body),
    signal: opts.signal,
  }, opts.proxyUrl, opts.upstreamProxyUrl);

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text().catch(() => "");
    return new Response(errText || JSON.stringify({ error: { message: `HTTP ${upstreamRes.status}` } }), {
      status: upstreamRes.status,
      headers: { "Content-Type": upstreamRes.headers.get("Content-Type") || "application/json" },
    });
  }

  const contentType = upstreamRes.headers.get("Content-Type") || "";
  const isSse = Boolean(body.stream) || contentType.includes("text/event-stream");

  if (!isSse) {
    const json = await upstreamRes.json().catch(() => ({}));
    return new Response(JSON.stringify(formatResponsesJsonToOpenAI(json, opts.modelName)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const transformed = upstreamRes.body
    ? upstreamRes.body.pipeThrough(createResponsesToOpenAITransformStream(opts.modelName))
    : null;
  const sseRes = new Response(transformed, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });

  if (opts.request.stream) {
    return sseRes;
  }
  return aggregateOpenAISseToJson(sseRes, opts.modelName);
}
