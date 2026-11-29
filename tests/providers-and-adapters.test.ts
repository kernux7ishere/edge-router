import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "@/index";
import { PROVIDER_REGISTRY } from "@/config/providers";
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
import { crc32, parseAwsCredential, parseEventFrame, signAwsRequest } from "@/adapters/aws";
import { executeOpenAICompatible } from "@/adapters/openai-compatible";
import { invalidateCache } from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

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

function encodeTestEventFrame(headers: Record<string, string>, payload: unknown): Uint8Array {
  const enc = new TextEncoder();
  const headerChunks = Object.entries(headers).map(([name, value]) => {
    const nb = enc.encode(name);
    const vb = enc.encode(value);
    const buf = new Uint8Array(1 + nb.length + 1 + 2 + vb.length);
    const view = new DataView(buf.buffer);
    let o = 0;
    buf[o++] = nb.length;
    buf.set(nb, o);
    o += nb.length;
    buf[o++] = 7;
    view.setUint16(o, vb.length, false);
    o += 2;
    buf.set(vb, o);
    return buf;
  });
  const headersLen = headerChunks.reduce((s, c) => s + c.length, 0);
  const payloadBytes = payload === null ? new Uint8Array(0) : enc.encode(JSON.stringify(payload));
  const totalLen = 16 + headersLen + payloadBytes.length;
  const frame = new Uint8Array(totalLen);
  const view = new DataView(frame.buffer);
  view.setUint32(0, totalLen, false);
  view.setUint32(4, headersLen, false);
  view.setUint32(8, crc32(frame.subarray(0, 8)), false);
  let off = 12;
  for (const c of headerChunks) {
    frame.set(c, off);
    off += c.length;
  }
  frame.set(payloadBytes, off);
  view.setUint32(totalLen - 4, crc32(frame.subarray(0, totalLen - 4)), false);
  return frame;
}

describe("9router Provider Expansion & Protocol Adapters", () => {
  beforeEach(() => {
    invalidateCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("registers all CF-Workers-viable 9router providers and normalizes aliases", () => {
    expect(Object.keys(PROVIDER_REGISTRY).length).toBeGreaterThanOrEqual(90);
    expect(normalizeProviderId("cc")).toBe("claude");
    expect(normalizeProviderId("cx")).toBe("codex");
    expect(normalizeProviderId("gh")).toBe("github");
    expect(normalizeProviderId("gc")).toBe("gemini-cli");
    expect(normalizeProviderId("br")).toBe("bedrock");
    expect(normalizeProviderId("brx")).toBe("bedrock-xai");
    expect(normalizeProviderId("vx")).toBe("vertex");
    expect(normalizeProviderId("vxp")).toBe("vertex-partner");
    expect(normalizeProviderId("ocg")).toBe("opencode-go");
    expect(normalizeProviderId("ocz")).toBe("opencode-zen");
    expect(normalizeProviderId("cmc")).toBe("commandcode");
    expect(normalizeProviderId("tr")).toBe("trae");
    expect(normalizeProviderId("zd")).toBe("zed");
    expect(normalizeProviderId("gcli")).toBe("grok-cli");

    expect(resolveCandidates({ model: "cc/claude-sonnet-5", messages: [] }).candidates[0]).toMatchObject({
      provider: "claude",
      model: "claude/claude-sonnet-5",
    });
    expect(resolveCandidates({ model: "ollama/gpt-oss:120b", messages: [] }).candidates[0]).toMatchObject({
      provider: "ollama",
      model: "ollama/gpt-oss:120b",
    });
    expect(resolveCandidates({ model: "ocg/grok-4.6", messages: [] }).candidates[0]).toMatchObject({
      provider: "opencode-go",
      model: "opencode-go/grok-4.6",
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

  it("translates OpenAI <-> Responses API and routes opencode-go multi-lane models", async () => {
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

    const r1 = await executeOpenAICompatible(
      { model: "opencode-go/grok-4.6", messages: [{ role: "user", content: "hi" }] },
      "opencode-go",
      "sk-test",
      "opencode-go/grok-4.6"
    );
    expect(r1.status).toBe(200);
    expect(seenUrls[0]).toBe("https://opencode.ai/inference/go/openai/v1/responses");

    const r2 = await executeOpenAICompatible(
      { model: "opencode-go/claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] },
      "opencode-go",
      "sk-test",
      "opencode-go/claude-haiku-5-5"
    );
    expect(r2.status).toBe(200);
    expect(seenUrls[1]).toBe("https://opencode.ai/inference/go/anthropic/v1/messages");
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

  it("signs AWS SigV4 requests and decodes AWS EventStream binary frames", () => {
    const parsed = parseAwsCredential("AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY@us-west-2");
    expect(parsed).toEqual({
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      sessionToken: undefined,
      region: "us-west-2",
    });

    const signed = signAwsRequest({
      method: "POST",
      url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/us.anthropic.claude-sonnet-4-6/invoke",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      region: "us-east-1",
      service: "bedrock",
      credentials: parsed!,
      date: new Date("2026-01-01T00:00:00.000Z"),
    });
    expect(signed.Authorization).toContain("AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20260101/us-east-1/bedrock/aws4_request");
    expect(signed["x-amz-date"]).toBe("20260101T000000Z");

    const frame = encodeTestEventFrame(
      { ":message-type": "event", ":event-type": "assistantResponseEvent" },
      { content: "hello kiro" }
    );
    const decoded = parseEventFrame(frame);
    expect(decoded.headers[":event-type"]).toBe("assistantResponseEvent");
    expect(decoded.payload).toEqual({ content: "hello kiro" });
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

    const claudeRes = await app.request("/api/oauth/claude/start", { method: "POST", headers: authHeaders, body: "{}" }, env);
    expect(claudeRes.status).toBe(200);
    const claudeJson = (await claudeRes.json()) as any;
    expect(claudeJson.flowType).toBe("pkce");
    expect(claudeJson.authUrl).toContain("claude.ai/oauth/authorize");

    const zedRes = await app.request("/api/oauth/zed/start", { method: "POST", headers: authHeaders, body: "{}" }, env);
    expect(zedRes.status).toBe(200);
    const zedJson = (await zedRes.json()) as any;
    expect(zedJson.authUrl).toContain("zed.dev/native_app_signin");

    const mimoRes = await app.request("/api/oauth/xiaomi-mimo/start", { method: "POST", headers: authHeaders, body: "{}" }, env);
    expect(mimoRes.status).toBe(200);
    const mimoJson = (await mimoRes.json()) as any;
    expect(mimoJson.authUrl).toContain("platform.xiaomimimo.com/authorize");
  });
});
