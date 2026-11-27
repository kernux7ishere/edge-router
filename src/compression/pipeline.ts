import type { ChatCompletionRequest, ChatMessage } from "@/types/openai";
import type { OutputStyle } from "@/types/provider";

/**
 * Applies context compression and output style injection to chat requests.
 */
export function applyContextCompression(
  request: ChatCompletionRequest,
  outputStyle?: OutputStyle | string
): ChatCompletionRequest {
  let messages = [...request.messages];

  // 1. Session deduplication (preserves user, tool, and tool_calls messages)
  messages = deduplicateMessages(messages);

  // 2. Lite compression (strips ANSI terminal codes and excessive whitespace)
  messages = messages.map((msg) => {
    if (typeof msg.content === "string") {
      return {
        ...msg,
        content: compressTextLite(msg.content),
      };
    }
    return msg;
  });

  // 3. Output style injection into system prompt
  const style = outputStyle || request.output_style || "none";
  if (style !== "none") {
    messages = injectOutputStyle(messages, style);
  }

  return {
    ...request,
    messages,
  };
}

function deduplicateMessages(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  const seenHashes = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "user") {
      result.push(msg);
      continue;
    }

    const hasToolCalls = Array.isArray((msg as any).tool_calls) && (msg as any).tool_calls.length > 0;
    if (msg.role === "tool" || hasToolCalls) {
      result.push(msg);
      continue;
    }

    const contentStr = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    let hash = 0;
    for (let i = 0; i < contentStr.length; i++) {
      hash = (hash << 5) - hash + contentStr.charCodeAt(i);
      hash |= 0;
    }
    const hashKey = `${msg.role}:${hash}`;

    if (!seenHashes.has(hashKey)) {
      seenHashes.add(hashKey);
      result.push(msg);
    }
  }

  return result;
}

function compressTextLite(text: string): string {
  if (!text || text.length < 50) return text;

  return text
    .replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/[ \t]{3,}/g, "  ")
    .replace(/\n{3,}/g, "\n\n");
}

function injectOutputStyle(messages: ChatMessage[], style: string): ChatMessage[] {
  const stylePrompts: Record<string, string> = {
    concise:
      "\n[STYLE: CONCISE PROSE] Be direct, clear, and economical with words. Avoid obvious introductions and conclusions.",
    yagni:
      "\n[STYLE: YAGNI - MINIMAL CODE] Provide only the strictly necessary code. Avoid premature abstractions or unnecessary boilerplate.",
    ponytail:
      "\n[STYLE: SENIOR PRAGMATIC] Focus 100% on the practical solution without fluff or unnecessary theory. Go straight to the file and command.",
    "action-first":
      "\n[STYLE: ACTION FIRST] Start your response directly with the action or code. No greetings or preamble.",
  };

  const instruction = stylePrompts[style];
  if (!instruction) return messages;

  const firstSystem = messages.find((m) => m.role === "system");
  if (firstSystem) {
    firstSystem.content =
      (typeof firstSystem.content === "string"
        ? firstSystem.content
        : JSON.stringify(firstSystem.content)) + instruction;
    return messages;
  }

  return [{ role: "system", content: instruction.trim() }, ...messages];
}
