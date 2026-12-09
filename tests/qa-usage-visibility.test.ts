import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";

/**
 * Usage visibility (live, 2026-12-09).
 *
 * Live: `GET /api/admin/usage` showed a master daily count that did not move
 * within ~45 s of a chat (24 -> 24 after a stream AND a non-stream chat; it only
 * grew between runs), a virtual key read `daily: null`, while cost was non-zero.
 *
 * The investigation found the READ path sound, and it is pinned here:
 *  - write key and read prefix are the same
 *    `usage:<scope>:<periodType>:<period>:<isolate>` (`usageKey` is called as
 *    `usageShardKey(scope, periodType, bucket)`), so `readUsageTotal`'s
 *    `list({ prefix: usageKey(scope, "day", <date>) })` finds every shard;
 *  - reads and writes share OMNI_CACHE (no OMNI_KEYS split);
 *  - nothing caches GET /api/admin/usage.
 *
 * The live failures that remained came from the write side:
 *  - Live ran a build in which a streamed answer could end the client stream
 *    before the terminating SSE chunk (the one carrying `usage`) was read, and
 *    the non-stream write was handed to `ctx.waitUntil` after the response. Usage
 *    must be recorded by the time the client sees the end of the answer.
 *  - An answer served from the response cache still counts as one served
 *    request and must be recorded.
 *
 * These tests pin the behaviour that makes a chat visible to the next admin GET.
 */

const MASTER = "master-usage-visibility";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

function store() {
  const data = new Map<string, string>();
  const mk = () =>
    ({
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null),
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...data.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      }),
    }) as unknown as KVNamespace;
  return { data, kv: mk() };
}

function makeEnv(kv: KVNamespace): EnvBindings {
  return { AUTH_TOKEN: MASTER, GROQ_API_KEY: "g", OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings;
}

function jsonUpstream() {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  );
}

/**
 * An upstream SSE response whose LAST text is the `usage` chunk — exactly the
 * OpenAI shape (`finish_reason` chunk with `usage`, then `[DONE]`). Built as a
 * PULL-GATED stream: every chunk after the first needs an explicit wake-up, so
 * nothing is read ahead of the client (the live shape). It also ends with a
 * bare `close()` on the following pull, like a real upstream.
 */
function sseWithTrailingUsage() {
  const chunks = [
    'data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}\n\n',
    'data: {"id":"x","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10}}\n\n',
    "data: [DONE]\n\n",
  ];
  const gates: Array<() => void> = [];
  let served = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (served > 0) await new Promise<void>((resolve) => gates.push(resolve));
      if (served < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[served++]));
      else controller.close();
    },
  });
  return { body, chunks, gates, advance: () => gates.shift()?.() };
}

beforeEach(async () => { const ct = await import("@/routing/costTracker"); ct.resetUsageThrottle(); invalidateCache(); });
afterEach(() => vi.unstubAllGlobals());

describe("a chat is visible to the very next GET /api/admin/usage", () => {
  it("non-stream: the immediate admin read shows the incremented count", async () => {
    const { kv } = store();
    const env = makeEnv(kv);
    jsonUpstream();
    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [] }),
      },
      env,
    );
    expect(chat.status).toBe(200);
    await chat.text();
    const body = (await (await app.request("/api/admin/usage", { headers: auth }, env)).json()) as any;
    const row = body.summaries.find((s: any) => s.id === "master");
    expect(row.daily?.requestCount).toBe(1);
  });

  it("stream: the usage chunk is delivered when upstream closes, and the immediate admin read shows 1", async () => {
    const { data, kv } = store();
    const env = makeEnv(kv);
    const { body, chunks, advance } = sseWithTrailingUsage();
    vi.stubGlobal("fetch", async () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }));
    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ model: "llama-3.1-8b-instant", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(chat.status).toBe(200);
    // The client reads to completion (the normal case). Each chunk is released
    // only when the client has consumed the previous one, so the provider's
    // terminating `usage` chunk + `[DONE]` are never read ahead.
    const reader = chat.body!.getReader();
    let text = "";
    for (;;) {
      const next = reader.read();
      advance();
      const { done, value } = await next;
      if (done) break;
      text += new TextDecoder().decode(value, { stream: true });
    }
    // Every upstream chunk reached the client untouched (including the usage
    // chunk and [DONE]).
    expect(text).toBe(chunks.join(""));
    // The stream-chat recorded its request before the client saw the end.
    const day = [...data.keys()].filter((k) => k.startsWith("usage:master:day:"));
    expect(day.length).toBeGreaterThan(0);
    const record = JSON.parse(data.get(day[0])!);
    expect(record.requestCount).toBe(1);
    const summary = (await (await app.request("/api/admin/usage", { headers: auth }, env)).json()) as any;
    expect(summary.summaries.find((s: any) => s.id === "master").daily?.requestCount).toBe(1);
  });
});

describe("a written delta is visible from a fresh module state (a different isolate)", () => {
  it("getUsageSummary returns the delta written by another isolate", async () => {
    const { kv } = store();
    const env = makeEnv(kv);
    const master = { kind: "master", id: "master" } as AuthPrincipal;
    // Isolate A records the chat.
    vi.resetModules();
    const writer = await import("@/routing/costTracker");
    writer.resetUsageThrottle();
    await writer.recordUsage(env, master, "deepseek", 10, 5);
    // Isolate B (the one that answers the admin GET) has no module state.
    vi.resetModules();
    const reader = await import("@/routing/costTracker");
    reader.resetUsageThrottle();
    const { daily } = await reader.getUsageSummary(env, "master");
    expect(daily).not.toBeNull();
    expect(daily!.requestCount).toBe(1);
    expect(daily!.promptTokens).toBe(10);
    expect(daily!.completionTokens).toBe(5);
  });
});

