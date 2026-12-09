import type { ProviderConfig, ProviderId } from "@/types/provider";

type CompatSeed = {
  id: ProviderId;
  name: string;
  baseUrl: string;
  validateUrl?: string;
  freeTier?: boolean;
  costIn?: number;
  costOut?: number;
  tools?: boolean;
  vision?: boolean;
  rpmLimit?: number;
  protocol?: ProviderConfig["protocol"];
  authType?: ProviderConfig["authType"];
  headerName?: string;
  authModes?: ProviderConfig["authModes"];
  hasOAuth?: boolean;
  category?: ProviderConfig["category"];
  headers?: Record<string, string>;
  urlSuffix?: string;
  forceStream?: boolean;
  headerHooks?: string[];
  quirks?: ProviderConfig["quirks"];
  modelProtocols?: Record<string, "openai" | "anthropic" | "openai-responses">;
  responsesUrl?: string;
  messagesUrl?: string;
  modelsUrl?: string;
  alias?: string;
  aliases?: string[];
  website?: string;
  apiKeyUrl?: string;
  signupUrl?: string;
  notice?: string;
  models?: string[];
};

function def(s: CompatSeed): ProviderConfig {
  return {
    id: s.id,
    name: s.name,
    baseUrl: s.baseUrl,
    authType: s.authType ?? (s.hasOAuth ? "oauth" : s.protocol === "anthropic" ? "anthropic" : "bearer"),
    ...(s.headerName ? { headerName: s.headerName } : {}),
    ...(s.authModes ? { authModes: s.authModes } : {}),
    ...(s.hasOAuth ? { hasOAuth: true } : {}),
    ...(s.category ? { category: s.category } : {}),
    ...(s.protocol ? { protocol: s.protocol } : {}),
    ...(s.headers ? { headers: s.headers } : {}),
    ...(s.urlSuffix ? { urlSuffix: s.urlSuffix } : {}),
    ...(s.validateUrl ? { validateUrl: s.validateUrl } : {}),
    ...(s.modelsUrl ? { modelsUrl: s.modelsUrl } : {}),
    ...(s.responsesUrl ? { responsesUrl: s.responsesUrl } : {}),
    ...(s.messagesUrl ? { messagesUrl: s.messagesUrl } : {}),
    ...(s.forceStream ? { forceStream: true } : {}),
    ...(s.headerHooks ? { headerHooks: s.headerHooks } : {}),
    ...(s.quirks ? { quirks: s.quirks } : {}),
    ...(s.modelProtocols ? { modelProtocols: s.modelProtocols } : {}),
    models: s.models ?? [],
    freeTier: s.freeTier ?? false,
    costPerMillionInput: s.costIn ?? PROVIDER_PRICING[s.id]?.input ?? 0,
    costPerMillionOutput: s.costOut ?? PROVIDER_PRICING[s.id]?.output ?? 0,
    supportsStreaming: true,
    supportsTools: s.tools ?? true,
    supportsVision: s.vision ?? false,
    ...(s.rpmLimit ? { rpmLimit: s.rpmLimit } : {}),
    ...(s.alias ? { alias: s.alias } : {}),
    ...(s.aliases ? { aliases: s.aliases } : {}),
    ...(s.website ? { website: s.website } : {}),
    ...(s.apiKeyUrl ? { apiKeyUrl: s.apiKeyUrl } : {}),
    ...(s.signupUrl ? { signupUrl: s.signupUrl } : {}),
    ...(s.notice ? { notice: s.notice } : {}),
  };
}

const CLAUDE_API_HEADERS = {
  "anthropic-version": "2023-06-01",
  "anthropic-beta": "claude-code-20250219,interleaved-thinking-2025-05-14",
};

