// EdgeRouter model catalog, context-window inference, and availability resolver.

import { PROVIDER_REGISTRY } from "./providers";
import { normalizeProviderId } from "./providerAliases";
import type { AdminConfigView } from "@/admin/store";

export type ModelCapabilities = {
  streaming?: boolean;
  tools?: boolean;
  vision?: boolean;
};

export type ModelPricing = {
  input_per_million: number;
  output_per_million: number;
  free_tier: boolean;
};

export type ModelEntry = {
  providerId: string;
  modelId: string;
  source: "upstream" | "static" | "custom";
  verifiedAt?: string;
  pricing?: ModelPricing;
  context_length?: number;
  capabilities?: ModelCapabilities;
  owned_by?: string;
};

/** Fallback model rosters per built-in provider when live discovery has not run. */
export const STATIC_PROVIDER_CATALOGS: Record<string, string[]> = {
  "cloudflare-ai": [
    // Text generation
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-4-scout-17b-16e-instruct",
    "@cf/qwen/qwen2.5-coder-32b-instruct",
    "@cf/qwen/qwen3.8-27b",
    "@cf/openai/gpt-oss-120b",
    "@cf/openai/gpt-oss-20b",
    "@cf/mistralai/mistral-small-3.1-24b-instruct",
    "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
    // Decision & moderation
    "@cf/cloudflare/clef-omni",
    "@cf/cloudflare/clef-flash",
    "@cf/cloudflare/clairic",
    "@cf/meta/llama-guard-3-8b",
    // Embeddings & reranking
    "@cf/baai/bge-large-en-v1.5",
    "@cf/baai/bge-small-en-v1.5",
    "@cf/baai/bge-m3",
    "@cf/qwen/qwen3-embedding-0.6b",
    "@cf/baai/bge-reranker-base",
    // Audio & image
    "@cf/openai/whisper",
    "@cf/openai/whisper-large-v3-turbo",
    "@cf/deepgram/nova-3",
    "@cf/deepgram/aura-1",
    "@cf/black-forest-labs/flux-1-schnell",
    "@cf/black-forest-labs/flux-2-klein-4b",
  ],
  antigravity: [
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
  github: [
    "gpt-5-mini",
    "gpt-5.3-codex",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "gpt-5.6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-6-astra",
    "gpt-6-luna",
    "gpt-6-sol",
    "claude-fable-5",
    "claude-haiku-4.5",
    "claude-opus-4.8",
    "claude-sonnet-4.6",
    "claude-sonnet-5",
    "gemini-3.8-flash",
    "gemini-4-argon",
    "kimi-k3",
  ],
  "kilo-gateway": [
    "kilo-auto/free",
    "nvidia/nemotron-3-super-120b-a12b:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "kwaipilot/kat-coder-pro-v2.5:free",
    "kilo-auto/frontier",
    "kilo-auto/balanced",
  ],
  glm: [
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.2",
    "glm-5.1",
    "glm-5-turbo",
    "glm-5",
    "glm-4.7",
    "glm-4.6v",
  ],
  kimi: [
    "kimi-k3",
    "k3",
    "k3.1-pro",
    "k3.1-pro-highspeed",
    "kimi-for-coding",
    "kimi-for-coding-highspeed",
    "kimi-k2.7-code",
    "kimi-k2.7-code-highspeed",
    "kimi-k2.6",
    "kimi-k2.5",
    "kimi-k2.5-thinking",
    "kimi-latest",
  ],
  ollama: [
    "gpt-oss:120b",
    "kimi-k2.5",
    "glm-5",
    "minimax-m2.5",
    "glm-4.7-flash",
    "qwen3.5",
    "minimax-m3",
    "deepseek-v4.1-flash:cloud",
  ],
  gemini: [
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
  alibaba: [
    "qwen-max",
    "qwen-plus",
    "qwen-turbo",
    "qwen2.5-coder-32b-instruct",
    "qwen2.5-72b-instruct",
  ],
  groq: [
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "qwen/qwen3-32b",
    "openai/gpt-oss-120b",
    "openai/gpt-oss-20b",
  ],
  cerebras: [
    "llama3.3-70b",
    "llama3.1-8b",
    "gpt-oss-120b",
    "zai-glm-4.7",
    "qwen-3.8-27b",
    "qwen-3-235b-a22b-instruct-2507",
  ],
  sambanova: ["Meta-Llama-3.3-70B-Instruct", "Qwen2.5-72B-Instruct", "MiniMax-M2.7"],
  openrouter: [
    "meta-llama/llama-3.3-70b-instruct:free",
    "deepseek/deepseek-r1:free",
    "deepseek/deepseek-v4.1-flash",
    "inclusionai/ling-3.0-flash-vl:free",
  ],
  deepseek: [
    "deepseek-chat",
    "deepseek-reasoner",
    "deepseek-flash",
    "deepseek-v4-pro",
    "deepseek-v4-pro-max",
    "deepseek-v4-flash",
  ],
  mistral: [
    "mistral-large-latest",
    "mistral-small-latest",
    "codestral-latest",
    "mistral-medium-latest",
  ],
  pollinations: [
    "openai",
    "deepseek/deepseek-v4.1-flash",
    "qwen/qwen3.8-flash",
    "openai/gpt-oss-20b",
  ],
  nvidia: [
    "meta/llama-3.3-70b-instruct",
    "nvidia/llama-3.1-nemotron-70b-instruct",
    "nvidia/nemotron-3.5-lightning-30b-a3b",
    "nvidia/nemotron-3-ultra-550b-a55b",
    "deepseek-ai/deepseek-v4-pro",
    "deepseek-ai/deepseek-v4-flash",
    "z-ai/glm-5.2",
    "moonshotai/kimi-k2.6",
  ],
};

/** Known exact context window sizes (tokens); 0 indicates non-chat / unknown. */
export const MODEL_CONTEXT: Record<string, number> = {
  // Cloudflare Workers AI
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": 24_000,
  "@cf/meta/llama-4-scout-17b-16e-instruct": 131_000,
  "@cf/qwen/qwen2.5-coder-32b-instruct": 32_768,
  "@cf/qwen/qwen3.8-27b": 262_144,
  "@cf/openai/gpt-oss-120b": 128_000,
  "@cf/openai/gpt-oss-20b": 128_000,
  "@cf/mistralai/mistral-small-3.1-24b-instruct": 128_000,
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": 1_048_576,
  "@cf/cloudflare/clef-omni": 64_000,
  "@cf/cloudflare/clef-flash": 24_576,
  "@cf/cloudflare/clairic": 65_536,
  "@cf/meta/llama-guard-3-8b": 131_072,
  "@cf/baai/bge-m3": 60_000,
  "@cf/qwen/qwen3-embedding-0.6b": 8_192,
  // Google AI Studio
  "gemini-3.8-flash": 1_048_576,
  "gemini-3.8-pro": 1_048_576,
  "gemini-2.5-pro": 1_048_576,
  "gemini-2.5-flash": 1_048_576,
  "gemini-2.5-flash-thinking-preview": 1_048_576,
  "gemini-2.0-flash": 1_048_576,
  "gemini-2.0-flash-lite": 1_048_576,
  "gemini-1.5-pro": 2_097_152,
  "gemini-1.5-flash": 1_048_576,
  "gemini-1.5-flash-8b": 1_048_576,
  "text-embedding-004": 2_048,
  aqa: 0,
  // Open-weight & multi-provider models
  "llama-3.3-70b-versatile": 131_072,
  "llama-3.1-8b-instant": 131_072,
  "llama3.3-70b": 131_072,
  "llama3.1-8b": 131_072,
  "gpt-oss-120b": 131_072,
  "gpt-oss-20b": 131_072,
  "qwen-3.8-27b": 262_144,
  "qwen3.8-27b": 262_144,
  "deepseek-r1": 65_536,
  "deepseek-v4.1-flash": 1_048_576,
  "deepseek-v4-flash": 1_048_576,
  "deepseek-v4-pro": 1_048_576,
  "deepseek-v4-pro-max": 1_048_576,
  "glm-5.2": 200_000,
  "kimi-k2.6": 262_144,
};

const FULL_CAPABILITIES: ModelCapabilities = { streaming: true, tools: true, vision: true };

const FREE_1M_MULTIMODAL: Partial<ModelEntry> = {
  pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
  context_length: 1_048_576,
  capabilities: FULL_CAPABILITIES,
};

export const MODEL_METADATA: Record<string, Partial<ModelEntry>> = {
  "qwen-max": {
    pricing: { input_per_million: 0.2, output_per_million: 0.6, free_tier: true },
    context_length: 32_768,
    capabilities: FULL_CAPABILITIES,
  },
  "qwen-plus": {
    pricing: { input_per_million: 0.1, output_per_million: 0.3, free_tier: true },
    context_length: 131_072,
    capabilities: FULL_CAPABILITIES,
  },
  "gemini-2.5-pro": {
    pricing: { input_per_million: 1.25, output_per_million: 5.0, free_tier: true },
    context_length: 2_097_152,
    capabilities: FULL_CAPABILITIES,
  },
  "gemini-2.5-flash": FREE_1M_MULTIMODAL,
  "gemini-2.0-flash": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-low": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-medium": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-high": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-xhigh": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-tiered-high": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-tiered-xhigh": FREE_1M_MULTIMODAL,
  "gemini-4-hydrogen-sonar": FREE_1M_MULTIMODAL,
};

const providerModelSetCache = new Map<string, Set<string>>();

export function getStaticCatalog(providerId: string): string[] {
  const canonical = normalizeProviderId(providerId);
  return STATIC_PROVIDER_CATALOGS[canonical] ?? STATIC_PROVIDER_CATALOGS[providerId] ?? [];
}

/** Memoized O(1) lookup set of models advertised by a built-in provider. */
export function getProviderModelSet(providerId: string): Set<string> {
  const canonical = normalizeProviderId(providerId);
  const hit = providerModelSetCache.get(canonical);
  if (hit) return hit;

  const cfg = PROVIDER_REGISTRY[canonical] ?? PROVIDER_REGISTRY[providerId];
  const roster = cfg?.models?.length ? cfg.models : getStaticCatalog(canonical);
  const set = new Set<string>(roster);
  providerModelSetCache.set(canonical, set);
  return set;
}

// Single deduplicated prefix-to-window table checked against the bare model slug.
const CONTEXT_WINDOW_RULES: ReadonlyArray<readonly [RegExp, number]> = [
  [/^gemini-/, 1_048_576],
  [/^claude-(?:opus|sonnet|haiku|fable|3)/i, 200_000],
  [/^gpt-6/i, 1_000_000],
  [/^gpt-5/i, 400_000],
  [/^gpt-oss/i, 131_072],
  [/^qwen/i, 262_144],
  [/^glm-[45]/i, 128_000],
  [/^zai-glm/i, 200_000],
  [/^(?:kimi-(?:k[23]|for-coding|latest)|k[3-9])/i, 262_144],
  [/^llama-4/i, 1_048_576],
  [/^(?:llama-[23]|meta-llama)/i, 131_072],
  [/^deepseek-(?:v4|r1|chat|reasoner|flash)/i, 1_048_576],
  [/^minimax/i, 1_048_576],
  [/^nemotron/i, 131_072],
  [/^mistral-(?:large|medium)/i, 131_072],
  [/^(?:mistral-small|codestral)/i, 256_000],
  [/^ling-/i, 262_144],
  [/^kat-/i, 131_072],
  [/^openai$/i, 131_072],
];

const VENDOR_PREFIX_RE = /^[^/]+\//;
const FREE_SUFFIX_RE = /:free$/;
const KILO_AUTO_RE = /^kilo-auto\/(?:free|balanced|frontier)/;

const MAX_CONTEXT_CACHE = 512;
const contextWindowCache = new Map<string, number>();

/** Resolves a model's token context window from exact tables or family patterns (0 = unknown). */
export function familyContext(modelId: string): number {
  const cached = contextWindowCache.get(modelId);
  if (cached !== undefined) return cached;

  const lower = modelId.toLowerCase();
  let resolved = 0;

  if (lower === "aqa") {
    resolved = 1_048_576;
  } else {
    const bare = (lower.startsWith("@cf/") ? lower.slice(4) : lower)
      .replace(VENDOR_PREFIX_RE, "")
      .replace(FREE_SUFFIX_RE, "");

    const exact = MODEL_CONTEXT[lower] ?? MODEL_CONTEXT[bare];
    if (exact !== undefined) {
      resolved = exact;
    } else if (KILO_AUTO_RE.test(lower)) {
      resolved = 131_072;
    } else {
      for (let i = 0; i < CONTEXT_WINDOW_RULES.length; i++) {
        const [pattern, windowSize] = CONTEXT_WINDOW_RULES[i];
        if (pattern.test(bare) || pattern.test(lower)) {
          resolved = windowSize;
          break;
        }
      }
    }
  }

  if (contextWindowCache.size >= MAX_CONTEXT_CACHE) {
    contextWindowCache.clear();
  }
  contextWindowCache.set(modelId, resolved);
  return resolved;
}

/** Builds a normalized `ModelEntry` combining static metadata with provider defaults. */
export function enrichModelMetadata(
  providerId: string,
  modelId: string,
  source: "upstream" | "static" | "custom" = "static",
  verifiedAt?: string,
): ModelEntry {
  const provider = PROVIDER_REGISTRY[normalizeProviderId(providerId)];
  const prefix = `${providerId}/`;
  const bareId = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
  const override = MODEL_METADATA[bareId] ?? MODEL_METADATA[modelId];

  return {
    providerId,
    modelId,
    source,
    verifiedAt,
    pricing: override?.pricing ?? {
      input_per_million: provider?.costPerMillionInput ?? 0,
      output_per_million: provider?.costPerMillionOutput ?? 0,
      free_tier: provider?.freeTier ?? true,
    },
    context_length: override?.context_length ?? familyContext(bareId),
    capabilities: override?.capabilities ?? {
      streaming: provider?.supportsStreaming ?? true,
      tools: provider?.supportsTools ?? true,
      vision: provider?.supportsVision ?? false,
    },
    owned_by: provider?.name || providerId,
  };
}

function buildAvailableModels(adminCfg?: AdminConfigView): ModelEntry[] {
  const result: ModelEntry[] = [];
  const seen = new Set<string>();

  const removedByProvider = new Map<string, Set<string>>();
  if (adminCfg?.removedModels) {
    for (const [providerId, list] of Object.entries(adminCfg.removedModels)) {
      if (list?.length) removedByProvider.set(providerId, new Set(list));
    }
  }

  const providerStates = adminCfg?.providerStates;
  const modelStates = adminCfg?.modelStates;
  const customModelsMap = adminCfg?.customModels;

  const isProviderActive = (providerId: string): boolean =>
    !providerStates || providerStates[providerId]?.enabled !== false;

  const isModelActive = (providerId: string, modelId: string): boolean => {
    if (!adminCfg) return true;
    if (modelStates?.[`${providerId}/${modelId}`]?.enabled === false) return false;
    if (modelStates?.[modelId]?.enabled === false) return false;
    return !removedByProvider.get(providerId)?.has(modelId);
  };

  // Built-in providers
  for (const [providerId, provider] of Object.entries(PROVIDER_REGISTRY)) {
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, providerId)) continue;
    if (!isProviderActive(providerId)) continue;

    const baseModels = provider.models?.length ? provider.models : getStaticCatalog(providerId);
    const customList = customModelsMap?.[providerId];
    const customSet = customList?.length ? new Set(customList) : undefined;

    for (let i = 0; i < baseModels.length; i++) {
      const mId = baseModels[i];
      if (!isModelActive(providerId, mId)) continue;
      const key = `${providerId}:${mId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(enrichModelMetadata(providerId, mId, customSet?.has(mId) ? "custom" : "static"));
    }

    if (customList) {
      for (let i = 0; i < customList.length; i++) {
        const mId = customList[i];
        if (!isModelActive(providerId, mId)) continue;
        const key = `${providerId}:${mId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(enrichModelMetadata(providerId, mId, "custom"));
      }
    }
  }

  // User-defined custom providers
  const customProviders = adminCfg?.customProviders;
  if (customProviders) {
    for (const [cpId, cp] of Object.entries(customProviders)) {
      if (!Object.prototype.hasOwnProperty.call(customProviders, cpId)) continue;
      if (!cp || typeof cp !== "object" || !isProviderActive(cpId)) continue;

      const prefix = `${cpId}/`;
      const pricing: ModelPricing = {
        input_per_million: cp.costPerMillionInput ?? 0,
        output_per_million: cp.costPerMillionOutput ?? 0,
        free_tier: cp.freeTier ?? false,
      };
      const capabilities: ModelCapabilities = {
        streaming: cp.supportsStreaming ?? true,
        tools: cp.supportsTools ?? false,
        vision: cp.supportsVision ?? false,
      };
      const ownedBy = cp.name || cpId;

      const lists = [cp.models, customModelsMap?.[cpId]];
      for (const list of lists) {
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const raw = list[i];
          const mId = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
          if (!isModelActive(cpId, mId)) continue;
          const key = `${cpId}:${mId}`;
          if (seen.has(key)) continue;
          seen.add(key);

          result.push({
            providerId: cpId,
            modelId: `${cpId}/${mId}`,
            source: "custom",
            pricing,
            context_length: 128_000,
            capabilities,
            owned_by: ownedBy,
          });
        }
      }
    }
  }

  return result;
}

