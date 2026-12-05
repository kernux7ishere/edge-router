import { describe, expect, it } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import { readMetaMap } from "@/models/dict";
import type { DictKv } from "@/models/dict";
import type { EnvBindings } from "@/types/provider";

/**
 * The Providers badge reads `model:meta` via `/config`. Models added through the
 * provider card used to stay unclassified (badge "ctx ? default") until another
 * Sync; the add path must classify every target it compiles.
 */

function envWith(entries: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(entries));
  const get = async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, data.get(x) ?? null])) : (data.get(k) ?? null);
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: {
      get,
      put: async (k: string, v: string) => {
        data.set(k, v);
      },
      delete: async (k: string) => {
        data.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, kv: { get, put: async (k: string, v: string) => void data.set(k, v) } as unknown as DictKv, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

describe("provider badges after a model add", () => {
  it("adds a Workers AI model on cloudflare-ai and shows its ctx immediately", async () => {
    const { env, kv } = envWith();
    invalidateCache();
    resetRouteCaches();
    const res = await app.request(
      "/api/admin/providers/cloudflare-ai/models",
      { method: "POST", headers: auth, body: JSON.stringify({ model: "@cf/qwen/qwen3.8-27b" }) },
      env,
    );
    expect(res.status).toBe(200);
    const meta = await readMetaMap(kv);
    const row = meta["qwen3.8-27b"];
    expect(row).toBeTruthy();
    // Real window from the catalog (262k), not "unknown".
    expect(row[2]).toBe(262_144);
    expect(row[3]).not.toBe(4);
  });

  it("a corrupt model:meta never blanks /config and is reported", async () => {
    const { env } = envWith({ "model:meta": "{not json" });
    invalidateCache();
    const res = await app.request("/api/admin/config", { headers: auth }, env);
    expect(res.status).toBe(200);
    const cfg = (await res.json()) as { modelMeta: object; modelMetaCorrupt: boolean };
    expect(cfg.modelMeta).toEqual({});
    expect(cfg.modelMetaCorrupt).toBe(true);
  });
});
