import crypto from "node:crypto";
import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import {
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
  createAnthropicToOpenAITransformStream,
} from "./anthropic";
import { aggregateOpenAISseToJson } from "./sseAggregate";
import { getValidKiroAccessToken, parseKiroCredential } from "@/oauth/kiro";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const CRC32_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function escapeUri(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export interface AwsSigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region?: string;
}

export function parseAwsCredential(raw: string): AwsSigV4Credentials | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const p = JSON.parse(trimmed);
      if (p.accessKeyId && p.secretAccessKey) {
        return {
          accessKeyId: String(p.accessKeyId).trim(),
          secretAccessKey: String(p.secretAccessKey).trim(),
          sessionToken: p.sessionToken ? String(p.sessionToken).trim() : undefined,
          region: p.region ? String(p.region).trim() : undefined,
        };
      }
    } catch {}
  }
  // Support AKIA...:secret[:sessionToken][@region]
  if (/^(AKIA|ASIA)[A-Z0-9]{12,}:/.test(trimmed)) {
    let main = trimmed;
    let region: string | undefined;
    const atIdx = main.lastIndexOf("@");
    if (atIdx > 0 && /^[a-z0-9-]+$/.test(main.slice(atIdx + 1))) {
      region = main.slice(atIdx + 1);
      main = main.slice(0, atIdx);
    }
    const parts = main.split(":");
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return {
        accessKeyId: parts[0].trim(),
        secretAccessKey: parts[1].trim(),
        sessionToken: parts[2]?.trim() || undefined,
        region,
      };
    }
  }
  return null;
}

