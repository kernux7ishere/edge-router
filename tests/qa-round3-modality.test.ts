import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ROUND3 P1-A5: the modality bridge described images with Gemini on the
 * admin's key with no gate and no usage for the caller.
 */

const KEY = "sk-modality";
const master = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };
const vkey = { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" };

function createMockEnv() {
  const kv = new Map<string, string>();
  const cache = new Map<string, string>();
  const get = (store: Map<string, string>) => async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x) ?? null])) : (store.get(k) ?? null);
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: get(kv),
      put: async (k: string, v: string) => {
        kv.set(k, v);
      },
      delete: async (k: string) => {
        kv.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: get(cache),
      put: async (k: string, v: string) => {
        cache.set(k, v);
      },
      delete: async (k: string) => {
        cache.delete(k);
      },
      list: async ({ prefix }: { prefix: string }) => ({
        keys: [...cache.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
        list_complete: true,
        cursor: undefined,
      }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, cache };
}

const body = JSON.stringify({
  model: "groq/llama-3.3-70b-versatile",
  messages: [{ role: "user", content: [{ type: "text", text: "what is this?" }, { type: "image_url", image_url: { url: "https://x/img.png" } }] }],
});

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

async function seed(env: EnvBindings, allowed: string[]) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, gemini: { enabled: true } };
    cfg.virtualKeys[KEY] = {
      id: KEY,
      name: "m",
      createdAt: new Date().toISOString(),
      restricted: true,
      allowedModels: allowed,
      totalRequests: 0,
      enabled: true,
    };
  });
  await setStoredProviderCredentials(env, "groq", [{ apiKey: "g" }]);
  await setStoredProviderCredentials(env, "gemini", [{ apiKey: "gem" }]);
  invalidateCache();
}

describe("modality bridge vision call", () => {
  it("refuses a key that may not use the vision model (403, Gemini never called)", async () => {
    const { env } = createMockEnv();
    await seed(env, ["groq/llama-3.3-70b-versatile"]);
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: any) => {
      calls.push(String(u));
      return new Response(JSON.stringify({ choices: [{ message: { content: "desc" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const res = await app.request("/v1/chat/completions", { method: "POST", headers: vkey, body }, env);
    expect(res.status).toBe(403);
    expect(calls.some((u) => u.includes("googleapis"))).toBe(false);
  });

  it("charges the caller for the vision tokens when allowed", async () => {
    const { env, cache } = createMockEnv();
    await seed(env, ["groq/llama-3.3-70b-versatile", "gemini/gemini-2.5-flash"]);
    vi.stubGlobal("fetch", vi.fn(async (u: any) => {
      if (String(u).includes("googleapis")) {
        // Gemini's native shape: usageMetadata (the adapter may or may not
        // expose a normalized `usage`; accept either).
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "a cat" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 9 },
            usage: { prompt_tokens: 50, completion_tokens: 9 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const res = await app.request("/v1/chat/completions", { method: "POST", headers: vkey, body }, env);
    expect(res.status).not.toBe(403);
    const day = new Date().toISOString().slice(0, 10);
    const usage = [...cache.keys()].filter((k) => k.startsWith(`usage:${KEY}:day:${day}`));
    const summed = usage.reduce((sum, k) => sum + (JSON.parse(cache.get(k)!).promptTokens || 0), 0);
    // The vision tokens are charged to the key's own usage bucket (the cache
    // holds the per-isolate shards; a paused isolate must not lose them).
    expect(usage.length, [...cache.keys()].join(",")).toBeGreaterThan(0);
    expect(summed).toBeGreaterThanOrEqual(50);
  });
});
