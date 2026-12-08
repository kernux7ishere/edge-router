import type { ChatCompletionRequest, ChatCompletionResponse } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { egressFetchWithFallback, type EgressSetting } from "@/routing/egress";

function extractOllamaContent(content: unknown): { text: string; images: string[] } {
  if (typeof content === "string") return { text: content, images: [] };
  if (!Array.isArray(content)) return { text: "", images: [] };
  const texts: string[] = [];
  const images: string[] = [];
  for (const part of content as any[]) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "image_url") {
      const url = typeof part.image_url === "string" ? part.image_url : part.image_url?.url;
      if (typeof url === "string" && url.startsWith("data:")) {
        const idx = url.indexOf(";base64,");
        if (idx !== -1) images.push(url.slice(idx + 8));
      }
    }
  }
  return { text: texts.join("\n"), images };
}

export function formatOpenAIToOllamaRequest(
  req: ChatCompletionRequest,
  modelName: string
): Record<string, unknown> {
  const toolCallMap = new Map<string, string>();
  for (const msg of req.messages || []) {
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.id && tc.function?.name) toolCallMap.set(tc.id, tc.function.name);
      }
    }
  }

  const messages: any[] = [];
  for (const msg of req.messages || []) {
    if (msg.role === "tool") {
      const { text } = extractOllamaContent(msg.content);
      if (!text) continue;
      messages.push({
        role: "tool",
        tool_name: toolCallMap.get(msg.tool_call_id || "") || msg.name || "unknown_tool",
        content: text,
      });
      continue;
    }

    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const { text } = extractOllamaContent(msg.content);
      messages.push({
        role: "assistant",
        content: text,
        tool_calls: msg.tool_calls.map((tc, idx) => {
          let args: Record<string, unknown> = {};
          if (typeof tc.function?.arguments === "string") {
            try {
              args = JSON.parse(tc.function.arguments || "{}");
            } catch {}
          } else if (tc.function?.arguments && typeof tc.function.arguments === "object") {
            args = tc.function.arguments as any;
          }
          return {
            type: "function",
            function: {
              index: idx,
              name: tc.function?.name || "",
              arguments: args,
            },
          };
        }),
      });
      continue;
    }

    const { text, images } = extractOllamaContent(msg.content);
    const out: Record<string, unknown> = { role: msg.role, content: text };
    if (images.length > 0) out.images = images;
    messages.push(out);
  }

  const payload: Record<string, unknown> = {
    model: modelName,
    messages,
    stream: req.stream ?? false,
  };

  const options: Record<string, unknown> = {};
  if (req.temperature !== undefined) options.temperature = req.temperature;
  if (req.max_tokens !== undefined) options.num_predict = req.max_tokens;
  else if (req.max_completion_tokens !== undefined) options.num_predict = req.max_completion_tokens;
  if (req.top_p !== undefined) options.top_p = req.top_p;
  if (Object.keys(options).length > 0) payload.options = options;

  if (Array.isArray(req.tools) && req.tools.length > 0) payload.tools = req.tools;
  if (req.tool_choice !== undefined) payload.tool_choice = req.tool_choice;

  return payload;
}

function convertOllamaToolCalls(toolCalls: any[]): any[] {
  return toolCalls.map((tc, i) => ({
    index: tc.function?.index ?? i,
    id: tc.id || `call_${Date.now()}_${i}`,
    type: "function",
    function: {
      name: tc.function?.name || "",
      arguments:
        typeof tc.function?.arguments === "string"
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments || {}),
    },
  }));
}

export function formatOllamaToOpenAIResponse(body: any, modelName: string): ChatCompletionResponse {
  const msg = body?.message || {};
  const content = typeof msg.content === "string" ? msg.content : "";
  const thinking = typeof msg.thinking === "string" ? msg.thinking : "";
  const toolCalls = Array.isArray(msg.tool_calls) ? convertOllamaToolCalls(msg.tool_calls) : [];

  const message: Record<string, unknown> = {
    role: "assistant",
    content: content || (toolCalls.length > 0 ? null : ""),
  };
  if (thinking) message.reasoning_content = thinking;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const promptTokens = Number(body?.prompt_eval_count) || 0;
  const completionTokens = Number(body?.eval_count) || 0;
  const finishReason =
    toolCalls.length > 0 ? "tool_calls" : body?.done_reason === "length" ? "length" : "stop";

  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body?.model || modelName,
    choices: [{ index: 0, message: message as any, finish_reason: finishReason }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

export function createOllamaNdjsonToOpenAISseStream(modelName: string): TransformStream {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let resolvedModel = modelName;
  let hadToolCalls = false;
  let sentDone = false;

  const emit = (controller: TransformStreamDefaultController, delta: Record<string, unknown>, finishReason: string | null = null, usage?: any) => {
    controller.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: resolvedModel,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(usage ? { usage } : {}),
        })}\n\n`
      )
    );
  };

  const processLine = (line: string, controller: TransformStreamDefaultController) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let chunk: any;
    try {
      chunk = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (chunk.model) resolvedModel = chunk.model;

    if (chunk.done) {
      sentDone = true;
      const promptTokens = Number(chunk.prompt_eval_count) || 0;
      const completionTokens = Number(chunk.eval_count) || 0;
      const finishReason = hadToolCalls ? "tool_calls" : chunk.done_reason === "length" ? "length" : "stop";
      emit(controller, {}, finishReason, {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      });
      return;
    }

    const msg = chunk.message;
    if (!msg) return;
    const delta: Record<string, unknown> = {};
    if (typeof msg.content === "string" && msg.content) delta.content = msg.content;
    if (typeof msg.thinking === "string" && msg.thinking) delta.reasoning_content = msg.thinking;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      hadToolCalls = true;
      delta.tool_calls = convertOllamaToolCalls(msg.tool_calls);
    }
    if (Object.keys(delta).length > 0) emit(controller, delta);
  };

  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line, controller);
    },
    flush(controller) {
      if (buffer.trim()) processLine(buffer, controller);
      if (!sentDone) emit(controller, {}, hadToolCalls ? "tool_calls" : "stop");
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });
}

export async function executeOllamaRequest(
  request: ChatCompletionRequest,
  apiKey: string,
  modelName: string,
  baseUrl = "https://ollama.com/api/chat",
  signal?: AbortSignal,
  env?: EnvBindings,
  egressSetting?: EgressSetting
): Promise<Response> {
  const cleanModel = modelName.replace(/^ollama\//, "");
  const url = baseUrl.replace(/\/+$/, "").endsWith("/api/chat")
    ? baseUrl.replace(/\/+$/, "")
    : `${baseUrl.replace(/\/+$/, "")}/api/chat`;

  const payload = formatOpenAIToOllamaRequest(request, cleanModel);
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify(payload),
    signal,
  };
  const res = env
    ? (await egressFetchWithFallback(env, "ollama", url, init, undefined, egressSetting)).response
    : await fetch(url, init);

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return new Response(errText || JSON.stringify({ error: { message: `Ollama HTTP ${res.status}` } }), {
      status: res.status,
      headers: { "Content-Type": res.headers.get("Content-Type") || "application/json" },
    });
  }

  if (!request.stream) {
    const json = await res.json().catch(() => ({}));
    return new Response(JSON.stringify(formatOllamaToOpenAIResponse(json, modelName)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const transformed = res.body ? res.body.pipeThrough(createOllamaNdjsonToOpenAISseStream(modelName)) : null;
  return new Response(transformed, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