export function signAwsRequest(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  region: string;
  service: string;
  credentials: AwsSigV4Credentials;
  doubleEncodePath?: boolean;
  date?: Date;
}): Record<string, string> {
  const { accessKeyId, secretAccessKey, sessionToken } = opts.credentials;
  const parsed = new URL(opts.url);
  const date = opts.date || new Date();
  const amzDate = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = crypto.createHash("sha256").update(opts.body ?? "", "utf8").digest("hex");

  const headersToSign: Record<string, string> = {
    ...(opts.headers || {}),
    host: parsed.host,
    "x-amz-date": amzDate,
    ...(sessionToken ? { "x-amz-security-token": sessionToken } : {}),
  };

  const entries = Object.entries(headersToSign)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalHeaders = entries.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = entries.map(([k]) => k).join(";");

  const doubleEncode = opts.doubleEncodePath !== false;
  const canonicalUri = doubleEncode
    ? (parsed.pathname || "/").split("/").map((s) => escapeUri(s)).join("/") || "/"
    : parsed.pathname || "/";

  const canonicalRequest = [
    opts.method.toUpperCase(),
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${opts.region}/${opts.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const hmac = (key: string | Buffer, data: string) =>
    crypto.createHmac("sha256", key).update(data, "utf8").digest();

  const signingKey = [dateStamp, opts.region, opts.service, "aws4_request"].reduce<string | Buffer>(
    (key, part) => hmac(key, part),
    `AWS4${secretAccessKey}`
  );
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");

  return {
    ...headersToSign,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

export function parseEventFrame(data: Uint8Array): { headers: Record<string, string>; payload: any } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const totalLength = view.getUint32(0, false);
  const headersLength = view.getUint32(4, false);
  if (totalLength < 16 || totalLength > data.byteLength || headersLength > totalLength - 16) {
    throw new Error("Invalid AWS EventStream frame bounds");
  }
  if (view.getUint32(8, false) !== crc32(data.subarray(0, 8))) {
    throw new Error("AWS EventStream prelude CRC mismatch");
  }
  if (view.getUint32(totalLength - 4, false) !== crc32(data.subarray(0, totalLength - 4))) {
    throw new Error("AWS EventStream message CRC mismatch");
  }

  const headers: Record<string, string> = {};
  let offset = 12;
  const headerEnd = 12 + headersLength;
  while (offset < headerEnd) {
    const nameLen = data[offset++];
    const name = decoder.decode(data.subarray(offset, offset + nameLen));
    offset += nameLen;
    const type = data[offset++];
    if (type === 7) {
      const valLen = view.getUint16(offset, false);
      offset += 2;
      headers[name] = decoder.decode(data.subarray(offset, offset + valLen));
      offset += valLen;
    } else if (type === 0 || type === 1) {
      headers[name] = String(type === 0);
    } else if (type === 2) {
      offset += 1;
    } else if (type === 3) {
      offset += 2;
    } else if (type === 4) {
      offset += 4;
    } else if (type === 5 || type === 8) {
      offset += 8;
    } else if (type === 6) {
      const valLen = view.getUint16(offset, false);
      offset += 2 + valLen;
    } else if (type === 9) {
      offset += 16;
    } else {
      break;
    }
  }

  const payloadBytes = data.subarray(headerEnd, totalLength - 4);
  if (payloadBytes.byteLength === 0) return { headers, payload: null };
  const text = decoder.decode(payloadBytes).trim();
  if (!text) return { headers, payload: null };
  try {
    return { headers, payload: JSON.parse(text) };
  } catch {
    return { headers, payload: { raw: text } };
  }
}

function createBedrockEventStreamToSse(isClaudeWire: boolean): TransformStream<Uint8Array, Uint8Array> {
  let buffer = new Uint8Array(0);
  return new TransformStream({
    transform(chunk, controller) {
      const joined = new Uint8Array(buffer.byteLength + chunk.byteLength);
      joined.set(buffer);
      joined.set(chunk, buffer.byteLength);
      buffer = joined;

      while (buffer.byteLength >= 12) {
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const totalLength = view.getUint32(0, false);
        if (totalLength < 16 || totalLength > 24 * 1024 * 1024) {
          buffer = new Uint8Array(0);
          break;
        }
        if (buffer.byteLength < totalLength) break;
        const frame = buffer.slice(0, totalLength);
        buffer = buffer.slice(totalLength);

        try {
          const ev = parseEventFrame(frame);
          const msgType = ev.headers[":message-type"];
          if (msgType === "exception" || msgType === "error") {
            const msg = ev.payload?.message || ev.payload?.Message || "Bedrock EventStream error";
            controller.enqueue(
              encoder.encode(
                isClaudeWire
                  ? `event: error\ndata: ${JSON.stringify({ type: "error", error: { message: msg } })}\n\n`
                  : `data: ${JSON.stringify({ error: { message: msg } })}\n\n`
              )
            );
            continue;
          }
          if (ev.headers[":event-type"] === "chunk" && typeof ev.payload?.bytes === "string") {
            const rawJson = atob(ev.payload.bytes);
            if (isClaudeWire) {
              const parsed = JSON.parse(rawJson);
              controller.enqueue(encoder.encode(`event: ${parsed.type || "message"}\ndata: ${rawJson}\n\n`));
            } else {
              controller.enqueue(encoder.encode(`data: ${rawJson}\n\n`));
            }
          }
        } catch {}
      }
    },
    flush(controller) {
      if (!isClaudeWire) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      }
    },
  });
}

export async function executeBedrockRequest(
  request: ChatCompletionRequest,
  providerId: "bedrock" | "bedrock-xai",
  apiKey: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cleanModel = modelName.replace(/^(bedrock-xai|bedrock|brx|br)\//, "");
  const isClaudeWire = providerId === "bedrock" && !/(^|[./])xai\./i.test(cleanModel);
  const awsCreds = parseAwsCredential(apiKey);
  const region = awsCreds?.region || "us-east-1";
  const base = (overrideBaseUrl || `https://bedrock-runtime.${region}.amazonaws.com`)
    .replace("{region}", region)
    .replace(/\/+$/, "");

  const isStream = request.stream ?? false;
  const action = isStream ? "invoke-with-response-stream" : "invoke";
  const url = `${base}/model/${escapeUri(cleanModel)}/${action}`;

  let bodyObj: Record<string, unknown>;
  if (isClaudeWire) {
    const anthropicBody = formatOpenAIToAnthropicRequest(request, cleanModel);
    delete anthropicBody.model;
    delete anthropicBody.stream;
    anthropicBody.anthropic_version = "bedrock-2023-05-31";
    bodyObj = anthropicBody;
  } else {
    const { model: _m, stream: _s, ...rest } = request as any;
    bodyObj = rest;
  }

  const payload = JSON.stringify(bodyObj);
  const baseHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: isStream ? "application/vnd.amazon.eventstream" : "application/json",
  };

  const headers = awsCreds
    ? signAwsRequest({
        method: "POST",
        url,
        headers: baseHeaders,
        body: payload,
        region,
        service: "bedrock",
        credentials: awsCreds,
      })
    : { ...baseHeaders, Authorization: `Bearer ${apiKey}` };

  const res = await fetch(url, { method: "POST", headers, body: payload, signal });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return new Response(errText || JSON.stringify({ error: { message: `Bedrock HTTP ${res.status}` } }), {
      status: res.status,
      headers: { "Content-Type": res.headers.get("Content-Type") || "application/json" },
    });
  }

  if (!isStream) {
    const json = await res.json().catch(() => ({}));
    const out = isClaudeWire ? formatAnthropicToOpenAIResponse(json, modelName) : json;
    return new Response(JSON.stringify(out), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  let streamBody = res.body ? res.body.pipeThrough(createBedrockEventStreamToSse(isClaudeWire)) : null;
  if (streamBody && isClaudeWire) {
    streamBody = streamBody.pipeThrough(createAnthropicToOpenAITransformStream(modelName));
  }
  return new Response(streamBody, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

function normalizeKiroModelId(model: string): string {
  const id = model.replace(/^(kiro|kr)\//, "").replace(/-agentic$/, "").replace(/-thinking$/, "").toLowerCase();
  if (id.includes("sonnet")) {
    if (id.includes("5.5") || id.includes("5-5")) return "claude-sonnet-5.5";
    if (id.includes("4.6") || id.includes("4-6")) return "claude-sonnet-4.6";
    if (id.includes("sonnet-5") || id.includes("sonnet.5")) return "claude-sonnet-5";
    if (id.includes("4.5") || id.includes("4-5")) return "claude-sonnet-4.5";
    return "claude-sonnet-4.5";
  }
  if (id.includes("opus")) {
    if (id.includes("5.5") || id.includes("5-5")) return "claude-opus-5.5";
    if (id.includes("opus-5") || id.includes("opus.5")) return "claude-opus-5";
    if (id.includes("4.8") || id.includes("4-8")) return "claude-opus-4.8";
    if (id.includes("4.7") || id.includes("4-7")) return "claude-opus-4.7";
    if (id.includes("4.5") || id.includes("4-5")) return "claude-opus-4.5";
    return "claude-opus-4.6";
  }
  if (id.includes("haiku")) return "claude-haiku-4.5";
  return model.replace(/^(kiro|kr)\//, "").replace(/-agentic$/, "").replace(/-thinking$/, "");
}

function buildKiroPayload(request: ChatCompletionRequest, modelName: string, profileArn: string): Record<string, unknown> {
  const upstreamModel = normalizeKiroModelId(modelName);
  const history: any[] = [];
  const systemParts: string[] = [];

  for (const msg of request.messages || []) {
    if (msg.role === "system" || (msg.role as string) === "developer") {
      const txt = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "");
      if (txt.trim()) systemParts.push(txt.trim());
      continue;
    }
    if (msg.role === "user" || msg.role === "tool") {
      const text =
        msg.role === "tool"
          ? ""
          : typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? (msg.content as any[]).map((p) => p?.text || "").join("\n")
              : "";
      const toolResults =
        msg.role === "tool"
          ? [
              {
                toolUseId: msg.tool_call_id || "tool_call",
                status: (msg as any).is_error ? "error" : "success",
                content: [{ text: typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content ?? "") }],
              },
            ]
          : undefined;
      const prev = history[history.length - 1];
      if (prev?.userInputMessage) {
        if (text) prev.userInputMessage.content = `${prev.userInputMessage.content}\n\n${text}`.trim();
        if (toolResults) {
          prev.userInputMessage.userInputMessageContext ||= {};
          prev.userInputMessage.userInputMessageContext.toolResults = [
            ...(prev.userInputMessage.userInputMessageContext.toolResults || []),
            ...toolResults,
          ];
        }
      } else {
        history.push({
          userInputMessage: {
            content: text || (toolResults ? "Tool results provided." : "continue"),
            modelId: upstreamModel,
            ...(toolResults ? { userInputMessageContext: { toolResults } } : {}),
          },
        });
      }
    } else if (msg.role === "assistant") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? (msg.content as any[]).map((p) => p?.text || "").join("\n")
            : "";
      const toolUses = Array.isArray(msg.tool_calls)
        ? msg.tool_calls.map((tc) => {
            let input = {};
            try {
              input = JSON.parse(tc.function?.arguments || "{}");
            } catch {}
            return { toolUseId: tc.id || crypto.randomUUID(), name: tc.function?.name || "tool", input };
          })
        : undefined;
      history.push({
        assistantResponseMessage: {
          content: text || "...",
          ...(toolUses?.length ? { toolUses } : {}),
        },
      });
    }
  }

  let currentMessage: any = null;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].userInputMessage) {
      currentMessage = history.splice(i, 1)[0];
      break;
    }
  }
  if (!currentMessage) {
    currentMessage = { userInputMessage: { content: "continue", modelId: upstreamModel } };
  }

  if (systemParts.length > 0) {
    const sysPrefix = `<instructions>\n${systemParts.join("\n\n")}\n</instructions>`;
    if (history.length > 0 && history[0].userInputMessage) {
      history[0].userInputMessage.content = `${sysPrefix}\n\n${history[0].userInputMessage.content}`;
    } else {
      currentMessage.userInputMessage.content = `${sysPrefix}\n\n${currentMessage.userInputMessage.content}`;
    }
  }

  if (Array.isArray(request.tools) && request.tools.length > 0) {
    currentMessage.userInputMessage.userInputMessageContext ||= {};
    currentMessage.userInputMessage.userInputMessageContext.tools = request.tools.map((t: any) => {
      const fn = t.function ?? t;
      return {
        toolSpecification: {
          name: String(fn.name || "tool").slice(0, 64),
          description: String(fn.description || fn.name || "tool").slice(0, 10237),
          inputSchema: { json: fn.parameters || { type: "object", properties: {} } },
        },
      };
    });
  }

  currentMessage.userInputMessage.origin = "AI_EDITOR";

  const payload: Record<string, unknown> = {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: crypto.randomUUID(),
      currentMessage,
      history,
    },
  };
  if (profileArn) payload.profileArn = profileArn;
  return payload;
}

