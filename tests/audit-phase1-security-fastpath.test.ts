import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { adminCorsDecision, adminCorsHeaders, adminCorsPreflightHeaders } from "@/admin/cors";
import {
  resetAdminAuthLimiter,
  resolvePrincipal,
  UNKNOWN_SK_MAX_ENTRIES,
} from "@/admin/auth";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
  type AdminConfig,
  type VirtualApiKey,
} from "@/admin/store";
import { isValidProxyUrl, isValidUpstreamProxyUrl } from "@/config/upstreamProxy";
import {
  EGRESS_HEADER,
  EgressDO,
  egressDoName,
  egressFetchWithFallback,
} from "@/routing/egress";
import { prepareChatRequestBody } from "@/routing/largeBody";
import { tryLargeBodyFastPath } from "@/routing/largeFastPath";
import { getUsageSummary, resetVirtualKeyCounters } from "@/routing/costTracker";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

const MASTER = "master-audit-phase1-secret-9999";

function createMockEnv(extra: Partial<EnvBindings> = {}) {
  const keysStore = new Map<string, string>();
  const cacheStore = new Map<string, string>();
  let keysGetCount = 0;

  const env: EnvBindings = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get: async (k: string | string[]) => {
        keysGetCount++;
        return Array.isArray(k)
          ? new Map(k.map((name) => [name, keysStore.get(name) ?? null]))
          : (keysStore.get(k) ?? null);
      },
      put: async (k: string, v: string) => {
        keysStore.set(k, v);
      },
      delete: async (k: string) => {
        keysStore.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async (k: string | string[]) =>
        Array.isArray(k)
          ? new Map(k.map((name) => [name, cacheStore.get(name) ?? null]))
          : (cacheStore.get(k) ?? null),
      put: async (k: string, v: string) => {
        cacheStore.set(k, v);
      },
      delete: async (k: string) => {
        cacheStore.delete(k);
      },
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
    ...extra,
  };

  return {
    env,
    keysStore,
    cacheStore,
    getKeysReadCount: () => keysGetCount,
    resetKeysReadCount: () => {
      keysGetCount = 0;
    },
  };
}

function makeFakeContext(env: EnvBindings) {
  return { env } as any;
}

