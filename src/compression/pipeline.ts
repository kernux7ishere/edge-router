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

    // Cheap duplicate key: hash only the first/last slice + length instead of
    // walking every character of the (potentially 100k+ char) content string.
    const contentStr = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    const len = contentStr.length;
    const head = contentStr.slice(0, 64);
    const tail = len > 64 ? contentStr.slice(len - 64) : "";
    const hashKey = `${msg.role}:${len}:${hashString(head)}:${hashString(tail)}`;


    if (!seenHashes.has(hashKey)) {
      seenHashes.add(hashKey);
      result.push(msg);
    }
  }

  return result;
}

/** Small bounded string hash (djb2-style) for duplicate detection keys. */
function hashString(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
  hash = (hash << 5) - hash + text.charCodeAt(i);
  hash |= 0;
  }
  return hash;
}

function compressTextLite(text: string): string {
  if (!text || text.length < 50) return text;

  let out = text;
  // Each regex only runs when a cheap literal pre-check says it can match,
  // avoiding ~3 full passes over every message body on each request.
  if (out.indexOf("\x1B") !== -1) out = out.replace(/\x1B\[[0-9;]*[a-zA-Z]/g, "");
  if (out.indexOf("   ") !== -1) out = out.replace(/[ \t]{3,}/g, "  ");
  if (out.indexOf("\n\n\n") !== -1) out = out.replace(/\n{3,}/g, "\n\n");
  return out;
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

  const idx = messages.findIndex((m) => m.role === "system");
  if (idx !== -1) {
      const firstSystem = messages[idx];
      const merged =
        (typeof firstSystem.content === "string"
          ? firstSystem.content
          : JSON.stringify(firstSystem.content)) + instruction;
      // Copy instead of mutating: `messages` may share object refs with the
      // caller's request.messages.
      const next = messages.slice();
      next[idx] = { ...firstSystem, content: merged };
      return next;
    }
  return [{ role: "system", content: instruction.trim() }, ...messages];
}
