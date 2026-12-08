import { describe, expect, it, vi } from "vitest";
import { meterSseUsage, type StreamUsageSummary } from "@/routing/streamUsage";

/**
 * Live (#1): a streamed chat left the master usage count unchanged. The meter
 * only reported when the stream *closed*: a client that stops reading after
 * the `[DONE]` chunk, a cancelled stream, or a usage event that arrives in the
 * same chunk as `[DONE]` (reported before the next pull) never reached the
 * write. Usage is now reported as soon as it is seen, exactly once.
 */

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[i++]));
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

const USAGE_AND_DONE =
  'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n' +
  "data: [DONE]\n\n";

describe("stream usage metering", () => {
  it("reports the tokens as soon as usage arrives, before the stream is read to the end", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(
      sseResponse(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n', USAGE_AND_DONE, "data: [DONE]\n\n"]),
      { onEnd: (summary) => reports.push(summary) },
    );
    // Read the first two chunks only — the client stops after [DONE].
    const reader = metered.body!.getReader();
    await reader.read();
    await reader.read();
    // Reported even though the reader never saw `done`.
    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual({ observed: true, promptTokens: 12, completionTokens: 4 });
    await reader.cancel();
    // Cancelling after the report must not double count.
    expect(reports).toHaveLength(1);
  });

  it("a cancelled stream is still billed for a served request", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n']), {
      onEnd: (s) => reports.push(s),
    });
    const reader = metered.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(reports).toEqual([{ observed: false, promptTokens: 0, completionTokens: 0 }]);
  });

  it("reports exactly once on normal completion", async () => {
    const onEnd = vi.fn();
    const metered = meterSseUsage(
      sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', USAGE_AND_DONE]),
      { onEnd },
    );
    await new Response(metered.body).text();
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd.mock.calls[0][0]).toMatchObject({ observed: true, promptTokens: 12, completionTokens: 4 });
  });

  it("usage after the last visible chunk still counts on completion", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(
      sseResponse(['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', USAGE_AND_DONE]),
      { onEnd: (s) => reports.push(s) },
    );
    await new Response(metered.body).text();
    expect(reports[0].promptTokens).toBe(12);
  });
});
