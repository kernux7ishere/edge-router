import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  checkBudget,
  flushPendingUsage,
  getUsageSummary,
  meterStreamResponse,
  recordStreamUsage,
  recordUsage,
  resetUsageThrottle,
  USAGE_WRITE_WINDOW_MS,
} from "@/routing/costTracker";
import { accumulateStreamText, parseUsageBlock } from "@/routing/streamUsage";
import { resetSuccessWriteThrottle } from "@/routing/circuitBreaker";

/**
 * QA-ALL 2026-12-08 — Cost (P1-C1 / P1-C2 / P1-A1) regressions.
 */

const master = { kind: "master", id: "master" } as AuthPrincipal;

function cacheKv() {
  const store = new Map<string, string>();
  const kv = {
    // Batch reads (`get([...])`) return a Map, like the real binding.
    get: async (key: string | string[]) =>
      Array.isArray(key)
        ? new Map(key.map((name) => [name, store.get(name) ?? null]))
        : (store.get(key) ?? null),
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    // The usage reader discovers per-isolate shards through `list`.
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  } as unknown as KVNamespace;
  return { store, kv };
}

function makeEnv(OMNI_CACHE?: KVNamespace): EnvBindings {
  return { AUTH_TOKEN: "x", OMNI_CACHE } as unknown as EnvBindings;
}

/**
 * Sums a usage record and its per-isolate shards (P1-C3: writes land on
 * `usage:…:<isolate>`; the stored base may be absent).
 */
function usageOf(store: Map<string, string>, key: string) {
  let found = false;
  const total = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    requestCount: 0,
    lastUpdated: 0,
  };
  for (const [k, raw] of store) {
    if (k !== key && !k.startsWith(`${key}:`)) continue;
    found = true;
    const record = JSON.parse(raw) as typeof total;
    for (const field of Object.keys(total) as Array<keyof typeof total>) total[field] += Number(record[field]) || 0;
  }
  return found ? total : null;
}

beforeEach(() => {
  resetUsageThrottle();
  resetSuccessWriteThrottle();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
});

afterEach(() => {
  resetUsageThrottle();
  resetSuccessWriteThrottle();
  vi.useRealTimers();
});

describe("P1-C1 stream usage", () => {
  it("accumulates the usage block from an OpenAI-style SSE stream", () => {
    const text = [
      'data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}',
      "",
      'data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":7,"total_tokens":19}}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    const summary = accumulateStreamText({ observed: false, promptTokens: 0, completionTokens: 0 }, text);
    expect(summary).toEqual({ observed: true, promptTokens: 12, completionTokens: 7 });
  });

  it("reads Anthropic-transformed message_start/message_delta counts and Gemini usage_metadata", () => {
    const anthropic = [
      'data: {"message":{"usage":{"input_tokens":30}}}',
      'data: {"usage":{"output_tokens":9}}',
    ].join("\n");
    expect(parseUsageBlock({ input_tokens: 30 })).toEqual({ prompt: 30, completion: 0 });
    const summary = accumulateStreamText({ observed: false, promptTokens: 0, completionTokens: 0 }, anthropic);
    expect(summary.observed).toBe(true);
    expect(summary.promptTokens).toBe(30);
    expect(summary.completionTokens).toBe(9);

    const gemini = 'data: {"usage_metadata":{"prompt_tokens":4,"completion_tokens":2}}';
    const g = accumulateStreamText({ observed: false, promptTokens: 0, completionTokens: 0 }, gemini);
    expect(g.promptTokens + g.completionTokens).toBe(6);
    // Gemini reports per-chunk deltas: they are summed.
    const g2 = accumulateStreamText(g, 'data: {"usage_metadata":{"prompt_tokens":1,"completion_tokens":1}}');
    expect(g2.promptTokens).toBe(5);
    expect(g2.completionTokens).toBe(3);
  });

  it("records tokens when the stream reports them and a bare request when it does not", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);

    recordStreamUsage(env, master, "deepseek", { observed: true, promptTokens: 100, completionTokens: 50 });
    await flushPendingUsage(env);
    recordStreamUsage(env, master, "deepseek", { observed: false, promptTokens: 0, completionTokens: 0 });
    await flushPendingUsage(env);
    await flushPendingUsage(env);

    const { daily } = await getUsageSummary(env, "master");
    expect(daily!.requestCount).toBe(2);
    expect(daily!.promptTokens).toBe(100);
    expect(daily!.completionTokens).toBe(50);
    // deepseek is priced (0.14 / 0.28 per 1M): 100 in + 50 out > 0.
    expect(daily!.estimatedCostUsd).toBeGreaterThan(0);
    expect(usageOf(store, "usage:master:day:2026-12-08")!.estimatedCostUsd).toBeGreaterThan(0);
  });

  it("meterStreamResponse mirrors the SSE bytes and records usage once the stream ends", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    const payload =
      'data: {"choices":[{"delta":{"content":"a"}}]}\n\n' +
      'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\n' +
      "data: [DONE]\n\n";
    const source = new Response(payload, { headers: { "content-type": "text/event-stream" } });
    const metered = meterStreamResponse(env, master, "deepseek", source);
    expect(metered.headers.get("content-type")).toBe("text/event-stream");

    // Bytes reach the client untouched.
    const reader = metered.body!.getReader();
    const chunks: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const text = new TextDecoder().decode(
      chunks.reduce((acc, chunk) => {
        const merged = new Uint8Array(acc.length + chunk.length);
        merged.set(acc);
        merged.set(chunk, acc.length);
        return merged;
      }, new Uint8Array()),
    );
    expect(text).toBe(payload);

    await flushPendingUsage(env);
    await flushPendingUsage(env);
    const { daily } = await getUsageSummary(env, "master");
    expect(daily!.requestCount).toBe(1);
    expect(daily!.promptTokens).toBe(5);
    expect(daily!.completionTokens).toBe(3);
  });

  it("records a stream that was cancelled by the client (request still served)", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    const source = new Response('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
    const metered = meterStreamResponse(env, master, "groq", source);
    const reader = metered.body!.getReader();
    await reader.read();
    await reader.cancel();
    await flushPendingUsage(env);
    const { daily } = await getUsageSummary(env, "master");
    expect(daily!.requestCount).toBe(1);
  });

  it("ignores non-data SSE lines and malformed JSON", () => {
    const summary = accumulateStreamText(
      { observed: false, promptTokens: 0, completionTokens: 0 },
      ": ping\n\nevent: message\ndata: not-json\n\ndata: {}\n\n",
    );
    expect(summary.observed).toBe(false);
  });
});