let cachedCatalog: { signature: string; models: ModelEntry[] } | null = null;
const modelsByConfigRef = new WeakMap<object, ModelEntry[]>();

function computeCatalogSignature(cfg: AdminConfigView): string {
  return [
    JSON.stringify(cfg.providerStates ?? null),
    JSON.stringify(cfg.customModels ?? null),
    JSON.stringify(cfg.modelStates ?? null),
    JSON.stringify(cfg.removedModels ?? null),
    JSON.stringify(cfg.customProviders ?? null),
  ].join("|");
}

/** Returns all enabled models across built-in and custom providers, memoized per config snapshot. */
export function listAllAvailableModels(adminCfg?: AdminConfigView): ModelEntry[] {
  if (!adminCfg) {
    if (!cachedCatalog || cachedCatalog.signature !== "") {
      cachedCatalog = { signature: "", models: buildAvailableModels(undefined) };
    }
    return cachedCatalog.models;
  }

  const byRef = modelsByConfigRef.get(adminCfg);
  if (byRef) return byRef;

  const signature = computeCatalogSignature(adminCfg);
  if (cachedCatalog && cachedCatalog.signature === signature) {
    modelsByConfigRef.set(adminCfg, cachedCatalog.models);
    return cachedCatalog.models;
  }

  const models = buildAvailableModels(adminCfg);
  cachedCatalog = { signature, models };
  modelsByConfigRef.set(adminCfg, models);
  return models;
}
