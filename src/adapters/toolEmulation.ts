// Prompt-based function calling emulation for providers lacking native tool support.

import type { ChatCompletionRequest, ChatMessage, ToolCall } from "@/types/openai";
import { SHARED_TEXT_ENCODER } from "./sseStream";

const JSON_FENCE_RE = /```(?:json)?\s*([\s\S]*?)```/;
const SSE_TEXT_SLICE = 80;

function stringifyContent(content: ChatMessage["content"]): string {
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function buildToolDirective(toolChoice: ChatCompletionRequest["tool_choice"]): string {
  if (toolChoice === "required") {
    return "You MUST use one or more tools. Respond STRICTLY with this JSON and nothing else:";
  }
  if (typeof toolChoice === "object" && toolChoice) {
    const forcedName = (toolChoice as { function?: { name?: string } }).function?.name;
    if (forcedName) {
      return `You MUST call the tool "${forcedName}". Respond STRICTLY with this JSON:`;
    }
  }
  return "If you need to use a tool, respond STRICTLY with this JSON and nothing else:";
}

export function injectToolCallingPrompt(request: ChatCompletionRequest): ChatCompletionRequest {
  if (!request.tools?.length) return request;
  if (request.tool_choice === "none") {
    return { ...request, tools: undefined, tool_choice: undefined };
  }

  const schemaJson = JSON.stringify(
    request.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description || "",
      parameters: t.function.parameters || {},
    })),
  );

  const instruction = [
    "",
    "[TOOL CALLING INSTRUCTION]",
    "You have access to the following tools:",
    schemaJson,
    "",
    buildToolDirective(request.tool_choice),
    "```json",
    "{",
    '  "tool_calls": [{ "name": "<tool_name>", "arguments": {} }]',
    "}",
    "```",
    "Use ONLY tool names listed above. If no tool needed, respond normally.",
  ].join("\n");

  const rewritten: ChatMessage[] = new Array(request.messages.length);
  let firstSystemIdx = -1;

  for (let i = 0; i < request.messages.length; i++) {
    const msg = request.messages[i];
    if (msg.role === "tool") {
      rewritten[i] = {
        role: "user",
        content: `[Tool result for call ${msg.tool_call_id || "unknown"}]:\n${stringifyContent(msg.content)}`,
      };
    } else if (msg.role === "assistant" && msg.tool_calls?.length) {
      const summary = msg.tool_calls
        .map((tc) => `[Called tool ${tc.function.name}(${tc.function.arguments})]`)
        .join("\n");
      const baseText = typeof msg.content === "string" ? msg.content : "";
      rewritten[i] = {
        role: "assistant",
        content: baseText ? `${baseText}\n${summary}`.trim() : summary,
      };
    } else {
      if (msg.role === "system" && firstSystemIdx === -1) firstSystemIdx = i;
      rewritten[i] = { ...msg };
    }
  }

  if (firstSystemIdx !== -1) {
    rewritten[firstSystemIdx].content = `${stringifyContent(rewritten[firstSystemIdx].content)}\n${instruction}`;
  } else {
    rewritten.unshift({ role: "system", content: instruction.trim() });
  }

  return {
    ...request,
    messages: rewritten,
    tools: undefined,
    tool_choice: undefined,
    stream: false,
  };
}

function tryExtractJsonPayload(text: string): unknown | null {
  if (!text) return null;
  const fenced = JSON_FENCE_RE.exec(text);
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // Fall through to outer brace extraction
    }
  }
  const open = text.indexOf("{");
  const close = text.lastIndexOf("}");
  if (open !== -1 && close > open) {
    try {
      return JSON.parse(text.slice(open, close + 1));
    } catch {
      return null;
    }
  }
  return null;
}

export function parseEmulatedToolCalls(
  content: string,
  declaredTools?: ChatCompletionRequest["tools"],
  options?: { parallelToolCalls?: boolean },
): { content: string | null; tool_calls?: ToolCall[] } {
  if (!content) return { content: null };

  const parsed = tryExtractJsonPayload(content);
  if (!parsed || typeof parsed !== "object") return { content };

  const record = parsed as Record<string, unknown>;
  const candidates = Array.isArray(record.tool_calls)
    ? record.tool_calls
    : typeof record.name === "string"
      ? [record]
      : null;

  if (!candidates?.length) return { content };

  const allowedNames = declaredTools?.length
    ? new Set(declaredTools.map((t) => t.function.name))
    : null;

  const calls: ToolCall[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const entry = candidates[i];
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const fnName = String(item.name || item.function_name || "");
    if (!fnName || (allowedNames && !allowedNames.has(fnName))) continue;

    let serializedArgs = "{}";
    try {
      serializedArgs =
        typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments ?? {});
      JSON.parse(serializedArgs);
    } catch {
      serializedArgs = "{}";
    }

    calls.push({
      id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
      type: "function",
      function: { name: fnName, arguments: serializedArgs },
    });

    if (options?.parallelToolCalls === false) break;
  }

  return calls.length > 0 ? { content: null, tool_calls: calls } : { content };
}

export function postProcessEmulatedResponse(body: any, originalRequest: ChatCompletionRequest): any {
  const firstChoice = body?.choices?.[0];
  const rawContent = firstChoice?.message?.content;
  if (!rawContent) return body;

  const parsed = parseEmulatedToolCalls(rawContent, originalRequest.tools, {
    parallelToolCalls: (originalRequest as { parallel_tool_calls?: boolean }).parallel_tool_calls,
  });

  firstChoice.message.content = parsed.content;
  if (parsed.tool_calls) {
    firstChoice.message.tool_calls = parsed.tool_calls;
    firstChoice.finish_reason = "tool_calls";
  }
  return body;
}

export function completionToSSE(body: any): Response {
  const model = body.model || "unknown";
  const id = body.id || `chatcmpl-${crypto.randomUUID().slice(0, 10)}`;
  const created = body.created || Math.floor(Date.now() / 1000);
  const choice = body.choices?.[0];
  const msg = choice?.message;

  const formatFrame = (delta: Record<string, unknown>, finishReason: string | null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`;

  const frames: string[] = [formatFrame({ role: "assistant" }, null)];

  if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0) {
    for (let i = 0; i < msg.tool_calls.length; i++) {
      const tc = msg.tool_calls[i];
      frames.push(
        formatFrame(
          {
            tool_calls: [
              {
                index: i,
                id: tc.id,
                type: "function",
                function: { name: tc.function.name, arguments: tc.function.arguments },
              },
            ],
          },
          null,
        ),
      );
    }
  } else if (typeof msg?.content === "string" && msg.content.length > 0) {
    for (let offset = 0; offset < msg.content.length; offset += SSE_TEXT_SLICE) {
      frames.push(formatFrame({ content: msg.content.slice(offset, offset + SSE_TEXT_SLICE) }, null));
    }
  }

  const finalReason = msg?.tool_calls ? "tool_calls" : choice?.finish_reason || "stop";
  frames.push(formatFrame({}, finalReason));
  frames.push("data: [DONE]\n\n");

  return new Response(SHARED_TEXT_ENCODER.encode(frames.join("")), {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}
