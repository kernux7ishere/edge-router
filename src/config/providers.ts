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
    costPerMillionInput: s.costIn ?? 0,
    costPerMillionOutput: s.costOut ?? 0,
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
    costIn: 0.14,
    costOut: 0.28,
    models: ["deepseek-chat", "deepseek-reasoner", "deepseek-flash", "deepseek-v4-pro"],
  }),
  alibaba: def({
    id: "alibaba",
    name: "Alibaba Cloud (DashScope / Qwen)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    freeTier: true,
    costIn: 0.2,
    costOut: 0.6,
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
    costIn: 0.2,
    costOut: 0.6,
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
    costPerMillionInput: cfg.costPerMillionInput ?? 0,
    costPerMillionOutput: cfg.costPerMillionOutput ?? 0,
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
