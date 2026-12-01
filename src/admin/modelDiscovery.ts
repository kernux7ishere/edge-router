/**
 * Unified Upstream Model Discovery Pipeline
 *
 * Standardizes model listing across all providers:
 *  - Dynamic discovery endpoints (OpenAI, OpenRouter, Groq, Cerebras, Pollinations, Antigravity, Gemini)
 *  - Static-only providers (Cloudflare Workers AI, Azure without custom endpoint, Bedrock without proxy)
 *    explicitly declaring discoverySupported: false.
 */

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

export interface DiscoveryResult {
  models: string[];
  error: string | null;
  source: "upstream" | "catalog";
  attempts?: string[];
  discoverySupported: boolean;
}

export interface DiscoverCredentials {
  apiKey?: string;
  baseUrl?: string;
  authType?: string;
  headerName?: string;
  protocol?: string;
  env?: EnvBindings;
  /** Optional egress relay for this provider (see config/upstreamProxy). */
  proxyUrl?: string;
  /** Upstream HTTP/SOCKS5 proxy the relay should dial. */
  upstreamProxyUrl?: string;
}

const ANTIGRAVITY_DISCOVERY_HOSTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
];

function orderAntigravityModels(ids: string[], payload: any): string[] {
  const modelsMap =
    payload?.models && typeof payload.models === "object" && !Array.isArray(payload.models)
      ? (payload.models as Record<string, any>)
      : null;
  const available = new Set(
    ids.filter((id) => {
      if (/^(tab_|chat_)/i.test(id)) return false;
      if (modelsMap && modelsMap[id]?.isInternal === true) return false;
      return true;
    })
  );
  const ordered: string[] = [];

  const push = (id: unknown) => {
    if (typeof id !== "string") return;
    const clean = id.replace(/^models\//, "");
    if (/^(tab_|chat_)/i.test(clean)) return;
    if (modelsMap && modelsMap[clean]?.isInternal === true) return;
    if (available.has(clean) && !ordered.includes(clean)) ordered.push(clean);
  };

  const sorts = Array.isArray(payload?.agentModelSorts) ? payload.agentModelSorts : [];
  const recommended = sorts.filter(
    (sort: any) => String(sort?.displayName || "").toLowerCase() === "recommended"
  );
  const others = sorts.filter((sort: any) => !recommended.includes(sort));

  for (const sort of [...recommended, ...others]) {
    for (const group of sort?.groups || []) {
      for (const modelId of group?.modelIds || []) push(modelId);
    }
  }

  push(payload?.defaultAgentModelId);
  for (const id of [...available].sort()) push(id);

  return ordered;
}

function antigravityPayload(json: any): any {
  if (json && typeof json === "object" && json.response && typeof json.response === "object") {
    if (json.response.models || json.response.availableModels || json.response.available_models) {
      return json.response;
    }
  }
  return json;
}

export async function fetchAntigravityAvailableModels(
  accessToken: string,
  projectId?: string,
  timeoutMs = 8000,
  overrideBaseUrl?: string,
  egress?: AntigravityEgress
): Promise<DiscoveryResult> {
  if (!accessToken) {
    return {
      models: getStaticCatalog("antigravity"),
      error: "Antigravity access token missing",
      source: "catalog",
      discoverySupported: true,
      attempts: [],
    };
  }

  const project = (projectId || "").trim();
  const body = JSON.stringify(project ? { project } : {});
  const attempts: string[] = [];
  let lastError: string | null = null;

  const hosts =
    overrideBaseUrl && overrideBaseUrl.trim()
      ? Array.from(new Set([stripTrailingSlashes(overrideBaseUrl.trim()), ...ANTIGRAVITY_DISCOVERY_HOSTS]))
      : ANTIGRAVITY_DISCOVERY_HOSTS;

  for (const host of hosts) {
    const shortHost = host.replace("https://", "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const discoveryUrl = host + ANTIGRAVITY_PUBLIC_CONFIG.fetchAvailableModelsPath;
      const discoveryInit: RequestInit = {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
        },
        body,
        signal: controller.signal,
      };
      const res = egress
        ? await antigravityFetch(discoveryUrl, discoveryInit, egress)
        : await fetch(discoveryUrl, discoveryInit);

      const rawBody = await res.text().catch(() => "");

      if (!res.ok) {
        const detail = rawBody.replace(/\s+/g, " ").slice(0, 140);
        attempts.push(`${shortHost} HTTP ${res.status}${detail ? " — " + detail : ""}`);
        lastError = `Cloud Code Assist HTTP ${res.status} (${shortHost})`;
        continue;
      }

      let json: any = null;
      try {
        json = JSON.parse(rawBody);
      } catch {
        attempts.push(`${shortHost} HTTP 200 non-JSON response: ${rawBody.replace(/\s+/g, " ").slice(0, 120)}`);
        lastError = "Cloud Code Assist returned a non-JSON response";
        continue;
      }

      const payload = antigravityPayload(json);
      const raw = extractModelIds(payload);

      if (raw.length > 0) {
        return {
          models: orderAntigravityModels(raw, payload),
          error: null,
          source: "upstream",
          discoverySupported: true,
          attempts,
        };
      }

      attempts.push(`${shortHost} HTTP 200 with no models`);
      lastError = "Cloud Code Assist returned no models";
    } catch (err: any) {
      const detail = err?.name === "AbortError" ? `timeout ${timeoutMs}ms` : err?.message || String(err);
      attempts.push(`${shortHost} failed — ${detail}`);
      lastError = err?.name === "AbortError" ? `Timeout querying Cloud Code Assist (${timeoutMs}ms)` : detail;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    models: getStaticCatalog("antigravity"),
    error: lastError || "Antigravity discovery failed",
    source: "catalog",
    discoverySupported: true,
    attempts,
  };
}

export async function fetchGeminiOpenAICompatModels(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 8000,
  proxyUrl?: string,
  upstreamProxyUrl?: string
): Promise<DiscoveryResult> {
  const url = buildModelsUrl(baseUrl || GEMINI_OPENAI_COMPAT_BASE_URL);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await proxiedFetch(url, {
      headers: {
        Accept: "application/json",
        Authorization: apiKey ? `Bearer ${apiKey}` : "",
      },
      signal: controller.signal,
    }, proxyUrl);

    if (!res.ok) {
      const errJson: any = await res.json().catch(() => ({}));
      return {
        models: getStaticCatalog("gemini"),
        error: errJson?.error?.message || `Google OpenAI-compat HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
        attempts: [`${url} HTTP ${res.status}`],
      };
    }

    const json: any = await res.json().catch(() => ({}));
    const models = extractModelIds(json);
    return {
      models: models.length > 0 ? models : getStaticCatalog("gemini"),
      error: models.length > 0 ? null : "OpenAI-compat response returned no models",
      source: models.length > 0 ? "upstream" : "catalog",
      discoverySupported: true,
      attempts: [`${url} HTTP ${res.status} (${models.length} models)`],
    };
  } catch (err: any) {
    return {
      models: getStaticCatalog("gemini"),
      error: err?.name === "AbortError" ? `Timeout querying ${url} (${timeoutMs}ms)` : err?.message || String(err),
      source: "catalog",
      discoverySupported: true,
      attempts: [`${url} failed`],
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverModels(
  providerId: string,
  credentials: DiscoverCredentials = {},
  timeoutMs = 8000
): Promise<DiscoveryResult> {
  const id = normalizeProviderId(providerId);
  const apiKey = credentials.apiKey?.trim() || "";
  const baseUrl = stripTrailingSlashes(credentials.baseUrl || "");
  const proxyUrl = credentials.proxyUrl?.trim() || "";
  const upstreamProxyUrl = credentials.upstreamProxyUrl?.trim() || "";

  // 1. Providers without dynamic upstream listing
  if (id === "cloudflare-ai" || baseUrl === "workers-ai") {
    return {
      models: getStaticCatalog("cloudflare-ai"),
      error: null,
      source: "catalog",
      discoverySupported: false,
      attempts: ["Cloudflare Workers AI uses native models from the env.AI binding."],
    };
  }

  if (id === "azure" && (!baseUrl || baseUrl.includes("https://openai.azure.com"))) {
    return {
      models: getStaticCatalog("azure"),
      error: "Azure: Configure your Azure resource URL (e.g. https://your-resource.openai.azure.com) in the Endpoint field.",
      source: "catalog",
      discoverySupported: false,
      attempts: ["Azure has no custom endpoint configured."],
    };
  }

  if ((id === "bedrock" || id === "bedrock-xai") && (!baseUrl || baseUrl.includes("amazonaws.com"))) {
    const { parseAwsCredential, signAwsRequest } = await import("@/adapters/aws");
    const awsCreds = parseAwsCredential(apiKey);
    if (awsCreds) {
      const region = awsCreds.region || "us-east-1";
      const url = `https://bedrock.${region}.amazonaws.com/foundation-models`;
      try {
        const headers = signAwsRequest({
          method: "GET",
          url,
          headers: { Accept: "application/json" },
          region,
          service: "bedrock",
          credentials: awsCreds,
        });
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) {
          const json: any = await res.json().catch(() => ({}));
          const summaries = Array.isArray(json?.modelSummaries) ? json.modelSummaries : [];
          const models = summaries
            .map((m: any) => m?.modelId)
            .filter((m: unknown): m is string => typeof m === "string" && m.length > 0);
          if (models.length > 0) {
            return { models, error: null, source: "upstream", discoverySupported: true };
          }
        }
        return {
          models: getStaticCatalog(id),
          error: `AWS Bedrock HTTP ${res.status}`,
          source: "catalog",
          discoverySupported: true,
        };
      } catch (err: any) {
        return {
          models: getStaticCatalog(id),
          error: err?.message || String(err),
          source: "catalog",
          discoverySupported: true,
        };
      }
    }
    return {
      models: getStaticCatalog(id),
      error: apiKey ? null : "AWS Bedrock: Foundation Models catalog available. Configure IAM keys or a proxy endpoint for live discovery.",
      source: "catalog",
      discoverySupported: false,
      attempts: ["AWS Bedrock requires IAM SigV4 keys or a proxy for dynamic discovery."],
    };
  }

  if (id === "ollama") {
    const tagsUrl = "https://ollama.com/api/tags";
    try {
      const res = await fetch(tagsUrl, {
        headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return { models, error: null, source: "upstream", discoverySupported: true };
        }
      }
      return {
        models: getStaticCatalog("ollama"),
        error: `Ollama HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
      };
    } catch (err: any) {
      return {
        models: getStaticCatalog("ollama"),
        error: err?.message || String(err),
        source: "catalog",
        discoverySupported: true,
      };
    }
  }

  if (id === "github" && apiKey) {
    try {
      const { parseStoredOAuthCredential } = await import("@/oauth/config");
      const { getCopilotToken } = await import("@/adapters/specialProviders");
      const parsed = parseStoredOAuthCredential(apiKey);
      const ghTok = parsed?.accessToken || parsed?.apiKey || apiKey;
      const copilotTok = credentials.env ? await getCopilotToken(credentials.env, ghTok) : ghTok;
      const res = await fetch("https://api.githubcopilot.com/models", {
        headers: {
          Authorization: `Bearer ${copilotTok}`,
          Accept: "application/json",
          "copilot-integration-id": "vscode-chat",
          "editor-version": "vscode/1.110.0",
          "editor-plugin-version": "copilot-chat/0.38.0",
          "user-agent": "GitHubCopilotChat/0.38.0",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return { models, error: null, source: "upstream", discoverySupported: true };
        }
      }
    } catch {}
  }

  if (id === "zed" && apiKey && credentials.env) {
    try {
      const { parseStoredOAuthCredential } = await import("@/oauth/config");
      const { getZedLlmToken } = await import("@/adapters/specialProviders");
      const parsed = parseStoredOAuthCredential(apiKey) || {};
      const llmTok = await getZedLlmToken(credentials.env, parsed);
      const res = await fetch("https://cloud.zed.dev/models", {
        headers: { Authorization: `Bearer ${llmTok}`, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return { models, error: null, source: "upstream", discoverySupported: true };
        }
      }
    } catch {}
  }

  if (id === "kimchi") {
    try {
      const res = await fetch("https://llm.kimchi.dev/v1/models/metadata?include_in_cli=true", {
        headers: { Accept: "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return { models, error: null, source: "upstream", discoverySupported: true };
        }
      }
    } catch {}
  }

  // 2. Google Cloud Code Assist (Antigravity)
  if (id === "antigravity") {
    let accessToken = "";
    let projectId = "";
    // Discovery is read-only but still authenticated: keep it on the account's
    // sticky proxy so it does not appear as a second IP for the same token.
    const agyEgress = credentials.env
      ? resolveAntigravityEgress(credentials.env, apiKey)
      : undefined;

    if (credentials.env) {
      try {
        const { getValidAntigravityAccessToken, discoverCompanionProject } = await import("@/oauth/antigravity");
        const agyAuth = await getValidAntigravityAccessToken(
          credentials.env,
          undefined,
          agyEgress
        ).catch(() => null);
        if (agyAuth?.accessToken) {
          accessToken = agyAuth.accessToken;
          projectId = agyAuth.projectId || "";
          if (!projectId) {
            projectId = await discoverCompanionProject(accessToken, agyEgress).catch(() => "");
          }
        }
      } catch {}
    }

    if (!accessToken && apiKey) {
      const trimmed = apiKey.trim();
      if (!isGoogleAiStudioKey(trimmed)) {
        accessToken = trimmed;
      }
    }

    if (!accessToken) {
      return {
        models: getStaticCatalog("antigravity"),
        error: "Antigravity: OAuth login pending. Connect a Google account in the Antigravity OAuth section.",
        source: "catalog",
        discoverySupported: true,
        attempts: ["No active OAuth token found"],
      };
    }

    const result = await fetchAntigravityAvailableModels(
      accessToken,
      projectId,
      timeoutMs,
      baseUrl,
      agyEgress
    );

    if (result.source === "catalog" && credentials.env && apiKey && accessToken === apiKey) {
      try {
        const { getValidAntigravityAccessToken, discoverCompanionProject } = await import("@/oauth/antigravity");
        const agyAuth = await getValidAntigravityAccessToken(
          credentials.env,
          undefined,
          agyEgress
        ).catch(() => null);
        if (agyAuth?.accessToken && agyAuth.accessToken !== accessToken) {
          const fallbackPid =
            agyAuth.projectId ||
            (await discoverCompanionProject(agyAuth.accessToken, agyEgress).catch(() => ""));
          return await fetchAntigravityAvailableModels(
            agyAuth.accessToken,
            fallbackPid,
            timeoutMs,
            baseUrl,
            agyEgress
          );
        }
      } catch {}
    }

    return result;
  }

  // 3. Google Gemini (AI Studio)
  if (id === "gemini") {
    const requestedGeminiBaseUrl = baseUrl || GEMINI_NATIVE_BASE_URL;
    const geminiUsesOpenAICompat = resolveGeminiSurface(requestedGeminiBaseUrl, apiKey) === "openai";
    const effectiveBaseUrl =
      geminiUsesOpenAICompat && !/\/openai(?:\/v\d+)?$/i.test(requestedGeminiBaseUrl)
        ? GEMINI_OPENAI_COMPAT_BASE_URL
        : requestedGeminiBaseUrl;

    if (apiKey && geminiUsesOpenAICompat) {
      return fetchGeminiOpenAICompatModels(effectiveBaseUrl, apiKey, timeoutMs, proxyUrl, upstreamProxyUrl);
    }

    if (apiKey) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await proxiedFetch(`${effectiveBaseUrl}/models?key=${encodeURIComponent(apiKey)}`, {
          headers: { Accept: "application/json" },
          signal: controller.signal,
        }, proxyUrl);
        clearTimeout(timer);
        if (res.ok) {
          const json: any = await res.json().catch(() => ({}));
          const models = extractModelIds(json);
          if (models.length > 0) {
            return {
              models,
              error: null,
              source: "upstream",
              discoverySupported: true,
            };
          }
        }
      } catch {}

      return fetchGeminiOpenAICompatModels(
  GEMINI_OPENAI_COMPAT_BASE_URL,
  apiKey,
  timeoutMs,
  proxyUrl,
  upstreamProxyUrl,
  );
    }

    return {
      models: getStaticCatalog("gemini"),
      error: "Official Gemini catalog loaded. Add an API key to sync account models.",
      source: "catalog",
      discoverySupported: true,
    };
  }

  // 4. Pollinations.ai (Keyless)
  if (id === "pollinations") {
    const url = "https://gen.pollinations.ai/models";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers: { Accept: "application/json" }, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 429) {
        return {
          models: getStaticCatalog("pollinations"),
          error: "Pollinations: Shared Cloudflare egress queue limit reached (429). Retry shortly.",
          source: "catalog",
          discoverySupported: true,
          attempts: [`${url} HTTP 429 (Cloudflare egress rate-limit)`],
        };
      }

      if (res.ok) {
        const json: any = await res.json().catch(() => []);
        const models = extractModelIds(json);
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
          };
        }
      }

      return {
        models: getStaticCatalog("pollinations"),
        error: `Pollinations HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        models: getStaticCatalog("pollinations"),
        error: err?.name === "AbortError" ? "Timeout querying Pollinations (8s)" : err?.message || String(err),
        source: "catalog",
        discoverySupported: true,
      };
    }
  }

  // 5. OpenRouter
  if (id === "openrouter" || id === "openrouter-free") {
    const url = "https://openrouter.ai/api/v1/models";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        let models = extractModelIds(json);
        if (id === "openrouter-free") {
          const free = models.filter((m) => m.endsWith(":free"));
          if (free.length > 0) models = free;
        }
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
          };
        }
      }
      return {
        models: getStaticCatalog("openrouter"),
        error: `OpenRouter HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        models: getStaticCatalog("openrouter"),
        error: err?.name === "AbortError" ? "Timeout querying OpenRouter (8s)" : err?.message || String(err),
        source: "catalog",
        discoverySupported: true,
      };
    }
  }

  // 5.1 DeepSeek Official API
  if (id === "deepseek") {
    const url = "https://api.deepseek.com/models";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
          };
        }
      }
      return {
        models: getStaticCatalog("deepseek"),
        error: apiKey ? `DeepSeek HTTP ${res.status}` : "Provide a DeepSeek API key to list account models",
        source: "catalog",
        discoverySupported: true,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        models: getStaticCatalog("deepseek"),
        error: err?.name === "AbortError" ? "Timeout querying DeepSeek (8s)" : err?.message || String(err),
        source: "catalog",
        discoverySupported: true,
      };
    }
  }

  // 6. Generic OpenAI-compatible / Anthropic / Custom Base URL
  if (baseUrl) {
    const { getProviderConfig } = await import("@/config/providers");
    const { parseStoredOAuthCredential } = await import("@/oauth/config");
    const provCfg = getProviderConfig(id);
    const parsedCred = parseStoredOAuthCredential(apiKey);
    const effectiveToken = parsedCred?.accessToken || parsedCred?.access_token || parsedCred?.apiKey || apiKey;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const url = provCfg?.modelsUrl || buildModelsUrl(baseUrl);
    const headers: Record<string, string> = { Accept: "application/json" };

    if (credentials.authType === "anthropic" || credentials.protocol === "anthropic" || provCfg?.protocol === "anthropic") {
      if (id === "claude" && effectiveToken.includes("sk-ant-oat")) {
        headers["Authorization"] = `Bearer ${effectiveToken}`;
        headers["anthropic-beta"] = "oauth-2025-04-20";
      } else {
        headers["x-api-key"] = effectiveToken;
      }
      headers["anthropic-version"] = "2023-06-01";
    } else if (credentials.authType === "apikey-header") {
      headers[credentials.headerName || "api-key"] = effectiveToken;
    } else if (effectiveToken) {
      headers["Authorization"] = `Bearer ${effectiveToken}`;
    }

    try {
      const res = await proxiedFetch(url, { headers, signal: controller.signal }, proxyUrl, upstreamProxyUrl);
      clearTimeout(timer);
      if (res.ok) {
        const json: any = await res.json().catch(() => ({}));
        const models = extractModelIds(json);
        if (models.length > 0) {
          return {
            models,
            error: null,
            source: "upstream",
            discoverySupported: true,
          };
        }
        return {
          models: getStaticCatalog(id),
          error: "Upstream returned no models",
          source: "catalog",
          discoverySupported: true,
        };
      }
      return {
        models: getStaticCatalog(id),
        error: `Upstream HTTP ${res.status}`,
        source: "catalog",
        discoverySupported: true,
      };
    } catch (err: any) {
      clearTimeout(timer);
      return {
        models: getStaticCatalog(id),
        error: err?.name === "AbortError" ? "Timeout querying upstream (8s)" : err?.message || String(err),
        source: "catalog",
        discoverySupported: true,
      };
    }
  }

  // 7. Static catalog fallback
  return {
    models: getStaticCatalog(id),
    error: apiKey ? "No discovery endpoint available for this provider" : "Add an API key to enable testing and model sync",
    source: "catalog",
    discoverySupported: false,
  };
}