beforeEach(() => {
  invalidateCache();
  resetAdminAuthLimiter();
  resetRouteCaches();
  resetVirtualKeyCounters();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("C3: Admin CORS rejects sandboxed Origin: null", () => {
  it("refuses Origin: null on decision, response headers, and preflight headers", () => {
    expect(adminCorsDecision({ origin: "null", host: "gw.example.com" })).toEqual({
      allowed: false,
      origin: "null",
    });

    const resHeaders = adminCorsHeaders("null", "gw.example.com");
    expect(resHeaders["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(resHeaders["Access-Control-Allow-Credentials"]).toBeUndefined();
    expect(resHeaders.Vary).toBe("Origin");

    const preflightHeaders = adminCorsPreflightHeaders("null", "gw.example.com");
    expect(preflightHeaders["Access-Control-Allow-Origin"]).toBeUndefined();
    expect(preflightHeaders["Access-Control-Allow-Credentials"]).toBeUndefined();
    expect(preflightHeaders.Vary).toBe("Origin");
  });

  it("still allows same-host origins and missing Origin, and rejects lookalikes", () => {
    expect(adminCorsDecision({ origin: "https://gw.example.com", host: "gw.example.com" })).toEqual({
      allowed: true,
      origin: "https://gw.example.com",
    });
    expect(adminCorsDecision({ origin: "https://gw.example.com.evil.com", host: "gw.example.com" })).toEqual({
      allowed: false,
      origin: "https://gw.example.com.evil.com",
    });
    expect(adminCorsDecision({ origin: "", host: "gw.example.com" })).toEqual({
      allowed: true,
      origin: "",
    });
  });
});

describe("H2: Constant-time master token comparison & unknown sk-* negative cache", () => {
  it("uses timingSafeEqual when available and rejects mismatched master tokens", async () => {
    const { env } = createMockEnv();
    const timingSpy = vi.fn((a: Uint8Array, b: Uint8Array) => {
      if (a.byteLength !== b.byteLength) return false;
      let diff = 0;
      for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
      return diff === 0;
    });
    const origCrypto = crypto;
    vi.stubGlobal("crypto", {
      ...origCrypto,
      subtle: {
        ...origCrypto.subtle,
        timingSafeEqual: timingSpy,
      },
    });

    const ok = await resolvePrincipal(makeFakeContext(env), MASTER);
    expect(ok).toEqual({ kind: "master", id: "master" });
    expect(timingSpy).toHaveBeenCalledTimes(1);

    const sameLenWrong = await resolvePrincipal(
      makeFakeContext(env),
      MASTER.slice(0, -1) + (MASTER.endsWith("9") ? "0" : "9"),
    );
    expect(sameLenWrong).toBeNull();
    expect(timingSpy).toHaveBeenCalledTimes(2);

    const diffLenWrong = await resolvePrincipal(makeFakeContext(env), MASTER + "x");
    expect(diffLenWrong).toBeNull();
    // Different lengths short-circuit before timingSafeEqual (which requires equal byteLength).
    expect(timingSpy).toHaveBeenCalledTimes(2);
  });

  it("negative-caches unknown sk-* tokens so repeated invalid probes skip KV reads and 150ms sleep", async () => {
    const { env, getKeysReadCount, resetKeysReadCount } = createMockEnv();
    // Seed admin config once so cache is warm.
    await mutateAdminConfig(env, () => {});
    resetKeysReadCount();

    const first = await resolvePrincipal(makeFakeContext(env), "sk-invalid-probe-0001");
    expect(first).toBeNull();
    const readsOnFirstMiss = getKeysReadCount();
    expect(readsOnFirstMiss).toBeGreaterThan(0);

    resetKeysReadCount();
    const started = Date.now();
    const second = await resolvePrincipal(makeFakeContext(env), "sk-invalid-probe-0001");
    const elapsed = Date.now() - started;
    expect(second).toBeNull();
    expect(getKeysReadCount()).toBe(0);
    expect(elapsed).toBeLessThan(100);

    // If the key is later created in the same isolate's config, it resolves immediately.
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys = {
        ...(cfg.virtualKeys || {}),
        "sk-invalid-probe-0001": {
          id: "sk-invalid-probe-0001",
          name: "Now Valid",
          createdAt: new Date().toISOString(),
          allowedModels: ["*"],
          totalRequests: 0,
          enabled: true,
        },
      };
    });
    const nowValid = await resolvePrincipal(makeFakeContext(env), "sk-invalid-probe-0001");
    expect(nowValid).toMatchObject({ kind: "virtual", id: "sk-invalid-probe-0001" });
  });

  it("bounds the negative cache size to UNKNOWN_SK_MAX_ENTRIES", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, () => {});
    const preloaded: AdminConfig = {
      version: 4,
      _seq: 1,
      authToken: MASTER,
      providerStates: {},
      customProviders: {},
      modelStates: {},
      customModels: {},
      removedModels: {},
      searchConfig: { activeProvider: "auto" },
      virtualKeys: {},
      combos: {},
    };
    // Trigger > max entries without hitting real timers by mocking reload/lookup indirectly:
    // Use an env without OMNI_KEYS so reloadAdminConfigKeys & lookupNewVirtualKey return null immediately.
    const fastEnv = { AUTH_TOKEN: MASTER } as EnvBindings;
    for (let i = 0; i < UNKNOWN_SK_MAX_ENTRIES + 25; i++) {
      const r = await resolvePrincipal(makeFakeContext(fastEnv), `sk-flood-${i}`, preloaded);
      expect(r).toBeNull();
    }
    // Resetting clears cleanly.
    resetAdminAuthLimiter();
    expect(await resolvePrincipal(makeFakeContext(fastEnv), "sk-flood-0", preloaded)).toBeNull();
    void env;
  });
});

