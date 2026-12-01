import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };
const COMPAT_BASE = "https://generativelanguage.googleapis.com/v1beta/openai";

function createMockEnv(extra: Partial<EnvBindings> = {}): EnvBindings {
  const kvStore: Record<string, string> = {};
  return {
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
    ...extra,
  };
}

async function readBody(body: BodyInit | null | undefined): Promise<string> {
  if (body == null) return "";
  if (typeof body === "string") return body;
  if (body instanceof Blob) return body.text();
  return new Response(body as ReadableStream).text();
}

interface EgressCall {
  url: string;
  headers: Headers;
  body: string;
}

function stubEgress(): { fetcher: Fetcher; calls: EgressCall[] } {
  const calls: EgressCall[] = [];
  const fetcher = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers || {}),
        body: await readBody(init?.body as BodyInit | null | undefined),
      });
      return new Response(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  } as unknown as Fetcher;
  return { fetcher, calls };
}

async function setupGemini(env: EnvBindings) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerBaseUrls = {
      ...(cfg.providerBaseUrls || {}),
      gemini: COMPAT_BASE,
    };
    cfg.providerStates = { ...cfg.providerStates, gemini: { enabled: true } };
  });
  await setStoredProviderCredentials(env, "gemini", [{ apiKey: "gm-test-key" }]);
}

describe("Gemini egress service binding", () => {
  beforeEach(() => {
    invalidateCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("routes normal Gemini requests through GEMINI_EGRESS when no proxy is configured", async () => {
    const { fetcher, calls } = stubEgress();
    const env = createMockEnv({ GEMINI_EGRESS: fetcher });
    await setupGemini(env);
    const directFetch = vi.fn(async () => {
      throw new Error("direct fetch should not be used");
    });
    vi.stubGlobal("fetch", directFetch);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "gemini/gemini-2.5-flash",
          messages: [{ role: "user", content: "hello" }],
          stream: false,
        }),
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(directFetch).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${COMPAT_BASE}/chat/completions`);
    expect(calls[0].headers.get("authorization")).toBe("Bearer gm-test-key");
    const forwarded = JSON.parse(calls[0].body);
    expect(forwarded.model).toBe("gemini-2.5-flash");
  });

  it("routes >300 KB Gemini fast-path bodies through GEMINI_EGRESS", async () => {
    const { fetcher, calls } = stubEgress();
    const env = createMockEnv({ GEMINI_EGRESS: fetcher });
    await setupGemini(env);
    const directFetch = vi.fn(async () => {
      throw new Error("direct fetch should not be used");
    });
    vi.stubGlobal("fetch", directFetch);

    const raw = JSON.stringify({
      model: "gemini/gemini-2.5-flash",
      stream: false,
      messages: [{ role: "user", content: "x".repeat(320 * 1024) }],
    });

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: raw },
      env,
    );

    expect(res.status).toBe(200);
    expect(directFetch).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${COMPAT_BASE}/chat/completions`);
    expect(calls[0].headers.get("authorization")).toBe("Bearer gm-test-key");
    expect(calls[0].headers.has("content-length")).toBe(false);
    const forwarded = JSON.parse(calls[0].body);
    expect(forwarded.model).toBe("gemini-2.5-flash");
    expect(forwarded.messages[0].content).toHaveLength(320 * 1024);
  });

  it("uses a manual Gemini egress proxy instead of the service binding", async () => {
    const { fetcher, calls } = stubEgress();
    const env = createMockEnv({ GEMINI_EGRESS: fetcher });
    await setupGemini(env);
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerProxyUrls = {
        ...(cfg.providerProxyUrls || {}),
        gemini: "https://relay.test/?url={url}",
      };
    });
    const relayCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        relayCalls.push(String(input));
        return new Response(JSON.stringify({ choices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          model: "gemini/gemini-2.5-flash",
          messages: [{ role: "user", content: "hello" }],
        }),
      },
      env,
    );

    expect(res.status).toBe(200);
    expect(calls).toHaveLength(0);
    expect(relayCalls).toHaveLength(1);
    expect(relayCalls[0]).toContain("https://relay.test/?url=");
  });
});
