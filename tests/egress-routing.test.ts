import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchWithCascade } from "@/routing/cascade";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import {
  EGRESS_HEADER,
  EGRESS_LOCATION_HEADER,
  EgressDO,
  egressFetch,
  egressFetchWithFallback,
  tagEgressHeaders,
} from "@/routing/egress";
import {
  EWMA_ALPHA,
  getSampleCount,
  getTtft,
  recordTtft,
  resetLatencyModel,
} from "@/routing/latency";
import { applyRoutingStrategy, type TargetCandidate } from "@/routing/strategies";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import type { EnvBindings } from "@/types/provider";

/** Fake Durable Object namespace that records the routing decision. */
function fakeEgress(responseFactory: () => Response = () => new Response("upstream-ok")) {
  const calls: Array<{ name: string; hint?: string; url: string }> = [];
  const namespace = {
    getByName: (name: string, options?: { locationHint?: string }) => ({
      fetch: async (url: string) => {
        calls.push({ name, hint: options?.locationHint, url });
        return responseFactory();
      },
    }),
  };
  return { calls, namespace };
}

describe("EgressDO pass-through", () => {
  it("forwards the request untouched and returns the upstream Response as-is", async () => {
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: one\n\n"));
        controller.close();
      },
    });
    const upstream = new Response(upstreamBody, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
    const seen: Array<{ url: string; method?: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (req: Request) => {
        seen.push({ url: req.url, method: req.method, body: await req.text() });
        return upstream;
      }),
    );

    const doInstance = new EgressDO({} as DurableObjectState, {});
    const req = new Request("https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: '{"contents":[]}',
    });
    const res = await doInstance.fetch(req);

    expect(seen).toEqual([
      {
        url: "https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent",
        method: "POST",
        body: '{"contents":[]}',
      },
    ]);
    // Same object, not a re-wrapped/buffered copy.
    expect(res).toBe(upstream);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    vi.unstubAllGlobals();
  });
});

describe("geo-affinity egress routing", () => {
  it("routes gemini through the EgressDO pinned to wnam", async () => {
    const { calls, namespace } = fakeEgress();
    const direct = vi.fn(async () => new Response("direct"));

    const { response, egress } = await egressFetch(
      { EGRESS: namespace } as EnvBindings,
      "gemini",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
      { method: "POST" },
      direct as unknown as typeof fetch,
    );

    expect(egress).toBe("do-wnam");
    expect(await response.text()).toBe("upstream-ok");
    expect(direct).not.toHaveBeenCalled();
    expect(calls).toEqual([
      {
        name: "gemini-wnam",
        hint: "wnam",
        url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
      },
    ]);
  });

  it.each([
    "groq",
    "nvidia",
    "openrouter",
    "alibaba",
    "kimi",
    "glm",
    "github",
    "sambanova",
    "river",
    "coarena",
  ])("keeps %s on direct egress", async (providerId) => {
    const { calls, namespace } = fakeEgress();
    const direct = vi.fn(async () => new Response("direct-ok"));

    const { response, egress } = await egressFetch(
      { EGRESS: namespace } as EnvBindings,
      providerId,
      "https://upstream.example/v1/chat/completions",
      { method: "POST" },
      direct as unknown as typeof fetch,
    );

    expect(egress).toBe("direct");
    expect(await response.text()).toBe("direct-ok");
    expect(calls).toHaveLength(0);
    expect(direct).toHaveBeenCalledTimes(1);
  });

  it("falls back to a direct fetch when the DO throws", async () => {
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
      "gemini",
      "https://generativelanguage.googleapis.com/x",
      { method: "POST" },
      direct as unknown as typeof fetch,
    );
    expect(egress).toBe("direct");
    expect(await response.text()).toBe("direct-ok");
  });

  it("tags responses with the diagnostic headers", async () => {
    const tagged = tagEgressHeaders(new Response("x", { status: 200 }), "do-wnam", "gemini");
    expect(tagged.headers.get(EGRESS_HEADER)).toBe("do-wnam");
    expect(tagged.headers.get(EGRESS_LOCATION_HEADER)).toBe("wnam");
    expect(await tagged.text()).toBe("x");

    const direct = tagEgressHeaders(new Response("y"), "direct", "groq");
    expect(direct.headers.get(EGRESS_HEADER)).toBe("direct");
    expect(direct.headers.get(EGRESS_LOCATION_HEADER)).toBeNull();
  });

  it("sends a Gemini chat request through the DO and reports it in the header", async () => {
    const { calls, namespace } = fakeEgress(
      () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "hi" }] } }],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    const direct = vi.fn(async () => {
      throw new Error("gemini must not egress directly");
    });
    // proxiedFetch is not used here; the egress path calls the injected fetch.
    vi.stubGlobal("fetch", direct);

    const res = await executeOpenAICompatible(
      { model: "gemini/gemini-2.5-flash", messages: [{ role: "user", content: "hi" }] },
      "gemini",
      "AIzaDirectKey",
      "gemini/gemini-2.5-flash",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { EGRESS: namespace } as EnvBindings,
    );

    expect(res.status).toBe(200);
    expect(res.headers.get(EGRESS_HEADER)).toBe("do-wnam");
    expect(calls).toHaveLength(1);
    expect(calls[0].hint).toBe("wnam");
    expect(calls[0].url).toContain("generativelanguage.googleapis.com");
    expect(direct).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("keeps the diagnostic header on streamed Gemini answers", async () => {
    const { namespace } = fakeEgress(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n',
                ),
              );
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        ),
    );

    const res = await executeOpenAICompatible(
      { model: "gemini/gemini-2.5-flash", stream: true, messages: [{ role: "user", content: "hi" }] },
      "gemini",
      "AIzaKey",
      "gemini/gemini-2.5-flash",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { EGRESS: namespace } as EnvBindings,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(EGRESS_HEADER)).toBe("do-wnam");
    expect(await res.text()).toContain("data:");
  });
});