describe("a served answer counts as a request even when it comes from the response cache", () => {
  it("a cache HIT records one request with the cached answer's tokens", async () => {
    const { kv } = store();
    const env = makeEnv(kv);
    // A minimal Cache-API stand-in whose `match` always HITs (the cascade only
    // uses `caches.default`). Deliberately no `put` priming: the answer must
    // look like a repeat of an earlier request served by this cache.
    const cachedBody = {
      choices: [{ message: { role: "assistant", content: "cached" } }],
      usage: { prompt_tokens: 7, completion_tokens: 3 },
    };
    vi.stubGlobal("caches", {
      default: {
        match: async () =>
          new Response(JSON.stringify(cachedBody), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        put: async () => {},
      },
    });
    // upstream must not be reached on a HIT.
    const upstream = vi.fn(async () => new Response("unexpected", { status: 500 }));
    vi.stubGlobal("fetch", upstream);
    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "groq/llama-3.3-70b-versatile",
          temperature: 0, // deterministic: the answer is cacheable
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );
    expect(chat.headers.get("X-Cache")).toBe("HIT");
    expect(upstream).not.toHaveBeenCalled();
    await chat.text();
    const summary = (await (await app.request("/api/admin/usage", { headers: auth }, env)).json()) as any;
    const row = summary.summaries.find((s: any) => s.id === "master");
    expect(row.daily?.requestCount).toBe(1);
    expect(row.daily?.promptTokens).toBe(7);
    expect(row.daily?.completionTokens).toBe(3);
  });
});

describe("a virtual key's usage is non-null after a chat", () => {
  it("records under the key's id and the immediate admin read shows it", async () => {
    const { kv } = store();
    const env = makeEnv(kv);
    const created = (await (await app.request(
      "/api/admin/virtual-keys",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "vk", restricted: false, allowedModels: ["*"] }) },
      env,
    )).json()) as any;
    const key = created.key.id as string;
    jsonUpstream();
    const chat = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [] }) },
      env,
    );
    expect(chat.status).toBe(200);
    await chat.text();
    const one = (await (await app.request(`/api/admin/usage/${key}`, { headers: auth }, env)).json()) as any;
    expect(one.daily).not.toBeNull();
    expect(one.daily).toMatchObject({ requestCount: 1, promptTokens: 7, completionTokens: 3 });
    const all = (await (await app.request("/api/admin/usage", { headers: auth }, env)).json()) as any;
    const row = all.summaries.find((s: any) => s.id === key);
    expect(row).toBeDefined();
    expect(row.daily).not.toBeNull();
    expect(row.daily.requestCount).toBe(1);
  });
});

describe("usage key layouts", () => {
  it("restores history written under the legacy layout", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((n) => [n, store.get(n) ?? null])) : (store.get(k) ?? null),
      put: async (k: string, v: string) => void store.set(k, v),
      delete: async () => {},
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      }),
    } as unknown as KVNamespace;
    // The EXACT key the live store holds (seen in GET ?debug=1):
    // `usage:master:month:2026-12` — period before period type, no isolate.
    const legacy = JSON.stringify({ promptTokens: 150, completionTokens: 2, totalTokens: 152, estimatedCostUsd: 0.000232, requestCount: 24, lastUpdated: 1 });
    store.set(`usage:master:month:2026-12`, legacy);
    const { getUsageSummary, resetUsageThrottle } = await import("@/routing/costTracker");
    resetUsageThrottle();
    const summary = await getUsageSummary({ OMNI_CACHE: kv } as never, "master");
    // The live history was stored under the month layout; it must be restored.
    expect(summary.monthly).toMatchObject({ requestCount: 24, promptTokens: 150 });
  });
});

describe("a rejected expirationTtl never loses the record", () => {
  it("falls back to a no-TTL write and the count still lands", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (k: string | string[]) =>
        Array.isArray(k) ? new Map(k.map((n) => [n, store.get(n) ?? null])) : (store.get(k) ?? null),
      // KV rejects an oversized TTL the way the live platform did.
      put: async (k: string, v: string, opts?: { expirationTtl?: number }) => {
        if (opts?.expirationTtl && opts.expirationTtl > 100 * 86400) {
          throw new Error("KV PUT failed: expirationTtl is too large");
        }
        store.set(k, v);
      },
      delete: async () => {},
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      }),
    } as unknown as KVNamespace;
    const cost = await import("@/routing/costTracker");
    cost.resetUsageThrottle();
    const master = { kind: "master", id: "master" } as never;
    await cost.recordUsage({ OMNI_CACHE: kv } as never, master, "groq", 5, 2);
    // The record must be ON DISK: a swallowed rejection leaves the store empty,
    // and only a *different* isolate (fresh module state, no floor) would then
    // read 0 — which is exactly what live showed.
    expect([...store.keys()].some((k) => k.startsWith("usage:master:day:"))).toBe(true);
    vi.resetModules();
    const fresh = await import("@/routing/costTracker");
    const summary = await fresh.getUsageSummary({ OMNI_CACHE: kv } as never, "master");
    expect(summary.daily).toMatchObject({ requestCount: 1, promptTokens: 5 });
  });
});