/**
 * P1-A7 — provider-level price used by `estimateCost` (USD per 1M tokens).
 *
 * A provider is billed by ONE price pair, so each pair below is the *lowest
 * paid* rate among the models we actually list (normally a Flash/OSS/small
 * model): budgets then trip on the first paid token and never over-bill a
 * downgrade, while an upgrade is only under-estimated.
 *
 * Sources checked 2026-12-08 (public pricing pages):
 *  - DeepSeek   https://api-docs.deepseek.com/quick_start/pricing
 *               deepseek-flash peak $0.30 / $1.20 (off-peak halves it);
 *               deepseek-v4-pro $1.32 / $3.96. Pair = deepseek-flash peak.
 *  - Alibaba    https://help.aliyun.com/zh/model-studio/models
 *               `qwen-max` rate no longer published there (only qwen4-max /
 *               qwen3.7-plus / qwen3.8-flash) → price unknown, see below.
 *  - Mistral    https://docs.mistral.ai/getting-started/models/compare/
 *               codestral-latest (codestral-2508) $0.30 / $0.90; the
 *               mistral-small-latest card does not publish a rate.
 *  - Gemini     https://ai.google.dev/gemini-api/docs/pricing (→ aistudio)
 *               gemini-3.8-flash $0.75 / $3.75 (intro, → $1.50 / $7.50 on
 *               2027-01-01); gemini-2.5-flash $0.30 / $2.50.
 *  - Antigravity https://cloud.google.com/vertex-ai/generative-ai/pricing
 *               (the OAuth backend is Google Code Assist; the models are the
 *               Gemini ones): gemini-3.8-flash $0.75 / $3.75, same intro rate.
 *  - Groq       https://console.groq.com/docs/models
 *               openai/gpt-oss-20b $0.17 / $0.36 (lowest paid listed model).
 *  - Cerebras   https://cerebras.ai/pricing (Developer tier; per-model rates
 *               are rendered client-side and were not readable, so 0 below).
 *  - Nvidia NIM https://build.nvidia.com (no pricing page; API is free with
 *               an NGC key) → 0.
 *  - OpenRouter https://openrouter.ai/api/v1/models (the public models API
 *               behind https://openrouter.ai/models): the listed `:free`
 *               variants are $0; the paid deepseek-v4.1-flash is $0.05 / $0.48.
 *  - SambaNova  https://docs.sambanova.ai/docs/models/models-overview — the
 *               pricing table did not show rates during this check → 0.
 *  - Pollinations https://gen.pollinations.ai (keyless, no billing) → 0.
 *  - Ollama Cloud https://ollama.com/pricing deepseek-v4.1-flash
 *               $0.30 / $1.20 (the only listed model we also list here).
 *  - Hugging Face https://router.huggingface.co/v1/models (Inference
 *               Providers pass provider prices through, see
 *               https://huggingface.co/docs/inference-providers/pricing):
 *               DeepSeek-V4.1-Flash $0.05 / $0.48 (lowest live provider).
 *  - Cloudflare https://developers.cloudflare.com/workers-ai/platform/pricing/
 *               @cf/openai/gpt-oss-20b $0.20 / $0.30 (lowest listed LLM).
 *  - Kilo       https://api.kilo.ai/api/gateway/models (the catalog behind the
 *               gateway): kilo-auto/free and the `:free` models are $0;
 *               kilo-auto/frontier / balanced do not publish a rate.
 *  - kimi / glm coding plans: subscription-billed, no per-token rate → 0.
 */