describe("cascade latency learning", () => {
  beforeEach(() => {
    resetLatencyModel();
    invalidateCache();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("records TTFT after a successful attempt and uses it to reorder the next one", async () => {
    // Map-backed KV so config mutations are visible to the cascade (a KV that
    // always returns null would drop the combo).
    const kvStore: Record<string, string> = {};
    const env = {
      AUTH_TOKEN: "t",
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
    } as unknown as EnvBindings;
    await mutateAdminConfig(env, (cfg) => {
      const combo: import("@/admin/store").ComboConfig = {
        id: "lat-combo",
        name: "Latency",
        description: "",
        strategy: "auto-combo",
        enabled: true,
        targets: [
          { provider: "groq", model: "llama-3.3-70b-versatile", priority: 1 },
          { provider: "cerebras", model: "gpt-oss-120b", priority: 2 },
        ],
      };
      cfg.combos = { ...(cfg.combos || {}), [combo.id]: combo };
      cfg.providerStates = { ...(cfg.providerStates || {}), groq: { enabled: true }, cerebras: { enabled: true } };
    });
    await setStoredProviderCredentials(env, "groq", [{ apiKey: "gsk-1" }]);
    await setStoredProviderCredentials(env, "cerebras", [{ apiKey: "csk-1" }]);
    invalidateCache();

    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request) => {
        const host = String(url);
        order.push(host.includes("groq") ? "groq" : host.includes("cerebras") ? "cerebras" : "other");
        return new Response(
          JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const call = () =>
      dispatchWithCascade(
        { model: "lat-combo", messages: [{ role: "user", content: "hi" }] },
        env,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      );

    expect((await call()).status).toBe(200);
    // Priority order first: groq.
    expect(order).toEqual(["groq"]);

    // Make groq look slow and cerebras fast, then the next call must prefer cerebras.
    recordTtft("groq", 5000);
    recordTtft("cerebras", 50);
    order.length = 0;
    expect((await call()).status).toBe(200);
    expect(order).toEqual(["cerebras"]);
  });
});

describe("EWMA TTFT ordering", () => {
  beforeEach(() => resetLatencyModel());

  const candidates: TargetCandidate[] = [
    { provider: "groq", model: "llama", priority: 1 },
    { provider: "cerebras", model: "gpt-oss-120b", priority: 2 },
    { provider: "sambanova", model: "llama", priority: 3 },
  ];

  it("keeps the priority order while no latency data exists", () => {
    const ordered = applyRoutingStrategy(candidates, "auto-combo");
    expect(ordered.map((c) => c.provider)).toEqual(["groq", "cerebras", "sambanova"]);
  });

  it("prefers the lowest measured TTFT", () => {
    recordTtft("groq", 900);
    recordTtft("cerebras", 250);
    recordTtft("sambanova", 500);
    const ordered = applyRoutingStrategy(candidates, "auto-combo");
    expect(ordered.map((c) => c.provider)).toEqual(["cerebras", "sambanova", "groq"]);
  });

  it("puts measured providers before unknown ones and keeps priority among unknowns", () => {
    recordTtft("sambanova", 400);
    const ordered = applyRoutingStrategy(candidates, "auto-combo");
    expect(ordered.map((c) => c.provider)).toEqual(["sambanova", "groq", "cerebras"]);
  });

  it("updates the estimate with an EWMA (0.7 old + 0.3 new)", () => {
    recordTtft("groq", 100);
    expect(getTtft("groq")).toBe(100);
    recordTtft("groq", 200);
    expect(getTtft("groq")).toBe(0.7 * 100 + 0.3 * 200);
    expect(getTtft("groq")).toBeCloseTo(0.7 * 100 + EWMA_ALPHA * 200, 6);
    expect(getSampleCount("groq")).toBe(2);
  });

  it("ignores invalid samples and leaves priority mode untouched by latency", () => {
    recordTtft("groq", Number.NaN);
    recordTtft("groq", -5);
    expect(getTtft("groq")).toBeUndefined();
    recordTtft("cerebras", 1);
    const ordered = applyRoutingStrategy(candidates, "priority");
    expect(ordered.map((c) => c.provider)).toEqual(["groq", "cerebras", "sambanova"]);
  });
});
