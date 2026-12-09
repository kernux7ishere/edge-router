import type { ChatCompletionChunk } from "@/types/openai";

/**
 * Stream helpers behind P1-C1 (usage accounting for SSE responses).
 *
 * The cascade returns the upstream SSE stream untouched (buffering it would
 * defeat streaming), so the only place a streamed exchange can be metered is
 * on the pipe itself: `meterSseUsage` tees every chunk on its way to the
 * client, collects the `usage` blocks the upstream sends and reports once the
 * stream ends. A stream that never reports usage is still a served request,
 * so it is reported with unknown tokens (`requestCount` only).
 */

export interface StreamUsageSummary {
  /** `usage` blocks were present on the stream (prompt/completion are real). */
  observed: boolean;
  promptTokens: number;
  completionTokens: number;
}

type UsageBlock = {
  prompt_tokens?: unknown;
  input_tokens?: unknown;
  completion_tokens?: unknown;
  output_tokens?: unknown;
  total_tokens?: unknown;
};

function finiteNonNegative(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Reads a `usage`-shaped object (OpenAI or Gemini naming). */
export function parseUsageBlock(usage: unknown): { prompt: number; completion: number } {
  if (!usage || typeof usage !== "object") return { prompt: 0, completion: 0 };
  const u = usage as UsageBlock;
  return {
    prompt: finiteNonNegative(u.prompt_tokens ?? u.input_tokens),
    completion: finiteNonNegative(u.completion_tokens ?? u.output_tokens),
  };
}

/**
 * Folds one streamed chunk into the running summary.
 *
 * OpenAI-compatible streams put a `usage` block on the final chunk (and some
 * gateways on every chunk with *running* totals, so the last block seen wins).
 * Gemini's transformed stream carries `usage_metadata` on every chunk as
 * per-chunk deltas, so those are summed instead. Anthropic's transformed stream
 * puts whole-exchange counts on `message_start` (`message.usage`) and
 * `message_delta` (`usage`). An embedded `error` changes nothing: the request
 * still reached the upstream.
 */
export function accumulateStreamChunk(
  summary: StreamUsageSummary,
  chunk: unknown,
): StreamUsageSummary {
  if (!chunk || typeof chunk !== "object") return summary;
  const c = chunk as ChatCompletionChunk & {
    usage?: UsageBlock;
    usageMetadata?: UsageBlock;
    usage_metadata?: UsageBlock;
    message?: { usage?: UsageBlock };
  };

  // Whole-exchange counters: the last block that reports a dimension wins it
  // (Anthropic streams prompt tokens first, completion tokens later).
  let next = summary;
  for (const block of [c.usage, c.message?.usage]) {
    if (!block) continue;
    const parsed = parseUsageBlock(block);
    if (parsed.prompt === 0 && parsed.completion === 0) continue;
    next = {
      observed: true,
      promptTokens: parsed.prompt > 0 ? parsed.prompt : next.promptTokens,
      completionTokens: parsed.completion > 0 ? parsed.completion : next.completionTokens,
    };
  }

  // Per-chunk counters (Gemini usage metadata): summed.
  for (const block of [c.usage_metadata, c.usageMetadata]) {
    const parsed = parseUsageBlock(block);
    if (parsed.prompt === 0 && parsed.completion === 0) continue;
    next = {
      observed: true,
      promptTokens: next.promptTokens + parsed.prompt,
      completionTokens: next.completionTokens + parsed.completion,
    };
  }
  return next;
}

/** Feeds one raw SSE text chunk into the summary (ignores non-`data:` lines). */
export function accumulateStreamText(
  summary: StreamUsageSummary,
  text: string,
): StreamUsageSummary {
  let next = summary;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    next = accumulateStreamChunk(next, parsed);
  }
  return next;
}

export interface MeterSseUsageOptions {
  /** Called exactly once when the stream ends or is cancelled. */
  onEnd: (summary: StreamUsageSummary) => void;
}

/**
 * Returns a Response whose body mirrors `source` byte-for-byte while the SSE
 * `usage` blocks are collected. `onEnd` fires on normal completion, on an
 * upstream read error and when the client disconnects (cancel) — a request
 * that produced any output is billable either way.
 */
export function meterSseUsage(source: Response, options: MeterSseUsageOptions): Response {
  if (!source.body) return source;
  const reader = source.body.getReader();
  const decoder = new TextDecoder();
  let summary: StreamUsageSummary = { observed: false, promptTokens: 0, completionTokens: 0 };
  // A usage event can arrive in the same chunk as the terminating
  // `data: [DONE]` (or in the chunk before `done`), and read-long polling
  // hands the client a big chunk before it is pulled again — so the summary is
  // reported *as soon as* usage is seen, not only when the stream ends (a
  // stalled/disconnected stream must still be billed for what it delivered).
  let reported = false;
  const report = () => {
    if (reported || !summary.observed) return;
    reported = true;
    try {
      options.onEnd(summary);
    } catch {
      // Metering must never break the response.
    }
  };
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    // Normal end: tell the upstream we are done with it. This is a no-op on an
    // already-closed body; `undefined` (not `reason`) avoids delivering an
    // undefined rejection reason to the source reader.
    void reader.cancel().catch(() => {});
    report();
    if (!reported) {
      // No usage on the stream: still one served request.
      reported = true;
      try {
        options.onEnd(summary);
      } catch {
        // Metering must never break the response.
      }
    }
  };

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          summary = accumulateStreamText(summary, decoder.decode());
          finish();
          controller.close();
          return;
        }
        summary = accumulateStreamText(summary, decoder.decode(value, { stream: true }));
        report();
        controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason).catch(() => {});
    },
  });

  return new Response(body, {
    status: source.status,
    statusText: source.statusText,
    headers: source.headers,
  });
}