describe("P1-C2 usage throttle rollover", () => {
  it("flushes the previous day's bucket before switching state", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 10, 0);
    await flushPendingUsage(env);
    await recordUsage(env, master, "deepseek", 10, 0);
    // Pending delta is folded immediately into the summary and flushed on rollover.
    expect((await getUsageSummary(env, "master")).daily!.promptTokens).toBe(20);

    // Midnight UTC: the new day starts and the old pending delta must not be lost.
    vi.setSystemTime(new Date("2026-12-09T00:00:01Z"));
    await recordUsage(env, master, "deepseek", 1, 0);
    await flushPendingUsage(env);

    const yesterday = usageOf(store, "usage:master:day:2026-12-08");
    const today = usageOf(store, "usage:master:day:2026-12-09");
    // Nothing is lost or double-counted across the midnight rollover.
    expect(yesterday!.promptTokens).toBe(20);
    expect(today!.promptTokens).toBe(1);
  });

  it("keeps the month bucket across a day rollover", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 4, 0);
    vi.setSystemTime(new Date("2026-12-09T00:00:01Z"));
    await recordUsage(env, master, "deepseek", 4, 0);
    await flushPendingUsage(env);
    await flushPendingUsage(env);
    const month = usageOf(store, "usage:master:month:2026-12");
    expect(month!.requestCount).toBe(2);
    expect(month!.promptTokens).toBe(8);
  });

  it("flushes the old bucket on a month rollover too", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 4, 0);
    await recordUsage(env, master, "deepseek", 4, 0);
    vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
    await recordUsage(env, master, "deepseek", 1, 0);
    await flushPendingUsage(env);
    expect(usageOf(store, "usage:master:month:2026-12")!.promptTokens).toBe(8);
    expect(usageOf(store, "usage:master:month:2027-01")!.promptTokens).toBe(1);
  });

  it("flushPendingUsage writes every queue without waiting for the window", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 1, 1);
    await recordUsage(env, { kind: "virtual", id: "vk_1" } as AuthPrincipal, "deepseek", 2, 2);
    await flushPendingUsage(env);
    await flushPendingUsage(env);
    expect((await getUsageSummary(env, "master")).daily!.requestCount).toBe(1);
    expect((await getUsageSummary(env, "vk_1")).daily!.requestCount).toBe(1);
    // Inside the window nothing new happens.
    const before = (await getUsageSummary(env, "master")).daily!.lastUpdated;
    await flushPendingUsage(env);
    expect((await getUsageSummary(env, "master")).daily!.lastUpdated).toBe(before);
  });

  it("the summary includes the pending delta (budget sees it)", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 10, 10);
    await recordUsage(env, master, "deepseek", 10, 10);
    const { daily } = await getUsageSummary(env, "master");
    expect(daily!.requestCount).toBe(2);
    expect(daily!.promptTokens).toBe(20);
    void USAGE_WRITE_WINDOW_MS;
  });
});

