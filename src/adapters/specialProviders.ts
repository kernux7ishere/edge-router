import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { egressFetchWithFallback, type EgressSetting } from "@/routing/egress";
import {
  createAnthropicToOpenAITransformStream,
  formatAnthropicToOpenAIResponse,
  formatOpenAIToAnthropicRequest,
} from "./anthropic";
import { executeResponsesUpstream } from "./responses";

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
// GitHub Copilot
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
  signal?: AbortSignal,
  egressSetting?: EgressSetting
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
    const res = (
      await egressFetchWithFallback(env, "github", url, {
        method: "POST",
        headers: { ...headers, Accept: request.stream ? "text/event-stream" : "application/json" },
        body: JSON.stringify(body),
        signal,
      }, undefined, egressSetting)
    ).response;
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
  const res = (
    await egressFetchWithFallback(env, "github", chatUrl, {
      method: "POST",
      headers: { ...headers, Accept: request.stream ? "text/event-stream" : "application/json" },
      body: JSON.stringify({ ...request, model: cleanModel }),
      signal,
    }, undefined, egressSetting)
  ).response;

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
