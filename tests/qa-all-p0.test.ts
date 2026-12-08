import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ALL P0 regressions.
 *
 * P0-1: creating a combo whose slug equals an existing one must not silently
 *       replace it.
 * P0-2: non-chat routed endpoints (embeddings/rerank/decisions/images) ran with
 *       no allowlist, RPM, budget or usage — a restricted key could use any
 *       provider.
 * P0-3: a compiled chat route is principal-independent, so a restricted key
 *       could be served by a provider outside its allowlist when the allowed
 *       provider failed.
 */

const MASTER = "master-secret-1234";

function createMockEnv() {
  const data = new Map<string, string>();
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get,
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("P0-1 combo slug collision", () => {
  it("refuses to create over an existing combo without overwrite:true", async () => {
    const { env } = createMockEnv();
    const first = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: master, body: JSON.stringify({ name: "My Combo", targets: [{ provider: "groq", model: "a", priority: 1 }] }) },
      env,
    );
    expect(first.status).toBe(200);
    // Same slug ("my-combo") with different steps.
    const second = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: master, body: JSON.stringify({ name: "my combo", targets: [{ provider: "groq", model: "b", priority: 1 }] }) },
      env,
    );
    expect(second.status).toBe(409);
    expect(((await second.json()) as any).error.code).toBe("combo_exists");

    const cfg = await app.request("/api/admin/combos", { headers: master }, env);
    const body = (await cfg.json()) as { combos: Array<{ id: string; targets: any[] }> };
    const combo = body.combos.find((c) => c.id === "my-combo");
    // The original steps survived.
    expect(combo?.targets.map((t) => t.model)).toEqual(["a"]);
  });

  it("overwrites when the client confirmed (overwrite:true)", async () => {
    const { env } = createMockEnv();
    await app.request(
      "/api/admin/combos",
      { method: "POST", headers: master, body: JSON.stringify({ name: "dup", targets: [{ provider: "groq", model: "a", priority: 1 }] }) },
      env,
    );
    const res = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: master, body: JSON.stringify({ name: "dup", overwrite: true, targets: [{ provider: "groq", model: "b", priority: 1 }] }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.combo.targets.map((t: any) => t.model)).toEqual(["b"]);
  });
});

describe("P0-2/P0-3 restricted keys", () => {
  async function seed(env: EnvBindings, allowed: string[]) {
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys[`sk-test-${allowed.join("-").length}`] = {
        id: `sk-test-${allowed.join("-").length}`,
        name: "t",
        createdAt: new Date().toISOString(),
        restricted: true,
        allowedModels: allowed,
        totalRequests: 0,
        enabled: true,
      } as any;
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, coarena: { enabled: true }, "cloudflare-ai": { enabled: true } };
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        coarena: {
          id: "coarena",
          name: "Custom",
          baseUrl: "https://coarena.test/v1",
          protocol: "openai",
          apiKeys: [],
          models: ["llama-3.3-70b-versatile"],
          freeTier: false,
          costPerMillionInput: 0,
          costPerMillionOutput: 0,
          supportsStreaming: true,
          supportsTools: true,
          supportsVision: false,
        } as any,
      };
    });
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "g" }]);
    await setStoredProviderCredentials(env, "coarena", [{ apiKey: "c" }]);
    invalidateCache();
    resetRouteCaches();
    return `sk-test-${allowed.join("-").length}`;
  }

  it("rerank with a restricted key is refused before reaching the provider", async () => {
    const { env, data } = createMockEnv();
    const key = await seed(env, ["groq/llama-3.3-70b-versatile"]);
    data.set("model:meta", JSON.stringify({ "bge-reranker-base": [64, 0, 0, 4, 1] }));
    data.set("model:route:bge-reranker-base", JSON.stringify({ k: 64, c: 0, x: 0, g: "bge-reranker-base", t: [["cloudflare-ai", "@cf/baai/bge-reranker-base"]] }));
    const tiers: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: any) => {
      tiers.push(String(u));
      return new Response("{}", { status: 200 });
    }));
    resetRouteCaches();
    const res = await app.request(
      "/v1/rerank",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "bge-reranker-base", query: "q", documents: ["d"] }) },
      env,
    );
    expect(res.status).toBe(403);
    expect(tiers).toHaveLength(0);
  });

  it("a master token still reaches the media handler (gate is virtual-key only)", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/v1/images/generations",
      { method: "POST", headers: master, body: JSON.stringify({ prompt: "" }) },
      env,
    );
    // Reaches handleGenerateImages (its own 400), not a 403 from the gate.
    expect(res.status).toBe(400);
  });

  it("a compiled chat route only uses providers the key may use (P0-3)", async () => {
    const { env, data } = createMockEnv();
    const key = await seed(env, ["groq/llama-3.3-70b-versatile"]);
    // Bare model served by groq (allowed) and coarena (NOT allowed).
    data.set("model:meta", JSON.stringify({ "llama-3.3-70b-versatile": [1, 0, 0, 4, 1] }));
    data.set(
      "model:route:llama-3.3-70b-versatile",
      JSON.stringify({ k: 1, c: 0, x: 0, g: "llama-3.3-70b-versatile", t: [["groq", "llama-3.3-70b-versatile"], ["coarena", "llama-3.3-70b-versatile"]] }),
    );
    // The allowed provider fails; without P0-3 the request would fall through
    // to coarena, which the key is not allowed to use.
    const hits: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (u: any) => {
      hits.push(String(u));
      if (String(u).includes("groq")) return new Response("boom", { status: 500 });
      return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "from coarena" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));
    invalidateCache();
    resetRouteCaches();
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "llama-3.3-70b-versatile", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(hits.some((u) => u.includes("coarena"))).toBe(false);
    expect(res.status).not.toBe(200);
  });
});