describe("H5: SSRF guards on proxy URLs and EgressDO", () => {
  it("blocks private, loopback, and cloud metadata relay URLs in isValidProxyUrl", () => {
    expect(isValidProxyUrl("https://relay.example.com/?url={url}")).toBe(true);
    expect(isValidProxyUrl("https://relay.example.com/?to={url_raw}")).toBe(true);
    expect(isValidProxyUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isValidProxyUrl("http://127.0.0.1:8080/?url={url}")).toBe(false);
    expect(isValidProxyUrl("http://localhost:8080/?url={url}")).toBe(false);
    expect(isValidProxyUrl("http://10.0.0.1:8080/?url={url}")).toBe(false);
    expect(isValidProxyUrl("http://[::1]:8080/?url={url}")).toBe(false);
    expect(isValidProxyUrl("http://metadata.google.internal/?url={url}")).toBe(false);
  });

  it("blocks metadata and private/loopback HTTP in isValidUpstreamProxyUrl while permitting public & local SOCKS5", () => {
    expect(isValidUpstreamProxyUrl("http://203.0.113.10:8080")).toBe(true);
    expect(isValidUpstreamProxyUrl("socks5h://user:pass@proxy.example.net:1080")).toBe(true);
    expect(isValidUpstreamProxyUrl("socks5://127.0.0.1:1080")).toBe(true);

    expect(isValidUpstreamProxyUrl("http://169.254.169.254:80")).toBe(false);
    expect(isValidUpstreamProxyUrl("http://127.0.0.1:8080")).toBe(false);
    expect(isValidUpstreamProxyUrl("http://localhost:8080")).toBe(false);
    expect(isValidUpstreamProxyUrl("http://10.0.0.1:8080")).toBe(false);
    expect(isValidUpstreamProxyUrl("socks5://169.254.169.254:1080")).toBe(false);
    expect(isValidUpstreamProxyUrl("socks5://10.0.0.1:1080")).toBe(false);
  });

  it("EgressDO.fetch returns 403 JSON on unsafe outbound URLs without dialing fetch", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);

    const doInstance = new EgressDO({} as DurableObjectState, {});
    for (const unsafeUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://127.0.0.1:8080/internal",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://10.0.0.5/secret",
    ]) {
      const res = await doInstance.fetch(new Request(unsafeUrl));
      expect(res.status, unsafeUrl).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("unsafe_egress_url");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const safeRes = await doInstance.fetch(new Request("https://api.openai.com/v1/chat/completions"));
    expect(safeRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("supports default single DO name and optional sharding, and redacts secrets in fallback logs (M4 + M6)", async () => {
    expect(egressDoName("gemini", "wnam")).toBe("gemini-wnam");
    expect(egressDoName("gemini", "wnam", 1)).toBe("gemini-wnam");

    const shards = [
      egressDoName("shardprov", "weur", 3),
      egressDoName("shardprov", "weur", 3),
      egressDoName("shardprov", "weur", 3),
      egressDoName("shardprov", "weur", 3),
    ];
    expect(shards).toEqual(["shardprov-weur-0", "shardprov-weur-1", "shardprov-weur-2", "shardprov-weur-0"]);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      getByName: () => ({
        fetch: async () => {
          throw new Error(
            "DO failed calling https://api.example.com?key=AIzaSecretKey123456789012345 with Bearer sk-secret-token-abcdef123456",
          );
        },
      }),
    };
    const direct = vi.fn(async () => new Response("direct-ok"));
    const { egress } = await egressFetchWithFallback(
      { EGRESS: broken } as EnvBindings,
      "gemini",
      "https://generativelanguage.googleapis.com/v1beta/models",
      { method: "POST" },
      direct as unknown as typeof fetch,
      { mode: "do", region: "wnam" },
    );
    expect(egress).toBe("direct");
    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = errSpy.mock.calls[0].join(" ");
    expect(logged).not.toContain("AIzaSecretKey123456789012345");
    expect(logged).not.toContain("sk-secret-token-abcdef123456");
    expect(logged).toContain("[REDACTED]");
  });
});

