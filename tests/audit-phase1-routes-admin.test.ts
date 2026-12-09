import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { resetAdminAuthLimiter } from "@/admin/auth";
import { executeDirectProviderTest } from "@/admin/providerTest";
import { __resetKeyPoolStateForTests } from "@/routing/keyPool";
import { resetRouteCaches } from "@/models/routeCache";
import { resetSuccessWriteThrottle } from "@/routing/circuitBreaker";
import { resetQuotaCache } from "@/admin/quotaTracker";
import type { EnvBindings } from "@/types/provider";

const MASTER = "master-audit-phase1-secret";
const authHeaders = {
  Authorization: `Bearer ${MASTER}`,
  "Content-Type": "application/json",
};

function createBulkKvEnv() {
  const keys = new Map<string, string>();
  const cache = new Map<string, string>();
  let keyGetCalls = 0;

  const makeKv = (store: Map<string, string>, countGets: boolean): KVNamespace =>
    ({
      get: async (key: string | string[]) => {
        if (countGets) keyGetCalls += 1;
        if (Array.isArray(key)) {
          return new Map(key.map((k) => [k, store.get(k) ?? null]));
        }
        return store.get(key) ?? null;
      },
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    }) as unknown as KVNamespace;

  const env: EnvBindings = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: makeKv(keys, true),
    OMNI_CACHE: makeKv(cache, false),
    ASSETS: {
      fetch: async () =>
        new Response("<html><body>SPA</body></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    } as unknown as Fetcher,
  };

  return {
    env,
    keys,
    cache,
    getKeyGetCalls: () => keyGetCalls,
    resetKeyGetCalls: () => {
      keyGetCalls = 0;
    },
  };
}

beforeEach(() => {
  invalidateCache();
  resetAdminAuthLimiter();
  __resetKeyPoolStateForTests();
  resetRouteCaches();
  resetSuccessWriteThrottle();
  resetQuotaCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Audit Phase 1 — Routes & Admin hardening", () => {
  it("C3: strict admin CORS rejects https://example.com.evil.com on GET and OPTIONS", async () => {
    const { env } = createBulkKvEnv();

    const optRes = await app.request(
      "https://example.com/api/admin/config",
      {
        method: "OPTIONS",
        headers: {
          Host: "example.com",
          Origin: "https://example.com.evil.com",
        },
      },
      env,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const getRes = await app.request(
      "https://example.com/api/admin/config",
      {
        method: "GET",
        headers: {
          ...authHeaders,
          Host: "example.com",
          Origin: "https://example.com.evil.com",
        },
      },
      env,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    // Same-origin is still allowed.
    const sameOriginRes = await app.request(
      "https://example.com/api/admin/config",
      {
        method: "GET",
        headers: {
          ...authHeaders,
          Host: "example.com",
          Origin: "https://example.com",
        },
      },
      env,
    );
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginRes.headers.get("Access-Control-Allow-Origin")).toBe("https://example.com");
  });

  it("H4: /v1/messages with stream: true preserves 400/402/429/502 error statuses instead of 200 SSE", async () => {
    // 1. Upstream 400 (client-scoped) preserves 400; 402/429/502 cascade failures preserve 502 (never 200 SSE).
    for (const [upstreamStatus, expectedStatus] of [
      [400, 400],
      [402, 502],
      [429, 502],
      [502, 502],
    ] as const) {
      const { env } = createBulkKvEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true } };
      });
      await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_test_key_1234567890" }]);
      invalidateCache();
      resetRouteCaches();
      __resetKeyPoolStateForTests();

      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(
            JSON.stringify({ error: { message: `upstream failure ${upstreamStatus}` } }),
            { status: upstreamStatus, headers: { "Content-Type": "application/json" } },
          ),
        ),
      );

      const res = await app.request(
        "/v1/messages",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            model: "groq/llama-3.3-70b-versatile",
            max_tokens: 16,
            stream: true,
            messages: [{ role: "user", content: "hello" }],
          }),
        },
        env,
      );
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("Content-Type") || "").not.toContain("text/event-stream");
    }

    // 2. Virtual key with dailyBudgetUsd: 0 returns real 402 (never 200 SSE) on stream: true.
    {
      const { env } = createBulkKvEnv();
      await mutateAdminConfig(env, (cfg) => {
        cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true } };
        cfg.virtualKeys["sk-budget-zero-1234567890"] = {
          id: "sk-budget-zero-1234567890",
          name: "Zero Budget",
          createdAt: new Date().toISOString(),
          allowedModels: ["*"],
          dailyBudgetUsd: 0,
          totalRequests: 0,
          enabled: true,
        };
      });
      await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_test_key_1234567890" }]);
      invalidateCache();
      resetRouteCaches();

      const res = await app.request(
        "/v1/messages",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer sk-budget-zero-1234567890",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "groq/llama-3.3-70b-versatile",
            max_tokens: 16,
            stream: true,
            messages: [{ role: "user", content: "hello" }],
          }),
        },
        env,
      );
      expect(res.status).toBe(402);
      expect(res.headers.get("Content-Type") || "").not.toContain("text/event-stream");
    }
  });

  it("H4: /v1/messages moderation refusal references /v1/messages and POST /v1/moderations", async () => {
    const { env } = createBulkKvEnv();
    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "meta-llama/llama-guard-4-12b",
          max_tokens: 16,
          messages: [{ role: "user", content: "test" }],
        }),
      },
      env,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string; code: string } };
    expect(json.error.code).toBe("model_not_supported_on_endpoint");
    expect(json.error.message).toContain("/v1/messages");
    expect(json.error.message).toContain("POST /v1/moderations");
  });

  it("H4: /v1/responses returns 400 on malformed JSON and refuses moderation models", async () => {
    const { env } = createBulkKvEnv();

    const malformed = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: authHeaders,
        body: "{not-valid-json",
      },
      env,
    );
    expect(malformed.status).toBe(400);
    const badJson = (await malformed.json()) as { error: { type: string } };
    expect(badJson.error.type).toBe("invalid_request_error");

    const modRes = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          model: "meta-llama/llama-guard-4-12b",
          input: "hello",
        }),
      },
      env,
    );
    expect(modRes.status).toBe(400);
    const modJson = (await modRes.json()) as { error: { message: string; code: string } };
    expect(modJson.error.code).toBe("model_not_supported_on_endpoint");
    expect(modJson.error.message).toContain("POST /v1/moderations");
  });

  it("M2: POST /api/admin/proxy-pools/:id/probe uses pool.relayUrl even when global proxyRelayUrl is empty", async () => {
    const { env } = createBulkKvEnv();
    const poolRelay = "https://relay-pool-only.example.com/?url={url}";

    const createRes = await app.request(
      "/api/admin/proxy-pools",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "SG Pool",
          relayUrl: poolRelay,
          entries: [{ id: "e1", url: "http://203.0.113.10:8080", enabled: true }],
        }),
      },
      env,
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { pool: { id: string } };

    const fetchedUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        fetchedUrls.push(String(input));
        return new Response(JSON.stringify({ ok: true, ip: "203.0.113.10", latencyMs: 42 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const probeRes = await app.request(
      `/api/admin/proxy-pools/${created.pool.id}/probe`,
      { method: "POST", headers: authHeaders, body: "{}" },
      env,
    );
    expect(probeRes.status).toBe(200);
    const probeJson = (await probeRes.json()) as { okProbe: boolean; ip?: string };
    expect(probeJson.okProbe).toBe(true);
    expect(probeJson.ip).toBe("203.0.113.10");
    expect(fetchedUrls.length).toBe(1);
    expect(fetchedUrls[0]).toContain("https://relay-pool-only.example.com/probe");
  });

  it("H5: POST /api/admin/providers/:id/endpoint rejects metadata IP and file:// URLs with 400", async () => {
    const { env } = createBulkKvEnv();

    const metaRes = await app.request(
      "/api/admin/providers/openai/endpoint",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ baseUrl: "http://169.254.169.254/latest/meta-data" }),
      },
      env,
    );
    expect(metaRes.status).toBe(400);

    const fileRes = await app.request(
      "/api/admin/providers/openai/endpoint",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ baseUrl: "file:///etc/passwd" }),
      },
      env,
    );
    expect(fileRes.status).toBe(400);

    // Localhost blocked for non-ollama providers, allowed for ollama.
    const openaiLocal = await app.request(
      "/api/admin/providers/openai/endpoint",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:8080/v1" }),
      },
      env,
    );
    expect(openaiLocal.status).toBe(400);

    const ollamaLocal = await app.request(
      "/api/admin/providers/ollama/endpoint",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ baseUrl: "http://127.0.0.1:11434/v1" }),
      },
      env,
    );
    expect(ollamaLocal.status).toBe(200);
  });

  it("H3: GET /api/admin/config makes <= 5 KV get calls total", async () => {
    const { env, getKeyGetCalls, resetKeyGetCalls } = createBulkKvEnv();
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk_1234567890abcdef" }]);
    await setStoredProviderCredentials(env, "deepseek", [{ apiKey: "sk-1234567890abcdef1234" }]);
    invalidateCache();
    __resetKeyPoolStateForTests();
    resetKeyGetCalls();

    const res = await app.request(
      "/api/admin/config",
      { method: "GET", headers: authHeaders },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { providers: Array<{ id: string; keyCount: number }> };
    expect(body.providers.find((p) => p.id === "groq")?.keyCount).toBe(1);
    expect(body.providers.find((p) => p.id === "deepseek")?.keyCount).toBe(1);
    expect(getKeyGetCalls()).toBeLessThanOrEqual(5);
  });

  it("M6: executeDirectProviderTest redacts echoed Bearer tokens and ?key=AIza... secrets", async () => {
    const { env } = createBulkKvEnv();
    const leakedBearer = "sk-superSecretToken9876543210";
    const leakedGoogleKey = "AIzaSyD1234567890abcdefghijklmnop";

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          `Upstream rejected Authorization: Bearer ${leakedBearer} on https://generativelanguage.googleapis.com/v1?key=${leakedGoogleKey}&alt=json`,
          { status: 401, headers: { "Content-Type": "text/plain" } },
        ),
      ),
    );

    const result = await executeDirectProviderTest(
      env,
      "deepseek",
      leakedBearer,
      "deepseek-chat",
      5000,
    );
    expect(result.success).toBe(false);
    expect(result.status).toBe(401);
    expect(result.upstream).toBeDefined();
    expect(result.upstream).not.toContain(leakedBearer);
    expect(result.upstream).not.toContain(leakedGoogleKey);
    expect(result.upstream).toContain("Bearer [REDACTED]");
    expect(result.upstream).toContain("?key=[REDACTED]");
    expect(result.error).not.toContain(leakedBearer);
    expect(result.error).not.toContain(leakedGoogleKey);
  });

  it("L1: missing /providers/*.png returns 404 instead of 200 SPA HTML", async () => {
    const { env } = createBulkKvEnv();
    const res = await app.request("/providers/nonexistent.png", { method: "GET" }, env);
    expect(res.status).toBe(404);
  });
});