const PROVIDER_PRICING: Record<string, { input: number; output: number }> = {
  // deepseek-flash (DeepSeek-V4.1-Flash-1017) peak, source in the block above.
  deepseek: { input: 0.3, output: 1.2 },
  // price unknown — verify https://help.aliyun.com/zh/model-studio/models
  alibaba: { input: 0, output: 0 },
  // codestral-latest (codestral-2508).
  mistral: { input: 0.3, output: 0.9 },
  // gemini-3.8-flash introductory rate.
  gemini: { input: 0.75, output: 3.75 },
  // gemini-3.8-flash introductory rate, same as gemini.
  antigravity: { input: 0.75, output: 3.75 },
  // openai/gpt-oss-20b.
  groq: { input: 0.17, output: 0.36 },
  // price unknown — verify https://cerebras.ai/pricing
  cerebras: { input: 0, output: 0 },
  // free with an NGC API key.
  nvidia: { input: 0, output: 0 },
  // lowest paid listed model (deepseek-v4.1-flash); the `:free` ones are $0.
  openrouter: { input: 0.05, output: 0.48 },
  // price unknown — verify https://docs.sambanova.ai/docs/models/models-overview
  sambanova: { input: 0, output: 0 },
  // keyless, not billed.
  pollinations: { input: 0, output: 0 },
  // deepseek-v4.1-flash.
  ollama: { input: 0.3, output: 1.2 },
  // DeepSeek-V4.1-Flash.
  huggingface: { input: 0.05, output: 0.48 },
  // @cf/openai/gpt-oss-20b.
  "cloudflare-ai": { input: 0.2, output: 0.3 },
  // only free models are listed (kilo-auto/free, `:free`).
  "kilo-gateway": { input: 0, output: 0 },
  // subscription plans (Coding Plan / Kimi Code), no per-token rate.
  kimi: { input: 0, output: 0 },
  glm: { input: 0, output: 0 },
  // GitHub Copilot: subscription, per-token rate not public.
  github: { input: 0, output: 0 },
};

/**
 * Built-in provider registry (core stack only).
 *
 * Custom providers are user-defined at runtime and live in the admin config /
 * `CUSTOM_PROVIDER_REGISTRY`, so this list intentionally stays small.
 */
