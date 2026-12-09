import { beforeEach, describe, expect, it } from "vitest";
import { invalidateCache, mutateAdminConfig } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Live: creating the same combo id twice answered 200 both times. The
 * existence check runs inside the mutation, but mutateAdminConfig retried a
 * throwing mutator (and had a last-resort write that applied it anyway), so
 * the conflict was swallowed. A mutator exception must abort the mutation.
 */

const MASTER = "master-combo-atomic";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());

function env() {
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
    list: async () => ({ keys: [], list_complete: true, cursor: undefined }),
  };
  return { env: { AUTH_TOKEN: MASTER, OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings, data };
}

describe("a throwing mutator never writes", () => {
  it("aborts the mutation and rethrows instead of retrying the write", async () => {
    const { env: e, data } = env();
    await expect(
      mutateAdminConfig(e, () => {
        throw new Error("conflict");
      }),
    ).rejects.toThrow("conflict");
    expect(data.get("admin:config")).toBeUndefined();
  });

  it("a caller can opt into retry, but a non-retryable error still wins", async () => {
    const { env: e, data } = env();
    await expect(
      mutateAdminConfig(
        e,
        () => {
          throw new Error("nope");
        },
        2,
        { retryOnError: () => false },
      ),
    ).rejects.toThrow("nope");
    expect(data.get("admin:config")).toBeUndefined();
  });

  it("two creates of the same combo: exactly one 200 and one 409", async () => {
    const { env: e } = env();
    const app = (await import("@/index")).default;
    const post = async () =>
      (
        await app.request(
          "/api/admin/combos",
          { method: "POST", headers: auth, body: JSON.stringify({ name: "dup", targets: [] }) },
          e,
        )
      ).status;
    expect([await post(), await post()].sort()).toEqual([200, 409]);
  });
});

describe("DELETE and create are verified on a fresh read", () => {
  it("create -> 409 -> delete (removed:true) -> list empty -> create 200", async () => {
    const { env: e } = env();
    const app = (await import("@/index")).default;
    const body = JSON.stringify({ name: "cycle", targets: [] });
    const create = async () => (await app.request("/api/admin/combos", { method: "POST", headers: auth, body }, e)).status;
    expect(await create()).toBe(200);
    expect(await create()).toBe(409);
    const del = (await (await app.request("/api/admin/combos/cycle", { method: "DELETE", headers: auth }, e)).json()) as any;
    expect(del.removed).toBe(true);
    expect(del.combos).toHaveLength(0);
    const list = (await (await app.request("/api/admin/combos", { headers: auth }, e)).json()) as any;
    expect(list.combos).toHaveLength(0);
    expect(await create()).toBe(200);
  });
});

describe("the guard sees a combo written on another colo", () => {
  it("409s when the stored document has the id but this isolate's cache does not", async () => {
    const { env: e, data } = env();
    const app = (await import("@/index")).default;
    const { getAdminConfig, invalidateCache } = await import("@/admin/store");
    // Prime this isolate's cache with a config that has no combos.
    invalidateCache();
    await getAdminConfig(e);
    // Make sure a stored document exists (a read alone never writes one).
    if (!data.get("admin:config")) {
      data.set("admin:config", JSON.stringify({ version: 4, _seq: 1, virtualKeys: {}, combos: {}, providerStates: {} }));
    }
    // Another colo writes the combo straight to KV (cache stays empty).
    const raw = JSON.parse(data.get("admin:config")!);
    raw._seq = (raw._seq ?? 0) + 1;
    raw.combos = { "cross-colo": { id: "cross-colo", name: "Cross", strategy: "priority", targets: [], enabled: true } };
    data.set("admin:config", JSON.stringify(raw));
    const res = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "cross-colo", targets: [] }) },
      e,
    );
    expect(res.status).toBe(409);
    expect(((await res.json()) as any).error.code).toBe("combo_exists");
  });
});

describe("the per-combo marker makes the guard deterministic", () => {
  it("409s when only the marker has propagated", async () => {
    const { env: e, data } = env();
    const app = (await import("@/index")).default;
    const { markComboCreated, invalidateCache } = await import("@/admin/store");
    // No combo in the stored document at all; only the standalone marker.
    data.set("admin:config", JSON.stringify({ version: 4, _seq: 1, virtualKeys: {}, combos: {}, providerStates: {} }));
    invalidateCache();
    await markComboCreated(e, "marker-only");
    const res = await app.request(
      "/api/admin/combos",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "marker-only", targets: [] }) },
      e,
    );
    expect(res.status).toBe(409);
  });

  it("a delete clears the marker so a re-create succeeds", async () => {
    const { env: e } = env();
    const app = (await import("@/index")).default;
    const body = JSON.stringify({ name: "marked", targets: [] });
    expect((await app.request("/api/admin/combos", { method: "POST", headers: auth, body }, e)).status).toBe(200);
    await app.request("/api/admin/combos/marked", { method: "DELETE", headers: auth }, e);
    expect((await app.request("/api/admin/combos", { method: "POST", headers: auth, body }, e)).status).toBe(200);
  });
});
