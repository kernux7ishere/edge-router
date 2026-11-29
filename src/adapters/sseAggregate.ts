import type { ChatCompletionResponse } from "@/types/openai";

/**
 * Aggregates an OpenAI-formatted SSE Response into a single non-streaming
 * ChatCompletionResponse JSON Response (used when upstream requires stream: true
 * but the client requested stream: false).
 */
export async function aggregateOpenAISseToJson(
  sseResponse: Response,
  fallbackModel: string
): Promise<Response> {
  if (!sseResponse.ok || !sseResponse.body) {
    return sseResponse;
  }

  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  let id = `chatcmpl-${Date.now()}`;
  let created = Math.floor(Date.now() / 1000);
  let model = fallbackModel;
  let content = "";
  let reasoningContent = "";
  let finishReason: string | null = null;
  let usage: Record<string, unknown> | undefined;
  let streamError: { message?: string; type?: string; code?: string } | null = null;

  const toolCallsMap = new Map<
    number,
    { id: string; type: "function"; function: { name: string; arguments: string } }
  >();

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const dataStr = trimmed.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") return;

    let chunk: any;
    try {
      chunk = JSON.parse(dataStr);
    } catch {
      return;
    }

    if (chunk.error) {
      streamError = chunk.error;
      return;
    }
    if (chunk.id) id = chunk.id;
    if (chunk.created) created = chunk.created;
    if (chunk.model) model = chunk.model;
    if (chunk.usage) usage = chunk.usage;

    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || {};
    if (typeof delta.content === "string") content += delta.content;
    if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content;

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = typeof tc.index === "number" ? tc.index : 0;
        let entry = toolCallsMap.get(idx);
        if (!entry) {
          entry = {
            id: tc.id || `call_${idx}`,
            type: "function",
            function: { name: tc.function?.name || "", arguments: "" },
          };
          toolCallsMap.set(idx, entry);
        } else {
          if (tc.id) entry.id = tc.id;
          if (tc.function?.name) entry.function.name = tc.function.name;
        }
        if (typeof tc.function?.arguments === "string") {
          entry.function.arguments += tc.function.arguments;
        }
      }
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) processLine(line);
    }
    if (buffer.trim()) processLine(buffer);
  } finally {
    reader.releaseLock();
  }

  if (streamError) {
    return new Response(JSON.stringify({ error: streamError }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  const toolCalls = Array.from(toolCallsMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);

  const message: Record<string, unknown> = {
    role: "assistant",
    content: content || (toolCalls.length > 0 ? null : ""),
  };
  if (reasoningContent) message.reasoning_content = reasoningContent;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;

  const result: ChatCompletionResponse & { usage?: any } = {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: message as any,
        finish_reason: (finishReason || (toolCalls.length > 0 ? "tool_calls" : "stop")) as any,
      },
    ],
    usage: (usage as any) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };

  return new Response(JSON.stringify(result), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}
