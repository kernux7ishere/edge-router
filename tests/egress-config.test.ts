import { afterEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import {
  DEFAULT_EGRESS_REGION,
  EGRESS_HEADER,
  EGRESS_LOCATION_HEADER,
  EGRESS_REGIONS,
  egressFetch,
  egressFetchWithFallback,
  resolveEgress,
  tagEgressHeaders,
} from "@/routing/egress";
import { dispatchWithCascade } from "@/routing/cascade";
import type { EnvBindings } from "@/types/provider";

/**
 * Per-provider egress configuration (brief: EGRESS-CONFIG). Egress used to be
 * hardcoded to "gemini through the DO, everyone else direct"; these tests pin
 * the configured behaviour and the historical default when nothing is set.
 */

afterEach(() => vi.unstubAllGlobals());

const MASTER = "master-egress-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

function fakeEgress() {
  const calls: Array<{ name: string; hint?: string; url: string }> = [];
  const namespace = {
    getByName: (name: string, options?: { locationHint?: string }) => ({
      fetch: async (url: string) => {
        calls.push({ name, hint: options?.locationHint, url });
        return new Response("do-ok");
      },
    }),
  };
  return { calls, namespace };
}

function mockEnv() {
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
      get,
      put: async (k: string, v: string) => {
        data.set(`cache:${k}`, v);
      },
      delete: async () => {},
      list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

describe("resolveEgress defaults", () => {
  it("gemini keeps the DO in wnam when nothing is configured", () => {
    expect(resolveEgress("gemini")).toEqual({ mode: "do", region: DEFAULT_EGRESS_REGION });
  });

  it.each(["groq", "openrouter", "alibaba", "antigravity", "github"])("%s stays direct by default", (id) => {
    expect(resolveEgress(id).mode).toBe("direct");
  });

  it("a stored setting wins for any provider", () => {
    expect(resolveEgress("groq", { mode: "do", region: "weur" })).toEqual({ mode: "do", region: "weur" });
    expect(resolveEgress("gemini", { mode: "direct" }).mode).toBe("direct");
  });
});

describe("egressFetch honours the setting", () => {
  it("uses the configured region in the DO name and location hint", async () => {
    const { calls, namespace } = fakeEgress();
    const direct = vi.fn(async () => new Response("direct"));
    const { response, egress } = await egressFetch(
      { EGRESS: namespace } as EnvBindings,
      "groq",
      "https://api.groq.com/openai/v1/chat/completions",
      { method: "POST" },
      direct as unknown as typeof fetch,
      { mode: "do", region: "weur" },
    );
    expect(egress).toBe("do-weur");
    expect(await response.text()).toBe("do-ok");
    expect(direct).not.toHaveBeenCalled();
    expect(calls).toEqual([{ name: "groq-weur", hint: "weur", url: "https://api.groq.com/openai/v1/chat/completions" }]);
  });

  it("a direct setting bypasses the DO even for gemini", async () => {
    const { calls, namespace } = fakeEgress();
    const direct = vi.fn(async () => new Response("direct-ok"));
    const { egress } = await egressFetch(
      { EGRESS: namespace } as EnvBindings,
      "gemini",
      "https://generativelanguage.googleapis.com/x",
      { method: "POST" },
      direct as unknown as typeof fetch,
      { mode: "direct" },
    );
    expect(egress).toBe("direct");
    expect(calls).toHaveLength(0);
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("DO failure falls back to direct and the request still succeeds", async () => {
    const broken = {
      getByName: () => ({
        fetch: async () => {
          throw new Error("DO closed");
        },
      }),
    };
    const direct = vi.fn(async () => new Response("direct-ok"));
    const { response, egress } = await egressFetchWithFallback(
      { EGRESS: broken } as EnvBindings,
      "openrouter",
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST" },
      direct as unknown as typeof fetch,
      { mode: "do", region: "eeur" },
    );
    expect(egress).toBe("direct");
    expect(await response.text()).toBe("direct-ok");
  });

  it("tags the diagnostic headers with the real region", () => {
    const tagged = tagEgressHeaders(new Response("x"), "do-weur", "groq");
    expect(tagged.headers.get(EGRESS_HEADER)).toBe("do-weur");
    expect(tagged.headers.get(EGRESS_LOCATION_HEADER)).toBe("weur");
  });
});

describe("POST /api/admin/providers/:id/egress", () => {
  it("rejects an unknown region with a 400", async () => {
    const { env } = mockEnv();
    const res = await app.request(
      "/api/admin/providers/groq/egress",
      { method: "POST", headers: master, body: JSON.stringify({ mode: "do", region: "moon" }) },
      env,
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as any;
    expect(body.error.code).toBe("invalid_egress_region");
    expect(body.error.regions).toEqual([...EGRESS_REGIONS]);
  });

  it("rejects an unknown mode", async () => {
    const { env } = mockEnv();
    const res = await app.request(
      "/api/admin/providers/groq/egress",
      { method: "POST", headers: master, body: JSON.stringify({ mode: "vpn" }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("invalid_egress_mode");
  });

  it("saves do + region and reports the effective route", async () => {
    const { env } = mockEnv();
    const res = await app.request(
      "/api/admin/providers/groq/egress",
      { method: "POST", headers: master, body: JSON.stringify({ mode: "do", region: "weur" }) },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.egress.mode).toBe("do");
    expect(body.egress.region).toBe("weur");
    expect(body.egress.effective).toEqual({ mode: "do", region: "weur" });

    const cfg = await app.request("/api/admin/config", { headers: master }, env);
    const groq = ((await cfg.json()) as any).providers.find((p: any) => p.id === "groq");
    expect(groq.egress).toMatchObject({ mode: "do", region: "weur", effective: { mode: "do", region: "weur" } });
  });

  it("clearing restores the historical default", async () => {
    const { env } = mockEnv();
    await app.request(
      "/api/admin/providers/gemini/egress",
      { method: "POST", headers: master, body: JSON.stringify({ mode: "direct" }) },
      env,
    );
    const res = await app.request(
      "/api/admin/providers/gemini/egress",
      { method: "POST", headers: master, body: JSON.stringify({ clear: true }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).egress).toMatchObject({
      mode: null,
      effective: { mode: "do", region: "wnam" },
    });
  });
});

describe("cascade passes the provider setting to the adapter", () => {
  it("a provider set to direct egresses directly; the default gemini uses the DO", async () => {
    const { env } = mockEnv();
    await setStoredProviderCredentials(env, "groq", [{ id: "k1", apiKey: "gsk-egress", enabled: true }]);
    const { calls, namespace } = fakeEgress();
    (env as any).EGRESS = namespace;
    const direct = vi.fn(async () => new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", direct);

    await mutateAdminConfig(env, (cfg) => {
      cfg.providerSettings = { groq: { egressMode: "do", egressRegion: "weur" } };
    });
    invalidateCache();

    const res = await dispatchWithCascade(
      {
        model: "groq/llama-3.3-70b-versatile",
        messages: [{ role: "user", content: "hi" }],
      } as any,
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(EGRESS_HEADER)).toBe("do-weur");
    expect(calls.map((c) => c.name)).toEqual(["groq-weur"]);
    vi.unstubAllGlobals();
  });
});
