import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Workstream C — Firecrawl fallback for POST /v1/web/fetch.
 *
 * Cascade: Jina Reader (keyless) → Firecrawl (needs an API key). Stubs global
 * fetch so r.jina.ai can fail/succeed independently of api.firecrawl.dev.
 */

function createMockEnv(extra: Record<string, unknown> = {}): EnvBindings {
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
    ...extra,
  } as unknown as EnvBindings;
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

type Call = { url: string; init?: RequestInit };

function stubFetch(handler: (call: Call) => Response) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const call = { url: String(url), init };
      calls.push(call);
      return handler(call);
    }),
  );
  return calls;
}

function firecrawlResponse(markdown: string) {
  return new Response(
    JSON.stringify({
      success: true,
      data: { markdown, metadata: { title: "Firecrawl Page", sourceURL: "https://example.com" } },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

async function configureFirecrawl(env: EnvBindings) {
  await setStoredProviderCredentials(env, "firecrawl", [{ apiKey: "fc-test-key" }]);
  invalidateCache();
}

describe("Workstream C — /v1/web/fetch Firecrawl fallback", () => {
  beforeEach(() => {
    invalidateCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back to Firecrawl when Jina Reader fails", async () => {
    const env = createMockEnv();
    await configureFirecrawl(env);

    const calls = stubFetch(({ url }) => {
      if (url.includes("r.jina.ai")) return new Response("upstream boom", { status: 503 });
      if (url.includes("api.firecrawl.dev")) return firecrawlResponse("# Firecrawl Markdown\n\nBody text");
      throw new Error(`unexpected fetch ${url}`);
    });

    const res = await app.request(
      "/v1/web/fetch",
      { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com" }) },
      env,
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { url: string; title: string; content: string; status: number };
    expect(json.content).toContain("Firecrawl Markdown");
    expect(json.title).toBe("Firecrawl Page");
    expect(json.url).toBe("https://example.com");
    expect(json.status).toBe(200);

    // Firecrawl was called with the scrape contract.
    const fcCall = calls.find((call) => call.url.includes("api.firecrawl.dev"));
    expect(fcCall?.url).toBe("https://api.firecrawl.dev/v1/scrape");
    expect(new Headers(fcCall?.init?.headers).get("authorization")).toBe("Bearer fc-test-key");
    const body = JSON.parse(String(fcCall?.init?.body));
    expect(body).toMatchObject({ url: "https://example.com", formats: ["markdown"] });
  });

  it("uses Jina Reader and never calls Firecrawl when Jina succeeds", async () => {
    const env = createMockEnv();
    await configureFirecrawl(env);

    const calls = stubFetch(({ url }) => {
      if (url.includes("r.jina.ai")) return new Response("# Jina Title\n\nJina body", { status: 200 });
      if (url.includes("api.firecrawl.dev")) return firecrawlResponse("# Firecrawl Markdown");
      throw new Error(`unexpected fetch ${url}`);
    });

    const res = await app.request(
      "/v1/web/fetch",
      { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com" }) },
      env,
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { title: string; content: string };
    expect(json.content).toContain("Jina body");
    expect(json.title).toBe("Jina Title");
    expect(calls.some((call) => call.url.includes("api.firecrawl.dev"))).toBe(false);
  });

  it("honours an explicit fetch provider by trying it first", async () => {
    const env = createMockEnv();
    await configureFirecrawl(env);

    const calls = stubFetch(({ url }) => {
      if (url.includes("r.jina.ai")) return new Response("# Jina Title\n\nJina body", { status: 200 });
      if (url.includes("api.firecrawl.dev")) return firecrawlResponse("# Firecrawl Markdown");
      throw new Error(`unexpected fetch ${url}`);
    });

    const res = await app.request(
      "/v1/web/fetch",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ url: "https://example.com", provider: "firecrawl" }),
      },
      env,
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as { content: string };
    // Firecrawl moved to the front: Jina is not even tried.
    expect(json.content).toContain("Firecrawl Markdown");
    expect(calls.some((call) => call.url.includes("r.jina.ai"))).toBe(false);
  });

  it("returns a 404 naming the providers when no fetch provider is usable", async () => {
    const env = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = {
        ...(cfg.providerStates || {}),
        "jina-reader": { enabled: false },
        firecrawl: { enabled: true },
      };
    });
    invalidateCache();
    const calls = stubFetch(() => {
      throw new Error("no fetch expected");
    });

    const res = await app.request(
      "/v1/web/fetch",
      { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com" }) },
      env,
    );

    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("Jina Reader");
    expect(json.error.message).toContain("Firecrawl");
    expect(calls).toHaveLength(0);
  });

  it("respects the firecrawl enable switch", async () => {
    const env = createMockEnv();
    await configureFirecrawl(env);
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), firecrawl: { enabled: false } };
    });
    invalidateCache();

    const calls = stubFetch(({ url }) => {
      if (url.includes("r.jina.ai")) return new Response("jina down", { status: 500 });
      return firecrawlResponse("# Should not be used");
    });

    const res = await app.request(
      "/v1/web/fetch",
      { method: "POST", headers: auth, body: JSON.stringify({ url: "https://example.com" }) },
      env,
    );

    expect(res.status).toBe(500);
    expect(calls.some((call) => call.url.includes("api.firecrawl.dev"))).toBe(false);
  });
});
