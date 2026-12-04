import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import {
  invalidateCache,
  mutateAdminConfig,
  setStoredProviderCredentials,
} from "@/admin/store";
import { ROUTE_PREFIX } from "@/models/compile";
import { isCoolingDown, resetRouteCaches } from "@/models/routeCache";
import type { EnvBindings } from "@/types/provider";

/**
 * Phase 4.5b — the two open points:
 *  1. large bodies must survive `planChatRoute()` when compiled routes exist;
 *  2. a 429 from a route target must cool it down for the next chat request.
 */

function createMockEnv() {
  const data = new Map<string, string>();
  const get = (key: string | string[]) =>
    Array.isArray(key)
      ? (() => {
          const out = new Map<string, string | null>();
          for (const k of key) out.set(k, data.get(k) ?? null);
          return out;
        })()
      : (data.get(key) ?? null);
  const put = async (key: string, value: string) => {
    data.set(key, value);
  };
  const env = {
    AUTH_TOKEN: "master-secret-1234",
    OMNI_KEYS: { get, put, delete: async (k: string) => data.delete(k) } as unknown as KVNamespace,
    OMNI_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } as unknown as KVNamespace,
  } as unknown as EnvBindings;
  return { env, data };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

/** Compiled route exists (`model:meta` + `model:route:*`), so chat plans it. */
async function seedRoute(env: EnvBindings, data: Map<string, string>, targets: Array<[string, string]>) {
  await mutateAdminConfig(env, (cfg) => {
    cfg.providerStates = {
      ...(cfg.providerStates || {}),
      ...Object.fromEntries(targets.map(([p]) => [p, { enabled: true }])),
    };
    cfg.customProviders = {
      ...(cfg.customProviders || {}),
      ...Object.fromEntries(
        targets
          .filter(([p]) => p === "coarena")
          .map(([p]) => [
            p,
            {
              id: p,
              name: "Custom",
              baseUrl: "https://coarena.test/v1",
              protocol: "openai",
              apiKeys: [],
              models: ["big-model"],
              freeTier: false,
              costPerMillionInput: 0,
              costPerMillionOutput: 0,
              supportsStreaming: true,
              supportsTools: true,
              supportsVision: false,
            },
          ]),
      ),
    } as never;
  });
  for (const provider of new Set(targets.map(([p]) => p))) {
    await setStoredProviderCredentials(env, provider, [{ apiKey: "k-" + provider }]);
  }
  invalidateCache();
  data.set("model:meta", JSON.stringify({ "big-model": [1, 0, 0, 4, 1] }));
  data.set(
    `${ROUTE_PREFIX}big-model`,
    JSON.stringify({ k: 1, c: 0, x: 0, g: "big-model", t: targets }),
  );
}

function stubUpstream() {
  const bodies: Array<{ url: string; model: string; length: number }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const raw = init?.body ? await new Response(init.body as ReadableStream).text() : "";
      let model = "";
      try {
        model = (JSON.parse(raw) as { model: string }).model;
      } catch {
        model = "unparsed";
      }
      bodies.push({ url: String(url), model, length: raw.length });
      return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
  return bodies;
}

const LARGE = "x".repeat(1024 * 1024); // 1 MiB of message content

beforeEach(() => {
  invalidateCache();
  resetRouteCaches();
});
afterEach(() => vi.unstubAllGlobals());

describe("large body with compiled routes present", () => {
  it("forwards a 1 MB body with the model at the head through the route target", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data, [["coarena", "big-model"]]);
    const bodies = stubUpstream();
    const payload = JSON.stringify({
      model: "big-model",
      messages: [{ role: "user", content: LARGE }],
    });
    expect(payload.length).toBeGreaterThan(1024 * 1024);

    const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: payload }, env);
    expect(res.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].url).toContain("coarena.test");
    // The body reaches the adapter whole (nothing was consumed by the peek).
    expect(bodies[0].model).toBe("big-model");
    expect(bodies[0].length).toBeGreaterThan(1024 * 1024);
  });

  it("forwards a 1 MB body with the model at the tail", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data, [["coarena", "big-model"]]);
    const bodies = stubUpstream();
    const payload = JSON.stringify({
      messages: [{ role: "user", content: LARGE }],
      model: "big-model",
      stream: false,
    });

    const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: payload }, env);
    expect(res.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0].model).toBe("big-model");
    expect(bodies[0].length).toBeGreaterThan(1024 * 1024);
  });

  it("never reports a locked stream for a body without a model", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data, [["coarena", "big-model"]]);
    stubUpstream();
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: auth, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    // Legacy body handling answers (model missing → 400), never a locked stream.
    expect(res.status).not.toBe(500);
    expect(((await res.clone().json().catch(() => ({}))) as any).error?.message ?? "").not.toContain("locked");
  });
});

describe("route 429 cooldown", () => {
  it("cools the target down so the next chat request skips it", async () => {
    const { env, data } = createMockEnv();
    await seedRoute(env, data, [
      ["coarena", "big-model"],
      ["groq", "big-model"],
    ]);
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        calls.push(String(url));
        if (String(url).includes("coarena")) {
          return new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
        }
        if (String(url).includes("groq")) {
          return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );
    const body = JSON.stringify({ model: "big-model", messages: [{ role: "user", content: "hi" }] });

    const first = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body }, env);
    // First request: coarena 429s, groq answers.
    expect(first.status).toBe(200);
    expect(isCoolingDown("coarena", "big-model")).toBe(true);

    calls.length = 0;
    expect((await app.request("/v1/chat/completions", { method: "POST", headers: auth, body }, env)).status).toBe(200);
    // The cooled-down target is not contacted again.
    expect(calls.some((url) => url.includes("coarena"))).toBe(false);
  });
});
