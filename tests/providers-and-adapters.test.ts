import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { PROVIDER_REGISTRY, registerCustomProvider } from "@/config/providers";
import {
  GEMINI_NATIVE_BASE_URL,
  GEMINI_OPENAI_COMPAT_BASE_URL,
  buildModelsUrl,
  isGoogleAiStudioKey,
  normalizeProviderId,
  resolveGeminiSurface,
} from "@/config/providerAliases";
import { formatOpenAIToGemini } from "@/adapters/gemini";
import { resolveCandidates } from "@/routing/cascade";
import {
  createAnthropicToOpenAITransformStream,
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
} from "@/adapters/anthropic";
import {
  createResponsesToOpenAITransformStream,
  formatOpenAIToResponsesRequest,
  formatResponsesJsonToOpenAI,
} from "@/adapters/responses";
import {
  createOllamaNdjsonToOpenAISseStream,
  formatOllamaToOpenAIResponse,
  formatOpenAIToOllamaRequest,
} from "@/adapters/ollama";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { invalidateCache } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

/** Provider ids removed from the core stack; they must not resolve to a built-in. */
const DELETED_PROVIDER_IDS = [
  "claude",
  "codex",
  "gemini-cli",
  "kiro",
  "cline",
  "clinepass",
  "kilocode",
  "grok-cli",
  "xai",
  "codebuddy-cn",
  "codebuddy-intl",
  "muse",
  "nous",
  "minimax",
  "minimax-cn",
  "minimax-code",
  "minimax-code-global",
  "kimchi",
  "xiaomi-mimo",
  "xiaomi-tokenplan",
  "trae",
  "zed",
  "openai",
  "anthropic",
  "azure",
  "bedrock",
  "bedrock-xai",
  "vertex",
  "vertex-partner",
  "alicode",
  "alicode-intl",
  "alims-intl",
  "alitp-intl",
  "glm-cn",
  "commandcode",
  "perplexity",
  "perplexity-agent",
  "opencode-go",
  "opencode-zen",
  "opendesign-go",
  "deeprelay",
  "bazaarlink",
  "api-airforce",
  "agnes",
  "byteplus",
  "poolside",
  "chutes",
  "cohere",
  "featherless",
  "fireworks",
  "hyperbolic",
  "nebius",
  "siliconflow",
  "together",
  "venice",
  "vercel-ai-gateway",
  "volcengine-ark",
  "baidu",
  "tencent",
  "sensenova",
  "sensenova-intl",
  "synthetic",
  "morph",
  "runcrate",
  "qwencloud",
  "tokenharbor",
  "tokenrouter",
  "llm7",
  "dahl",
  "atria",
  "bai",
  "blackbox",
  "freeapikey",
  "cheaperinference",
  "agentrouter",
];

const removedIds = DELETED_PROVIDER_IDS.filter((id) => id in PROVIDER_REGISTRY);

function createMockEnv(): EnvBindings {
  const kvStore: Record<string, string> = {};
  return {
    AUTH_TOKEN: "test-master-token",
    OMNI_KEYS: {
      get: async (k: string) => kvStore[k] ?? null,
      put: async (k: string, v: string) => {
        kvStore[k] = v;
      },
      delete: async (k: string) => {
        delete kvStore[k];
      },
    } as unknown as KVNamespace,
    OMNI_CACHE: {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    } as unknown as KVNamespace,
  };
}

