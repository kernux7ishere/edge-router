// Unified upstream model discovery pipeline with catalog fallbacks.

import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import {
  antigravityFetch,
  resolveAntigravityEgress,
  type AntigravityEgress,
} from "@/config/antigravityEgress";
import { getStaticCatalog } from "@/config/modelRegistry";
import {
  GEMINI_NATIVE_BASE_URL,
  GEMINI_OPENAI_COMPAT_BASE_URL,
  buildModelsUrl,
  extractModelIds,
  isGoogleAiStudioKey,
  normalizeProviderId,
  resolveGeminiSurface,
  stripTrailingSlashes,
} from "@/config/providerAliases";
import { proxiedFetch } from "@/config/upstreamProxy";
import type { EnvBindings } from "@/types/provider";

export { GEMINI_NATIVE_BASE_URL, GEMINI_OPENAI_COMPAT_BASE_URL };

export type DiscoveryResult = {
  models: string[];
  error: string | null;
  source: "upstream" | "catalog";
  attempts?: string[];
  discoverySupported: boolean;
};

export type DiscoverCredentials = {
  apiKey?: string;
  baseUrl?: string;
  authType?: string;
  headerName?: string;
  protocol?: string;
  env?: EnvBindings;
  proxyUrl?: string;
  upstreamProxyUrl?: string;
};

const AGY_DISCOVERY_HOSTS: readonly string[] = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];

const INTERNAL_AGY_PREFIX_RE = /^(?:tab_|chat_)/i;
const MODELS_PREFIX_RE = /^models\//;
const OPENAI_COMPAT_TAIL_RE = /\/openai(?:\/v\d+)?$/i;
const OLLAMA_API_TAIL_RE = /\/api\/(?:chat|generate|tags)$/i;
const CHAT_PATH_TAIL_RE = /\/(?:v1\/)?chat\/completions$/i;
const COLLAPSE_WS_RE = /\s+/g;

function catalogFallback(
  providerId: string,
  error: string | null,
  discoverySupported = true,
  attempts?: string[],
): DiscoveryResult {
  return {
    models: getStaticCatalog(providerId),
    error,
    source: "catalog",
    discoverySupported,
    ...(attempts ? { attempts } : {}),
  };
}

function upstreamSuccess(models: string[], attempts?: string[]): DiscoveryResult {
  return {
    models,
    error: null,
    source: "upstream",
    discoverySupported: true,
    ...(attempts ? { attempts } : {}),
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  transport?: (u: string, i: RequestInit) => Promise<Response>,
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const reqInit: RequestInit = { ...init, signal: ac.signal };
    return transport ? await transport(url, reqInit) : await fetch(url, reqInit);
  } finally {
    clearTimeout(timer);
  }
}

async function runSimpleJsonDiscovery(opts: {
  providerId: string;
  catalogId?: string;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  label: string;
  proxyUrl?: string;
  upstreamProxyUrl?: string;
  emptyError?: string;
  statusError?: (status: number, body?: any) => string;
  transform?: (ids: string[]) => string[];
}): Promise<DiscoveryResult> {
  const catId = opts.catalogId ?? opts.providerId;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs);

  try {
    const init: RequestInit = { headers: opts.headers, signal: ac.signal };
    const res =
      opts.proxyUrl || opts.upstreamProxyUrl
        ? await proxiedFetch(opts.url, init, opts.proxyUrl, opts.upstreamProxyUrl)
        : await fetch(opts.url, init);

    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      const msg = opts.statusError ? opts.statusError(res.status, errBody) : `${opts.label} HTTP ${res.status}`;
      return catalogFallback(catId, msg, true, [`${opts.url} HTTP ${res.status}`]);
    }

    const json = await res.json().catch(() => ({}));
    let ids = extractModelIds(json);
    if (opts.transform) ids = opts.transform(ids);

    if (ids.length > 0) {
      return upstreamSuccess(ids, [`${opts.url} HTTP ${res.status} (${ids.length} models)`]);
    }
    return catalogFallback(
      catId,
      opts.emptyError ??
        (opts.statusError ? opts.statusError(res.status, json) : `${opts.label} HTTP ${res.status}`),
      true,
      [`${opts.url} HTTP ${res.status} (0 models)`],
    );
  } catch (err: any) {
    const isTimeout = err?.name === "AbortError" || err?.name === "TimeoutError";
    const msg = isTimeout
      ? `Timeout querying ${opts.label} (${Math.round(opts.timeoutMs / 1000)}s)`
      : err?.message || String(err);
    return catalogFallback(catId, msg, true, [`${opts.url} failed`]);
  } finally {
    clearTimeout(timer);
  }
}

