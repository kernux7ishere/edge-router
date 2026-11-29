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
  cc: "claude",
  cx: "codex",
  gh: "github",
  gc: "gemini-cli",
  kr: "kiro",
  "kiro-ai": "kiro",
  "amazon-q": "kiro",
  cl: "cline",
  kc: "kilocode",
  cbcn: "codebuddy-cn",
  cbai: "codebuddy-intl",
  mm: "minimax-code",
  mmg: "minimax-code-global",
  br: "bedrock",
  "aws-bedrock": "bedrock",
  brx: "bedrock-xai",
  "bedrock-grok": "bedrock-xai",
  vx: "vertex",
  vxp: "vertex-partner",
  cmc: "commandcode",
  tr: "trae",
  marscode: "trae",
  zd: "zed",
  gcli: "grok-cli",
  "grok-build": "grok-cli",
  gb: "grok-cli",
  ocg: "opencode-go",
  ocz: "opencode-zen",
  odg: "opendesign-go",
  opendesign: "opendesign-go",
  dr: "deeprelay",
  relay: "deeprelay",
  kgw: "kilo-gateway",
  kilogateway: "kilo-gateway",
  af: "api-airforce",
  airforce: "api-airforce",
  bzl: "bazaarlink",
  "bazaar-link": "bazaarlink",
  fl: "featherless",
  hyp: "hyperbolic",
  syn: "synthetic",
  "synthetic-new": "synthetic",
  vn: "venice",
  vercel: "vercel-ai-gateway",
  ark: "volcengine-ark",
  xmtp: "xiaomi-tokenplan",
  mimo: "xiaomi-mimo",
  "mimo-desktop": "xiaomi-mimo",
  xmd: "xiaomi-mimo",
  qc: "qwencloud",
  qctp: "qwencloud",
  "qwen-cloud": "qwencloud",
  rc: "runcrate",
  th: "tokenharbor",
  thh: "tokenharbor",
  ds: "deepseek",
  pplx: "perplexity",
  pa: "perplexity-agent",
  "pplx-agent": "perplexity-agent",
  "pplx-responses": "perplexity-agent",
  hf: "huggingface",
  cf: "cloudflare-ai",
  "kimi-coding": "kimi",
  kmc: "kimi",
  qianfan: "baidu",
  ernie: "baidu",
  "baidu-qianfan": "baidu",
  hunyuan: "tencent",
  "tencent-hunyuan": "tencent",
  samba: "sambanova",
  "sambanova-ai": "sambanova",
  ps: "poolside",
  ns: "nous",
  "nous-portal": "nous",
  "nous-research": "nous",
  "muse-ai": "muse",
  "meta-model-api": "muse",
  "muse-code": "muse",
  "muse-subscription": "muse",
  "agnes-ai": "agnes",
  "atria-asi": "atria",
  "b-ai": "bai",
  bb: "blackbox",
  bpm: "byteplus",
  ch: "chutes",
  "dahl-inference": "dahl",
  "llm-7": "llm7",
  morphllm: "morph",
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