export const PROVIDER_REGISTRY: Record<string, ProviderConfig> = {
  // --- OAuth Providers ---
  antigravity: def({
    id: "antigravity",
    name: "Antigravity (Google Cloud Code Assist)",
    baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    authType: "oauth",
    hasOAuth: true,
    authModes: ["oauth"],
    category: "oauth",
    protocol: "antigravity",
    freeTier: true,
    vision: true,
    alias: "ag",
    aliases: ["agy", "antigravity-cli"],
    models: [
      "gemini-4-hydrogen-high",
      "gemini-4-hydrogen-medium",
      "gemini-4-hydrogen-low",
      "gemini-4-hydrogen-xhigh",
      "gemini-4-hydrogen-tiered-high",
      "gemini-4-hydrogen-tiered-xhigh",
      "gemini-4-hydrogen-sonar",
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-tiered",
      "gemini-3.8-flash",
      "gemini-3.8-pro-low",
      "gemini-3.8-pro",
      "gemini-3.7-flash-high",
      "gemini-3.7-flash-medium",
      "gemini-3.7-flash-low",
      "gemini-3.7-flash-tiered",
      "gemini-3.6-flash-tiered",
      "gemini-3.5-flash-lite",
      "gemini-3.1-pro-high",
      "gemini-3.1-pro-low",
      "gemini-3.1-flash-lite",
      "claude-opus-4-6-thinking",
      "claude-sonnet-4-6",
      "gpt-oss-120b-medium",
    ],
  }),
  github: def({
    id: "github",
    name: "GitHub Copilot",
    baseUrl: "https://api.githubcopilot.com/chat/completions",
    responsesUrl: "https://api.githubcopilot.com/responses",
    messagesUrl: "https://api.githubcopilot.com/v1/messages",
    authType: "oauth",
    hasOAuth: true,
    authModes: ["oauth"],
    category: "oauth",
    vision: true,
    alias: "gh",
    website: "https://github.com/features/copilot",
    signupUrl: "https://github.com/features/copilot",
  }),
  glm: def({
    id: "glm",
    name: "Zai GLM Coding",
    baseUrl: "https://api.z.ai/api/anthropic/v1/messages",
    authType: "oauth",
    hasOAuth: true,
    authModes: ["oauth", "apikey"],
    category: "oauth",
    protocol: "anthropic",
    headers: { ...CLAUDE_API_HEADERS },
    vision: true,
    website: "https://chat.z.ai",
    apiKeyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
  }),
  kimi: def({
    id: "kimi",
    name: "Kimi",
    baseUrl: "https://api.kimi.com/coding/v1/messages",
    urlSuffix: "?beta=true",
    authType: "oauth",
    hasOAuth: true,
    authModes: ["oauth", "apikey"],
    category: "oauth",
    protocol: "anthropic",
    headers: { ...CLAUDE_API_HEADERS },
    headerHooks: ["kimiHeaders"],
    vision: true,
    aliases: ["kimi-coding", "kmc"],
    website: "https://www.kimi.com/code",
    apiKeyUrl: "https://platform.moonshot.ai/console/api-keys",
  }),

  // --- Native / Keyless Providers ---
  "cloudflare-ai": def({
    id: "cloudflare-ai",
    name: "Cloudflare Workers AI (Native)",
    baseUrl: "",
    authType: "native-binding",
    freeTier: true,
    tools: false,
    alias: "cf",
  }),

  // --- API Key Providers ---
  gemini: def({
    id: "gemini",
    name: "Google Gemini (AI Studio)",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    authType: "query",
    protocol: "gemini",
    freeTier: true,
    vision: true,
    rpmLimit: 15,
    models: [
      "gemini-3.8-flash",
      "gemini-3.8-pro",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gemini-2.5-flash-thinking-preview",
      "gemini-2.0-flash",
      "gemini-2.0-flash-lite",
      "gemini-1.5-pro",
      "gemini-1.5-flash",
      "gemini-1.5-flash-8b",
      "text-embedding-004",
      "aqa",
    ],
  }),
  nvidia: def({
    id: "nvidia",
    name: "Nvidia NIM",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    freeTier: true,
    vision: true,
    quirks: { dropClientMetadata: true },
    models: ["meta/llama-3.3-70b-instruct", "nvidia/llama-3.1-nemotron-70b-instruct"],
  }),
  openrouter: def({
    id: "openrouter",
    name: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    freeTier: true,
    vision: true,
    models: [
      "meta-llama/llama-3.3-70b-instruct:free",
      "deepseek/deepseek-r1:free",
      "google/gemini-2.0-flash-exp:free",
    ],
  }),
  groq: def({
    id: "groq",
    name: "Groq Cloud",
    baseUrl: "https://api.groq.com/openai/v1",
    freeTier: true,
    rpmLimit: 30,
    models: [
      "llama-3.3-70b-versatile",
      "llama-3.1-8b-instant",
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      // Guard models (kind MODERATION -> POST /v1/moderations).
      "meta-llama/llama-prompt-guard-2-22m",
      "openai/gpt-oss-safeguard-20b",
    ],
  }),
  cerebras: def({
    id: "cerebras",
    name: "Cerebras Inference",
    baseUrl: "https://api.cerebras.ai/v1",
    freeTier: true,
    rpmLimit: 30,
    models: ["gpt-oss-120b", "qwen-3.8-27b", "llama3.3-70b", "llama3.1-8b"],
  }),
  sambanova: def({
    id: "sambanova",
    name: "SambaNova Systems",
    baseUrl: "https://api.sambanova.ai/v1",
    freeTier: true,
    models: ["Meta-Llama-3.3-70B-Instruct", "Qwen2.5-72B-Instruct"],
  }),
  ollama: def({
    id: "ollama",
    name: "Ollama Cloud",
    baseUrl: "https://ollama.com/api/chat",
    validateUrl: "https://ollama.com/api/tags",
    protocol: "ollama",
    freeTier: true,
    vision: true,
    website: "https://ollama.com",
    apiKeyUrl: "https://ollama.com/settings/keys",
  }),
  deepseek: def({
    id: "deepseek",
    name: "DeepSeek API",
    baseUrl: "https://api.deepseek.com/v1",
    // Price lives in PROVIDER_PRICING above (P1-A7).
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-pro"],
  }),
  alibaba: def({
    id: "alibaba",
    name: "Alibaba Cloud (DashScope / Qwen)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    freeTier: true,
    // Price lives in PROVIDER_PRICING above (P1-A7).
    vision: true,
    models: [
      "qwen-max",
      "qwen-plus",
      "qwen-turbo",
      "qwen2.5-coder-32b-instruct",
      "qwen2.5-72b-instruct",
    ],
  }),
  mistral: def({
    id: "mistral",
    name: "Mistral AI",
    baseUrl: "https://api.mistral.ai/v1",
    freeTier: true,
    // Price lives in PROVIDER_PRICING above (P1-A7).
    models: ["mistral-small-latest", "codestral-latest"],
  }),
  "kilo-gateway": def({
    id: "kilo-gateway",
    name: "Kilo Gateway",
    baseUrl: "https://api.kilo.ai/api/gateway/chat/completions",
    validateUrl: "https://api.kilo.ai/api/gateway/models",
    freeTier: true,
    vision: true,
    alias: "kgw",
  }),
  huggingface: def({
    id: "huggingface",
    name: "Hugging Face (Router)",
    baseUrl: "https://router.huggingface.co/v1",
    freeTier: true,
    tools: false,
    alias: "hf",
  }),
  pollinations: def({
    id: "pollinations",
    name: "Pollinations.ai (Keyless)",
    baseUrl: "https://gen.pollinations.ai/v1",
    freeTier: true,
    tools: false,
    models: ["openai", "deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-flash", "openai/gpt-oss-20b"],
  }),
};