describe("9router Provider Expansion & Protocol Adapters", () => {
  beforeEach(() => {
    invalidateCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("registers only the core provider stack and normalizes aliases", () => {
    const expected = [
      "antigravity",
      "github",
      "glm",
      "kimi",
      "cloudflare-ai",
      "gemini",
      "nvidia",
      "openrouter",
      "groq",
      "cerebras",
      "sambanova",
      "ollama",
      "deepseek",
      "alibaba",
      "mistral",
      "kilo-gateway",
      "huggingface",
      "pollinations",
    ].sort();
    expect(Object.keys(PROVIDER_REGISTRY).sort()).toEqual(expected);
    expect(removedIds).toEqual([]);

    expect(normalizeProviderId("agy")).toBe("antigravity");
    expect(normalizeProviderId("gh")).toBe("github");
    expect(normalizeProviderId("kgw")).toBe("kilo-gateway");
    expect(normalizeProviderId("kmc")).toBe("kimi");
    expect(normalizeProviderId("cf")).toBe("cloudflare-ai");
    expect(normalizeProviderId("brand-new-custom-id")).toBe("brand-new-custom-id");

    expect(resolveCandidates({ model: "agy/gemini-3.8-flash", messages: [] }).candidates[0]).toMatchObject({
      provider: "antigravity",
      model: "antigravity/gemini-3.8-flash",
    });
    expect(resolveCandidates({ model: "ollama/gpt-oss:120b", messages: [] }).candidates[0]).toMatchObject({
      provider: "ollama",
      model: "ollama/gpt-oss:120b",
    });
    expect(resolveCandidates({ model: "kimi/kimi-k3", messages: [] }).candidates[0]).toMatchObject({
      provider: "kimi",
      model: "kimi/kimi-k3",
    });
  });

  it("buildModelsUrl strips chat/responses/messages suffixes cleanly", () => {
    expect(buildModelsUrl("https://api.x.ai/v1/chat/completions")).toBe("https://api.x.ai/v1/models");
    expect(buildModelsUrl("https://api.perplexity.ai/v1/responses")).toBe("https://api.perplexity.ai/v1/models");
    expect(buildModelsUrl("https://api.anthropic.com/v1/messages")).toBe("https://api.anthropic.com/v1/models");
    expect(buildModelsUrl("https://api.openai.com/v1")).toBe("https://api.openai.com/v1/models");
  });

  it("routes Google AI Studio AQ.* keys to the OpenAI-compatible Gemini surface", () => {
    expect(isGoogleAiStudioKey("AQ.Ab8RN6example")).toBe(true);
    expect(resolveGeminiSurface(GEMINI_NATIVE_BASE_URL, "AQ.Ab8RN6example")).toBe("openai");
    expect(resolveGeminiSurface(GEMINI_NATIVE_BASE_URL, "AIzaSyExample")).toBe("native");
    expect(resolveGeminiSurface(GEMINI_OPENAI_COMPAT_BASE_URL, "AIzaSyExample")).toBe("openai");
  });

  it("sends AQ.* Gemini keys to the OpenAI-compatible endpoint with Bearer auth", async () => {
    const seen: Array<{ url: string; auth?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({
          url,
          auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
        });
        return new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const res = await executeOpenAICompatible(
      { model: "gemini/gemini-3.8-flash", messages: [{ role: "user", content: "hi" }] },
      "gemini",
      "AQ.Ab8RN6example",
      "gemini/gemini-3.8-flash"
    );

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`${GEMINI_OPENAI_COMPAT_BASE_URL}/chat/completions`);
    expect(seen[0].auth).toBe("Bearer AQ.Ab8RN6example");
  });

  it("maps OpenAI tool results to Gemini functionResponse with the originating function name", () => {
    const payload = formatOpenAIToGemini({
      model: "gemini-3.8-flash",
      messages: [
        { role: "user", content: "What's the weather?" },
        {
          role: "assistant",
          content: "",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "get_weather", arguments: '{"city":"NYC"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "72F" },
      ],
    });

    const contents = payload.contents as Array<{ role: string; parts: any[] }>;
    expect(contents).toHaveLength(3);
    expect(contents[1]).toMatchObject({
      role: "model",
      parts: [{ functionCall: { name: "get_weather", args: { city: "NYC" } } }],
    });
    // Tool turns must contain only the functionResponse (no stray text part),
    // and the name must match the functionCall above.
    expect(contents[2]).toEqual({
      role: "user",
      parts: [{ functionResponse: { name: "get_weather", response: { content: "72F" } } }],
    });
  });

  it("translates OpenAI <-> Anthropic outbound requests, JSON responses, and SSE streams", async () => {
    const req = formatOpenAIToAnthropicRequest(
      {
        model: "claude-sonnet-4-20250514",
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: "Check weather" },
          {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"NYC"}' } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "72F" },
        ],
        tools: [{ type: "function", function: { name: "get_weather", description: "Weather", parameters: { type: "object" } } }],
        tool_choice: "required",
      },
      "claude-sonnet-4-20250514",
      { includeClaudeCodePrompt: true }
    );

    expect(Array.isArray(req.system)).toBe(true);
    expect((req.system as any[])[0].text).toContain("Claude Code");
    expect(req.tool_choice).toEqual({ type: "any" });
    expect((req.messages as any[])[1].content[0].type).toBe("tool_use");
    expect((req.messages as any[])[2].content[0].type).toBe("tool_result");

    const openAiJson = formatAnthropicToOpenAIResponse(
      {
        id: "msg_123",
        model: "claude-sonnet-4-20250514",
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "text", text: "Checking..." },
          { type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "NYC" } },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      "anthropic/claude-sonnet-4-20250514"
    );
    expect(openAiJson.choices[0].finish_reason).toBe("tool_calls");
    expect((openAiJson.choices[0].message as any).reasoning_content).toBe("hmm");
    expect(openAiJson.choices[0].message.tool_calls?.[0].function.name).toBe("get_weather");

    const sseInput = new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":4}}}\n\n'));
        c.enqueue(enc.encode('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n'));
        c.enqueue(enc.encode('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n'));
        c.enqueue(enc.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
        c.close();
      },
    });
    const outText = await new Response(sseInput.pipeThrough(createAnthropicToOpenAITransformStream("claude-sonnet-4"))).text();
    expect(outText).toContain('"content":"Hi"');
    expect(outText).toContain('"finish_reason":"stop"');
    expect(outText).toContain("data: [DONE]");
  });

  it("translates OpenAI <-> Responses API and routes modelProtocols to the right upstream endpoint", async () => {
    const respReq = formatOpenAIToResponsesRequest(
      {
        model: "gpt-5.4",
        messages: [
          { role: "system", content: "Sys" },
          { role: "user", content: "Hi" },
        ],
        reasoning_effort: "high",
      },
      "gpt-5.4"
    );
    expect(respReq.instructions).toBe("Sys");
    expect(respReq.reasoning).toEqual({ effort: "high", summary: "auto" });

    const jsonOut = formatResponsesJsonToOpenAI(
      {
        id: "resp_1",
        model: "gpt-5.4",
        output: [{ type: "message", content: [{ type: "output_text", text: "Hello!" }] }],
        usage: { input_tokens: 3, output_tokens: 2 },
      },
      "codex/gpt-5.4"
    );
    expect(jsonOut.choices[0].message.content).toBe("Hello!");

    const sseIn = new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('data: {"type":"response.output_text.delta","delta":"OK"}\n\n'));
        c.enqueue(enc.encode('data: {"type":"response.completed","response":{"usage":{"input_tokens":2,"output_tokens":1}}}\n\n'));
        c.close();
      },
    });
    const sseText = await new Response(sseIn.pipeThrough(createResponsesToOpenAITransformStream("gpt-5.4"))).text();
    expect(sseText).toContain('"content":"OK"');
    expect(sseText).toContain("data: [DONE]");

    const seenUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        seenUrls.push(url);
        if (url.endsWith("/responses")) {
          return new Response(
            JSON.stringify({ id: "r1", output: [{ type: "message", content: [{ type: "output_text", text: "resp" }] }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ id: "m1", content: [{ type: "text", text: "anth" }], stop_reason: "end_turn" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      })
    );

    const multiLane = {
      id: "multi-lane",
      name: "Multi Lane",
      baseUrl: "https://multi.example/v1/chat/completions",
      responsesUrl: "https://multi.example/v1/responses",
      messagesUrl: "https://multi.example/v1/messages",
      protocol: "openai",
      modelProtocols: {
        "grok-4.6": "openai-responses",
        "claude-sonnet-5": "anthropic",
      },
    } as any;
    registerCustomProvider("multi-lane", multiLane);

    const r1 = await executeOpenAICompatible(
      { model: "multi-lane/grok-4.6", messages: [{ role: "user", content: "hi" }] },
      "multi-lane",
      "sk-test",
      "multi-lane/grok-4.6"
    );
    expect(r1.status).toBe(200);
    expect(seenUrls[0]).toBe("https://multi.example/v1/responses");

    const r2 = await executeOpenAICompatible(
      { model: "multi-lane/claude-sonnet-5", messages: [{ role: "user", content: "hi" }] },
      "multi-lane",
      "sk-test",
      "multi-lane/claude-sonnet-5"
    );
    expect(r2.status).toBe(200);
    expect(seenUrls[1]).toBe("https://multi.example/v1/messages");
  });

  it("translates Ollama requests, JSON responses, and NDJSON streams", async () => {
    const req = formatOpenAIToOllamaRequest(
      {
        model: "gpt-oss:120b",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 256,
        temperature: 0.2,
      },
      "gpt-oss:120b"
    );
    expect(req.options).toEqual({ temperature: 0.2, num_predict: 256 });

    const json = formatOllamaToOpenAIResponse(
      { model: "gpt-oss:120b", message: { role: "assistant", content: "pong", thinking: "t" }, prompt_eval_count: 5, eval_count: 2 },
      "ollama/gpt-oss:120b"
    );
    expect(json.choices[0].message.content).toBe("pong");
    expect((json.choices[0].message as any).reasoning_content).toBe("t");

    const ndjson = new ReadableStream({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(enc.encode('{"model":"gpt-oss:120b","message":{"role":"assistant","content":"hi"},"done":false}\n'));
        c.enqueue(enc.encode('{"model":"gpt-oss:120b","done":true,"prompt_eval_count":3,"eval_count":1}\n'));
        c.close();
      },
    });
    const sse = await new Response(ndjson.pipeThrough(createOllamaNdjsonToOpenAISseStream("ollama/gpt-oss:120b"))).text();
    expect(sse).toContain('"content":"hi"');
    expect(sse).toContain("data: [DONE]");
  });

  it("supports unified OAuth start endpoints for PKCE, callback, and device_code providers", async () => {
    const env = createMockEnv();
    const authHeaders = { Authorization: "Bearer test-master-token", "Content-Type": "application/json" };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("github.com/login/device/code")) {
          return new Response(
            JSON.stringify({
              device_code: "dev_123",
              user_code: "ABCD-1234",
              verification_uri: "https://github.com/login/device",
              expires_in: 900,
              interval: 5,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("{}", { status: 200 });
      })
    );

    const ghRes = await app.request("/api/oauth/github/start", { method: "POST", headers: authHeaders, body: "{}" }, env);
    expect(ghRes.status).toBe(200);
    const ghJson = (await ghRes.json()) as any;
    expect(ghJson.flowType).toBe("device_code");
    expect(ghJson.userCode).toBe("ABCD-1234");

    const antigravityRes = await app.request("/api/oauth/antigravity/start", { method: "POST", headers: authHeaders, body: "{}" }, env);
    expect(antigravityRes.status).toBe(200);
    const antigravityJson = (await antigravityRes.json()) as any;
    expect(antigravityJson.flowType).toBe("callback");
    expect(antigravityJson.authUrl).toContain("accounts.google.com");

    // Removed providers must no longer start an OAuth flow.
    for (const removed of ["claude", "zed", "gemini-cli"]) {
      const res = await app.request(`/api/oauth/${removed}/start`, { method: "POST", headers: authHeaders, body: "{}" }, env);
      expect(res.status).not.toBe(200);
    }
  });
});
