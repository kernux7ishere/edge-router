// Provider alias resolution and upstream endpoint/catalog URL helpers.

export const GEMINI_NATIVE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_OPENAI_COMPAT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const ALIAS_MAP = new Map<string, string>([
  ["ag", "antigravity"],
  ["agy", "antigravity"],
  ["antigravity-cli", "antigravity"],
  ["gh", "github"],
  ["kgw", "kilo-gateway"],
  ["kilogateway", "kilo-gateway"],
  ["ds", "deepseek"],
  ["hf", "huggingface"],
  ["cf", "cloudflare-ai"],
  ["kimi-coding", "kimi"],
  ["kmc", "kimi"],
  ["samba", "sambanova"],
  ["sambanova-ai", "sambanova"],
  ["openrouter-free", "openrouter"],
  ["openrouter-free-models", "openrouter"],
  ["groq-lpu-ultra-fast-inference", "groq"],
  ["cerebras-wse-3", "cerebras"],
  ["cloudflare-workers-ai-native", "cloudflare-ai"],
]);

const TRAILING_SLASHES_RE = /\/+$/;
const OPENAI_VERSIONED_RE = /\/openai\/v\d+$/;
const AI_STUDIO_AQ_KEY_RE = /^aq\./i;
const ENDPOINT_TAIL_RE = /\/(?:chat\/completions|responses|messages)$/;
const MODELS_PREFIX_RE = /^models\//;

/** Maps known short/legacy aliases to canonical EdgeRouter provider IDs. */
export function normalizeProviderId(providerId: string): string {
  const trimmed = providerId ? providerId.trim() : "";
  if (!trimmed) return trimmed;
  return ALIAS_MAP.get(trimmed.toLowerCase()) ?? trimmed;
}

/** Removes trailing forward slashes after trimming whitespace. */
export function stripTrailingSlashes(url: string): string {
  return url ? url.trim().replace(TRAILING_SLASHES_RE, "") : "";
}

/** Returns true when a base URL points at an OpenAI-compatible path suffix. */
export function isOpenAICompatBaseUrl(baseUrl: string): boolean {
  const normalized = stripTrailingSlashes(baseUrl).toLowerCase();
  if (!normalized) return false;
  return normalized.endsWith("/openai") || OPENAI_VERSIONED_RE.test(normalized);
}

/** Identifies Google AI Studio `AQ.*` keys that require the Bearer OpenAI-compat surface. */
export function isGoogleAiStudioKey(apiKey: string): boolean {
  return apiKey ? AI_STUDIO_AQ_KEY_RE.test(apiKey.trim()) : false;
}

/** Chooses between Gemini's OpenAI-compatible Bearer surface and its native `?key=` surface. */
export function resolveGeminiSurface(baseUrl: string, apiKey: string): "openai" | "native" {
  return isOpenAICompatBaseUrl(baseUrl) || isGoogleAiStudioKey(apiKey) ? "openai" : "native";
}

/** Derives a provider's `/models` discovery endpoint from its configured base URL. */
export function buildModelsUrl(baseUrl: string): string {
  const trimmed = stripTrailingSlashes(baseUrl);
  if (!trimmed) return "";
  if (trimmed.endsWith("/models")) return trimmed;
  return `${trimmed.replace(ENDPOINT_TAIL_RE, "")}/models`;
}

/** Normalizes heterogeneous `/models` responses into clean, unprefixed model ID strings. */
export function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];

  const container = Array.isArray(payload)
    ? payload
    : (() => {
        const obj = payload as Record<string, unknown>;
        return obj.data ?? obj.models ?? obj.availableModels ?? obj.available_models ?? obj.candidates;
      })();

  if (Array.isArray(container)) {
    const out: string[] = [];
    for (let i = 0; i < container.length; i++) {
      const item = container[i];
      let raw: unknown;
      if (typeof item === "string") {
        raw = item;
      } else if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        raw = rec.id || rec.name || rec.model;
      }
      if (typeof raw === "string" && raw.length > 0) {
        out.push(raw.replace(MODELS_PREFIX_RE, ""));
      }
    }
    return out;
  }

  if (container && typeof container === "object") {
    return Object.keys(container as Record<string, unknown>).filter((k) => k.length > 0);
  }

  return [];
}
