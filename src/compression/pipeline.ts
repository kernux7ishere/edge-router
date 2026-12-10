// Zero-copy-by-default prompt deduplication, whitespace compaction, and output style injection.

import type { ChatCompletionRequest, ChatMessage } from "@/types/openai";
import type { OutputStyle } from "@/types/provider";

const ESCAPE_CHAR = "\u001B";
const MIN_COMPRESS_LEN = 50;
const RUN_SPACES_TEST_RE = /[ \t]{3,}/;
const ANSI_SEQ_RE = /\u001B\[[0-9;]*[a-zA-Z]/g;
const RUN_SPACES_RE = /[ \t]{3,}/g;
const RUN_NEWLINES_RE = /\n{3,}/g;

const OUTPUT_STYLE_DIRECTIVES: Readonly<Record<string, string>> = {
  concise:
    "\n[STYLE: CONCISE PROSE] Be direct, clear, and economical with words. Avoid obvious introductions and conclusions.",
  yagni:
    "\n[STYLE: YAGNI - MINIMAL CODE] Provide only the strictly necessary code. Avoid premature abstractions or unnecessary boilerplate.",
  ponytail:
    "\n[STYLE: SENIOR PRAGMATIC] Focus 100% on the practical solution without fluff or unnecessary theory. Go straight to the file and command.",
  "action-first":
    "\n[STYLE: ACTION FIRST] Start your response directly with the action or code. No greetings or preamble.",
};

function dedupeRepeatedNonUserMessages(messages: ChatMessage[]): ChatMessage[] {
  let out: ChatMessage[] | null = null;
  const seenPerRole = new Map<string, Set<string>>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const preserve =
      msg.role === "user" ||
      msg.role === "tool" ||
      (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0);

    if (preserve) {
      if (out) out.push(msg);
      continue;
    }

    const fingerprint = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
    let bucket = seenPerRole.get(msg.role);
    if (!bucket) {
      bucket = new Set();
      seenPerRole.set(msg.role, bucket);
    }

    if (bucket.has(fingerprint)) {
      if (!out) out = messages.slice(0, i);
    } else {
      bucket.add(fingerprint);
      if (out) out.push(msg);
    }
  }

  return out ?? messages;
}

function compactText(text: string): string {
  if (text.length < MIN_COMPRESS_LEN) return text;
  const hasAnsi = text.indexOf(ESCAPE_CHAR) !== -1;
  const hasBlankRuns = text.indexOf("\n\n\n") !== -1;
  const hasSpaceRuns = RUN_SPACES_TEST_RE.test(text);
  if (!hasAnsi && !hasBlankRuns && !hasSpaceRuns) return text;

  let result = text;
  if (hasAnsi) result = result.replace(ANSI_SEQ_RE, "");
  if (hasSpaceRuns) result = result.replace(RUN_SPACES_RE, "  ");
  if (hasBlankRuns) result = result.replace(RUN_NEWLINES_RE, "\n\n");
  return result;
}

function compactMessageTexts(messages: ChatMessage[]): ChatMessage[] {
  let copy: ChatMessage[] | null = null;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (typeof msg.content !== "string") continue;
    const compacted = compactText(msg.content);
    if (compacted === msg.content) continue;
    if (!copy) copy = messages.slice();
    copy[i] = { ...msg, content: compacted };
  }
  return copy ?? messages;
}

function appendStyleDirective(messages: ChatMessage[], style: string): ChatMessage[] {
  const directive = OUTPUT_STYLE_DIRECTIVES[style];
  if (!directive) return messages;

  const sysIdx = messages.findIndex((m) => m.role === "system");
  if (sysIdx === -1) {
    return [{ role: "system", content: directive.trim() }, ...messages];
  }

  const sysMsg = messages[sysIdx];
  const base = typeof sysMsg.content === "string" ? sysMsg.content : JSON.stringify(sysMsg.content);
  const copy = messages.slice();
  copy[sysIdx] = { ...sysMsg, content: base + directive };
  return copy;
}

/**
 * Deduplicates redundant non-user turns, strips ANSI/whitespace bloat, and applies
 * any configured output style. Returns the original reference unchanged when no edits apply.
 */
export function applyContextCompression(
  request: ChatCompletionRequest,
  outputStyle?: OutputStyle | string,
  skipLiteCompression = false,
): ChatCompletionRequest {
  let messages = dedupeRepeatedNonUserMessages(request.messages);
  if (!skipLiteCompression) {
    messages = compactMessageTexts(messages);
  }

  const style = outputStyle || request.output_style || "none";
  if (style !== "none") {
    messages = appendStyleDirective(messages, style);
  }

  return messages === request.messages ? request : { ...request, messages };
}
