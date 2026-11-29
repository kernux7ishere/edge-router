import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { formatGeminiSSEChunkToOpenAI, formatGeminiToOpenAI, formatOpenAIToGemini } from "./gemini";
import {
  createAnthropicToOpenAITransformStream,
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
} from "./anthropic";
import { executeResponsesUpstream } from "./responses";
import { aggregateOpenAISseToJson } from "./sseAggregate";

function parseJsonCred(raw: string): Record<string, any> {
  const trimmed = (raw || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return { accessToken: trimmed, apiKey: trimmed };
}

// ---------------------------------------------------------------------------
// 1. Gemini CLI (Cloud Code Assist v1internal)
// ---------------------------------------------------------------------------
export async function executeGeminiCliRequest(
  request: ChatCompletionRequest,
  accessToken: string,
  projectId: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cleanModel = modelName.replace(/^(gemini-cli|gc)\//, "");
  const isStream = request.stream ?? false;
  const base = (overrideBaseUrl || "https://cloudcode-pa.googleapis.com/v1internal").replace(/\/+$/, "");
  const url = `${base}:${isStream ? "streamGenerateContent?alt=sse" : "generateContent"}`;

  const geminiBody = formatOpenAIToGemini(request);
  const envelope = {
    project: projectId || undefined,
    model: cleanModel,
    request: geminiBody,
  };

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": `GeminiCLI/0.34.0/${cleanModel} (linux; x64)`,
      "X-Goog-Api-Client": "google-genai-sdk/1.41.0 gl-node/v22.19.0",
      Accept: isStream ? "text/event-stream" : "application/json",
    },
    body: JSON.stringify(envelope),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return new Response(errText || JSON.stringify({ error: { message: `Gemini CLI HTTP ${res.status}` } }), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!isStream) {
    const raw = (await res.json().catch(() => ({}))) as any;
    return new Response(JSON.stringify(formatGeminiToOpenAI(raw.response || raw, modelName)), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const transform = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const dataStr = trimmed.slice(5).trim();
        if (dataStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(dataStr);
          const sse = formatGeminiSSEChunkToOpenAI(parsed.response || parsed, modelName);
          if (sse) controller.enqueue(encoder.encode(sse));
        } catch {}
      }
    },
    flush(controller) {
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });

  return new Response(res.body ? res.body.pipeThrough(transform) : null, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
}

// ---------------------------------------------------------------------------
// 2. GitHub Copilot
// ---------------------------------------------------------------------------
export async function getCopilotToken(
  env: EnvBindings,
  githubAccessToken: string
): Promise<string> {
  const cacheKey = `copilot_tok_${githubAccessToken.slice(-16)}`;
  if (env.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) return cached;
  }

  const res = await fetch("https://api.github.com/copilot_internal/v2/token", {
    headers: {
      Authorization: `token ${githubAccessToken}`,
      "User-Agent": "GitHubCopilotChat/0.38.0",
      "Editor-Version": "vscode/1.110.0",
      "Editor-Plugin-Version": "copilot-chat/0.38.0",
      Accept: "application/json",
      "x-github-api-version": "2025-04-01",
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub Copilot token exchange failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { token?: string; expires_at?: number };
  if (!data.token) throw new Error("GitHub Copilot token missing in response");

  if (env.OMNI_CACHE) {
    const ttl = data.expires_at
      ? Math.max(60, Math.min(1800, data.expires_at - Math.floor(Date.now() / 1000) - 60))
      : 1200;
    await env.OMNI_CACHE.put(cacheKey, data.token, { expirationTtl: ttl }).catch(() => {});
  }
  return data.token;
}

export async function executeGithubCopilotRequest(
  request: ChatCompletionRequest,
  env: EnvBindings,
  rawCredential: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cred = parseJsonCred(rawCredential);
  const ghToken = cred.accessToken || cred.apiKey || "";
  const copilotToken = cred.copilotToken || (await getCopilotToken(env, ghToken));
  const cleanModel = modelName.replace(/^(github|gh)\//, "");

  const headers: Record<string, string> = {
    Authorization: `Bearer ${copilotToken}`,
    "Content-Type": "application/json",
    "copilot-integration-id": "vscode-chat",
    "editor-version": "vscode/1.110.0",
    "editor-plugin-version": "copilot-chat/0.38.0",
    "user-agent": "GitHubCopilotChat/0.38.0",
    "openai-intent": "conversation-panel",
    "x-github-api-version": "2025-04-01",
    "x-request-id": crypto.randomUUID(),
    "x-vscode-user-agent-library-version": "electron-fetch",
    "X-Initiator": "user",
    "anthropic-version": "2023-06-01",
  };

  if (/claude/i.test(cleanModel)) {
    const url = "https://api.githubcopilot.com/v1/messages";
    const body = formatOpenAIToAnthropicRequest(request, cleanModel);
    const res = await fetch(url, {
      method: "POST",
      headers: { ...headers, Accept: request.stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      return new Response(await res.text(), {
        status: res.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (!request.stream) {
      return new Response(JSON.stringify(formatAnthropicToOpenAIResponse(await res.json(), modelName)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(res.body ? res.body.pipeThrough(createAnthropicToOpenAITransformStream(modelName)) : null, {
      status: 200,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }

  const chatUrl = overrideBaseUrl || "https://api.githubcopilot.com/chat/completions";
  const res = await fetch(chatUrl, {
    method: "POST",
    headers: { ...headers, Accept: request.stream ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ ...request, model: cleanModel }),
    signal,
  });

  if (res.status === 400 && !/gemini|claude/i.test(cleanModel)) {
    const errPeek = await res.clone().text().catch(() => "");
    if (
      errPeek.includes("not accessible via the /chat/completions endpoint") ||
      errPeek.includes("The requested model is not supported")
    ) {
      return executeResponsesUpstream({
        url: "https://api.githubcopilot.com/responses",
        headers,
        request,
        modelName: cleanModel,
        forceStream: true,
        signal,
      });
    }
  }

  if (request.stream && res.ok) {
    return new Response(res.body, {
      status: res.status,
      headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    });
  }
  return new Response(await res.text(), {
    status: res.status,
    headers: { "Content-Type": res.headers.get("Content-Type") || "application/json" },
  });
}

// ---------------------------------------------------------------------------
// 3. Command Code (AI SDK v5 NDJSON)
// ---------------------------------------------------------------------------
export async function executeCommandCodeRequest(
  request: ChatCompletionRequest,
  apiKey: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cleanModel = modelName.replace(/^(commandcode|cmc)\//, "");
  const url = overrideBaseUrl || "https://api.commandcode.ai/alpha/generate";
  const sessionId = crypto.randomUUID();

  const systemParts: string[] = [];
  const messages: any[] = [];
  const toolIdToName = new Map<string, string>();
  for (const m of request.messages || []) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc.id && tc.function?.name) toolIdToName.set(tc.id, tc.function.name);
      }
    }
  }

  for (const m of request.messages || []) {
    if (m.role === "system" || (m.role as string) === "developer") {
      const txt = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      if (txt.trim()) systemParts.push(txt.trim());
      continue;
    }
    if (m.role === "tool") {
      const val = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: m.tool_call_id || "call",
            toolName: m.name || toolIdToName.get(m.tool_call_id || "") || "unknown",
            output: { type: (m as any).is_error ? "error-text" : "text", value: val },
          },
        ],
      });
      continue;
    }
    if (m.role === "assistant") {
      const blocks: any[] = [];
      if (typeof m.content === "string" && m.content) blocks.push({ type: "text", text: m.content });
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          let input = {};
          try {
            input = JSON.parse(tc.function?.arguments || "{}");
          } catch {}
          blocks.push({
            type: "tool-call",
            toolCallId: tc.id || crypto.randomUUID(),
            toolName: tc.function?.name || "tool",
            input,
          });
        }
      }
      messages.push({ role: "assistant", content: blocks.length ? blocks : [{ type: "text", text: "" }] });
      continue;
    }
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? (m.content as any[]).map((p) => p?.text || "").join("\n")
          : "";
    messages.push({ role: "user", content: [{ type: "text", text }] });
  }

  const params: Record<string, unknown> = {
    messages,
    stream: true,
    maxOutputTokens: request.max_tokens ?? request.max_completion_tokens ?? 16384,
  };
  if (systemParts.length > 0) params.system = systemParts.join("\n\n");
  if (request.temperature !== undefined) params.temperature = request.temperature;
  if (request.top_p !== undefined) params.topP = request.top_p;
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    params.tools = request.tools.map((t: any) => {
      const fn = t.function ?? t;
      return {
        name: fn.name,
        description: fn.description || "",
        input_schema: fn.parameters || { type: "object", properties: {} },
      };
    });
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "User-Agent": "cli",
      "x-command-code-version": "1.88.5",
      "x-cli-environment": "production",
      "x-cli-surface": "cli",
      "x-taste-learning": "false",
      "x-project-slug": "edgerouter",
      "x-session-id": sessionId,
      Accept: "text/event-stream",
    },
    body: JSON.stringify({ model: cleanModel, params, threadId: sessionId }),
    signal,
  });

  if (!res.ok) {
    return new Response(await res.text(), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  let chunkIdx = 0;
  let toolIdx = 0;
  const toolMap = new Map<string, number>();
  let finishSent = false;

  const emit = (controller: TransformStreamDefaultController, delta: Record<string, unknown>, finishReason: string | null = null, usage?: any) => {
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
          ...(usage ? { usage } : {}),
        })}\n\n`
      )
    );
  };

  const processLine = (line: string, controller: TransformStreamDefaultController) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const jsonStr = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : trimmed;
    if (!jsonStr || jsonStr === "[DONE]") return;
    let ev: any;
    try {
      ev = JSON.parse(jsonStr);
    } catch {
      return;
    }
    if (ev.type === "text-delta" && (ev.text || ev.delta)) {
      emit(controller, { content: ev.text || ev.delta });
    } else if (ev.type === "reasoning-delta" && ev.text) {
      emit(controller, { reasoning_content: ev.text });
    } else if (ev.type === "tool-input-start") {
      const tid = ev.id || ev.toolCallId || `call_${toolIdx}`;
      const idx = toolIdx++;
      toolMap.set(tid, idx);
      emit(controller, {
        tool_calls: [{ index: idx, id: tid, type: "function", function: { name: ev.toolName || "", arguments: "" } }],
      });
    } else if (ev.type === "tool-input-delta") {
      const idx = toolMap.get(ev.id || ev.toolCallId);
      if (idx !== undefined) {
        emit(controller, { tool_calls: [{ index: idx, function: { arguments: ev.delta || ev.inputTextDelta || "" } }] });
      }
    } else if (ev.type === "tool-call" && !toolMap.has(ev.toolCallId)) {
      const idx = toolIdx++;
      toolMap.set(ev.toolCallId, idx);
      emit(controller, {
        tool_calls: [
          {
            index: idx,
            id: ev.toolCallId,
            type: "function",
            function: {
              name: ev.toolName || "",
              arguments: typeof ev.input === "string" ? ev.input : JSON.stringify(ev.input ?? {}),
            },
          },
        ],
      });
    } else if (ev.type === "finish-step" || ev.type === "finish") {
      if (!finishSent) {
        finishSent = true;
        const u = ev.usage || ev.totalUsage;
        const usage = u
          ? {
              prompt_tokens: Number(u.inputTokens ?? u.promptTokens ?? 0) || 0,
              completion_tokens: Number(u.outputTokens ?? u.completionTokens ?? 0) || 0,
              total_tokens: (Number(u.inputTokens ?? 0) || 0) + (Number(u.outputTokens ?? 0) || 0),
            }
          : undefined;
        emit(controller, {}, toolIdx > 0 ? "tool_calls" : "stop", usage);
      }
    } else if (ev.type === "error") {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: ev.error?.message || ev.message || "CommandCode error" } })}\n\n`));
    }
  };

  const transform = new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) processLine(line, controller);
    },
    flush(controller) {
      if (buffer.trim()) processLine(buffer, controller);
      if (!finishSent) emit(controller, {}, toolIdx > 0 ? "tool_calls" : "stop");
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });

  const sseRes = new Response(res.body ? res.body.pipeThrough(transform) : null, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
  return request.stream ? sseRes : aggregateOpenAISseToJson(sseRes, modelName);
}