function createKiroEventStreamToOpenAISse(modelName: string): TransformStream<Uint8Array, Uint8Array> {
  let buffer = new Uint8Array(0);
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let chunkIdx = 0;
  let toolIdx = 0;
  const tools = new Map<string, { id: string; name: string; args: string }>();
  let usage: any = null;
  let finished = false;

  const emit = (controller: TransformStreamDefaultController, delta: Record<string, unknown>, finishReason: string | null = null, u?: any) => {
    if (chunkIdx === 0 && !finishReason) delta = { role: "assistant", ...delta };
    chunkIdx++;
    controller.enqueue(
      encoder.encode(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: modelName,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(u ? { usage: u } : {}),
        })}\n\n`
      )
    );
  };

  return new TransformStream({
    transform(chunk, controller) {
      const joined = new Uint8Array(buffer.byteLength + chunk.byteLength);
      joined.set(buffer);
      joined.set(chunk, buffer.byteLength);
      buffer = joined;

      while (buffer.byteLength >= 12) {
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const totalLength = view.getUint32(0, false);
        if (totalLength < 16 || totalLength > 24 * 1024 * 1024) {
          buffer = new Uint8Array(0);
          break;
        }
        if (buffer.byteLength < totalLength) break;
        const frame = buffer.slice(0, totalLength);
        buffer = buffer.slice(totalLength);

        try {
          const ev = parseEventFrame(frame);
          const msgType = ev.headers[":message-type"];
          if (msgType === "error" || msgType === "exception") {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ error: { message: ev.payload?.message || "Kiro error" } })}\n\n`)
            );
            continue;
          }
          const evType = ev.headers[":event-type"] || "";
          if (evType === "assistantResponseEvent" && typeof ev.payload?.content === "string") {
            emit(controller, { content: ev.payload.content });
          } else if (evType === "reasoningContentEvent") {
            const txt = ev.payload?.text || ev.payload?.content || ev.payload?.reasoningContentEvent?.text || "";
            if (txt) emit(controller, { reasoning_content: txt });
          } else if (evType === "codeEvent" && typeof ev.payload?.content === "string") {
            emit(controller, { content: ev.payload.content });
          } else if (evType === "toolUseEvent") {
            const list = Array.isArray(ev.payload) ? ev.payload : [ev.payload];
            for (const item of list) {
              if (!item?.name) continue;
              const tid = item.toolUseId || `call_${tools.size + 1}`;
              let t = tools.get(tid);
              if (!t) {
                t = { id: tid, name: item.name, args: "" };
                tools.set(tid, t);
              }
              if (typeof item.input === "string") t.args += item.input;
              else if (item.input && typeof item.input === "object") t.args = JSON.stringify(item.input);
            }
          } else if (evType === "metricsEvent") {
            const m = ev.payload?.metricsEvent || ev.payload || {};
            const p = Number(m.inputTokens) || 0;
            const c = Number(m.outputTokens) || 0;
            if (p || c) usage = { prompt_tokens: p, completion_tokens: c, total_tokens: p + c };
          }
        } catch {}
      }
    },
    flush(controller) {
      if (!finished) {
        finished = true;
        for (const t of tools.values()) {
          const idx = toolIdx++;
          emit(controller, {
            tool_calls: [{ index: idx, id: t.id, type: "function", function: { name: t.name, arguments: t.args || "{}" } }],
          });
        }
        emit(controller, {}, tools.size > 0 ? "tool_calls" : "stop", usage || undefined);
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      }
    },
  });
}

