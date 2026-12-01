/**
 * Provider aliases and URL/model prefix utilities.
 *
 * Single source of truth for normalizing provider aliases (e.g. "agy" -> "antigravity").
 */

/** Native Google AI Studio (Gemini) base URL. */
export const GEMINI_NATIVE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** OpenAI-compatible Google AI Studio base URL. */
export const GEMINI_OPENAI_COMPAT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const PROVIDER_ALIASES: Record<string, string> = {
  ag: "antigravity",
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  gh: "github",
  kgw: "kilo-gateway",
  kilogateway: "kilo-gateway",
  ds: "deepseek",
  hf: "huggingface",
  cf: "cloudflare-ai",
  "kimi-coding": "kimi",
  kmc: "kimi",
  samba: "sambanova",
  "sambanova-ai": "sambanova",
  "openrouter-free": "openrouter",
  "openrouter-free-models": "openrouter",
  "groq-lpu-ultra-fast-inference": "groq",
  "cerebras-wse-3": "cerebras",
  "cloudflare-workers-ai-native": "cloudflare-ai",
};

/** Converts a provider alias into its canonical ID. */
export function normalizeProviderId(providerId: string): string {
  const id = (providerId || "").trim();
  if (!id) return id;
  return PROVIDER_ALIASES[id.toLowerCase()] || id;
}

/** Strips trailing slashes from a URL. */
export function stripTrailingSlashes(url: string): string {
  return (url || "").trim().replace(/\/+$/, "");
}

/** Detects base URLs exposing an OpenAI-compatible surface. */
export function isOpenAICompatBaseUrl(baseUrl: string): boolean {
  const url = stripTrailingSlashes(baseUrl).toLowerCase();
  if (!url) return false;
  if (url.endsWith("/openai")) return true;
  if (/\/openai\/v\d+$/.test(url)) return true;
  return false;
}

/** Detects Google AI Studio AQ.* keys (authenticated via OpenAI-compat Bearer surface). */
export function isGoogleAiStudioKey(apiKey: string): boolean {
  return /^AQ\./i.test((apiKey || "").trim());
}

/**
 * Selects the Gemini API surface from the base URL and API key:
 *   "openai" -> {base}/models with Authorization: Bearer
 *   "native" -> {base}/models with ?key=
 *
 * Google AI Studio "AQ." keys are auth keys that only work on the
 * OpenAI-compatible Bearer surface, even when the configured base URL is the
 * native AI Studio endpoint.
 */
export function resolveGeminiSurface(baseUrl: string, apiKey: string): "openai" | "native" {
  if (isOpenAICompatBaseUrl(baseUrl)) return "openai";
  if (isGoogleAiStudioKey(apiKey)) return "openai";
  return "native";
}

/** Builds the /models discovery URL from a base URL. */
export function buildModelsUrl(baseUrl: string): string {
  let clean = stripTrailingSlashes(baseUrl);
  if (!clean) return "";
  if (/\/models$/.test(clean)) return clean;
  clean = clean.replace(/\/(chat\/completions|responses|messages)$/, "");
  return clean + "/models";
}

/**
 * Extracts model IDs from common /models response shapes:
 *   { data: [{ id }] } | { models: [{ id|name }] } | [{ id }] | { models: { slug: {...} } }
 */
export function extractModelIds(payload: unknown): string[] {
  const p = payload as any;
  const list = Array.isArray(p)
    ? p
    : (p?.data ?? p?.models ?? p?.availableModels ?? p?.available_models ?? p?.candidates);

  if (Array.isArray(list)) {
    return list
      .map((entry: any) =>
        typeof entry === "string" ? entry : entry?.id || entry?.name || entry?.model
      )
      .filter((id: unknown): id is string => typeof id === "string" && id.length > 0)
      .map((id: string) => id.replace(/^models\//, ""));
  }

  if (list && typeof list === "object") {
    return Object.keys(list as Record<string, unknown>).filter(Boolean);
  }

  return [];
}
