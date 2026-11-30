import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { invalidateCache, mutateAdminConfig, setStoredProviderCredentials } from "@/admin/store";
import { peekRequestMeta, rewriteRawModel, canPassThroughRawBody, rawBodyHasGatewayFields, hasGatewayFields, rawBodyMayNeedLiteCompression } from "@/routing/rawBody";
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
      fetch: async () => new Response("<html>SPA</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    } as unknown as Fetcher,
  };
  return { env, kvStore };
}

const auth = { Authorization: "Bearer master-secret-1234", "Content-Type": "application/json" };

describe("raw body helpers", () => {
  it("peeks model and stream without a full parse", () => {
    const raw = JSON.stringify({ model: "render/abc", stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(peekRequestMeta(raw)).toEqual({ model: "render/abc", stream: true });
    expect(peekRequestMeta(JSON.stringify({ messages: [] }))).toBeNull();
  });

  it("rewrites only the top-level model and preserves the rest byte-for-byte", () => {
    const raw = `{"model":"a/b","stream":true,"messages":[{"role":"user","content":"x\\"y"}]}`;
    const out = rewriteRawModel(raw, "abc")!;
    const parsed = JSON.parse(out);
    expect(parsed.model).toBe("abc");
    expect(parsed.messages).toEqual([{ role: "user", content: 'x"y' }]);
    // Everything after the model value is untouched.
    expect(out.endsWith(`"stream":true,"messages":[{"role":"user","content":"x\\"y"}]}`)).toBe(true);
  });

  it("escapes model names safely", () => {
    expect(JSON.parse(rewriteRawModel(`{"model":"x"}`, 'a"b\\c')!).model).toBe('a"b\\c');
  });

  it("returns null when no top-level model field exists", () => {
    expect(rewriteRawModel(`{"messages":[]}`, "x")).toBeNull();
  });
});

describe("gateway-only field guard", () => {
  it("flags bodies containing gateway-only fields", () => {
  expect(rawBodyHasGatewayFields('{"model":"x","routing_strategy":"cost"}')).toBe(true);
  expect(rawBodyHasGatewayFields('{"model":"x","compression":false}')).toBe(true);
  expect(rawBodyHasGatewayFields('{"model":"x","messages":[]}')).toBe(false);
  });

  it("parsed-object guard sees gateway fields past the raw head window", () => {
  expect(hasGatewayFields({ model: "x", output_style: "concise" })).toBe(true);
  expect(hasGatewayFields({ model: "x", messages: [] })).toBe(false);
  expect(hasGatewayFields(null)).toBe(false);
  });

  it("does not request a compression scan for CRLF-only content", () => {
  expect(rawBodyMayNeedLiteCompression('{"model":"x","messages":[{"content":"a\\r\\nb"}]}')).toBe(false);
  expect(rawBodyMayNeedLiteCompression('{"model":"x","messages":[{"content":"a\\n\\n\\nb"}]}')).toBe(true);
  });
});

describe("raw pass-through gate", () => {
  const base = {
    providerId: "coarena",
    protocol: "openai",
    hasTools: false,
    wantedStream: true,
    requestStream: true,
    singleCandidate: true,
  };

  it("allows a plain single-candidate OpenAI request", () => {
    expect(canPassThroughRawBody(base)).toBe(true);
  });

  it("rejects translated protocols, quirks, forced stream, tool emulation, search, cascades", () => {
    expect(canPassThroughRawBody({ ...base, protocol: "anthropic" })).toBe(false);
    expect(canPassThroughRawBody({ ...base, protocol: "openai-responses" })).toBe(false);
    expect(canPassThroughRawBody({ ...base, forceStream: true })).toBe(false);
    expect(canPassThroughRawBody({ ...base, quirks: { mergeSystem: true } })).toBe(false);
    expect(canPassThroughRawBody({ ...base, hasTools: true, supportsTools: false })).toBe(false);
    expect(canPassThroughRawBody({ ...base, enableSearch: true })).toBe(false);
    expect(canPassThroughRawBody({ ...base, singleCandidate: false })).toBe(false);
  });
});

describe("fast path forwards the raw body", () => {
  beforeEach(() => {
  invalidateCache();
  });
  afterEach(() => {
  vi.unstubAllGlobals();
  });

  async function setup() {
  const { env } = createMockEnv();
  await mutateAdminConfig(env, (cfg) => {
  cfg.customProviders = {
  ...(cfg.customProviders || {}),
  coarena: {
  id: "coarena",
  name: "Coarena",
  baseUrl: "https://coarena.test/api/v1",
  models: ["deepseek-v4-1-flash-1017"],
  protocol: "openai",
  authType: "bearer",
  } as never,
  };
  cfg.providerStates = { ...cfg.providerStates, coarena: { enabled: true } };
  });
  await setStoredProviderCredentials(env, "coarena", [{ apiKey: "coa_test" }]);

  const sent: string[] = [];
  vi.stubGlobal(
  "fetch",
  vi.fn(async (_url: string, init?: RequestInit) => {
  sent.push(String(init?.body ?? ""));
  return new Response(JSON.stringify({ ok: true }), {
  status: 200,
  headers: { "Content-Type": "application/json" },
  });
  }),
  );
  return { env, sent };
  }

  it("forwards a large body byte-identically, rewriting only the model", async () => {
  const { env, sent } = await setup();
  const messages = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `message number ${i}` }));
  const raw = JSON.stringify({
  model: "coarena/deepseek-v4-1-flash-1017",
  messages,
  stream: false,
  temperature: 0,
  max_tokens: 4096,
  });

  const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: raw }, env);
  expect(res.status).toBe(200);
  expect(sent).toHaveLength(1);
  // Exactly the raw string with only the model value swapped.
  expect(sent[0]).toBe(rewriteRawModel(raw, "deepseek-v4-1-flash-1017"));
  });

  it("falls back to a parsed body when compression rewrites content", async () => {
  const { env, sent } = await setup();
  const raw = JSON.stringify({
  model: "coarena/deepseek-v4-1-flash-1017",
  messages: [{ role: "user", content: "prefix filler text that is definitely longer than fifty characters    many     spaces" }],
  stream: false,
  });

  const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: raw }, env);
  expect(res.status).toBe(200);
  // Not byte-identical (compression changed the whitespace), but valid and model-correct.
  expect(sent[0]).not.toBe(rewriteRawModel(raw, "deepseek-v4-1-flash-1017"));
  const parsed = JSON.parse(sent[0]);
  expect(parsed.model).toBe("deepseek-v4-1-flash-1017");
  expect(parsed.messages[0].content).toContain("characters  many  spaces");
  });

  it("rejects invalid JSON with 400", async () => {
  const { env } = await setup();
  const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: "{not json" }, env);
  expect(res.status).toBe(400);
  });

  it("strips a gateway field that appears past the raw head window", async () => {
  const { env, sent } = await setup();
  // The huge message pushes `routing_strategy` beyond the 4 KiB head scan, so
  // the request must fall back to re-serialization instead of leaking it.
  const raw = JSON.stringify({
  model: "coarena/deepseek-v4-1-flash-1017",
  messages: [{ role: "user", content: "x".repeat(5000) }],
  stream: false,
  routing_strategy: "priority",
  });
  const res = await app.request("/v1/chat/completions", { method: "POST", headers: auth, body: raw }, env);
  expect(res.status).toBe(200);
  const forwarded = JSON.parse(sent[0]);
  expect(forwarded.routing_strategy).toBeUndefined();
  expect(forwarded.model).toBe("deepseek-v4-1-flash-1017");
  });
});
