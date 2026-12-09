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
