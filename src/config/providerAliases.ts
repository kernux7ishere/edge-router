// Canonical provider ID normalization and discovery endpoint utilities.

export const GEMINI_NATIVE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_OPENAI_COMPAT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const PROVIDER_SYNONYMS: Readonly<Record<string, string>> = {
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

export function normalizeProviderId(rawId: string): string {
  const clean = (rawId ?? "").trim();
  if (!clean) return clean;
  return PROVIDER_SYNONYMS[clean.toLowerCase()] ?? clean;
}

export function stripTrailingSlashes(rawUrl: string): string {
  return (rawUrl ?? "").trim().replace(/\/+$/, "");
}

export function isOpenAICompatBaseUrl(baseUrl: string): boolean {
  const clean = stripTrailingSlashes(baseUrl).toLowerCase();
  return clean.endsWith("/openai") || /\/openai\/v\d+$/.test(clean);
}

export function isGoogleAiStudioKey(token: string): boolean {
  return /^aq\./i.test((token ?? "").trim());
}

export function resolveGeminiSurface(baseUrl: string, token: string): "openai" | "native" {
  return isOpenAICompatBaseUrl(baseUrl) || isGoogleAiStudioKey(token) ? "openai" : "native";
}

export function buildModelsUrl(baseUrl: string): string {
  const clean = stripTrailingSlashes(baseUrl);
  if (!clean) return "";
  if (clean.endsWith("/models")) return clean;
  return `${clean.replace(/\/(?:chat\/completions|responses|messages)$/, "")}/models`;
}

function pickModelIdFromEntry(entry: unknown): string | null {
  if (typeof entry === "string") return entry.length > 0 ? entry : null;
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  const candidate = obj.id ?? obj.name ?? obj.model;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

export function extractModelIds(payload: unknown): string[] {
  if (!payload || typeof payload !== "object") return [];

  const source = Array.isArray(payload)
    ? payload
    : (() => {
        const map = payload as Record<string, unknown>;
        return map.data ?? map.models ?? map.availableModels ?? map.available_models ?? map.candidates;
      })();

  if (Array.isArray(source)) {
    const ids: string[] = [];
    for (const entry of source) {
      const id = pickModelIdFromEntry(entry);
      if (id) ids.push(id.replace(/^models\//, ""));
    }
    return ids;
  }

  if (source && typeof source === "object") {
    return Object.keys(source as Record<string, unknown>).filter(Boolean);
  }
  return [];
}