// ---------------------------------------------------------------------------
// 4. Trae (SOLO remote agent API)
// ---------------------------------------------------------------------------
export async function executeTraeRequest(
  request: ChatCompletionRequest,
  rawCredential: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cred = parseJsonCred(rawCredential);
  const token = cred.accessToken || cred.apiKey || "";
  const psd = cred.providerSpecificData || cred;
  const base = (overrideBaseUrl || "https://core-normal.trae.ai/api/remote/v1").replace(/\/+$/, "");
  const cleanModel = modelName.replace(/^(trae|tr)\//, "");

  const parts: string[] = [];
  for (const m of request.messages || []) {
    const txt =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? (m.content as any[]).map((p) => p?.text || "").join("")
          : "";
    if (m.role === "system") parts.push(`[System]\n${txt}`);
    else if (m.role === "assistant") parts.push(`[Assistant]\n${txt}`);
    else parts.push(txt);
  }
  const query = JSON.stringify([{ type: "text", data: { content: parts.join("\n\n") } }]);
  const lower = cleanModel.toLowerCase();
  const mode = lower === "work" || lower === "auto-work" ? "work" : "code";
  const strategy = !lower || lower === "auto" || mode === "work" ? "auto" : "manual";

  const headers: Record<string, string> = {
    Authorization: `Cloud-IDE-JWT ${token}`,
    "Content-Type": "application/json",
    "X-Trae-Client-Type": "web",
    "X-Preferenced-Language": psd.appLanguage || "en",
    "x-user-region": psd.userRegion || "US",
    Referer: "https://solo.trae.ai/",
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
  };

  const createRes = await fetch(`${base}/chat_sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mode,
      environment_id: "default",
      initial_message: {
        chat_session_id: "",
        content: [],
        query,
        model_name: strategy === "auto" ? "" : cleanModel,
        agent_type: "solo_agent_remote",
        model_selection_strategy: strategy,
        common_params: JSON.stringify({
          language: "en-us",
          app_language: psd.appLanguage || "en",
          quality: "stable",
          app_version: psd.appVersion || "1.0.0.1229",
          web_id: psd.webId || "",
          user_identity: psd.userIdentity || "Free",
          is_freshman: "0",
          biz_user_id: psd.bizUserId || "",
          user_unique_id: psd.userUniqueId || "",
          scope: psd.scope || "marscode-us",
          tenant: psd.tenant || "marscode",
          region: psd.region || "US-East",
          aiRegion: psd.aiRegion || psd.region || "US-East",
          is_privacy_mode: 0,
          privacy_mode: "off",
          solo_chat_mode: mode,
        }),
      },
      env: "remote",
      auto_create_project: false,
      origin: "web",
    }),
    signal,
  });

  if (!createRes.ok) {
    return new Response(await createRes.text(), {
      status: createRes.status,
      headers: { "Content-Type": "application/json" },
    });
  }
  const sessionJson = (await createRes.json()) as any;
  if (sessionJson?.code !== 0 || !sessionJson?.data?.chat_session_id) {
    return new Response(JSON.stringify({ error: { message: `Trae session error: ${JSON.stringify(sessionJson)}` } }), {
      status: 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  const eventsUrl = `${base}/chat_sessions/${sessionJson.data.chat_session_id}/events?reply_to_message_id=${encodeURIComponent(sessionJson.data.message_id)}`;
  const evRes = await fetch(eventsUrl, {
    method: "GET",
    headers: { ...headers, Accept: "text/event-stream" },
    signal,
  });
  if (!evRes.ok || !evRes.body) {
    return new Response(await evRes.text().catch(() => "Trae events failed"), {
      status: evRes.status || 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const id = `chatcmpl-trae-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const order: string[] = [];
  const thoughts: Record<string, string> = {};
  let sent = 0;
  let buffer = "";
  let currentEv = "";
  let usage: any = null;
  let started = false;

  const transform = new TransformStream({
    transform(chunk, controller) {
      if (!started) {
        started = true;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              id,
              object: "chat.completion.chunk",
              created,
              model: modelName,
              choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
            })}\n\n`
          )
        );
      }
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, "");
        if (line.startsWith("event:")) currentEv = line.slice(6).trim();
        else if (line.startsWith("data:")) {
          try {
            const data = JSON.parse(line.slice(5).trim());
            if (currentEv === "token_usage") usage = data;
            else if (currentEv === "plan_item" && data.id) {
              if (!(data.id in thoughts)) order.push(data.id);
              const t = data.thought || "";
              if (t.length >= (thoughts[data.id] || "").length) thoughts[data.id] = t;
              const full = order.map((k) => thoughts[k]).join("");
              const piece = full.slice(sent);
              sent = full.length;
              if (piece) {
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify({
                      id,
                      object: "chat.completion.chunk",
                      created,
                      model: modelName,
                      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
                    })}\n\n`
                  )
                );
              }
            }
          } catch {}
        } else if (line === "") currentEv = "";
      }
    },
    flush(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            id,
            object: "chat.completion.chunk",
            created,
            model: modelName,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...(usage
              ? {
                  usage: {
                    prompt_tokens: usage.prompt_tokens || 0,
                    completion_tokens: usage.completion_tokens || 0,
                    total_tokens: usage.total_tokens || 0,
                  },
                }
              : {}),
          })}\n\n`
        )
      );
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });

  const sseRes = new Response(evRes.body.pipeThrough(transform), {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
  return request.stream ? sseRes : aggregateOpenAISseToJson(sseRes, modelName);
}

// ---------------------------------------------------------------------------
// 5. Zed Hosted (cloud.zed.dev/completions)
// ---------------------------------------------------------------------------
export async function getZedLlmToken(
  env: EnvBindings,
  cred: Record<string, any>
): Promise<string> {
  const userId = cred.userId || cred.providerSpecificData?.userId;
  const accessToken = cred.accessToken || cred.apiKey;
  const systemId = cred.systemId || cred.providerSpecificData?.systemId || "";
  let orgId = cred.organizationId || cred.providerSpecificData?.organizationId || "";
  if (!userId || !accessToken) throw new Error("Zed credential missing userId or accessToken");

  const cacheKey = `zed_llm_${userId}_${accessToken.slice(-12)}`;
  if (env.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) return cached;
  }

  const authHeader = `${userId} ${accessToken}`;
  const baseHeaders: Record<string, string> = {
    Authorization: authHeader,
    Accept: "application/json",
    ...(systemId ? { "x-zed-system-id": systemId } : {}),
  };

  if (!orgId) {
    const meRes = await fetch("https://cloud.zed.dev/client/users/me", { headers: baseHeaders });
    if (meRes.ok) {
      const me = (await meRes.json()) as any;
      orgId =
        me?.default_organization_id ||
        me?.organizations?.find((o: any) => o?.is_personal)?.id ||
        me?.organizations?.[0]?.id ||
        "";
    }
  }
  if (!orgId) throw new Error("Zed organization_id not found");

  const tokRes = await fetch("https://cloud.zed.dev/client/llm_tokens", {
    method: "POST",
    headers: { ...baseHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ organization_id: orgId }),
  });
  if (!tokRes.ok) {
    throw new Error(`Zed LLM token exchange failed (${tokRes.status}): ${await tokRes.text()}`);
  }
  const tokData = (await tokRes.json()) as { token?: string };
  if (!tokData.token) throw new Error("Zed LLM token missing");

  if (env.OMNI_CACHE) {
    await env.OMNI_CACHE.put(cacheKey, tokData.token, { expirationTtl: 2400 }).catch(() => {});
  }
  return tokData.token;
}

export async function executeZedRequest(
  request: ChatCompletionRequest,
  env: EnvBindings,
  rawCredential: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cred = parseJsonCred(rawCredential);
  const llmToken = await getZedLlmToken(env, cred);
  const cleanModel = modelName.replace(/^(zed|zd)\//, "");
  const lower = cleanModel.toLowerCase();

  const zedProvider = lower.includes("claude")
    ? "anthropic"
    : lower.includes("gemini")
      ? "google"
      : lower.includes("grok") || lower.includes("xai")
        ? "x_ai"
        : "open_ai";

  let providerRequest: Record<string, unknown>;
  if (zedProvider === "anthropic") {
    providerRequest = formatOpenAIToAnthropicRequest({ ...request, stream: true }, cleanModel);
  } else if (zedProvider === "google") {
    providerRequest = formatOpenAIToGemini({ ...request, stream: true });
  } else {
    providerRequest = { ...request, model: cleanModel, stream: true };
  }

  const url = overrideBaseUrl || "https://cloud.zed.dev/completions";
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llmToken}`,
      "x-zed-client-supports-status-messages": "true",
      "x-zed-client-supports-stream-ended-request-completion-status": "true",
      "x-zed-client-supports-x-ai": "true",
    },
    body: JSON.stringify({
      thread_id: crypto.randomUUID(),
      prompt_id: crypto.randomUUID(),
      provider: zedProvider,
      model: cleanModel,
      provider_request: providerRequest,
    }),
    signal,
  });

  if (!res.ok || !res.body) {
    return new Response(await res.text().catch(() => "Zed error"), {
      status: res.status || 502,
      headers: { "Content-Type": "application/json" },
    });
  }

  // Unwrap Zed NDJSON {"event": ...} into raw provider SSE/JSON lines
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let buffer = "";
  const unwrapStream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line || line === "[DONE]") continue;
        const jsonStr = line.startsWith("data:") ? line.slice(5).trim() : line;
        if (!jsonStr || jsonStr === "[DONE]") continue;
        try {
          const parsed = JSON.parse(jsonStr);
          const ev = parsed.event ?? parsed;
          if (ev && typeof ev === "object" && !parsed.status) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
          }
        } catch {}
      }
    },
    flush(controller) {
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    },
  });

  let sseStream: ReadableStream<Uint8Array> = res.body.pipeThrough(unwrapStream);
  if (zedProvider === "anthropic") {
    sseStream = sseStream.pipeThrough(createAnthropicToOpenAITransformStream(modelName));
  } else if (zedProvider === "google") {
    let gBuf = "";
    sseStream = sseStream.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          gBuf += decoder.decode(chunk, { stream: true });
          const lines = gBuf.split("\n");
          gBuf = lines.pop() ?? "";
          for (const l of lines) {
            const t = l.trim();
            if (!t.startsWith("data:")) continue;
            const d = t.slice(5).trim();
            if (d === "[DONE]") continue;
            try {
              const sse = formatGeminiSSEChunkToOpenAI(JSON.parse(d), modelName);
              if (sse) controller.enqueue(encoder.encode(sse));
            } catch {}
          }
        },
        flush(controller) {
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        },
      })
    );
  }

  const sseRes = new Response(sseStream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
  });
  return request.stream ? sseRes : aggregateOpenAISseToJson(sseRes, modelName);
}
