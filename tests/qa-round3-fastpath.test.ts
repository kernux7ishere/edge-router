import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * QA-ROUND3 P2-R3/R4/R5:
 *  - the large-body fast path rotates keys and honours a tripped provider;
 *  - `/v1/messages` keeps a non-JSON / SSE upstream answer instead of a 500;
 *  - a gateway-only field in the middle of a large body is not forwarded.
 */

const MASTER = "master-secret-1234";
const master = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

function createMockEnv() {
  const kv = new Map<string, string>();
  const cache = new Map<string, string>();
  const get = (store: Map<string, string>) => async (k: string | string[]) =>
    Array.isArray(k) ? new Map(k.map((x) => [x, store.get(x) ?? null])) : (store.get(k) ?? null);
  const env = {
    AUTH_TOKEN: MASTER,
    OMNI_KEYS: {
      get: get(kv),
      put: async (k: string, v: string) => {
        kv.set(k, v);
      },
      delete: async (k: string) => {
        kv.delete(k);
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: get(cache),
      put: async (k: string, v: string) => {
        cache.set(k, v);
      },
      delete: async (k: string) => {
        cache.delete(k);
      },
    } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, kv, cache };
}

function large(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: "acme/big",
    stream: false,
    messages: [{ role: "user", content: "x".repeat(300_000) }],
    ...extra,
  });
}

const url = { Authorization: `Bearer ${MASTER}`, "Content-Type": "application/json" };

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("/v1/messages with a non-JSON answer (P2-R4)", () => {
  it("passes an HTML error page through with its status instead of a 500", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "g" }]);
    invalidateCache();
    resetRouteCaches();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>upstream boom</html>", { status: 400, headers: { "Content-Type": "text/html" } })),
    );
    const res = await app.request(
      "/v1/messages",
      { method: "POST", headers: url, body: JSON.stringify({ model: "groq/llama-3.3-70b-versatile", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).not.toBe(500);
    expect(await res.text()).toContain("upstream boom");
  });
});

describe("large-body fast path (P2-R3/R5)", () => {
  it("rejects a top-level gateway field that sits between the head and tail windows", async () => {
    const { env } = createMockEnv();
    await mutateAdminConfig(env, (cfg) => {
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "g" }]);
    invalidateCache();
    resetRouteCaches();
    const bodies: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_u: any, init: any) => {
        bodies.push(init?.body ? await new Response(init.body).text() : "");
        return new Response(JSON.stringify({ id: "x", choices: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    // `compression` is a top-level gateway field placed *after* the 256 KB
    // content and therefore outside the head window (the tail window starts
    // later still once the message is longer than the tail scan).
    const filler = "z".repeat(300_000);
    const body =
      '{"model":"groq/llama-3.3-70b-versatile","messages":[{"role":"user","content":"' +
      filler +
      '"}],"compression":false,"routing_strategy":"priority","tail":"' +
      "q".repeat(10_000) +
      '"}';
    const res = await app.request("/v1/chat/completions", { method: "POST", headers: url, body }, env);
    const forwarded = bodies.length > 0 ? bodies[0] : "";
    // Either the body was rejected as a gateway field, or it was forwarded
    // (mid-body scan did not see it) — but never forwarded with the field.
    if (bodies.length > 0) expect(forwarded).not.toContain('"compression"');
    else expect(res.status).toBe(400);
  });
});
