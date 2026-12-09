import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accumulateStreamText, meterSseUsage, type StreamUsageSummary } from "@/routing/streamUsage";
import { executeCloudflareAI } from "@/adapters/cloudflare-ai";
import {
  CHAT_NEURON_SOFT_CAP,
  DAILY_NEURON_LIMIT,
  RESERVED_UTILITY_NEURONS,
  checkWorkersAiNeuronBudget,
  estimateNeurons,
  recordWorkersAiNeurons,
  resetNeuronGuardForTests,
} from "@/routing/neuronGuard";
import { fetchWithJinaReader } from "@/search/jina";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";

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

function makeChatReq(overrides: Partial<ChatCompletionRequest> = {}): ChatCompletionRequest {
  return {
    model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    messages: [{ role: "user", content: "Hello Workers AI, please summarize this paragraph." }],
    ...overrides,
  } as ChatCompletionRequest;
}

function makeMockD1() {
  const rows = new Map<
    string,
    { day: string; neurons: number; chat_neurons: number; utility_neurons: number; requests: number; updated_at: number }
  >();
  let selectCalls = 0;
  let upsertCalls = 0;

  const db = {
    prepare(sql: string) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      return {
        bind(...args: unknown[]) {
          return {
            async run() {
              if (/^INSERT INTO ai_neurons_daily/i.test(normalized)) {
                upsertCalls++;
                const [day, neurons, chatN, utilN, updatedAt] = args as [string, number, number, number, number];
                const prev = rows.get(day);
                if (prev) {
                  prev.neurons += neurons;
                  prev.chat_neurons += chatN;
                  prev.utility_neurons += utilN;
                  prev.requests += 1;
                  prev.updated_at = Math.max(prev.updated_at, updatedAt);
                } else {
                  rows.set(day, {
                    day,
                    neurons,
                    chat_neurons: chatN,
                    utility_neurons: utilN,
                    requests: 1,
                    updated_at: updatedAt,
                  });
                }
              }
              return { success: true };
            },
            async first<T>() {
              if (/^SELECT neurons FROM ai_neurons_daily/i.test(normalized)) {
                selectCalls++;
                const day = args[0] as string;
                const row = rows.get(day);
                return (row ? { neurons: row.neurons } : null) as T | null;
              }
              return null;
            },
          };
        },
        async run() {
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;

  return { db, rows, getSelectCalls: () => selectCalls, getUpsertCalls: () => upsertCalls };
}

beforeEach(() => {
  resetNeuronGuardForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("C4: SSE streamUsage reassembly, pre-filter & multi-event metering", () => {
  it("reassembles SSE usage lines split arbitrarily across TCP chunks", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: {"choices":[{"delta":{}}],"usa',
        'ge":{"prompt_tokens":42,"comp',
        'letion_tokens":19}}\n\ndata: [DONE]\n\n',
      ]),
      { onEnd: (s) => reports.push(s) },
    );

    const text = await new Response(metered.body).text();
    expect(text).toContain('"prompt_tokens":42');
    expect(reports).toEqual([{ observed: true, promptTokens: 42, completionTokens: 19 }]);
  });

  it("skips JSON.parse on SSE lines without a usage token", () => {
    const parseSpy = vi.spyOn(JSON, "parse");
    const lines = [
      'data: {"choices":[{"delta":{"content":"a"}}]}',
      'data: {"choices":[{"delta":{"content":"b"}}]}',
      'data: {"choices":[{"delta":{"content":"c"}}]}',
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":5}}',
      "data: [DONE]",
    ].join("\n");

    const summary = accumulateStreamText({ observed: false, promptTokens: 0, completionTokens: 0 }, lines);
    expect(summary).toEqual({ observed: true, promptTokens: 10, completionTokens: 5 });
    expect(parseSpy).toHaveBeenCalledTimes(1);
  });

  it("captures BOTH prompt and completion tokens across Anthropic message_start and message_delta", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(
      sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":128}}}\n\n',
        'data: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n',
        'data: {"type":"message_delta","usage":{"output_tokens":37}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ]),
      { onEnd: (s) => reports.push(s) },
    );

    const reader = metered.body!.getReader();
    // Chunk 0: message_start (completionTokens is still 0 -> must NOT lock in report yet)
    await reader.read();
    expect(reports).toHaveLength(0);
    // Chunk 1: content delta
    await reader.read();
    expect(reports).toHaveLength(0);
    // Drain remaining chunks
    while (!(await reader.read()).done) {}

    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual({ observed: true, promptTokens: 128, completionTokens: 37 });
  });

  it("accumulates ALL Gemini per-chunk usage_metadata deltas instead of reporting after chunk 1", async () => {
    const reports: StreamUsageSummary[] = [];
    const metered = meterSseUsage(
      sseResponse([
        'data: {"usage_metadata":{"prompt_tokens":10,"completion_tokens":4}}\n\n',
        'data: {"usage_metadata":{"prompt_tokens":0,"completion_tokens":6}}\n\n',
        'data: {"usage_metadata":{"prompt_tokens":2,"completion_tokens":8}}\n\n',
      ]),
      { onEnd: (s) => reports.push(s) },
    );

    const reader = metered.body!.getReader();
    await reader.read();
    // Must not prematurely report after chunk 1 even though both prompt & completion > 0.
    expect(reports).toHaveLength(0);
    await reader.read();
    expect(reports).toHaveLength(0);
    while (!(await reader.read()).done) {}

    expect(reports).toHaveLength(1);
    expect(reports[0]).toEqual({ observed: true, promptTokens: 12, completionTokens: 18 });
  });
});

describe("H6: executeCloudflareAI fixes & Workers AI Neuron guard", () => {
  it("preserves temperature: 0 for both non-stream and stream calls", async () => {
    const seenInputs: Array<Record<string, unknown>> = [];
    const ai = {
      run: vi.fn(async (_model: string, input: Record<string, unknown>) => {
        seenInputs.push(input);
        if (input.stream) {
          const encoder = new TextEncoder();
          return new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('data: {"response":"ok"}\n\ndata: [DONE]\n\n'));
              controller.close();
            },
          });
        }
        return { response: "deterministic answer" };
      }),
    };

    const nonStreamRes = await executeCloudflareAI(makeChatReq({ temperature: 0 }), ai, "llama-3.3-70b-instruct-fp8-fast");
    expect(nonStreamRes.status).toBe(200);

    const streamRes = await executeCloudflareAI(
      makeChatReq({ temperature: 0, stream: true }),
      ai,
      "llama-3.3-70b-instruct-fp8-fast",
    );
    expect(streamRes.status).toBe(200);
    await streamRes.text();

    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[0].temperature).toBe(0);
    expect(seenInputs[1].temperature).toBe(0);
  });

  it("emits data: [DONE] exactly once whether or not upstream includes it", async () => {
    const encoder = new TextEncoder();
    const withUpstreamDone = {
      run: vi.fn(async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"response":"Hello"}\n\n'));
            controller.enqueue(encoder.encode('data: {"response":" world"}\n\ndata: [DONE]\n\n'));
            controller.close();
          },
        }),
      ),
    };

    const res1 = await executeCloudflareAI(
      makeChatReq({ stream: true }),
      withUpstreamDone,
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    );
    const body1 = await res1.text();
    expect(body1.match(/data: \[DONE\]/g)?.length).toBe(1);

    const withoutUpstreamDone = {
      run: vi.fn(async () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"response":"Hello"}\n\n'));
            controller.close();
          },
        }),
      ),
    };

    const res2 = await executeCloudflareAI(
      makeChatReq({ stream: true }),
      withoutUpstreamDone,
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    );
    const body2 = await res2.text();
    expect(body2.match(/data: \[DONE\]/g)?.length).toBe(1);
  });

  it("reports non-zero usage from aiOutput.usage or ~chars/4 estimation", async () => {
    const withUsage = {
      run: vi.fn(async () => ({
        response: "Answer with upstream usage",
        usage: { prompt_tokens: 55, completion_tokens: 14, total_tokens: 69 },
      })),
    };
    const res1 = await executeCloudflareAI(makeChatReq(), withUsage, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    const json1 = (await res1.json()) as { usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } };
    expect(json1.usage).toEqual({ prompt_tokens: 55, completion_tokens: 14, total_tokens: 69 });

    const withoutUsage = {
      run: vi.fn(async () => ({ response: "A helpful answer without usage metadata." })),
    };
    const res2 = await executeCloudflareAI(makeChatReq(), withoutUsage, "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    const json2 = (await res2.json()) as { usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } };
    expect(json2.usage.prompt_tokens).toBeGreaterThan(0);
    expect(json2.usage.completion_tokens).toBeGreaterThan(0);
    expect(json2.usage.total_tokens).toBe(json2.usage.prompt_tokens + json2.usage.completion_tokens);
  });

  it("sheds chat at 8,000 Neurons (429 quota_exceeded) while allowing utility up to 10,000", async () => {
    expect(CHAT_NEURON_SOFT_CAP).toBe(8_000);
    expect(RESERVED_UTILITY_NEURONS).toBe(2_000);
    expect(DAILY_NEURON_LIMIT).toBe(10_000);
    expect(estimateNeurons("@cf/meta/llama-3.3-70b-instruct-fp8-fast", 1000, 500)).toBeGreaterThan(100);

    const { db, getSelectCalls, getUpsertCalls } = makeMockD1();
    const env = { USAGE_DB: db } as unknown as EnvBindings;
    const aiRun = vi.fn(async () => ({ response: "should not run when shed" }));

    // Push daily usage right to the 8,000 chat soft cap.
    await recordWorkersAiNeurons(env, "@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      neurons: 8_000,
      surface: "chat",
    });
    expect(getUpsertCalls()).toBe(1);

    // Chat must now be shed with 429 quota_exceeded without invoking env.AI.
    const shedRes = await executeCloudflareAI(
      makeChatReq(),
      { run: aiRun },
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
      env,
    );
    expect(shedRes.status).toBe(429);
    const shedBody = (await shedRes.json()) as { error: { code: string } };
    expect(shedBody.error.code).toBe("quota_exceeded");
    expect(aiRun).not.toHaveBeenCalled();

    // Utility surface (e.g. clef-omni / moderation / rerank) is still allowed using the 2,000 reserve!
    const utilBudget = await checkWorkersAiNeuronBudget(env, "utility");
    expect(utilBudget.allowed).toBe(true);
    expect(utilBudget.remaining).toBe(2_000);
    // L1 cache should have avoided an extra D1 read within the 15 s TTL.
    expect(getSelectCalls()).toBe(1);

    // Exhaust the remaining 2,000 reserved Neurons -> utility is now blocked at 10,000.
    await recordWorkersAiNeurons(env, "@cf/cloudflare/clef-omni", {
      neurons: 2_000,
      surface: "utility",
    });
    const exhaustedBudget = await checkWorkersAiNeuronBudget(env, "utility");
    expect(exhaustedBudget.allowed).toBe(false);
    expect(exhaustedBudget.remaining).toBe(0);
  });
});

describe("H5: fetchWithJinaReader SSRF guard", () => {
  it("rejects cloud metadata and loopback URLs before issuing any fetch", async () => {
    const fetchSpy = vi.fn(async () => new Response("# should never fetch", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    await expect(fetchWithJinaReader("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(
      /blocked|private|loopback|unsafe/i,
    );
    await expect(fetchWithJinaReader("http://127.0.0.1:8080")).rejects.toThrow(
      /blocked|private|loopback|unsafe/i,
    );
    await expect(fetchWithJinaReader("http://10.0.0.5/admin")).rejects.toThrow(
      /blocked|private|loopback|unsafe/i,
    );
    await expect(fetchWithJinaReader("http://localhost:3000/secret")).rejects.toThrow(
      /blocked|private|loopback|unsafe/i,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows safe public URLs through Jina Reader", async () => {
    const fetchSpy = vi.fn(async () => new Response("# Example\n\nSafe body", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const res = await fetchWithJinaReader("https://example.com/docs");
    expect(res.status).toBe(200);
    expect(res.title).toBe("Example");
    expect(res.content).toContain("Safe body");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
