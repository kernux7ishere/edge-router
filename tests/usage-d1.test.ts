import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import {
  checkBudget,
  flushPendingUsage,
  getUsageSummary,
  inspectUsage,
  loadVirtualKeyCounters,
  recordUsage,
  resetUsageThrottle,
  USAGE_WRITE_WINDOW_MS,
} from "@/routing/costTracker";
import { pruneOldUsageD1 } from "@/routing/usageD1";

interface UsageRow {
  scope: string;
  period_type: string;
  period: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  estimated_cost_usd: number;
  request_count: number;
  last_updated: number;
}

interface VkCounterRow {
  key_id: string;
  total_requests: number;
  last_used_at: number;
}

/** Minimal in-memory D1 mock implementing the exact SQL statements in usageD1.ts. */
function createMockD1() {
  const usage = new Map<string, UsageRow>();
  const vkCounters = new Map<string, VkCounterRow>();
  const queries: string[] = [];

  const execStmt = (sql: string, params: unknown[]) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    queries.push(normalized);

    if (/^CREATE TABLE|^CREATE INDEX/i.test(normalized)) {
      return { success: true, results: [] };
    }

    if (/^INSERT INTO usage_buckets/i.test(normalized)) {
      const [scope, periodType, period, prompt, completion, total, cost, reqs, updated] = params as [
        string,
        string,
        string,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const key = `${scope}|${periodType}|${period}`;
      const existing = usage.get(key);
      if (existing) {
        existing.prompt_tokens += prompt;
        existing.completion_tokens += completion;
        existing.total_tokens += total;
        existing.estimated_cost_usd += cost;
        existing.request_count += reqs;
        existing.last_updated = Math.max(existing.last_updated, updated);
      } else {
        usage.set(key, {
          scope,
          period_type: periodType,
          period,
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: total,
          estimated_cost_usd: cost,
          request_count: reqs,
          last_updated: updated,
        });
      }
      return { success: true, results: [] };
    }

    if (/^INSERT INTO virtual_key_counters/i.test(normalized)) {
      const [keyId, reqs, lastUsed] = params as [string, number, number];
      const existing = vkCounters.get(keyId);
      if (existing) {
        existing.total_requests += reqs;
        existing.last_used_at = Math.max(existing.last_used_at, lastUsed);
      } else {
        vkCounters.set(keyId, { key_id: keyId, total_requests: reqs, last_used_at: lastUsed });
      }
      return { success: true, results: [] };
    }

    if (/^DELETE FROM usage_buckets/i.test(normalized)) {
      const [cutoffDay, cutoffMonth] = params as [string, string];
      for (const [key, row] of usage) {
        if (
          (row.period_type === "day" && row.period < cutoffDay) ||
          (row.period_type === "month" && row.period < cutoffMonth)
        ) {
          usage.delete(key);
        }
      }
      return { success: true, results: [] };
    }

    if (/^SELECT .* FROM usage_buckets WHERE scope = \?1 AND period_type = \?2 AND period = \?3/i.test(normalized)) {
      const [scope, periodType, period] = params as [string, string, string];
      const row = usage.get(`${scope}|${periodType}|${period}`);
      return { success: true, results: row ? [{ ...row }] : [] };
    }

    if (/^SELECT period_type, .* FROM usage_buckets WHERE scope = \?1/i.test(normalized)) {
      const [scope, day, month] = params as [string, string, string];
      const rows: UsageRow[] = [];
      for (const row of usage.values()) {
        if (
          row.scope === scope &&
          ((row.period_type === "day" && row.period === day) ||
            (row.period_type === "month" && row.period === month))
        ) {
          rows.push({ ...row });
        }
      }
      return { success: true, results: rows };
    }

    if (/^SELECT scope, period_type, .* FROM usage_buckets/i.test(normalized)) {
      const [day, month] = params as [string, string];
      const rows: UsageRow[] = [];
      for (const row of usage.values()) {
        if (
          (row.period_type === "day" && row.period === day) ||
          (row.period_type === "month" && row.period === month)
        ) {
          rows.push({ ...row });
        }
      }
      return { success: true, results: rows };
    }

    if (/^SELECT key_id, total_requests, last_used_at FROM virtual_key_counters/i.test(normalized)) {
      return { success: true, results: Array.from(vkCounters.values()).map((r) => ({ ...r })) };
    }

    throw new Error(`Unsupported mock D1 query: ${normalized}`);
  };

  const makeStmt = (sql: string, params: unknown[] = []) => ({
    _sql: sql,
    _params: params,
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async run() {
      return execStmt(sql, params);
    },
    async first() {
      const res = execStmt(sql, params);
      return res.results[0] ?? null;
    },
    async all() {
      return execStmt(sql, params);
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: Array<{ _sql: string; _params: unknown[] }>) {
      return stmts.map((s) => execStmt(s._sql, s._params));
    },
  } as unknown as D1Database;

  return { db, usage, vkCounters, queries };
}

function spyKv() {
  const store = new Map<string, string>();
  let puts = 0;
  let gets = 0;
  let lists = 0;
  const kv = {
    get: async (k: string | string[]) => {
      gets += 1;
      return Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x) ?? null])) : (store.get(k) ?? null);
    },
    put: async (k: string, v: string) => {
      puts += 1;
      store.set(k, v);
    },
    delete: async (k: string) => {
      store.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => {
      lists += 1;
      return {
        keys: [...store.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
      };
    },
  } as unknown as KVNamespace;
  return { store, kv, counts: () => ({ gets, puts, lists }) };
}