export const CUSTOM_PROVIDER_REGISTRY: Record<string, ProviderConfig> = {};

/** A price as `estimateCost` accepts it: finite and >= 0, otherwise 0. */
function normalizePrice(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function registerCustomProvider(id: string, cfg: Partial<ProviderConfig> & { baseUrl: string }): void {
  CUSTOM_PROVIDER_REGISTRY[id] = {
    id,
    name: cfg.name || id,
    baseUrl: cfg.baseUrl,
    authType: cfg.authType || "bearer",
    protocol: cfg.protocol,
    headerName: cfg.headerName,
    ...(cfg.responsesUrl ? { responsesUrl: cfg.responsesUrl } : {}),
    ...(cfg.messagesUrl ? { messagesUrl: cfg.messagesUrl } : {}),
    ...(cfg.modelsUrl ? { modelsUrl: cfg.modelsUrl } : {}),
    ...(cfg.urlSuffix ? { urlSuffix: cfg.urlSuffix } : {}),
    ...(cfg.modelProtocols ? { modelProtocols: cfg.modelProtocols } : {}),
    ...(cfg.headers ? { headers: cfg.headers } : {}),
    models: cfg.models || [],
    freeTier: cfg.freeTier ?? true,
    // Stored prices are what `estimateCost` charges (P1-A7); anything that is
    // not a finite, non-negative number counts as unknown (0).
    costPerMillionInput: normalizePrice(cfg.costPerMillionInput),
    costPerMillionOutput: normalizePrice(cfg.costPerMillionOutput),
    supportsStreaming: cfg.supportsStreaming ?? true,
    supportsTools: cfg.supportsTools ?? true,
    supportsVision: cfg.supportsVision ?? false,
  } as ProviderConfig;
}

/** Own-property lookup: a key like "constructor" must not hit Object.prototype. */
function ownEntry<T>(table: Record<string, T>, id: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, id) ? table[id] : undefined;
}

export function isBuiltInProvider(id: string): boolean {
  return ownEntry(PROVIDER_REGISTRY, id) !== undefined;
}

export function getProviderConfig(id: string): ProviderConfig | undefined {
  return ownEntry(PROVIDER_REGISTRY, id) ?? ownEntry(CUSTOM_PROVIDER_REGISTRY, id);
}
