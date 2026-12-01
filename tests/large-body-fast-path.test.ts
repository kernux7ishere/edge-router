import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { rewriteRawModel } from "@/routing/rawBody";
import type { EnvBindings } from "@/types/provider";

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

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

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: string;
}

function stubUpstream(status = 200, payload: unknown = { ok: true }) {
  const sent: CapturedRequest[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({
        url: String(url),
        headers: new Headers(init?.headers || {}),
        body: await readBody(init?.body as BodyInit | null | undefined),
      });
      return new Response(JSON.stringify(payload), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return sent;
}

async function setupCustomProvider() {
  const env = createMockEnv();
  await mutateAdminConfig(env, (cfg) => {
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      coarena: {
        id: "coarena",
        name: "Coarena",
        baseUrl: "https://coarena.test/api/v1",
        models: ["big-model"],
        protocol: "openai",
        authType: "bearer",
      } as never,
    };
    cfg.providerStates = { ...cfg.providerStates, coarena: { enabled: true } };
  });
  await setStoredProviderCredentials(env, "coarena", [{ apiKey: "coa_test" }]);
  return env;
}

async function setupAnthropic(extra: Partial<EnvBindings> = {}) {
  const env = createMockEnv(extra);
  await mutateAdminConfig(env, (cfg) => {
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      "claude-relay": {
        id: "claude-relay",
        name: "Claude Relay",
        baseUrl: "https://claude-relay.test/v1",
        models: ["claude-sonnet-4-6"],
        protocol: "anthropic",
        authType: "bearer",
      } as never,
    };
    cfg.providerStates = { ...cfg.providerStates, "claude-relay": { enabled: true } };
  });
  await setStoredProviderCredentials(env, "claude-relay", [{ apiKey: "sk-ant-test" }]);
  return env;
}

const LARGE_FILLER = "x".repeat(320 * 1024);

describe("large-body streaming fast path", () => {
  beforeEach(() => {
    invalidateCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams a >300 KB body with the model at the start and strips the prefix", async () => {
    const env = await setupCustomProvider();
    const sent = stubUpstream();
    const raw = JSON.stringify({
      model: "coarena/big-model",
      stream: false,
      messages: [{ role: "user", content: LARGE_FILLER }],
    });
    expect(raw.length).toBeGreaterThan(300 * 1024);

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: raw },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://coarena.test/api/v1/chat/completions");
    expect(sent[0].headers.get("authorization")).toBe("Bearer coa_test");
    expect(sent[0].headers.has("content-length")).toBe(false);
    // Only the top-level model value changed.
    expect(sent[0].body).toBe(rewriteRawModel(raw, "big-model"));
    const forwarded = JSON.parse(sent[0].body);
    expect(forwarded.model).toBe("big-model");
    expect(forwarded.messages[0].content).toHaveLength(LARGE_FILLER.length);
  });

  it("finds the model at the end of a >300 KB body using the tail scan", async () => {
    const env = await setupCustomProvider();
    const sent = stubUpstream();
    const raw = `{"messages":[{"role":"user","content":${JSON.stringify(
      LARGE_FILLER,
    )}}],"stream":false,"model":"coarena/big-model"}`;
    expect(raw.length).toBeGreaterThan(300 * 1024);

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: raw },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].headers.has("content-length")).toBe(false);
    const forwarded = JSON.parse(sent[0].body);
    expect(forwarded.model).toBe("big-model");
    expect(forwarded.messages[0].content).toHaveLength(LARGE_FILLER.length);
    expect(sent[0].body.length).toBe(raw.length - "coarena/".length);
  });

  it("rejects a large Anthropic-compatible body without HEAVY_FALLBACK_URL", async () => {
    const env = await setupAnthropic();
    const sent = stubUpstream();
    const raw = JSON.stringify({
      model: "claude-relay/claude-sonnet-4-6",
      messages: [{ role: "user", content: LARGE_FILLER }],
    });

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: raw },
      env,
    );

    expect(res.status).toBe(413);
    expect(sent).toHaveLength(0);
    const json = (await res.json()) as any;
    expect(json.error.code).toBe("large_body_anthropic_fallback_missing");
  });

  it("forwards unsupported large bodies to HEAVY_FALLBACK_URL", async () => {
    const env = await setupAnthropic({ HEAVY_FALLBACK_URL: "https://heavy.test/forward" });
    const sent = stubUpstream();
    const raw = JSON.stringify({
      model: "claude-relay/claude-sonnet-4-6",
      messages: [{ role: "user", content: LARGE_FILLER }],
    });

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: raw },
      env,
    );

    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://heavy.test/forward");
    expect(sent[0].headers.has("content-length")).toBe(false);
    expect(sent[0].body).toBe(raw);
  });
});
