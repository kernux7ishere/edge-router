import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthPrincipal } from "@/admin/auth";
import type { EnvBindings } from "@/types/provider";
import { PROVIDER_REGISTRY, registerCustomProvider, CUSTOM_PROVIDER_REGISTRY } from "@/config/providers";
import {
  checkBudget,
  estimateCost,
  flushPendingUsage,
  getUsageSummary,
  recordUsage,
  resetUsageThrottle,
} from "@/routing/costTracker";

/**
 * QA-ROUND3 P1-A7 — only 3 of 18 built-in providers had a price, so
 * `estimateCost` returned 0, usage recorded $0 and `checkBudget` never fired
 * (live: `river/deepseek-ai/DeepSeek-V4.1-Flash` recorded estimatedCostUsd 0).
 */

const master = { kind: "master", id: "master" } as AuthPrincipal;
const virtual = { kind: "virtual", id: "sk-priced", rpmLimit: 1000 } as AuthPrincipal;

function cacheKv() {
  const store = new Map<string, string>();
  const kv = {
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

const env = (kv: KVNamespace) => ({ AUTH_TOKEN: "x", OMNI_CACHE: kv }) as unknown as EnvBindings;

/** A KV with no OMNI_CACHE-free path: usage is read from the pending delta. */
function envWithCache() {
  const { store, kv } = cacheKv();
  return { store, env: env(kv) };
}

const CUSTOM_IDS = ["test-priced-custom", "test-zero-custom", "test-river"];

beforeEach(() => {
  resetUsageThrottle();
});
afterEach(() => {
  resetUsageThrottle();
  for (const id of CUSTOM_IDS) delete CUSTOM_PROVIDER_REGISTRY[id];
});

describe("built-in provider prices (P1-A7)", () => {
  it("a priced built-in provider records a positive cost", () => {
    // 1M input + 1M output of deepseek-flash peak = $0.30 + $1.20.
    expect(estimateCost("deepseek", 1_000_000, 1_000_000)).toBeCloseTo(1.5, 10);
    const cost = estimateCost("groq", 2_000_000, 1_000_000);
    expect(cost).toBeGreaterThan(0);
    // gemini uses its published price, not the silent 0 default.
    expect(estimateCost("gemini", 1_000_000, 0)).toBeCloseTo(0.75, 10);
  });

  it("every built-in provider has an explicit pair; free/unknown ones are 0 with a source comment", () => {
    for (const [id, cfg] of Object.entries(PROVIDER_REGISTRY)) {
      expect(Number.isFinite(cfg.costPerMillionInput), id).toBe(true);
      expect(Number.isFinite(cfg.costPerMillionOutput), id).toBe(true);
      expect(cfg.costPerMillionInput, id).toBeGreaterThanOrEqual(0);
      expect(cfg.costPerMillionOutput, id).toBeGreaterThanOrEqual(0);
    }
    // Subscriptions / keyless / price not published: free, never invented.
    for (const id of ["github", "kimi", "glm", "kilo-gateway", "pollinations", "nvidia", "cerebras", "sambanova", "alibaba"]) {
      expect(estimateCost(id, 1_000_000, 1_000_000), id).toBe(0);
    }
    // Paid upstreams are all priced.
    for (const id of ["gemini", "antigravity", "groq", "openrouter", "ollama", "huggingface", "cloudflare-ai", "deepseek", "mistral"]) {
      expect(estimateCost(id, 1_000_000, 1_000_000), id).toBeGreaterThan(0);
    }
  });

  it("a cost-carrying provider id resolves through its alias / prefix", () => {
    expect(estimateCost("agy", 1_000_000, 0)).toBeGreaterThan(0);
    expect(estimateCost("Gemini", 1_000_000, 0)).toBeGreaterThan(0);
  });
});

describe("custom provider prices (P1-A7)", () => {
  it("a custom provider with configured prices records cost > 0 (stored config)", async () => {
    // Not registered in the registry: the prices come from the stored config.
    const { env: e } = envWithCache();
    await recordUsage(e, master, "test-priced-custom", 1_000_000, 1_000_000, {
      costPerMillionInput: 0.5,
      costPerMillionOutput: 1.5,
    });
    const summary = await getUsageSummary(e, "master");
    expect(summary.daily?.estimatedCostUsd).toBeCloseTo(2, 10);
  });

  it("a registered custom provider uses its stored prices for the old 3-arg signature", () => {
    registerCustomProvider("test-river", {
      baseUrl: "https://api.river.ai/v1",
      costPerMillionInput: 0.05,
      costPerMillionOutput: 0.2,
    });
    expect(estimateCost("test-river", 1_000_000, 0)).toBeCloseTo(0.05, 10);
    expect(estimateCost("test-river", 0, 1_000_000)).toBeCloseTo(0.2, 10);
    // Legacy positional price arguments still parse as (input, output).
    expect(estimateCost("test-river", 1_000_000, 1_000_000, 1, 2)).toBeCloseTo(3, 10);
  });

  it("a 0-priced provider records 0 and still counts the request", async () => {
    const { env: e } = envWithCache();
    await recordUsage(e, master, "test-zero-custom", 1_000_000, 1_000_000, {
      costPerMillionInput: 0,
      costPerMillionOutput: 0,
    });
    const summary = await getUsageSummary(e, "master");
    expect(summary.daily?.estimatedCostUsd ?? 0).toBe(0);
    expect(summary.daily?.requestCount).toBe(1);
  });
});

describe("checkBudget trips on spend from a priced provider (P1-A7)", () => {
  it("records > 0 then refuses the next request with 402", async () => {
    const { env: e } = envWithCache();
    const budget = { dailyLimitUsd: 0.001 };
    expect(await checkBudget(e, virtual, budget)).toBeNull();
    // 10k input tokens on groq ($0.17/M) = $0.0017 > $0.001.
    await recordUsage(e, virtual, "groq", 10_000, 0);
    const blocked = await checkBudget(e, virtual, budget);
    expect(blocked).not.toBeNull();
    expect(blocked?.status).toBe(402);
  });

  it("a priced custom provider's own bucket (river-shaped) is charged and trips", async () => {
    const { env: e } = envWithCache();
    const pricing = { costPerMillionInput: 0.3, costPerMillionOutput: 1.2 };
    const provider = "river/deepseek-ai/DeepSeek-V4.1-Flash";
    await recordUsage(e, virtual, provider, 2_000, 2_000, pricing, "river-custom");
    const summary = await getUsageSummary(e, "river-custom");
    expect(summary.daily?.estimatedCostUsd ?? 0).toBeCloseTo((2_000 * 0.3 + 2_000 * 1.2) / 1_000_000, 12);
    const blocked = await checkBudget(e, virtual, { dailyLimitUsd: 0.001 }, "river-custom");
    expect(blocked?.status).toBe(402);
  });

  it("a 0-priced provider never trips the same budget", async () => {
    const { env: e } = envWithCache();
    await recordUsage(e, virtual, "test-zero-custom", 10_000_000, 10_000_000, {
      costPerMillionInput: 0,
      costPerMillionOutput: 0,
    });
    expect(await checkBudget(e, virtual, { dailyLimitUsd: 0.001 })).toBeNull();
  });
});

// `flushPendingUsage` is exercised here so a leftover pending delta can never
// leak between the cases above through a shared isolate.
describe("usage flush", () => {
  it("flushes without throwing", async () => {
    const { env: e } = envWithCache();
    await recordUsage(e, master, "gemini", 1_000, 1_000);
    await flushPendingUsage(e);
  });
});