function rankAntigravityModels(ids: string[], payload: any): string[] {
  const modelsMap =
    payload?.models && typeof payload.models === "object" && !Array.isArray(payload.models)
      ? (payload.models as Record<string, any>)
      : null;

  const isPublic = (id: string) =>
    !INTERNAL_AGY_PREFIX_RE.test(id) && !(modelsMap && modelsMap[id]?.isInternal === true);

  const available = new Set<string>();
  for (let i = 0; i < ids.length; i++) {
    if (isPublic(ids[i])) available.add(ids[i]);
  }

  const ordered: string[] = [];
  const added = new Set<string>();
  const appendIfValid = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const clean = raw.replace(MODELS_PREFIX_RE, "");
    if (!available.has(clean) || added.has(clean)) return;
    added.add(clean);
    ordered.push(clean);
  };

  const sorts: any[] = Array.isArray(payload?.agentModelSorts) ? payload.agentModelSorts : [];
  const prioritized = [
    ...sorts.filter((s) => String(s?.displayName || "").toLowerCase() === "recommended"),
    ...sorts.filter((s) => String(s?.displayName || "").toLowerCase() !== "recommended"),
  ];

  for (const sort of prioritized) {
    for (const group of sort?.groups || []) {
      for (const modelId of group?.modelIds || []) appendIfValid(modelId);
    }
  }

  appendIfValid(payload?.defaultAgentModelId);
  for (const id of Array.from(available).sort()) appendIfValid(id);
  return ordered;
}

function unwrapAntigravityPayload(json: any): any {
  const nested = json?.response;
  if (nested && typeof nested === "object" && (nested.models || nested.availableModels || nested.available_models)) {
    return nested;
  }
  return json;
}

export async function fetchAntigravityAvailableModels(
  accessToken: string,
  projectId?: string,
  timeoutMs = 8_000,
  overrideBaseUrl?: string,
  egress?: AntigravityEgress,
): Promise<DiscoveryResult> {
  if (!accessToken) {
    return catalogFallback("antigravity", "Antigravity access token missing", true, []);
  }

  const project = (projectId || "").trim();
  const body = JSON.stringify(project ? { project } : {});
  const attempts: string[] = [];
  let lastError: string | null = null;

  const hosts = overrideBaseUrl?.trim()
    ? Array.from(new Set([stripTrailingSlashes(overrideBaseUrl), ...AGY_DISCOVERY_HOSTS]))
    : AGY_DISCOVERY_HOSTS;

  for (const host of hosts) {
    const shortHost = host.replace("https://", "");
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const url = host + ANTIGRAVITY_PUBLIC_CONFIG.fetchAvailableModelsPath;
      const init: RequestInit = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
        },
        body,
        signal: ac.signal,
      };
      const res = egress ? await antigravityFetch(url, init, egress) : await fetch(url, init);
      const rawBody = await res.text().catch(() => "");

      if (!res.ok) {
        const snippet = rawBody.replace(COLLAPSE_WS_RE, " ").slice(0, 140);
        attempts.push(`${shortHost} HTTP ${res.status}${snippet ? ` — ${snippet}` : ""}`);
        lastError = `Cloud Code Assist HTTP ${res.status} (${shortHost})`;
        continue;
      }

      let parsed: any;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        attempts.push(`${shortHost} HTTP 200 non-JSON response: ${rawBody.replace(COLLAPSE_WS_RE, " ").slice(0, 120)}`);
        lastError = "Cloud Code Assist returned a non-JSON response";
        continue;
      }

      const payload = unwrapAntigravityPayload(parsed);
      const rawIds = extractModelIds(payload);
      if (rawIds.length > 0) {
        return upstreamSuccess(rankAntigravityModels(rawIds, payload), attempts);
      }

      attempts.push(`${shortHost} HTTP 200 with no models`);
      lastError = "Cloud Code Assist returned no models";
    } catch (err: any) {
      const isTimeout = err?.name === "AbortError";
      const detail = isTimeout ? `timeout ${timeoutMs}ms` : err?.message || String(err);
      attempts.push(`${shortHost} failed — ${detail}`);
      lastError = isTimeout ? `Timeout querying Cloud Code Assist (${timeoutMs}ms)` : detail;
    } finally {
      clearTimeout(timer);
    }
  }

  return catalogFallback("antigravity", lastError || "Antigravity discovery failed", true, attempts);
}

