import type { ChatCompletionRequest } from "@/types/openai";
import type { EnvBindings } from "@/types/provider";
import { formatGeminiSSEChunkToOpenAI, formatGeminiToOpenAI, formatOpenAIToGemini } from "./gemini";

interface VertexServiceAccount {
  type: "service_account";
  client_email: string;
  private_key: string;
  project_id: string;
  location?: string;
}

interface VertexAdcUser {
  type: "authorized_user";
  client_id: string;
  client_secret: string;
  refresh_token: string;
  quota_project_id?: string;
  location?: string;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function mintVertexServiceAccountToken(
  sa: VertexServiceAccount,
  env?: EnvBindings
): Promise<string> {
  const cacheKey = `vertex_sa_${sa.client_email}`;
  if (env?.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) return cached;
  }

  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  );
  const signingInput = `${header}.${claim}`;

  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToArrayBuffer(sa.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );
  const assertion = `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    throw new Error(`Vertex SA token mint failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  if (env?.OMNI_CACHE && data.access_token) {
    await env.OMNI_CACHE.put(cacheKey, data.access_token, {
      expirationTtl: Math.max(60, (data.expires_in || 3600) - 300),
    }).catch(() => {});
  }
  return data.access_token;
}

async function refreshVertexAdcToken(adc: VertexAdcUser, env?: EnvBindings): Promise<string> {
  const cacheKey = `vertex_adc_${adc.client_id.slice(0, 16)}`;
  if (env?.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) return cached;
  }
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: adc.client_id,
      client_secret: adc.client_secret,
      refresh_token: adc.refresh_token,
    }),
  });
  if (!res.ok) {
    throw new Error(`Vertex ADC refresh failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { access_token: string; expires_in?: number };
  if (env?.OMNI_CACHE && data.access_token) {
    await env.OMNI_CACHE.put(cacheKey, data.access_token, {
      expirationTtl: Math.max(60, (data.expires_in || 3600) - 300),
    }).catch(() => {});
  }
  return data.access_token;
}

export async function resolveVertexAuth(
  rawCredential: string,
  env?: EnvBindings
): Promise<{ accessToken?: string; apiKey?: string; projectId?: string; location?: string }> {
  const trimmed = (rawCredential || "").trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.type === "service_account" && parsed.client_email && parsed.private_key) {
        const accessToken = await mintVertexServiceAccountToken(parsed, env);
        return { accessToken, projectId: parsed.project_id, location: parsed.location };
      }
      if (parsed.type === "authorized_user" && parsed.refresh_token) {
        const accessToken = await refreshVertexAdcToken(parsed, env);
        return { accessToken, projectId: parsed.quota_project_id || parsed.project_id, location: parsed.location };
      }
      if (parsed.apiKey || parsed.accessToken) {
        return {
          accessToken: parsed.accessToken,
          apiKey: parsed.apiKey,
          projectId: parsed.projectId || parsed.project_id,
          location: parsed.location,
        };
      }
    } catch (err) {
      throw err;
    }
  }
  return { apiKey: trimmed };
}

export async function executeVertexRequest(
  request: ChatCompletionRequest,
  providerId: "vertex" | "vertex-partner",
  env: EnvBindings,
  rawCredential: string,
  modelName: string,
  overrideBaseUrl?: string,
  signal?: AbortSignal
): Promise<Response> {
  const cleanModel = modelName.replace(/^(vertex-partner|vertex|vxp|vx)\//, "");
  const auth = await resolveVertexAuth(rawCredential, env);
  const base = (overrideBaseUrl || "https://aiplatform.googleapis.com").replace(/\/+$/, "");
  const isStream = request.stream ?? false;

  if (providerId === "vertex-partner") {
    if (!auth.projectId) {
      throw new Error("Vertex Partner requires a GCP project_id (use Service Account JSON or JSON credential with projectId).");
    }
    let url = `${base}/v1/projects/${auth.projectId}/locations/global/endpoints/openapi/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (auth.accessToken) headers["Authorization"] = `Bearer ${auth.accessToken}`;
    else if (auth.apiKey) url += `?key=${encodeURIComponent(auth.apiKey)}`;

    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...request, model: cleanModel }),
      signal,
    });
    if (isStream && res.ok) {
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

  const action = isStream ? "streamGenerateContent" : "generateContent";
  const defaultLoc = cleanModel.includes("argon") ? "global" : "us-central1";
  const location = auth.location || defaultLoc;
  let url = auth.projectId
    ? `${base}/v1/projects/${auth.projectId}/locations/${location}/publishers/google/models/${cleanModel}:${action}`
    : `${base}/v1/publishers/google/models/${cleanModel}:${action}`;
  if (isStream) url += "?alt=sse";
  if (!auth.accessToken && auth.apiKey) {
    url += isStream ? `&key=${encodeURIComponent(auth.apiKey)}` : `?key=${encodeURIComponent(auth.apiKey)}`;
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (auth.accessToken) headers["Authorization"] = `Bearer ${auth.accessToken}`;
  if (isStream) headers["Accept"] = "text/event-stream";

  const geminiBody = formatOpenAIToGemini(request);
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(geminiBody),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    return new Response(errText || JSON.stringify({ error: { message: `Vertex HTTP ${res.status}` } }), {
      status: res.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!isStream) {
    const json = await res.json().catch(() => ({}));
    return new Response(JSON.stringify(formatGeminiToOpenAI(json, modelName)), {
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
          const sse = formatGeminiSSEChunkToOpenAI(JSON.parse(dataStr), modelName);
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
