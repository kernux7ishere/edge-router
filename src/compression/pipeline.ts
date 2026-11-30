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

  // 2. Lite compression (strips ANSI terminal codes and excessive whitespace).
  // Only allocate a new message object when the content actually changed;
  // otherwise reuse the original reference (avoids N object copies/request).
  messages = messages.map((msg) => {
    if (typeof msg.content !== "string") return msg;
    const compressed = compressTextLite(msg.content);
    if (compressed === msg.content) return msg;
    return { ...msg, content: compressed };
  });

  // 3. Output style injection into system prompt
  const style = outputStyle || request.output_style || "none";
  if (style !== "none") {
    messages = injectOutputStyle(messages, style);
  }

  // If no message was dropped or rewritten, return the original request object
  // so callers can cheaply detect "unchanged" (enables the raw-body fast path).
  if (
    messages.length === request.messages.length &&
    messages.every((m, i) => m === request.messages[i])
  ) {
    return request;
  }

  return {
    ...request,
    messages,
  };
}

function deduplicateMessages(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  // Per-role Sets keyed by the content string itself. V8 hashes map keys
  // lazily and compares identical strings fast, so this avoids the previous
  // slice(0,64)+slice(-64)+hashString work per long message (~0.5ms/400msgs).
  const seenByRole = new Map<string, Set<string>>();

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
  let seen = seenByRole.get(msg.role);
  if (!seen) {
  seen = new Set<string>();
  seenByRole.set(msg.role, seen);
  }
  if (!seen.has(contentStr)) {
  seen.add(contentStr);
  result.push(msg);
  }
  }

  return result;
}

// One combined sentinel test instead of three sequential `indexOf` scans over
// the full string (which cost ~0.7ms for a 400-message payload). Only when a
// sentinel is present do we run the (more expensive) replacements.
const LITE_SENTINEL = /\u001B|[ \t]{3,}|\n{3,}/;
const ANSI_RE = /\u001B\[[0-9;]*[a-zA-Z]/g;
const SPACES_RE = /[ \t]{3,}/g;
const NEWLINES_RE = /\n{3,}/g;

function compressTextLite(text: string): string {
  if (!text || text.length < 50) return text;
  if (!LITE_SENTINEL.test(text)) return text;
  return text.replace(ANSI_RE, "").replace(SPACES_RE, "  ").replace(NEWLINES_RE, "\n\n");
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