export async function fetchGeminiOpenAICompatModels(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 8_000,
  proxyUrl?: string,
  upstreamProxyUrl?: string,
): Promise<DiscoveryResult> {
  const url = buildModelsUrl(baseUrl || GEMINI_OPENAI_COMPAT_BASE_URL);
  return runSimpleJsonDiscovery({
    providerId: "gemini",
    url,
    headers: {
      Accept: "application/json",
      Authorization: apiKey ? `Bearer ${apiKey}` : "",
    },
    timeoutMs,
    label: url,
    proxyUrl,
    upstreamProxyUrl,
    emptyError: "OpenAI-compat response returned no models",
    statusError: (status, errJson) => errJson?.error?.message || `Google OpenAI-compat HTTP ${status}`,
  });
}

export function ollamaTagsUrl(baseUrl: string): string {
  const trimmed = stripTrailingSlashes(baseUrl);
  if (!trimmed) return "https://ollama.com/api/tags";
  const root = stripTrailingSlashes(
    trimmed.replace(OLLAMA_API_TAIL_RE, "").replace(CHAT_PATH_TAIL_RE, ""),
  );
  return `${root}/api/tags`;
}

export async function discoverModels(
  providerId: string,
  credentials: DiscoverCredentials = {},
  timeoutMs = 8_000,
): Promise<DiscoveryResult> {
  const id = normalizeProviderId(providerId);
  const apiKey = credentials.apiKey?.trim() || "";
  const baseUrl = stripTrailingSlashes(credentials.baseUrl || "");
  const proxyUrl = credentials.proxyUrl?.trim() || "";
  const upstreamProxyUrl = credentials.upstreamProxyUrl?.trim() || "";

  // Native static-only binding
  if (id === "cloudflare-ai" || baseUrl === "workers-ai") {
    return catalogFallback("cloudflare-ai", null, false, [
      "Cloudflare Workers AI uses native models from the env.AI binding.",
    ]);
  }

  // Ollama (/api/tags)
  if (id === "ollama") {
    return runSimpleJsonDiscovery({
      providerId: "ollama",
      url: ollamaTagsUrl(baseUrl),
      headers: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      timeoutMs,
      label: "Ollama",
    });
  }

  // GitHub Copilot
  if (id === "github" && apiKey) {
    try {
      const [{ parseStoredOAuthCredential }, { getCopilotToken }] = await Promise.all([
        import("@/oauth/config"),
        import("@/adapters/specialProviders"),
      ]);
      const parsed = parseStoredOAuthCredential(apiKey);
      const ghTok = parsed?.accessToken || parsed?.apiKey || apiKey;
      const copilotTok = credentials.env ? await getCopilotToken(credentials.env, ghTok) : ghTok;
      const res = await fetchWithTimeout(
        "https://api.githubcopilot.com/models",
        {
          headers: {
            Authorization: `Bearer ${copilotTok}`,
            Accept: "application/json",
            "copilot-integration-id": "vscode-chat",
            "editor-version": "vscode/1.110.0",
            "editor-plugin-version": "copilot-chat/0.38.0",
            "user-agent": "GitHubCopilotChat/0.38.0",
          },
        },
        timeoutMs,
      );
      if (res.ok) {
        const models = extractModelIds(await res.json().catch(() => ({})));
        if (models.length > 0) return upstreamSuccess(models);
      }
    } catch {
      // Fall through to generic / catalog path
    }
  }

  // Antigravity (Google Cloud Code Assist)
  if (id === "antigravity") {
    let accessToken = "";
    let projectId = "";
    const agyEgress = credentials.env ? resolveAntigravityEgress(credentials.env, apiKey) : undefined;

    if (credentials.env) {
      try {
        const { getValidAntigravityAccessToken, discoverCompanionProject } = await import("@/oauth/antigravity");
        const auth = await getValidAntigravityAccessToken(credentials.env, undefined, agyEgress).catch(() => null);
        if (auth?.accessToken) {
          accessToken = auth.accessToken;
          projectId = auth.projectId || (await discoverCompanionProject(accessToken, agyEgress).catch(() => ""));
        }
      } catch {
        // Fall through to direct token check
      }
    }

    if (!accessToken && apiKey && !isGoogleAiStudioKey(apiKey)) {
      accessToken = apiKey;
    }

    if (!accessToken) {
      return catalogFallback(
        "antigravity",
        "Antigravity: OAuth login pending. Connect a Google account in the Antigravity OAuth section.",
        true,
        ["No active OAuth token found"],
      );
    }

    const primary = await fetchAntigravityAvailableModels(accessToken, projectId, timeoutMs, baseUrl, agyEgress);
    if (primary.source === "catalog" && credentials.env && apiKey && accessToken === apiKey) {
      try {
        const { getValidAntigravityAccessToken, discoverCompanionProject } = await import("@/oauth/antigravity");
        const auth = await getValidAntigravityAccessToken(credentials.env, undefined, agyEgress).catch(() => null);
        if (auth?.accessToken && auth.accessToken !== accessToken) {
          const fallbackPid =
            auth.projectId || (await discoverCompanionProject(auth.accessToken, agyEgress).catch(() => ""));
          return fetchAntigravityAvailableModels(auth.accessToken, fallbackPid, timeoutMs, baseUrl, agyEgress);
        }
      } catch {
        // Keep primary result
      }
    }
    return primary;
  }

  // Google Gemini (AI Studio)
  if (id === "gemini") {
    if (!apiKey) {
      return catalogFallback("gemini", "Official Gemini catalog loaded. Add an API key to sync account models.");
    }

    const requestedBase = baseUrl || GEMINI_NATIVE_BASE_URL;
    const useCompat = resolveGeminiSurface(requestedBase, apiKey) === "openai";
    const effectiveBase =
      useCompat && !OPENAI_COMPAT_TAIL_RE.test(requestedBase)
        ? GEMINI_OPENAI_COMPAT_BASE_URL
        : requestedBase;

    if (useCompat) {
      return fetchGeminiOpenAICompatModels(effectiveBase, apiKey, timeoutMs, proxyUrl, upstreamProxyUrl);
    }

    const nativeResult = await runSimpleJsonDiscovery({
      providerId: "gemini",
      url: `${effectiveBase}/models?key=${encodeURIComponent(apiKey)}`,
      headers: { Accept: "application/json" },
      timeoutMs,
      label: "Gemini",
      proxyUrl,
      upstreamProxyUrl,
    });
    if (nativeResult.source === "upstream") return nativeResult;

    return fetchGeminiOpenAICompatModels(
      GEMINI_OPENAI_COMPAT_BASE_URL,
      apiKey,
      timeoutMs,
      proxyUrl,
      upstreamProxyUrl,
    );
  }

  // Pollinations.ai
  if (id === "pollinations") {
    return runSimpleJsonDiscovery({
      providerId: "pollinations",
      url: "https://gen.pollinations.ai/models",
      headers: { Accept: "application/json" },
      timeoutMs,
      label: "Pollinations",
      statusError: (status) =>
        status === 429
          ? "Pollinations: Shared Cloudflare egress queue limit reached (429). Retry shortly."
          : `Pollinations HTTP ${status}`,
    });
  }

  // OpenRouter
  if (id === "openrouter" || id === "openrouter-free") {
    return runSimpleJsonDiscovery({
      providerId: id,
      catalogId: "openrouter",
      url: "https://openrouter.ai/api/v1/models",
      headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      timeoutMs,
      label: "OpenRouter",
      transform:
        id === "openrouter-free"
          ? (ids) => {
              const free = ids.filter((m) => m.endsWith(":free"));
              return free.length > 0 ? free : ids;
            }
          : undefined,
    });
  }

  // DeepSeek
  if (id === "deepseek") {
    return runSimpleJsonDiscovery({
      providerId: "deepseek",
      url: "https://api.deepseek.com/models",
      headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      timeoutMs,
      label: "DeepSeek",
      statusError: (status) =>
        apiKey ? `DeepSeek HTTP ${status}` : "Provide a DeepSeek API key to list account models",
    });
  }

  // Generic OpenAI-compatible / Anthropic / Custom provider
  if (baseUrl) {
    const [{ getProviderConfig }, { parseStoredOAuthCredential }] = await Promise.all([
      import("@/config/providers"),
      import("@/oauth/config"),
    ]);
    const provCfg = getProviderConfig(id);
    const parsedCred = parseStoredOAuthCredential(apiKey);
    const token = parsedCred?.accessToken || parsedCred?.access_token || parsedCred?.apiKey || apiKey;

    const headers: Record<string, string> = { Accept: "application/json" };
    if (
      credentials.authType === "anthropic" ||
      credentials.protocol === "anthropic" ||
      provCfg?.protocol === "anthropic"
    ) {
      headers["x-api-key"] = token;
      headers["anthropic-version"] = "2023-06-01";
    } else if (credentials.authType === "apikey-header") {
      headers[credentials.headerName || "api-key"] = token;
    } else if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    return runSimpleJsonDiscovery({
      providerId: id,
      url: provCfg?.modelsUrl || buildModelsUrl(baseUrl),
      headers,
      timeoutMs,
      label: "Upstream",
      proxyUrl,
      upstreamProxyUrl,
      emptyError: "Upstream returned no models",
    });
  }

  return catalogFallback(
    id,
    apiKey ? "No discovery endpoint available for this provider" : "Add an API key to enable testing and model sync",
    false,
  );
}
