import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import { listEntriesFromStore, ROUTE_PREFIX } from "@/models/compile";
import { resetRouteCaches as _reset } from "@/models/routeCache";
import { resetRouteCaches } from "@/models/routeCache";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * Live: the admin store showed 67 enabled gemini models, the public
 * /v1/models answered ~205 models with none of them. The store's kind lists
 * (`model:list:*`) were missing while `model:meta` / routes were populated, so
 * the read path fell back to the legacy catalog, which imports nothing from the
 * store. The lists are now derived from the store before any fallback.
 */

const MASTER = "master-store-derived";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

function mockEnv() {
  const data = new Map<string, string>();
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const kv = {
    get,
    put: async (k: string, v: string) => {
      data.set(k, v);
    },
    delete: async (k: string) => {
      data.delete(k);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...data.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  };
  const env = { AUTH_TOKEN: MASTER, OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings;
  return { env, data, kv: kv as unknown as DictKv };
}

const tuple = (kind: number, pinned?: string) => JSON.stringify([kind, 0, 0, 1, 1].concat(pinned ? [] : []));

describe("listEntriesFromStore", () => {
  beforeEach(() => {
    _reset();
  });
  it("derives every kind list from model:meta even with no model:list:* keys", async () => {
    const { kv, data } = mockEnv();
    data.set("model:meta", JSON.stringify({
      "gemini/gemini-3.8-flash": [1, 0, 0, 1, 1],
      "gemini/gemini-2.5-pro": [1, 0, 0, 1, 1],
      "cloudflare-ai/@cf/baai/bge-m3": [2, 0, 0, 1, 1],
    }));
    const lists = await listEntriesFromStore(kv);
    const ids = (endpoint: keyof typeof lists) => lists[endpoint].map((f: string) => JSON.parse(f).id as string);
    expect(ids("all").sort()).toEqual(
      ["cloudflare-ai/@cf/baai/bge-m3", "gemini/gemini-2.5-pro", "gemini/gemini-3.8-flash"].sort(),
    );
    // Gemini chat models are chat; the embedding serves chat and embeddings.
    expect(ids("chat")).toContain("gemini/gemini-3.8-flash");
    expect(ids("embedding")).toEqual(["cloudflare-ai/@cf/baai/bge-m3"]);
  });

  it("falls back to the route keys of older stores", async () => {
    _reset();
    const { kv, data } = mockEnv();
    data.set("model:meta", "{}");
    data.set(`${ROUTE_PREFIX}groq/llama-3.3-70b-versatile`, "{}");
    data.set(`${ROUTE_PREFIX}gemini/gemini-2.5-pro`, "{}");
    const lists = await listEntriesFromStore(kv);
    const ids = lists.all.map((f) => JSON.parse(f).id).sort();
    expect(ids).toEqual(["gemini/gemini-2.5-pro", "groq/llama-3.3-70b-versatile"]);
  });
  void tuple;
});

describe("/v1/models serves the store, not the catalog, when lists are missing", () => {
  it("answers routes-derived models including gemini", async () => {
    const { env, data } = mockEnv();
    data.set("model:meta", JSON.stringify({
      "gemini/gemini-3.8-flash": [1, 0, 0, 1, 1],
      "gemini/gemini-2.5-pro": [1, 0, 0, 1, 1],
    }));
    // A sync ran (the store is authoritative) but its list keys are absent.
    data.set("model:synced", "1");
    invalidateCache();
    resetRouteCaches();
    const res = await app.request("/v1/models", { headers: auth }, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-edgerouter-models")).toBe("routes");
    expect(res.headers.get("x-edgerouter-models-source")).toBe("store-derived");
    const body = (await res.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((e) => e.id)).toContain("gemini/gemini-3.8-flash");
  });
});