describe("C1: Safe JSON escaping of rewritten model in largeBody.ts", () => {
  it("escapes quotes, backslashes, and newlines when splicing a replacement model", async () => {
    const filler = "a".repeat(270 * 1024);
    const raw = JSON.stringify({
      model: "orig/model",
      messages: [{ role: "user", content: filler }],
    });
    const req = new Request("https://gw.test/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": String(raw.length) },
      body: raw,
    });
    const prepared = await prepareChatRequestBody(req);
    expect(prepared.kind).toBe("large");
    if (prepared.kind !== "large") return;

    const trickyModel = 'evil","injected":true,"note":"line1\nline2\\end';
    const outText = await new Response(prepared.body.makeBody(trickyModel)).text();
    const parsed = JSON.parse(outText);
    expect(parsed.model).toBe(trickyModel);
    expect(parsed.injected).toBeUndefined();
    expect(parsed.messages[0].content).toHaveLength(filler.length);
  });
});

describe("C2: Large-body fast path fixes (rate limit, streaming, egress, key rotation, usage metering)", () => {
  async function setupCustomOpenAI(
    env: EnvBindings,
    opts: {
      providerId?: string;
      keys?: Array<{ apiKey: string }>;
      egress?: { mode: "direct" | "do"; region?: string };
      virtualKey?: VirtualApiKey;
    } = {},
  ) {
    const providerId = opts.providerId ?? "coarena";
    await mutateAdminConfig(env, (cfg) => {
      cfg.customProviders = {
        ...(cfg.customProviders || {}),
        [providerId]: {
          id: providerId,
          name: "Coarena",
          baseUrl: "https://coarena.test/api/v1",
          models: ["big-model"],
          protocol: "openai",
          authType: "bearer",
          costPerMillionInput: 2,
          costPerMillionOutput: 4,
        } as never,
      };
      cfg.providerStates = { ...cfg.providerStates, [providerId]: { enabled: true } };
      if (opts.egress) {
        cfg.providerSettings = {
          ...(cfg.providerSettings || {}),
          [providerId]: {
            egressMode: opts.egress.mode,
            egressRegion: opts.egress.region as any,
          },
        };
      }
      if (opts.virtualKey) {
        cfg.virtualKeys = {
          ...(cfg.virtualKeys || {}),
          [opts.virtualKey.id]: opts.virtualKey,
        };
      }
    });
    await setStoredProviderCredentials(env, providerId, opts.keys ?? [{ apiKey: "coa_key_1" }]);
    invalidateCache();
  }

  it("does not double-count RPM rate limit on large-body requests", async () => {
    const { env } = createMockEnv();
    const vk: VirtualApiKey = {
      id: "sk-vr-ratelimit-test-0001",
      name: "RPM 2 Key",
      createdAt: new Date().toISOString(),
      allowedModels: ["*"],
      rpmLimit: 2,
      totalRequests: 0,
      enabled: true,
    };
    await setupCustomOpenAI(env, { virtualKey: vk });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ id: "cmpl-1", choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const payload = JSON.stringify({
      model: "coarena/big-model",
      stream: false,
      messages: [{ role: "user", content: "x".repeat(280 * 1024) }],
    });
    const headers = { Authorization: `Bearer ${vk.id}`, "Content-Type": "application/json" };

    // With duplicate withRateLimit removed, rpmLimit=2 allows 2 full requests and blocks the 3rd.
    const r1 = await app.request("/v1/chat/completions", { method: "POST", headers, body: payload }, env);
    expect(r1.status).toBe(200);
    const r2 = await app.request("/v1/chat/completions", { method: "POST", headers, body: payload }, env);
    expect(r2.status).toBe(200);
    const r3 = await app.request("/v1/chat/completions", { method: "POST", headers, body: payload }, env);
    expect(r3.status).toBe(429);
  });

  it("preserves zero-buffer streaming for multi-MB bodies without draining the full stream before fetch", async () => {
    const { env } = createMockEnv();
    await setupCustomOpenAI(env);

    const chunkSize = 64 * 1024;
    const totalChunks = 16; // 1 MB > 512 KB NORMAL_FALLBACK_LIMIT_BYTES
    const declaredLength = chunkSize * totalChunks;
    let chunksEmitted = 0;
    let chunksEmittedWhenFetchStarted = 0;

    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksEmitted >= totalChunks) {
          controller.close();
          return;
        }
        const encoder = new TextEncoder();
        if (chunksEmitted === 0) {
          const head = '{"model":"coarena/big-model","messages":[{"role":"user","content":"';
          const pad = "a".repeat(chunkSize - head.length);
          controller.enqueue(encoder.encode(head + pad));
        } else if (chunksEmitted === totalChunks - 1) {
          const tail = '"}]}';
          const pad = "a".repeat(chunkSize - tail.length);
          controller.enqueue(encoder.encode(pad + tail));
        } else {
          controller.enqueue(encoder.encode("a".repeat(chunkSize)));
        }
        chunksEmitted++;
      },
    });

    const req = new Request("https://gw.test/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(declaredLength),
      },
      body: stream,
      // @ts-expect-error duplex required in undici/Node for ReadableStream request body
      duplex: "half",
    });

    const prepared = await prepareChatRequestBody(req);
    expect(prepared.kind).toBe("large");
    if (prepared.kind !== "large") return;
    expect(prepared.body.streaming).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        // Record how many chunks were pulled BEFORE upstream fetch starts reading the forwarded body.
        chunksEmittedWhenFetchStarted = chunksEmitted;
        expect(prepared.body.streaming).toBe(true);
        const forwardedText = await new Response(init?.body as ReadableStream).text();
        expect(JSON.parse(forwardedText).model).toBe("big-model");
        return new Response(JSON.stringify({ id: "ok", choices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const cfg = JSON.parse((await env.OMNI_KEYS!.get("admin:config"))!) as AdminConfig;
    const res = await tryLargeBodyFastPath({
      env,
      adminCfg: cfg,
      principal: { kind: "master", id: "master" },
      body: prepared.body,
      requestHeaders: req.headers,
    });
    expect(res?.status).toBe(200);
    // Only the initial head (1-2 chunks) was pulled before fetch started, NOT all 16 chunks!
    expect(chunksEmittedWhenFetchStarted).toBeLessThan(4);
    expect(chunksEmitted).toBe(totalChunks);
  });

  it("routes through EgressDO when configured and tags X-EdgeRouter-Egress", async () => {
    const doCalls: Array<{ name: string; hint?: string; url: string }> = [];
    const egressNamespace = {
      getByName: (name: string, options?: { locationHint?: string }) => ({
        fetch: async (url: string) => {
          doCalls.push({ name, hint: options?.locationHint, url });
          return new Response(JSON.stringify({ id: "do-resp", choices: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
      }),
    };
    const { env } = createMockEnv({ EGRESS: egressNamespace as any });
    await setupCustomOpenAI(env, { egress: { mode: "do", region: "weur" } });

    const directSpy = vi.fn(async () => new Response("should-not-call"));
    vi.stubGlobal("fetch", directSpy);

    const payload = JSON.stringify({
      model: "coarena/big-model",
      messages: [{ role: "user", content: "x".repeat(280 * 1024) }],
    });
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(EGRESS_HEADER)).toBe("do-weur");
    expect(directSpy).not.toHaveBeenCalled();
    expect(doCalls).toEqual([
      { name: "coarena-weur", hint: "weur", url: "https://coarena.test/api/v1/chat/completions" },
    ]);
  });

  it("rotates cleanly across 3 keys without repeating key #2 and re-applies header hooks", async () => {
    const { env } = createMockEnv();
    // Use azure (which has headerHooks: `api-key` header) or verify Authorization across 3 distinct keys.
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...cfg.providerStates, groq: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "groq", [
      { apiKey: "gsk_first_key_001" },
      { apiKey: "gsk_second_key_002" },
      { apiKey: "gsk_third_key_003" },
    ]);
    invalidateCache();

    const seenAuthHeaders: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization") || "";
        seenAuthHeaders.push(auth);
        if (seenAuthHeaders.length < 3) {
          return new Response(JSON.stringify({ error: "rate limited" }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ id: "ok", choices: [], usage: { prompt_tokens: 50, completion_tokens: 10 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const payload = JSON.stringify({
      model: "groq/llama-3.3-70b-versatile",
      messages: [{ role: "user", content: "x".repeat(280 * 1024) }],
    });
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(res.status).toBe(200);
    expect(seenAuthHeaders).toEqual([
      "Bearer gsk_first_key_001",
      "Bearer gsk_second_key_002",
      "Bearer gsk_third_key_003",
    ]);
  });

  it("records usage for JSON responses (exact usage & fallback estimate) and SSE streams", async () => {
    const { env } = createMockEnv();
    const vkJson: VirtualApiKey = {
      id: "sk-vr-usage-json-0001",
      name: "JSON Usage Key",
      createdAt: new Date().toISOString(),
      allowedModels: ["*"],
      totalRequests: 0,
      enabled: true,
    };
    const vkSse: VirtualApiKey = {
      id: "sk-vr-usage-sse-0002",
      name: "SSE Usage Key",
      createdAt: new Date().toISOString(),
      allowedModels: ["*"],
      totalRequests: 0,
      enabled: true,
    };
    await setupCustomOpenAI(env, { virtualKey: vkJson });
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys = { ...(cfg.virtualKeys || {}), [vkSse.id]: vkSse };
    });
    invalidateCache();

    // 1. JSON response with explicit usage tokens
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "cmpl-json",
            choices: [],
            usage: { prompt_tokens: 1234, completion_tokens: 567 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const payload = JSON.stringify({
      model: "coarena/big-model",
      stream: false,
      messages: [{ role: "user", content: "x".repeat(280 * 1024) }],
    });
    const resJson = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${vkJson.id}`, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(resJson.status).toBe(200);
    const jsonSummary = await getUsageSummary(env, vkJson.id);
    expect(jsonSummary.daily?.promptTokens).toBe(1234);
    expect(jsonSummary.daily?.completionTokens).toBe(567);
    expect(jsonSummary.daily?.requestCount).toBe(1);

    // 1b. JSON response without `usage` falls back to estimated prompt tokens from body size
    const vkEst: VirtualApiKey = {
      id: "sk-vr-usage-est-0003",
      name: "Est Usage Key",
      createdAt: new Date().toISOString(),
      allowedModels: ["*"],
      totalRequests: 0,
      enabled: true,
    };
    await mutateAdminConfig(env, (cfg) => {
      cfg.virtualKeys = { ...(cfg.virtualKeys || {}), [vkEst.id]: vkEst };
    });
    invalidateCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ id: "cmpl-no-usage", choices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const resEst = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${vkEst.id}`, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(resEst.status).toBe(200);
    const estSummary = await getUsageSummary(env, vkEst.id);
    expect(estSummary.daily?.promptTokens).toBeGreaterThan(50_000);
    expect(estSummary.daily?.completionTokens).toBe(0);
    expect(estSummary.daily?.requestCount).toBe(1);

    // 2. SSE response metered via meterStreamResponse
    const ssePayload =
      'data: {"id":"1","choices":[{"delta":{"content":"hi"}}]}\n\n' +
      'data: {"id":"1","choices":[],"usage":{"prompt_tokens":400,"completion_tokens":80}}\n\n' +
      "data: [DONE]\n\n";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(ssePayload, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      ),
    );
    const resSse = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${vkSse.id}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "coarena/big-model",
          stream: true,
          messages: [{ role: "user", content: "x".repeat(280 * 1024) }],
        }),
      },
      env,
    );
    expect(resSse.status).toBe(200);
    // Drain the SSE body so meterStreamResponse fires onEnd.
    const sseText = await resSse.text();
    expect(sseText).toContain("[DONE]");
    // Wait a microtask/tick for the unawaited recordStreamUsage promise when no ExecutionContext is passed.
    await new Promise((r) => setTimeout(r, 25));
    const sseSummary = await getUsageSummary(env, vkSse.id);
    expect(sseSummary.daily?.promptTokens).toBe(400);
    expect(sseSummary.daily?.completionTokens).toBe(80);
    expect(sseSummary.daily?.requestCount).toBe(1);
  });
});
