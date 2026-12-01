import { afterEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import {
  buildProviderIconCandidates,
  fromBase64,
  providerIconHosts,
} from "@/admin/providerIcons";
import type { EnvBindings } from "@/types/provider";

function createMockEnv(): { env: EnvBindings; kvStore: Record<string, string> } {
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

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("Provider icon auto-discovery", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    invalidateCache();
  });

  it("derives candidate hosts from the provider base URL", () => {
    expect(providerIconHosts("https://api.river.ai/v1")).toEqual(["api.river.ai", "river.ai"]);
    expect(providerIconHosts("api.river.ai/v1")).toEqual(["api.river.ai", "river.ai"]);

    const urls = buildProviderIconCandidates("https://api.river.ai/v1");
    expect(urls).toContain("https://river.ai/favicon.ico");
    expect(urls).toContain("https://api.river.ai/apple-touch-icon.png");
    expect(urls.every((url) => url.startsWith("https://"))).toBe(true);
  });

  it("refuses to probe private hosts", () => {
    expect(providerIconHosts("http://localhost:8787/v1")).toEqual([]);
    expect(providerIconHosts("http://127.0.0.1:8787/v1")).toEqual([]);
    expect(buildProviderIconCandidates("http://192.168.1.10/v1")).toEqual([]);
  });

  it("sniffs raster formats and decodes stored bytes", () => {
    expect(Array.from(fromBase64(btoa("\x89PNG")))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("discovers a favicon on the parent domain and serves it", async () => {
    const { env, kvStore } = createMockEnv();

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://river.ai/favicon.ico") {
        return new Response(PNG_BYTES, {
          status: 200,
          headers: { "Content-Type": "image/x-icon" },
        });
      }
      return new Response("not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const createRes = await app.request(
      "/api/admin/providers",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "River AI",
          baseUrl: "https://api.river.ai/v1",
          protocol: "openai",
          models: ["river-1"],
        }),
      },
      env
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      ok: boolean;
      id: string;
      provider: { iconUpdatedAt?: number };
    };
    expect(created.ok).toBe(true);
    expect(created.id).toBe("river-ai");
    expect(typeof created.provider.iconUpdatedAt).toBe("number");
    expect(fetchMock).toHaveBeenCalled();
    expect(kvStore["provider_icon:river-ai"]).toBeTruthy();

    const iconRes = await app.request("/api/provider-icons/river-ai", {}, env);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("content-type")).toBe("image/png");
    expect(iconRes.headers.get("x-content-type-options")).toBe("nosniff");
    const bytes = new Uint8Array(await iconRes.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(PNG_BYTES));

    const cfgRes = await app.request("/api/admin/config", { headers: authHeaders }, env);
    const cfg = (await cfgRes.json()) as {
      providers: Array<{ id: string; iconUpdatedAt?: number }>;
    };
    const river = cfg.providers.find((provider) => provider.id === "river-ai");
    expect(typeof river?.iconUpdatedAt).toBe("number");

    const delRes = await app.request(
      "/api/admin/providers/river-ai/icon",
      { method: "DELETE", headers: authHeaders },
      env
    );
    expect(delRes.status).toBe(200);

    const goneRes = await app.request("/api/provider-icons/river-ai", {}, env);
    expect(goneRes.status).toBe(404);
  });

  it("keeps provider creation working when no icon can be found", async () => {
    const { env } = createMockEnv();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 404 }))
    );

    const createRes = await app.request(
      "/api/admin/providers",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "No Logo API",
          baseUrl: "https://no-logo.example.com/v1",
          protocol: "openai",
        }),
      },
      env
    );
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as {
      ok: boolean;
      provider: { iconUpdatedAt?: number };
    };
    expect(created.ok).toBe(true);
    expect(created.provider.iconUpdatedAt).toBeUndefined();

    const iconRes = await app.request("/api/provider-icons/no-logo-api", {}, env);
    expect(iconRes.status).toBe(404);
  });
});
