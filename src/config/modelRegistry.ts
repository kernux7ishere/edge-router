/**
 * Unified Model Registry (Single Source of Truth)
 *
 * Centralizes model definitions, capabilities, pricing metadata, and static
 * fallback catalogs for all providers supported by EdgeRouter.
 */

import { PROVIDER_REGISTRY } from "./providers";
import { normalizeProviderId } from "./providerAliases";
import type { AdminConfig } from "@/admin/store";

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
  "cloudflare-ai": [
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-3.1-70b-instruct",
    "@cf/meta/llama-3.1-8b-instruct",
    "@cf/meta/llama-3-8b-instruct",
    "@cf/qwen/qwen2.5-coder-32b-instruct",
    "@cf/qwen/qwen2.5-72b-instruct",
    "@cf/deepseek-ai/deepseek-r1-distill-qwen-32b",
    "@cf/mistral/mistral-7b-instruct-v0.2",
    "@cf/google/gemma-7b-it",
    "@cf/google/gemma-2b-it",
    "@cf/baai/bge-large-en-v1.5",
    "@cf/baai/bge-small-en-v1.5",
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
  claude: [
    "claude-fable-5-2",
    "claude-opus-5-5",
    "claude-opus-5",
    "claude-fable-5",
    "claude-sonnet-5-5",
    "claude-sonnet-5",
    "claude-haiku-5-5",
    "claude-haiku-4-5-20251001",
  ],
  anthropic: [
    "claude-sonnet-4-20250514",
    "claude-opus-4-20250514",
    "claude-3-5-sonnet-20241022",
  ],
  codex: [
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.4",
    "gpt-5.3-codex",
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
  "gemini-cli": [
    "gemini-3.1-pro-preview",
    "gemini-3-pro-preview",
    "gemini-3-flash-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
    "gemini-2.5-flash-lite",
  ],
  kiro: [
    "claude-opus-5.5",
    "claude-opus-5",
    "claude-opus-4.8",
    "claude-opus-4.7",
    "claude-opus-4.5",
    "claude-sonnet-5",
    "claude-sonnet-4.5",
    "claude-haiku-4.5",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "deepseek-3.2",
    "glm-5",
    "minimax-m2.5",
    "qwen3-coder-next",
  ],
  cline: [
    "anthropic/claude-opus-4.7",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-opus-4.6",
    "openai/gpt-5.3-codex",
    "openai/gpt-5.4",
    "google/gemini-3.1-pro-preview",
    "google/gemini-3.1-flash-lite-preview",
    "kwaipilot/kat-coder-pro",
  ],
  clinepass: [
    "cline-pass/glm-5.2",
    "cline-pass/kimi-k2.7-code",
    "cline-pass/kimi-k2.6",
    "cline-pass/deepseek-v4-pro",
    "cline-pass/deepseek-v4-flash",
    "cline-pass/mimo-v2.5",
    "cline-pass/mimo-v2.5-pro",
    "cline-pass/minimax-m3",
    "cline-pass/qwen3.7-max",
    "cline-pass/qwen3.7-plus",
  ],
  kilocode: [
    "anthropic/claude-sonnet-4-20250514",
    "anthropic/claude-opus-4-20250514",
    "google/gemini-2.5-pro",
    "google/gemini-2.5-flash",
    "openai/gpt-4.1",
    "openai/o3",
    "deepseek/deepseek-chat",
    "deepseek/deepseek-reasoner",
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
  "glm-cn": [
    "glm-5.3",
    "glm-5.3-flash",
    "glm-5.2",
    "glm-5.1",
    "glm-5-turbo",
    "glm-5",
    "glm-4.7",
    "glm-4.6v",
    "glm-4.6",
    "glm-4.5-air",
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
  "grok-cli": [
    "grok-build",
    "grok-4.7",
    "grok-4.5",
    "grok-4.5-high",
    "grok-4.5-medium",
    "grok-4.5-low",
  ],
  xai: [
    "grok-4.7",
    "grok-4.6",
    "grok-4.5",
    "grok-4",
    "grok-4-fast-reasoning",
    "grok-code-fast-1",
    "grok-3",
  ],
  "codebuddy-cn": [
    "glm-5.2",
    "glm-5.1",
    "minimax-m3",
    "hy3",
    "hy4-preview",
    "glm-5.3",
    "glm-5.3-flash",
    "kimi-k3-1",
    "kimi-k2.8-preview",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
  ],
  "codebuddy-intl": [
    "glm-5.2",
    "glm-5.1",
    "glm-5.0",
    "glm-5.0-turbo",
    "glm-5v-turbo",
    "glm-4.7",
    "minimax-m3",
    "minimax-m2.7",
    "kimi-k2.7",
    "kimi-k2.6",
    "kimi-k2.5",
    "hy3-preview",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
  ],
  muse: [
    "muse-spark-1.3",
    "muse-spark-1.2",
    "muse-spark-1.1",
    "muse-spark-1.3-contributor",
    "muse-spark-1.2-contributor",
  ],
  nous: [
    "meituan/longcat-2.0:free",
    "meituan/longcat-2.5-preview:free",
    "stepfun/step-5-preview:free",
    "upstage/solar-mini4:free",
    "stepfun/step-3.7-flash:free",
    "poolside/laguna-s-2.1:free",
    "poolside/laguna-xs-2.1:free",
    "stealth/missingno",
  ],
  minimax: ["MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.5", "MiniMax-M2.1"],
  "minimax-cn": ["MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.5", "MiniMax-M2.1"],
  "minimax-code": ["MiniMax-M3.1-Flash-Preview", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed"],
  "minimax-code-global": ["MiniMax-M3.1-Flash-Preview", "MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed"],
  kimchi: [
    "minimax-m3",
    "kimi-k2.7",
    "kimi-k2.6",
    "kimi-k2.5",
    "nemotron-3-ultra-fp4",
    "minimax-m2.7",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
  ],
  "xiaomi-mimo": [
    "mimo-v2.6-pro",
    "mimo-v2.6-flash",
    "mimo-v2.6-pro-ultraspeed",
    "mimo-v2.5-pro",
    "mimo-v2.5",
    "mimo-v2-omni",
    "mimo-v2-flash",
  ],
  "xiaomi-tokenplan": ["mimo-v2.6-pro", "mimo-v2.6-flash"],
  trae: [
    "auto",
    "work",
    "gemini-3.1-pro",
    "gemini-3-flash-solo",
    "minimax-m3",
    "minimax-m2.7",
    "kimi-k2.5",
    "gpt-5.4",
    "gpt-5.2",
  ],
  zed: ["claude-sonnet-4-6", "claude-opus-4-6", "gpt-5.4", "gemini-3.1-pro-preview"],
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
  commandcode: [
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-v4-flash",
    "moonshotai/Kimi-K3.1-Pro",
    "moonshotai/Kimi-K2.7-Code",
    "moonshotai/Kimi-K2.6",
    "moonshotai/Kimi-K2.5",
    "zai-org/GLM-5.2",
    "zai-org/GLM-5.1",
    "MiniMaxAI/MiniMax-M3",
    "MiniMaxAI/MiniMax-M2.7",
    "Qwen/Qwen3.7-Max",
    "Qwen/Qwen3.7-Plus",
    "claude-fable-5-2",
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
  azure: [
    "gpt-4o",
    "gpt-4o-mini",
    "o1",
    "o3-mini",
    "gpt-4-turbo",
    "gpt-35-turbo",
    "text-embedding-3-small",
    "text-embedding-3-large",
  ],
  bedrock: [
    "us.anthropic.claude-opus-5",
    "us.anthropic.claude-sonnet-5",
    "us.anthropic.claude-fable-5",
    "us.anthropic.claude-opus-4-8",
    "us.anthropic.claude-opus-4-7",
    "us.anthropic.claude-sonnet-4-6",
    "us.anthropic.claude-opus-4-5-20251101-v1:0",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-3-haiku-20240307-v1:0",
    "anthropic.claude-3-7-sonnet-20250219-v1:0",
    "anthropic.claude-3-5-sonnet-20241022-v2:0",
  ],
  "bedrock-xai": ["us.xai.grok-4.6", "global.xai.grok-4.6"],
  vertex: [
    "gemini-4-argon",
    "gemini-3.1-pro-preview",
    "gemini-3.1-flash-lite-preview",
    "gemini-3-flash-preview",
    "gemini-2.5-flash",
  ],
  "vertex-partner": [
    "deepseek-ai/deepseek-v3.2-maas",
    "qwen/qwen3-next-80b-a3b-thinking-maas",
    "qwen/qwen3-next-80b-a3b-instruct-maas",
    "zai-org/glm-5-maas",
  ],
  openai: [
    "gpt-5.5",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.2",
    "gpt-5.1",
    "gpt-5",
    "gpt-5-mini",
    "gpt-5-nano",
    "gpt-4o",
    "gpt-4o-mini",
    "gpt-4.1",
    "gpt-4.1-mini",
    "o3",
    "o3-mini",
    "o4-mini",
    "o1",
    "o1-mini",
    "chatgpt-4o-latest",
    "gpt-4-turbo",
  ],
  alibaba: [
    "qwen-max",
    "qwen-plus",
    "qwen-turbo",
    "qwen2.5-coder-32b-instruct",
    "qwen2.5-72b-instruct",
  ],
  alicode: [
    "qwen3.5-plus",
    "kimi-k2.5",
    "glm-5",
    "MiniMax-M2.5",
    "qwen3-max-2026-01-23",
    "qwen3-coder-next",
    "qwen3-coder-plus",
    "glm-4.7",
  ],
  "alicode-intl": [
    "qwen3.5-plus",
    "kimi-k2.5",
    "glm-5",
    "MiniMax-M2.5",
    "qwen3-coder-next",
    "qwen3-coder-plus",
    "glm-4.7",
  ],
  "alims-intl": [
    "qwen3.5-plus",
    "kimi-k2.5",
    "glm-5",
    "MiniMax-M2.5",
    "qwen3-coder-next",
    "qwen3-coder-plus",
    "glm-4.7",
  ],
  "alitp-intl": [
    "auto",
    "qwen4-max",
    "qwen4-max-preview",
    "qwen3.8-max",
    "qwen3.8-flash",
    "qwen3.7-max",
    "qwen3.7-plus",
    "glm-5.3",
    "glm-5.2",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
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
  perplexity: ["sonar-pro", "sonar"],
  "perplexity-agent": [
    "perplexity/sonar",
    "openai/gpt-5.5",
    "openai/gpt-5.4",
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-opus-4-8",
    "google/gemini-3.1-pro-preview",
    "xai/grok-4.20-reasoning",
    "perplexity/glm-5.2",
    "perplexity/kimi-k2.7-code",
  ],
  "opencode-go": [
    "deepseek-flash",
    "glm-5.3-flash",
    "glm-5.3",
    "glm-5.2",
    "kimi-k3",
    "kimi-k2.7-code",
    "deepseek-v4-pro",
    "deepseek-v4.1-flash",
    "minimax-m3",
    "minimax-m2.7",
    "qwen3.8-max",
    "qwen3.8-flash",
    "grok-4.7",
    "grok-4.6",
    "gpt-5.6-luna",
    "gpt-6-luna",
    "claude-haiku-5-5",
  ],
  "opencode-zen": [
    "claude-fable-5",
    "claude-opus-5",
    "claude-opus-4-8",
    "claude-sonnet-5",
    "claude-sonnet-4-6",
    "gemini-3.8-flash",
    "gemini-3.1-pro",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.4",
    "grok-4.6",
    "deepseek-v4-pro",
    "deepseek-v4-flash-free",
    "glm-5.3",
    "minimax-m3",
    "kimi-k3",
    "big-pickle",
  ],
  "opendesign-go": [
    "deepseek-v4.1-flash",
    "deepseek-v4-pro",
    "glm-5.3-flash",
    "glm-5.2",
    "kimi-k3",
    "kimi-k2.7-code",
    "mimo-v2.6-pro",
    "qwen3.7-max",
    "gpt-6-sol",
    "claude-opus-5",
    "claude-sonnet-5",
    "gemini-3.8-flash",
    "grok-4.7",
  ],
  deeprelay: [
    "deepseek-v4.1-flash",
    "deepseek-v4-pro",
    "kimi-k3.1-pro",
    "kimi-k3",
    "glm-5.3",
    "glm-5.3-flash",
    "qwen3.8-max",
    "qwen3.8-flash",
    "minimax-m3.1-flash",
    "gpt-oss-120b",
  ],
  bazaarlink: [
    "auto:free",
    "claude-opus-4.7",
    "claude-sonnet-4.6",
    "gpt-5.5",
    "gpt-5.4",
    "grok-4.3",
    "gemini-3.1-pro-preview",
    "kimi-k2.6",
    "glm-5.1",
    "minimax-m3",
    "qwen3.6-plus",
  ],
  "api-airforce": ["gpt-oss-120b", "gpt-oss-20b", "kimi-k2.7-code"],
  agnes: ["agnes-2.5-flash", "agnes-2.5-pro", "agnes-2.5-pro-beta", "agnes-3.0-flash"],
  byteplus: [
    "seed-2-0-pro-260328",
    "seed-2-0-code-preview-260328",
    "seed-2-0-mini-260215",
    "seed-2-0-lite-260228",
    "kimi-k2-thinking-251104",
    "glm-4-7-251222",
    "gpt-oss-120b-250805",
  ],
  poolside: ["poolside/laguna-s-2.1", "poolside/laguna-xs-2.1"],
  cohere: ["command-r-plus-08-2024", "command-r-08-2024", "command-a-03-2025"],
  featherless: [
    "deepseek-ai/DeepSeek-V4-Pro",
    "deepseek-ai/DeepSeek-V4-Flash",
    "zai-org/GLM-5.2",
    "moonshotai/Kimi-K2.7-Code",
  ],
  fireworks: [
    "accounts/fireworks/models/deepseek-v3p1",
    "accounts/fireworks/models/llama-v3p3-70b-instruct",
    "accounts/fireworks/models/qwen3-235b-a22b",
  ],
  hyperbolic: [
    "Qwen/QwQ-32B",
    "deepseek-ai/DeepSeek-R1",
    "deepseek-ai/DeepSeek-V3",
    "meta-llama/Llama-3.3-70B-Instruct",
  ],
  nebius: ["meta-llama/Llama-3.3-70B-Instruct"],
  siliconflow: [
    "deepseek-ai/DeepSeek-V4-Pro",
    "deepseek-ai/DeepSeek-V4-Flash",
    "Qwen/Qwen3.5-397B-A17B",
    "zai-org/GLM-5.1",
    "moonshotai/Kimi-K2.6",
  ],
  together: [
    "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    "deepseek-ai/DeepSeek-R1",
    "Qwen/Qwen3-235B-A22B",
    "meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8",
  ],
  venice: [
    "venice-uncensored-1-2",
    "zai-org-glm-5",
    "qwen3-235b-a22b-instruct-2507",
    "qwen3-coder-480b-a35b-instruct-turbo",
    "deepseek-v4-pro",
  ],
  "volcengine-ark": [
    "Doubao-Seed-2.0-Code",
    "Doubao-Seed-2.0-pro",
    "DeepSeek-V4-Flash",
    "DeepSeek-V4-Pro",
    "GLM-5.1",
    "MiniMax-M2.7",
    "Kimi-K2.6",
  ],
  baidu: ["deepseek-v4-pro", "deepseek-v4-flash", "glm-5.2", "kimi-k2.6", "qwen3.5-397b-a17b"],
  tencent: ["hunyuan-turbos-latest", "hunyuan-t1-latest"],
  sensenova: ["sensenova-6.8-flash", "sensenova-6.8-flash-lite", "deepseek-v4-flash", "glm-5.3", "kimi-k3"],
  "sensenova-intl": ["sensenova-6.8-flash", "sensenova-6.8-flash-lite", "sensenova-u1.5-lite"],
  synthetic: [
    "hf:zai-org/GLM-5.3",
    "hf:zai-org/GLM-5.3-Flash",
    "hf:moonshotai/Kimi-K3",
    "hf:deepseek-ai/DeepSeek-V4.1-Flash",
    "hf:Qwen/Qwen3.8-27B",
    "hf:openai/gpt-oss-120b",
  ],
  morph: ["morph-v3-large", "morph-v3-fast", "morph-qwen35-397b", "morph-minimax27-230b"],
  runcrate: [
    "deepseek-ai/DeepSeek-V4.1-Flash",
    "zai-org/GLM-5.3",
    "zai-org/GLM-5.3-Flash",
    "Qwen/Qwen3.8-Flash",
    "openai/gpt-oss-120b",
  ],
  qwencloud: ["auto", "qwen4-max", "qwen3.8-max", "qwen3.8-flash", "glm-5.3", "deepseek-v4-pro"],
  tokenharbor: ["claude-opus-5.5", "claude-sonnet-5", "gpt-6-astra", "gpt-6-sol", "deepseek-v4.1-flash:free", "grok-4.7"],
  tokenrouter: [
    "anthropic/claude-haiku-4.5",
    "anthropic/claude-sonnet-4.6",
    "anthropic/claude-opus-4.8",
    "openai/gpt-5.4",
    "openai/gpt-5.5",
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-pro",
    "qwen/qwen3.8-max",
    "moonshotai/kimi-k3-free",
    "z-ai/glm-5.3-free",
  ],
  llm7: ["gpt-5.5", "claude-opus-5", "deepseek-v4-flash", "grok-4.5", "kimi-k3"],
  dahl: ["zai-org/GLM-5.3-Flash", "deepseek-ai/DeepSeek-V4-Flash-0731", "MiniMaxAI/MiniMax-M2.7"],
  atria: ["Atria-Dawn-Preview"],
  blackbox: ["claude-fable-5", "claude-opus-4.8", "claude-sonnet-4.6", "gpt-5.5", "gpt-5.4", "deepseek-v4-flash"],
};

const MODEL_METADATA: Record<string, Partial<ModelEntry>> = {
  "gpt-4o": {
    pricing: { input_per_million: 2.5, output_per_million: 10.0, free_tier: false },
    context_length: 128000,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "gpt-4o-mini": {
    pricing: { input_per_million: 0.15, output_per_million: 0.6, free_tier: false },
    context_length: 128000,
    capabilities: { streaming: true, tools: true, vision: true },
  },
  "o3-mini": {
    pricing: { input_per_million: 1.1, output_per_million: 4.4, free_tier: false },
    context_length: 200000,
    capabilities: { streaming: true, tools: true, vision: false },
  },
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
    context_length: meta.context_length ?? 128000,
    capabilities,
    owned_by: provCfg?.name || providerId,
  };
}

function buildAvailableModels(adminCfg?: AdminConfig): ModelEntry[] {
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

  // 1. Built-in providers
  for (const [pId, prov] of Object.entries(PROVIDER_REGISTRY)) {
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
      if (!isProviderEnabled(cpId)) continue;
      const customList = adminCfg.customModels?.[cpId] || [];
      const allModels = Array.from(new Set([...(cp.models || []), ...customList]));

      for (const mId of allModels) {
        if (!isModelEnabled(cpId, mId)) continue;
        const dedupeKey = `${cpId}:${mId}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        entries.push({
          providerId: cpId,
          modelId: mId,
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
 * avoid rebuilding the whole 90+ provider catalog on every call.
 */
let availableModelsCache: { key: string; models: ModelEntry[] } | null = null;
// Hot path: request handlers reuse the same (read-only) config object for the
// whole 5s cache window, so identity is enough to skip the signature build.
const availableModelsByConfig = new WeakMap<object, ModelEntry[]>();

export function listAllAvailableModels(adminCfg?: AdminConfig): ModelEntry[] {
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