describe("P1-A1 budget validation and clamping", () => {
  it("checkBudget ignores non-positive limits instead of bricking the key", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    store.set(
      "usage:master:day:2026-12-08",
      JSON.stringify({ promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: 0.01, requestCount: 1, lastUpdated: 1 }),
    );
    expect(await checkBudget(env, master, { dailyLimitUsd: -5 })).toBeNull();
    expect(await checkBudget(env, master, { monthlyLimitUsd: Number.NaN })).toBeNull();
    expect(await checkBudget(env, master, {})).toBeNull();
    // `0` is no longer "unlimited": it is an explicit "no spend allowed".
    const zero = await checkBudget(env, master, { dailyLimitUsd: 0 });
    expect(zero).not.toBeNull();
    expect(zero!.status).toBe(402);
  });

  it("still blocks a key that is over a positive budget", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    store.set(
      "usage:master:day:2026-12-08",
      JSON.stringify({ promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: 1.5, requestCount: 1, lastUpdated: 1 }),
    );
    const blocked = await checkBudget(env, master, { dailyLimitUsd: 1 });
    expect(blocked).not.toBeNull();
    expect(blocked!.status).toBe(402);
  });

  it("counts the pending in-memory delta against the budget", async () => {
    const { kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "deepseek", 10, 0);
    await flushPendingUsage(env);
    // Inside the throttle window: only the in-memory delta carries the spend
    // of the second call (1M input tokens @ $0.14/M).
    await recordUsage(env, master, "deepseek", 1_000_000, 0);
    const { daily } = await getUsageSummary(env, "master");
    expect(daily!.estimatedCostUsd).toBeGreaterThanOrEqual(0.14);
    // Wait out the 60s KV throttle window: the pending delta is written, then
    // the next call's delta is pending again — the limit is counted either way.
    vi.setSystemTime(Date.now() + USAGE_WRITE_WINDOW_MS + 1_000);
    await recordUsage(env, master, "deepseek", 1_000_000, 0);
    const { daily: after } = await getUsageSummary(env, "master");
    expect(after!.estimatedCostUsd).toBeGreaterThanOrEqual(0.28);
    const blocked = await checkBudget(env, master, { dailyLimitUsd: 0.15 });
    expect(blocked?.status).toBe(402);
  });
});

describe("KV usage batching stays immediately visible via summary and lands on flush", () => {
  it("batches repeat requests inside the 60s window and persists them on flush", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    await recordUsage(env, master, "groq", 5, 2);
    await recordUsage(env, master, "groq", 5, 2);
    // Summary sees both immediately (without waiting for the window).
    expect((await getUsageSummary(env, "master")).daily).toMatchObject({
      requestCount: 2,
      promptTokens: 10,
      completionTokens: 4,
    });
    // Flush lands the batched delta to KV (as GET /api/admin/usage does).
    await flushPendingUsage(env);
    const day = usageOf(store, "usage:master:day:2026-12-08");
    expect(day).toMatchObject({ requestCount: 2, promptTokens: 10, completionTokens: 4 });
  });
});

describe("usage summaries resolve virtual keys by their id", () => {
  it("a virtual key's own usage is returned under its id, not its preview", async () => {
    const app = (await import("@/index")).default;
    const { store, kv } = cacheKv();
    // The admin route needs the config store and the master token.
    const env = { AUTH_TOKEN: "master-secret-1234", OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings;
    // A throwaway key and a recorded request for it.
    const { mutateAdminConfig, invalidateCache } = await import("@/admin/store");
    invalidateCache();
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys["sk-throwaway"] = {
        id: "sk-throwaway",
        name: "throwaway",
        createdAt: new Date().toISOString(),
        restricted: false,
        allowedModels: ["*"],
        totalRequests: 0,
        enabled: true,
      };
    });
    const principal = { kind: "virtual", id: "sk-throwaway", name: "throwaway", restricted: false, allowedModels: ["*"] } as never;
    await recordUsage(env, principal, "river", 100, 50);
    const res = await app.request(
      "/api/admin/usage",
      { headers: { Authorization: "Bearer master-secret-1234" } },
      env,
    );
    const body = (await res.json()) as { summaries: Array<{ id: string; daily: { requestCount: number } | null }> };
    const row = body.summaries.find((s) => s.id === "sk-throwaway");
    expect(row).toBeDefined();
    expect(row!.daily?.requestCount).toBe(1);
    void store;
  });
});

describe("a custom provider saved without rates records the model's known price", () => {
  it("river/DeepSeek-V4.1-Flash costs more than 0", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    resetUsageThrottle();
    // No pricing argument at all: the provider has no stored rates.
    await recordUsage(env, master, "river", 100, 50, null, undefined, "deepseek-ai/DeepSeek-V4.1-Flash");
    const day = usageOf(store, "usage:master:day:2026-12-08");
    expect(day!.estimatedCostUsd).toBeGreaterThan(0);
    expect(day!.promptTokens).toBe(100);
  });

  it("an unknown model still records 0 rather than inventing a price", async () => {
    const { store, kv } = cacheKv();
    const env = makeEnv(kv);
    resetUsageThrottle();
    await recordUsage(env, master, "river", 100, 50, null, undefined, "totally-unknown-model");
    expect(usageOf(store, "usage:master:day:2026-12-08")!.estimatedCostUsd).toBe(0);
  });
});
