import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/**
 * Live: a throwaway key's usage stayed null after a successful chat while the
 * master's recorded. The cascade only wrote usage when an `executionCtx` was
 * present; the write is now unconditional and the principal is not lost.
 */

const MASTER = "master-vk-usage";
const auth = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => invalidateCache());
afterEach(() => vi.unstubAllGlobals());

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
    list: async ({ prefix }: { prefix: string }) => ({
      keys: [...data.keys()].filter((n) => n.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    }),
  };
  return { env: { AUTH_TOKEN: MASTER, GROQ_API_KEY: "g", OMNI_KEYS: kv, OMNI_CACHE: kv } as unknown as EnvBindings, data };
}

function upstream() {
  vi.stubGlobal(
    "fetch",
    async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  );
}

describe("virtual-key usage", () => {
  it("a chat through a virtual key records usage under that key's id", async () => {
    const { env: e, data } = env();
    const created = (await (await app.request(
      "/api/admin/virtual-keys",
      { method: "POST", headers: auth, body: JSON.stringify({ name: "vk", restricted: false, allowedModels: ["*"] }) },
      e,
    )).json()) as any;
    const key = created.key.id as string;
    upstream();
    const chat = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [] }) },
      e,
    );
    expect(chat.status).toBe(200);
    const one = (await (await app.request(`/api/admin/usage/${key}`, { headers: auth }, e)).json()) as any;
    expect(one.daily).toMatchObject({ requestCount: 1, promptTokens: 7, completionTokens: 3 });
    expect(one.daily.estimatedCostUsd).toBeGreaterThan(0);
    // The summary endpoint lists the same numbers under the key's id.
    const all = (await (await app.request("/api/admin/usage", { headers: auth }, e)).json()) as any;
    expect(all.summaries.find((s: any) => s.id === key)?.daily?.requestCount).toBe(1);
    expect(data.size).toBeGreaterThan(0);
  });

  it("the master's usage records the same way", async () => {
    const { env: e } = env();
    upstream();
    await (await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", messages: [] }) },
      e,
    )).text();
    const all = (await (await app.request("/api/admin/usage", { headers: auth }, e)).json()) as any;
    expect(all.summaries.find((s: any) => s.id === "master")?.daily?.requestCount).toBe(1);
  });
});