export async function executeKiroRequest(
  request: ChatCompletionRequest,
  env: EnvBindings,
  rawCredential: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const parsed = parseKiroCredential(rawCredential);
  const { accessToken, profileArn } = await getValidKiroAccessToken(rawCredential, env);
  const region = parsed.region || "us-east-1";
  const isApiKey = parsed.authMethod === "api_key";
  const machineId = crypto.createHash("sha256").update(rawCredential || "kiro").digest("hex");

  const urls = overrideBaseUrl
    ? [overrideBaseUrl]
    : [
        `https://q.${region}.amazonaws.com/`,
        `https://codewhisperer.${region}.amazonaws.com/`,
        "https://runtime.us-east-1.kiro.dev/generateAssistantResponse",
      ];

  const payload = JSON.stringify(buildKiroPayload(request, modelName, profileArn));
  let lastRes: Response | null = null;

  for (const url of urls) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "x-amz-sso-bearer": accessToken,
      "x-amzn-kiro-agent-mode": "spec",
      "x-amzn-codewhisperer-machine-id": "kiro-desktop",
      "User-Agent": `aws-sdk-js/1.0.0 ua/2.1 os/windows#10.0.26200 lang/js md/nodejs#22.21.1 api/codewhispererstreaming#1.0.0 m/E KiroIDE-1.4.154-${machineId}`,
      "x-amz-user-agent": `aws-sdk-js/1.0.0 KiroIDE-1.4.154-${machineId}`,
      "Amz-Sdk-Request": "attempt=1; max=3",
      "Amz-Sdk-Invocation-Id": crypto.randomUUID(),
    };
    if (url.includes("://codewhisperer.") || url.includes("://q.")) {
      headers["X-Amz-Target"] = "AmazonCodeWhispererStreamingService.GenerateAssistantResponse";
    }
    if (isApiKey) headers["TokenType"] = "API_KEY";
    if (profileArn) headers["x-amzn-codewhisperer-profile-arn"] = profileArn;

    const res = await fetch(url, { method: "POST", headers, body: payload, signal });
    lastRes = res;
    if (res.ok) {
      const sseStream = res.body ? res.body.pipeThrough(createKiroEventStreamToOpenAISse(modelName)) : null;
      const sseRes = new Response(sseStream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
      return request.stream ? sseRes : aggregateOpenAISseToJson(sseRes, modelName);
    }
    if (res.status !== 401 && res.status !== 403 && res.status !== 404 && res.status !== 429) {
      break;
    }
  }

  const errText = lastRes ? await lastRes.text().catch(() => "") : "Kiro request failed";
  return new Response(errText || JSON.stringify({ error: { message: "Kiro upstream error" } }), {
    status: lastRes?.status || 502,
    headers: { "Content-Type": "application/json" },
  });
}
