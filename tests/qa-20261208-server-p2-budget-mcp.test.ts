import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkBudget,
  enforceBudgetAndRateLimit,
  resetUsageThrottle,
  type BudgetResult,
  reserveBudget,
  virtualKeyBudget,
} from "@/routing/costTracker";
import { enforceRateLimit, withRateLimit } from "@/routing/rateLimiter";
import { closeAllMcpSessions, executeMcpTool, handleMcpSse, sendMcpSessionMessage } from "@/mcp/server";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";

function cacheKv() {
  const store = new Map<string, string>();
  const kv = {
    // Batch reads return a Map; `list` exposes the usage shards (P1-C3).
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
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...store.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  } as unknown as KVNamespace;
  return { store, kv };
}

const vk = (id: string, rpmLimit: number) => ({ kind: "virtual", id, rpmLimit }) as AuthPrincipal;

beforeEach(() => {
  resetUsageThrottle();
  invalidateCache();
  vi.useRealTimers();
});

afterEach(() => {
  resetUsageThrottle();
  closeAllMcpSessions();
  vi.useRealTimers();
});

function usedToday(store: Map<string, string>, scope: string, cost: number): void {
  const day = new Date().toISOString().slice(0, 10);
  store.set(
    `usage:${scope}:day:${day}`,
    JSON.stringify({ promptTokens: 1, completionTokens: 1, totalTokens: 2, estimatedCostUsd: cost, requestCount: 1, lastUpdated: 1 }),
  );
}

describe("budget $0", () => {
  it("checkBudget blocks a request when a limit was explicitly set to 0", async () => {
    const { kv } = cacheKv();
    const env = { OMNI_CACHE: kv } as EnvBindings;
    const daily = await checkBudget(env, vk("sk-1", 10), { dailyLimitUsd: 0 });
    expect(daily?.status).toBe(402);
    const monthly = await checkBudget(env, vk("sk-1", 10), { monthlyLimitUsd: 0 });
    expect(monthly?.status).toBe(402);
    // unset stays unlimited
    expect(await checkBudget(env, vk("sk-1", 10), virtualKeyBudget({}))).toBeNull();
  });
});

describe("budget before rate limit (no double count)", () => {
  it("a request refused by the budget does not consume an RPM", async () => {
    const { store, kv } = cacheKv();
    const env = { OMNI_CACHE: kv, ENABLE_QUOTA_SHARING: "false" } as unknown as EnvBindings;
    const principal = vk("sk-budget", 1);
    usedToday(store, "sk-budget", 10);

    let dispatched = 0;
    const blocked = await enforceBudgetAndRateLimit(env, principal, { dailyLimitUsd: 1 }, {
      dispatch: async () => {
        // Must never run: budget check comes first.
        dispatched++;
        return new Response("ok");
      },
    });
    expect(blocked).toBeInstanceOf(Response);
    expect((blocked as Response).status).toBe(402);
    expect(dispatched).toBe(0);
    // The RPM (limit 1) was not spent: the next request passes the limiter.
    expect(await enforceRateLimit(env, principal)).toBeNull();
  });

  it("an over-budget burst is still stopped inside the usage write window", async () => {
    const { kv } = cacheKv();
    const env = { OMNI_CACHE: kv, ENABLE_QUOTA_SHARING: "false" } as unknown as EnvBindings;
    const principal = vk("sk-burst", 100);
    usedToday(new Map(), "x", 0);
    // Budget 1 USD; each in-flight request holds its estimate (released only
    // when it finishes, like the dispatch it surrounds).
    const results: number[] = [];
    const holds: BudgetResult[] = [];
    for (let i = 0; i < 3; i++) {
      const hold = await reserveBudget(env, principal, { dailyLimitUsd: 1 }, 0.4);
      results.push(hold.response ? hold.response.status : 200);
      if (hold.response) break;
      holds.push(hold);
    }
    holds.forEach((hold) => hold.cleanup());
    // First two admitted (0.8 reserved; KV row lag counted via pending), the
    // third would project 1.2 > 1.
    expect(results).toEqual([200, 200, 402]);
  });
});

describe("rate-limit refund", () => {
  it("a pre-flight refusal hands the RPM back", async () => {
    const { kv } = cacheKv();
    const env = { OMNI_CACHE: kv, ENABLE_QUOTA_SHARING: "false" } as unknown as EnvBindings;
    const principal = vk("sk-refund", 1);
    const refused = await withRateLimit(env, principal, undefined, async () =>
      Response.json({ error: "no key" }, { status: 400 }),
    );
    expect((refused as Response).status).toBe(400);
    // Not counted: the next real call is admitted.
    const served = await withRateLimit(env, principal, undefined, async () => new Response("ok"));
    expect(served).toBeInstanceOf(Response);
    expect((served as Response).status).toBe(200);
    // …and now the budget of 1 RPM is spent.
    const third = await withRateLimit(env, principal, undefined, async () => new Response("ok"));
    expect((third as Response).status).toBe(429);
  });
});

describe("MCP", () => {
  it("list_providers is filtered by the principal allowlist", async () => {
    const env = {
      OMNI_KEYS: { get: async () => null, put: async () => {}, delete: async () => {} },
      OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} },
      GROQ_API_KEYS: "gsk_test",
      DEEPSEEK_API_KEY: "ds_test",
    } as unknown as EnvBindings;
    await mutateAdminConfig(env, (cfg) => {
      cfg.customModels = {};
    });
    const restricted = {
      kind: "virtual",
      id: "sk-mcp",
      restricted: true,
      allowedModels: ["groq/*"],
    } as AuthPrincipal;
    const res = await executeMcpTool("list_providers", {}, env, { principal: restricted });
    const text = res.content[0].text as string;
    const listed = JSON.parse(text) as Record<string, { models: Array<{ id: string }> }>;
    expect(Object.keys(listed)).toEqual(["groq"]);
    expect(listed.groq.models.length).toBeGreaterThan(0);
    expect(JSON.stringify(listed)).not.toContain("deepseek");

    // Deny-all restricted key sees nothing.
    const denyAll = {
      kind: "virtual",
      id: "sk-deny",
      restricted: true,
      allowedModels: [] as string[],
    } as AuthPrincipal;
    const denied = await executeMcpTool("list_providers", {}, env, { principal: denyAll });
    expect(denied.content[0].text).toBe("{}");
  });

  it("SSE: per-client session id, heartbeat, clean close", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const env = {} as EnvBindings;
    const first = handleMcpSse(env);
    const second = handleMcpSse(env);
    const firstId = first.headers.get("X-MCP-Session-Id")!;
    const secondId = second.headers.get("X-MCP-Session-Id")!;
    expect(firstId).toBeTruthy();
    expect(firstId).not.toBe(secondId);

    const reader = first.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    text += decoder.decode((await reader.read()).value);
    expect(text).toContain("event: endpoint");
    expect(text).toContain(`/api/mcp/messages?sessionId=${firstId}`);

    // Heartbeat keeps the connection alive.
    vi.advanceTimersByTime(15_000);
    text = decoder.decode((await reader.read()).value);
    expect(text).toContain(": heartbeat");

    // Messages are routed to the session.
    expect(sendMcpSessionMessage(firstId, { jsonrpc: "2.0", id: 1 })).toBe(true);
    const message = decoder.decode((await reader.read()).value);
    expect(message).toContain('"id":1');

    // Closing the stream stops the heartbeat and forgot the session.
    await reader.cancel();
    expect(sendMcpSessionMessage(firstId, { id: 2 })).toBe(false);
  });
});
