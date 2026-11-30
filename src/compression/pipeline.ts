import type { ChatCompletionRequest, ChatMessage } from "@/types/openai";
import type { OutputStyle } from "@/types/provider";

/**
 * Applies context compression and output style injection to chat requests.
 *
 * `skipLiteCompression` lets a caller that already inspected the raw request
 * (e.g. the chat handler) skip the per-message whitespace scan when the raw
 * body cannot contain any compressible run.
 */
export function applyContextCompression(
  request: ChatCompletionRequest,
  outputStyle?: OutputStyle | string,
  skipLiteCompression = false
): ChatCompletionRequest {
  let messages = deduplicateMessages(request.messages);

  // 2. Lite compression (strips ANSI terminal codes and excessive whitespace).
  // Only allocate a new message object when the content actually changed;
  // otherwise reuse the original reference (avoids N object copies/request).
  if (!skipLiteCompression) messages = compressMessagesLite(messages);

  // 3. Output style injection into system prompt
  const style = outputStyle || request.output_style || "none";
  if (style !== "none") {
    messages = injectOutputStyle(messages, style);
  }

  // If no message was dropped or rewritten, return the original request object
  // so callers can cheaply detect "unchanged" (enables the raw-body fast path).
  if (messages === request.messages) return request;

  return {
    ...request,
    messages,
  };
}

function deduplicateMessages(messages: ChatMessage[]): ChatMessage[] {
  // Per-role sets keyed by content. Results are materialised lazily: the common
  // case (no duplicates) returns the original array without allocating.
  let result: ChatMessage[] | null = null;
  const seenByRole = new Map<string, Set<string>>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];

    if (msg.role === "user") {
      if (result) result.push(msg);
      continue;
    }

    const hasToolCalls = Array.isArray((msg as any).tool_calls) && (msg as any).tool_calls.length > 0;
    if (msg.role === "tool" || hasToolCalls) {
      if (result) result.push(msg);
      continue;
    }

    const contentStr = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    let seen = seenByRole.get(msg.role);
    if (!seen) {
      seen = new Set<string>();
      seenByRole.set(msg.role, seen);
    }

    if (seen.has(contentStr)) {
      if (!result) result = messages.slice(0, i);
    } else {
      seen.add(contentStr);
      if (result) result.push(msg);
    }
  }

  return result ?? messages;
}

// Cheap native substring scans replace the old alternation regex, which was the
// single biggest per-request cost for large multi-message bodies (it scanned
// every character of every message).
const ESC = "\u001B";
const SPACES_TEST = /[ \t]{3,}/;
const ANSI_RE = /\u001B\[[0-9;]*[a-zA-Z]/g;
const SPACES_RE = /[ \t]{3,}/g;
const NEWLINES_RE = /\n{3,}/g;

function compressMessagesLite(messages: ChatMessage[]): ChatMessage[] {
  let next: ChatMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (typeof msg.content !== "string") continue;
    const compressed = compressTextLite(msg.content);
    if (compressed === msg.content) continue;
    if (!next) next = messages.slice();
    next[i] = { ...msg, content: compressed };
  }
  return next ?? messages;
}

function compressTextLite(text: string): string {
  if (!text || text.length < 50) return text;

  const hasAnsi = text.indexOf(ESC) !== -1;
  const hasNewlines = text.indexOf("\n\n\n") !== -1;
  // A regex test over each (small) message is consistently faster than
  // `indexOf("   ")` on V8, and also catches mixed space/tab runs.
  const hasSpaces = SPACES_TEST.test(text);
  if (!hasAnsi && !hasSpaces && !hasNewlines) return text;

  let out = text;
  if (hasAnsi) out = out.replace(ANSI_RE, "");
  if (hasSpaces) out = out.replace(SPACES_RE, "  ");
  if (hasNewlines) out = out.replace(NEWLINES_RE, "\n\n");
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
