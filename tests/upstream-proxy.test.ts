import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import { discoverModels } from "@/admin/modelDiscovery";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import {
  buildProxiedUrl,
  isValidProxyUrl,
  proxiedFetch,
} from "@/config/upstreamProxy";
import type { EnvBindings } from "@/types/provider";

const RELAY = "https://relay.example.com/?url={url}";

function createMockEnv(): {
  env: EnvBindings;
  kvStore: Record<string, string>;
} {
  const kvStore: Record<string, string> = {};
  const env: EnvBindings = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get: async (key: string) => kvStore[key] ?? null,
      put: async (key: string, value: string) => {
        kvStore[key] = value;
      },
      delete: async (key: string) => {
        delete kvStore[key];
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
    ASSETS: {
      fetch: async () =>
        new Response("<html>SPA</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        }),
    } as unknown as Fetcher,
  };
  return { env, kvStore };
}

const authHeaders = {
  Authorization: "Bearer master-secret-1234",
  "Content-Type": "application/json",
};

describe("upstream proxy URL building", () => {
  it("leaves the target untouched when no proxy is configured", () => {
    expect(buildProxiedUrl("https://api.example.com/v1", "")).toBe(
      "https://api.example.com/v1",
    );
    expect(buildProxiedUrl("https://api.example.com/v1", undefined)).toBe(
      "https://api.example.com/v1",
    );
    expect(buildProxiedUrl("https://api.example.com/v1", "   ")).toBe(
      "https://api.example.com/v1",
    );
  });

  it("substitutes and URL-encodes {url} in template relays", () => {
    const target =
      "https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=abc";
    expect(buildProxiedUrl(target, RELAY)).toBe(
      `https://relay.example.com/?url=${encodeURIComponent(target)}`,
    );
    expect(
      buildProxiedUrl(target, "https://relay.example.com/?to={url_raw}"),
    ).toBe(`https://relay.example.com/?to=${target}`);
  });

  it("supports prefix relays", () => {
    expect(
      buildProxiedUrl(
        "https://api.example.com/v1/x?y=1",
        "https://relay.example.com/",
      ),
    ).toBe("https://relay.example.com/https://api.example.com/v1/x?y=1");
  });

  it("validates relay URLs", () => {
    expect(isValidProxyUrl("")).toBe(true);
    expect(isValidProxyUrl(RELAY)).toBe(true);
    expect(isValidProxyUrl("https://relay.example.com")).toBe(true);
    expect(isValidProxyUrl("ftp://relay.example.com")).toBe(false);
    expect(isValidProxyUrl("not a url")).toBe(false);
  });

  it("sends proxiedFetch through the relay and keeps the init options", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response("ok", { status: 200 });
      }),
    );

    await proxiedFetch(
      "https://api.example.com/v1/chat",
      { method: "POST" },
      RELAY,
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      `https://relay.example.com/?url=${encodeURIComponent("https://api.example.com/v1/chat")}`,
    );
    expect(calls[0].init?.method).toBe("POST");
  });
});

describe("provider requests use the configured proxy", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes Gemini native requests through the relay", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen.push(url);
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "ok" }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const res = await executeOpenAICompatible(
      {
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: "hi" }],
      },
      "gemini",
      "AIzaExampleKey",
      "gemini-2.5-flash",
      undefined,
      undefined,
      undefined,
      RELAY,
    );

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("https://relay.example.com/?url=");
    expect(decodeURIComponent(seen[0])).toContain(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
  });

  it("routes Gemini model discovery through the relay", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seen.push(url);
        return new Response(
          JSON.stringify({ models: [{ name: "models/gemini-2.5-flash" }] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        );
      }),
    );

    const result = await discoverModels("gemini", {
      apiKey: "AIzaExampleKey",
      proxyUrl: RELAY,
    });

    expect(result.source).toBe("upstream");
    expect(seen[0]).toContain("https://relay.example.com/?url=");
    expect(decodeURIComponent(seen[0])).toContain(
      "/v1beta/models?key=AIzaExampleKey",
    );
  });
});

describe("admin proxy settings", () => {
  beforeEach(() => {
    invalidateCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("saves, exposes, and clears a per-provider proxy URL", async () => {
    const { env } = createMockEnv();

    const invalid = await app.request(
      "/api/admin/providers/gemini/proxy",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ proxyUrl: "not-a-url" }),
      },
      env,
    );
    expect(invalid.status).toBe(400);

    const save = await app.request(
      "/api/admin/providers/gemini/proxy",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ proxyUrl: RELAY }),
      },
      env,
    );
    expect(save.status).toBe(200);
    expect(await save.json()).toMatchObject({
      ok: true,
      proxyUrl: RELAY,
      hasProxy: true,
    });

    const config = await app.request(
      "/api/admin/config",
      { headers: authHeaders },
      env,
    );
    const cfg = (await config.json()) as {
      providers: Array<Record<string, unknown>>;
    };
    const gemini = cfg.providers.find((p) => p.id === "gemini");
    expect(gemini?.proxyUrl).toBe(RELAY);
    expect(gemini?.hasProxy).toBe(true);

    // Other providers stay direct.
    const deepseek = cfg.providers.find((p) => p.id === "deepseek");
    expect(deepseek?.proxyUrl).toBe("");
    expect(deepseek?.hasProxy).toBe(false);

    const clear = await app.request(
      "/api/admin/providers/gemini/proxy",
      { method: "DELETE", headers: authHeaders },
      env,
    );
    expect(clear.status).toBe(200);
    expect(await clear.json()).toMatchObject({
      ok: true,
      proxyUrl: "",
      hasProxy: false,
    });
  });

  it("accepts an empty proxy URL as a no-op", async () => {
    const { env } = createMockEnv();
    const res = await app.request(
      "/api/admin/providers/gemini/proxy",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ proxyUrl: "  " }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      proxyUrl: "",
      hasProxy: false,
    });
  });
});
