/**
 * Unified Model Registry (Single Source of Truth)
 *
 * Centralizes model definitions, capabilities, pricing metadata, and static
 * fallback catalogs for all providers supported by EdgeRouter.
 */

import { PROVIDER_REGISTRY } from "./providers";
import { normalizeProviderId } from "./providerAliases";
import type { AdminConfig, AdminConfigView } from "@/admin/store";

export interface ModelCapabilities {
  streaming?: boolean;
  tools?: boolean;
  vision?: boolean;
}

export interface ModelPricing {
  input_per_million: number;
  output_per_million: number;
  free_tier: boolean;
}

export interface ModelEntry {
  providerId: string;
  modelId: string;
  source: "upstream" | "static" | "custom";
  verifiedAt?: string;
  pricing?: ModelPricing;
  context_length?: number;
  capabilities?: ModelCapabilities;
  owned_by?: string;
}

export const STATIC_PROVIDER_CATALOGS: Record<string, string[]> = {
  // Verified against https://developers.cloudflare.com/workers-ai/models/ on
  // 2026-12-05. Removed entries (llama-3.1-70b-instruct, llama-3-8b-instruct,
  // qwen2.5-72b-instruct, mistral-7b-instruct-v0.2, gemma-7b-it, gemma-2b-it,
  // llama-3.1-8b-instruct) answer an AiError from the binding, so they must not
  // be offered. `melotts` + `whisper` there are deprecated (see the audio
  // adapter); they keep working until their retirement date.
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
    // Decision / safety
    "@cf/cloudflare/clef-omni",
    "@cf/cloudflare/clef-flash",
    "@cf/cloudflare/clairic",
    // Moderators (kind MODERATION, served by POST /v1/moderations).
    "@cf/meta/llama-guard-3-8b",
    "@cf/meta/llama-prompt-guard-2-22m",
    "@cf/openai/gpt-oss-safeguard-20b",
    // Embeddings + rerank
    "@cf/baai/bge-large-en-v1.5",
    "@cf/baai/bge-small-en-v1.5",
    "@cf/baai/bge-m3",
    "@cf/qwen/qwen3-embedding-0.6b",
    "@cf/baai/bge-reranker-base",
    // Speech + image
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
  mistral: ["mistral-large-latest", "mistral-small-latest", "codestral-latest", "mistral-medium-latest"],
  pollinations: ["openai", "deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-flash", "openai/gpt-oss-20b"],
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

/**
 * Model id → real context window (tokens), as reported by the provider's own
 * docs/discovery. `0`/absent means unknown: the UI shows "?" and the write path
 * stores 0 — never the old blanket 128k guess.
 */
export const MODEL_CONTEXT: Record<string, number> = {
  // Workers AI — read from developers.cloudflare.com (2026-12-05).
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
  // Antigravity serves the same Gemini/Claude/GPT families under variant names
  // (`gemini-3.8-flash-high`), matched by prefix in `familyContext()`.
  // Non-LLM Workers AI surfaces (embedding/rerank/stt/tts/image) are sized by
  // their input, not a chat context window: 0 = unknown is accurate.
  // Gemini (AI Studio)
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
  "aqa": 0,
  // Open-weight families on other providers.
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

export const MODEL_METADATA: Record<string, Partial<ModelEntry>> = {
  "qwen-max": {
    pricing: { input_per_million: 0.2, output_per_million: 0.6, free_tier: true },
    context_length: 32768,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "qwen-plus": {
    pricing: { input_per_million: 0.1, output_per_million: 0.3, free_tier: true },
    context_length: 131072,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-2.5-flash": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-2.0-flash": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-2.5-pro": {
    pricing: { input_per_million: 1.25, output_per_million: 5.0, free_tier: true },
    context_length: 2097152,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-low": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-medium": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-high": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-xhigh": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-tiered-high": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-tiered-xhigh": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gemini-4-hydrogen-sonar": {
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 1048576,
    capabilities: { streaming: true, tools: true, vision: true },
  },
};

export function getStaticCatalog(providerId: string): string[] {
  const norm = normalizeProviderId(providerId);
  return STATIC_PROVIDER_CATALOGS[norm] || STATIC_PROVIDER_CATALOGS[providerId] || [];
}

/**
 * Set of every model id a provider can serve (registry models + static catalog).
 * Memoized per provider so hot-path membership checks in `resolveCandidates`
 * avoid rebuilding arrays and doing O(n) `Array.includes` scans.
 *
 * The built-in registry is immutable at runtime (custom providers are stored
 * separately in the admin config), so this cache never needs invalidation.
 */
const providerModelSetCache = new Map<string, Set<string>>();

export function getProviderModelSet(providerId: string): Set<string> {
  const norm = normalizeProviderId(providerId);
  const cached = providerModelSetCache.get(norm);
  if (cached) return cached;

  const prov = PROVIDER_REGISTRY[norm] || PROVIDER_REGISTRY[providerId];
  const models = prov?.models?.length ? prov.models : getStaticCatalog(norm);
  const set = new Set<string>(models);
  providerModelSetCache.set(norm, set);
  return set;
}

/** Context of a provider variant id, by the model family it belongs to. */
const FAMILY_CONTEXT: Array<[RegExp, number]> = [
  [/^gemini-4/, 1_048_576],
  [/^gemini-3\.8-(flash|pro)/, 1_048_576],
  [/^gemini-3\.\d+-(flash|pro)/, 1_048_576],
  [/^gemini-/, 1_048_576],
  [/^claude-(opus|sonnet|haiku)-/i, 200_000],
  [/^claude-3/i, 200_000],
  [/^gpt-oss/, 131_072],
  [/^qwen/, 262_144],
];

/** Window of a known model: exact id, then its family, else 0 (unknown). */
/** Context windows and pricing published by the major providers (per model family). */
const PROVIDER_CONTEXT: Array<[RegExp, number]> = [
  // OpenAI (GitHub Models serves the same windows).
  [/^gpt-6/i, 1_000_000],
  [/^gpt-5\.\d+-(mini|codex|luna|sol|terra)/i, 400_000],
  [/^gpt-5\.\d+/i, 400_000],
  [/^gpt-5/i, 400_000],
  // Anthropic.
  [/^claude-(opus|sonnet|haiku)-\d/i, 200_000],
  [/^claude-fable/i, 200_000],
  // Z.ai.
  [/^glm-5/i, 128_000],
  [/^glm-4\.\d+v/i, 128_000],
  [/^glm-4/i, 128_000],
  // Moonshot.
  [/^kimi-k3/i, 262_144],
  [/^k[3-9]/i, 262_144],
  [/^kimi-for-coding/i, 262_144],
  [/^kimi-k2/i, 262_144],
  [/^kimi-latest/i, 262_144],
  // Other open-weight families (OpenRouter/Nvidia/SambaNova/Ollama/Pollinations).
  [/^llama-4/i, 1_048_576],
  [/^llama-(3|2)/i, 131_072],
  [/^meta-llama/i, 131_072],
  [/^deepseek-(v4|r1|chat|reasoner|flash)/i, 1_048_576],
  [/^minimax/i, 1_048_576],
  [/^nemotron/i, 131_072],
  [/^mistral-(large|medium)/i, 131_072],
  [/^mistral-small|^codestral/i, 256_000],
  [/^ling-/i, 262_144],
  [/^kat-/i, 131_072],
  [/^zai-glm/i, 200_000],
  [/^openai$/i, 131_072], // Pollinations alias of an OpenAI model
];

export function familyContext(modelId: string): number {
  // Provider-qualified ids (`meta-llama/llama-3.3-70b-instruct:free`,
  // `deepseek-ai/deepseek-v4-pro`) match on the model segment.
  const id = modelId.toLowerCase();
  if (id === "aqa") return 1_048_576; // Google AQA runs on Gemini 1.5
  // `@cf/<publisher>/<model>` keeps the namespace for exact lookup; ids with a
  // vendor prefix (`deepseek-ai/deepseek-v4-pro`) match on the model segment.
  const bare = id.replace(/^@cf\//, "").replace(/^[^/]+\//, "").replace(/:free$/, "");
  const exact = MODEL_CONTEXT[id] ?? MODEL_CONTEXT[bare];
  if (exact !== undefined) return exact;
  for (const [rx, ctx] of FAMILY_CONTEXT) if (rx.test(bare) || rx.test(id)) return ctx;
  for (const [rx, ctx] of PROVIDER_CONTEXT) if (rx.test(bare)) return ctx;
  // Router auto-routes pick at runtime; size them as the small-model default.
  if (/^kilo-auto\/(free|balanced|frontier)/.test(id)) return 131_072;
  // Google AQA (attributed question answering on Gemini 1.5): no chat window.
  if (bare === "aqa") return 1_048_576;
  return 0;
}

export function enrichModelMetadata(
  providerId: string,
  modelId: string,
  source: "upstream" | "static" | "custom" = "static",
  verifiedAt?: string
): ModelEntry {
  const provCfg = PROVIDER_REGISTRY[normalizeProviderId(providerId)];
  // Avoid `new RegExp` per call (compiled hundreds of times per catalog build).
  const prefix = `${providerId}/`;
  const cleanId = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;
  const meta = MODEL_METADATA[cleanId] || MODEL_METADATA[modelId] || {};

  const pricing: ModelPricing = meta.pricing || {
    input_per_million: provCfg?.costPerMillionInput ?? 0,
    output_per_million: provCfg?.costPerMillionOutput ?? 0,
    free_tier: provCfg?.freeTier ?? true,
  };

  const capabilities: ModelCapabilities = meta.capabilities || {
    streaming: provCfg?.supportsStreaming ?? true,
    tools: provCfg?.supportsTools ?? true,
    vision: provCfg?.supportsVision ?? false,
  };

  return {
    providerId,
    modelId,
    source,
    verifiedAt,
    pricing,
    // `MODEL_CONTEXT` holds the real window when one is known; 0 = unknown
    // (the old 128k blanket guess made the UI promise a window the model lacks).
    context_length: meta.context_length ?? familyContext(cleanId),
    capabilities,
    owned_by: provCfg?.name || providerId,
  };
}

function buildAvailableModels(adminCfg?: AdminConfigView): ModelEntry[] {
  const entries: ModelEntry[] = [];
  const seen = new Set<string>();

  // Precompute removed-model Sets so per-model checks are O(1) instead of
  // O(n) `Array.includes` scans over each provider's removed list.
  const removedSets = new Map<string, Set<string>>();
  if (adminCfg?.removedModels) {
    for (const [pId, list] of Object.entries(adminCfg.removedModels)) {
      if (list) removedSets.set(pId, new Set(list));
    }
  }

  const isProviderEnabled = (pId: string): boolean => {
    if (!adminCfg?.providerStates) return true;
    return adminCfg.providerStates[pId]?.enabled !== false;
  };

  const isModelEnabled = (pId: string, mId: string): boolean => {
    if (!adminCfg) return true;
    const key = `${pId}/${mId}`;
    if (adminCfg.modelStates?.[key]?.enabled === false) return false;
    if (adminCfg.modelStates?.[mId]?.enabled === false) return false;
    if (removedSets.get(pId)?.has(mId)) return false;
    return true;
  };

  // 1. Built-in providers (own entries only: object literals inherit
  //    `constructor`, `toString`, … which are not providers)
  for (const [pId, prov] of Object.entries(PROVIDER_REGISTRY)) {
    if (!Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, pId)) continue;
    if (!isProviderEnabled(pId)) continue;

    const baseModels = prov.models?.length > 0 ? prov.models : getStaticCatalog(pId);
    const customList = adminCfg?.customModels?.[pId] || [];
    const allModels = Array.from(new Set([...baseModels, ...customList]));

    for (const mId of allModels) {
      if (!isModelEnabled(pId, mId)) continue;
      const dedupeKey = `${pId}:${mId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      entries.push(enrichModelMetadata(pId, mId, customList.includes(mId) ? "custom" : "static"));
    }
  }

  // 2. Custom providers
  if (adminCfg?.customProviders) {
    for (const [cpId, cp] of Object.entries(adminCfg.customProviders)) {
      if (!Object.prototype.hasOwnProperty.call(adminCfg.customProviders, cpId)) continue;
      if (!cp || typeof cp !== "object") continue;
      if (!isProviderEnabled(cpId)) continue;
      const customList = adminCfg.customModels?.[cpId] || [];
      const allModels = Array.from(new Set([...(cp.models || []), ...customList]));

      for (const rawModelId of allModels) {
        // Store the canonical `provider/model` id: that is the id
        // /v1/chat/completions and resolveCandidates accept, so a client can
        // send back anything /v1/models returned. Model names may themselves
        // contain slashes, so only strip our own prefix.
        const prefix = `${cpId}/`;
        const mId = rawModelId.startsWith(prefix) ? rawModelId.slice(prefix.length) : rawModelId;
        if (!isModelEnabled(cpId, mId)) continue;
        const canonicalId = `${cpId}/${mId}`;
        const dedupeKey = `${cpId}:${mId}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        entries.push({
          providerId: cpId,
          modelId: canonicalId,
          source: "custom",
          pricing: {
            input_per_million: cp.costPerMillionInput ?? 0,
            output_per_million: cp.costPerMillionOutput ?? 0,
            free_tier: cp.freeTier ?? false,
          },
          context_length: 128000,
          capabilities: {
            streaming: cp.supportsStreaming ?? true,
            tools: cp.supportsTools ?? false,
            vision: cp.supportsVision ?? false,
          },
          owned_by: cp.name || cpId,
        });
      }
    }
  }

  return entries;
}

/**
 * Memoized wrapper around `buildAvailableModels`. The list only depends on a
 * small subset of AdminConfig fields, so we key on a lightweight signature to
 * avoid rebuilding the whole provider catalog on every call.
 */
let availableModelsCache: { key: string; models: ModelEntry[] } | null = null;
// Hot path: request handlers reuse the same (read-only) config object for the
// whole 5s cache window, so identity is enough to skip the signature build.
const availableModelsByConfig = new WeakMap<object, ModelEntry[]>();

export function listAllAvailableModels(adminCfg?: AdminConfigView): ModelEntry[] {
  if (!adminCfg) {
  if (!availableModelsCache || availableModelsCache.key !== "") {
  availableModelsCache = { key: "", models: buildAvailableModels(undefined) };
  }
  return availableModelsCache.models;
  }

  const byIdentity = availableModelsByConfig.get(adminCfg);
  if (byIdentity) return byIdentity;

  const key = [
  JSON.stringify(adminCfg.providerStates ?? {}),
  JSON.stringify(adminCfg.customModels ?? {}),
  JSON.stringify(adminCfg.modelStates ?? {}),
  JSON.stringify(adminCfg.removedModels ?? {}),
  JSON.stringify(adminCfg.customProviders ?? {}),
  ].join("|");

  if (availableModelsCache && availableModelsCache.key === key) {
  availableModelsByConfig.set(adminCfg, availableModelsCache.models);
  return availableModelsCache.models;
  }
  const models = buildAvailableModels(adminCfg);
  availableModelsCache = { key, models };
  availableModelsByConfig.set(adminCfg, models);
  return models;
}