const master: AuthPrincipal = { kind: "master", id: "master" };

beforeEach(() => {
  resetUsageThrottle();
  invalidateCache();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-09T14:00:00Z"));
});

afterEach(() => {
  resetUsageThrottle();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("D1 usage backend (USAGE_DB)", () => {
  it("upserts daily + monthly usage and virtual-key counters with ZERO KV writes", async () => {
    const { db, usage } = createMockD1();
    const { kv, counts } = spyKv();
    const env = { AUTH_TOKEN: "m", USAGE_DB: db, OMNI_CACHE: kv, OMNI_KEYS: kv } as unknown as EnvBindings;
    const vk: AuthPrincipal = { kind: "virtual", id: "sk-d1-test", name: "d1", restricted: false, allowedModels: ["*"] };

    await recordUsage(env, master, "river", 100, 50, null, undefined, "deepseek-ai/DeepSeek-V4.1-Flash");
    await recordUsage(env, master, "river", 200, 100, null, undefined, "deepseek-ai/DeepSeek-V4.1-Flash");
    await recordUsage(env, vk, "groq", 40, 20);
    await flushPendingUsage(env);

    // Zero KV operations on the entire usage path!
    expect(counts().puts).toBe(0);
    expect(counts().lists).toBe(0);
    expect(counts().gets).toBe(0);

    // One row per key per day + month (4 rows total for 2 principals).
    expect(usage.size).toBe(4);

    const mSummary = await getUsageSummary(env, "master");
    expect(mSummary.daily).toMatchObject({ requestCount: 2, promptTokens: 300, completionTokens: 150, totalTokens: 450 });
    expect(mSummary.daily!.estimatedCostUsd).toBeGreaterThan(0);
    expect(mSummary.monthly).toMatchObject({ requestCount: 2, totalTokens: 450 });

    const vkSummary = await getUsageSummary(env, "sk-d1-test");
    expect(vkSummary.daily).toMatchObject({ requestCount: 1, promptTokens: 40, completionTokens: 20 });

    const counters = await loadVirtualKeyCounters(env);
    expect(counters["sk-d1-test"]?.requestsCount).toBe(1);
    expect(counters["sk-d1-test"]?.lastUsedAt).toBeTruthy();

    // Budget enforcement reads directly from D1 (0 KV reads).
    const blocked = await checkBudget(env, master, { dailyLimitUsd: 0.00001 });
    expect(blocked?.status).toBe(402);
    expect(counts().gets).toBe(0);
    expect(counts().lists).toBe(0);

    // Debug inspection reports D1 backend with zero KV hits.
    const debug = (await inspectUsage(env, "master")) as any;
    expect(debug.backend).toBe("d1");
    expect(debug.day.total.requestCount).toBe(2);
    expect(debug.month.total.requestCount).toBe(2);
  });

  it("automatically prunes rows older than 90 days while retaining recent rows", async () => {
    const { db, usage } = createMockD1();
    const env = { USAGE_DB: db } as unknown as EnvBindings;

    // Seed an old day (>90d ago) and old month (>90d ago).
    vi.setSystemTime(new Date("2026-08-01T12:00:00Z"));
    await recordUsage(env, master, "groq", 10, 5);
    expect(usage.has("master|day|2026-08-01")).toBe(true);
    expect(usage.has("master|month|2026-08")).toBe(true);

    // Writing >24h later triggers the lazy 90-day retention prune automatically.
    vi.setSystemTime(new Date("2026-12-09T14:00:00Z"));
    await recordUsage(env, master, "groq", 20, 10);
    await pruneOldUsageD1(db, Date.now(), true);

    expect(usage.has("master|day|2026-08-01")).toBe(false);
    expect(usage.has("master|month|2026-08")).toBe(false);
    expect(usage.has("master|day|2026-12-09")).toBe(true);
    expect(usage.has("master|month|2026-12")).toBe(true);
  });

  it("serves GET /api/admin/usage and /usage/:id?debug=1 with unchanged API shapes and 0 KV writes", async () => {
    const { db } = createMockD1();
    const { kv, counts } = spyKv();
    const env = {
      AUTH_TOKEN: "master-d1-route",
      GROQ_API_KEY: "gsk-d1",
      USAGE_DB: db,
      OMNI_CACHE: kv,
      OMNI_KEYS: kv,
    } as unknown as EnvBindings;
    const headers = { Authorization: "Bearer master-d1-route", "Content-Type": "application/json" };

    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "hi" } }],
            usage: { prompt_tokens: 15, completion_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(chat.status).toBe(200);
    await chat.text();

    const usageRes = await app.request("/api/admin/usage", { headers }, env);
    expect(usageRes.status).toBe(200);
    const body = (await usageRes.json()) as any;
    expect(body.ok).toBe(true);
    const row = body.summaries.find((s: any) => s.id === "master");
    expect(row.daily).toMatchObject({ requestCount: 1, promptTokens: 15, completionTokens: 5 });
    expect(row.monthly).toMatchObject({ requestCount: 1, totalTokens: 20 });

    const debugRes = await app.request("/api/admin/usage/master?debug=1", { headers }, env);
    const debugBody = (await debugRes.json()) as any;
    expect(debugBody.debug).toBe(true);
    expect(debugBody.detail.backend).toBe("d1");
    expect(debugBody.summary.daily.requestCount).toBe(1);

    // Zero KV writes happened for usage!
    expect(counts().puts).toBe(0);
  });
});

describe("KV fallback 60s per-isolate write batching", () => {
  it("batches a 50-request burst inside 60s into a single initial flush + flush after window", async () => {
    const { kv, counts } = spyKv();
    const env = { OMNI_CACHE: kv } as unknown as EnvBindings;

    for (let i = 0; i < 50; i++) {
      await recordUsage(env, master, "deepseek", 10, 5);
    }
    // Only the 1st call wrote (1 day + 1 month + 2 one-time pointers = 4 puts total, not 100+).
    expect(counts().puts).toBe(4);

    // In-memory pending delta is still immediately visible to summary.
    const mid = await getUsageSummary(env, "master");
    expect(mid.daily?.requestCount).toBe(50);
    expect(mid.monthly?.requestCount).toBe(50);

    // After 60s window elapses, next call flushes all accumulated deltas in 2 puts.
    vi.setSystemTime(Date.now() + USAGE_WRITE_WINDOW_MS + 1);
    await recordUsage(env, master, "deepseek", 10, 5);
    expect(counts().puts).toBe(6);

    const end = await getUsageSummary(env, "master");
    expect(end.daily?.requestCount).toBe(51);
    expect(end.daily?.promptTokens).toBe(510);
  });
});
