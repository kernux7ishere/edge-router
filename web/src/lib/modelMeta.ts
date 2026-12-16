import type { ModelMetaTuple } from "./api";

/**
 * Display metadata for one model row: `kind` / `caps` / `ctx` / `src`, decoded
 * from the compact `[kind, caps, ctx, src, v]` tuple the API stores.
 */

export const KIND_BITS = {
  none: 0,
  chat: 1,
  embedding: 2,
  image: 4,
  stt: 8,
  tts: 16,
  decision: 32,
  rerank: 64,
  moderation: 128,
} as const;

export const CAP_BITS = {
  tools: 1,
  vision: 2,
  reasoning: 4,
  coding: 8,
  structured_output: 16,
} as const;

export const KIND_LABELS: Record<number, string> = {
  1: "chat",
  2: "embedding",
  4: "image",
  8: "stt",
  16: "tts",
  32: "decision",
  64: "rerank",
  128: "moderation",
  0: "not routable",
};

export const SRC_LABELS: Record<number, string> = {
  0: "override",
  1: "dict",
  2: "family",
  3: "regex",
  4: "default",
};

/** `src` code used by the UI for a row with no `model:meta` entry at all. */
export const SRC_UNCLASSIFIED = 5;

/**
 * Badge label for a model row. "No classification data" is not the same thing
 * as "classified as not routable": a row with no meta (or the UI's synthetic
 * `src = 5` placeholder, kind 0) reads "unclassified", while a real kind-0
 * tuple (an explicit/dictionary "not routable") keeps its label.
 */
export function metaKindLabel(meta: { kind: number; src?: number } | null): string {
  if (!meta) return "unclassified";
  if (meta.src === SRC_UNCLASSIFIED) return "unclassified";
  return kindName(meta.kind);
}

/**
 * The `?kind=` name of a model's primary kind. A route may serve several
 * endpoints (kind is a bitmask), so the label comes from the bits rather than an
 * exact lookup (which showed "unknown" for any combined value).
 */
export function kindName(kind: number): string {
  if (!kind) return KIND_LABELS[0];
  const names = Object.keys(KIND_BITS)
    .filter((key) => (kind & KIND_BITS[key as keyof typeof KIND_BITS]) !== 0)
    .map((key) => key.replace(/_/g, "-"));
  return names.length > 0 ? names.join(", ") : "unknown";
}

export function capsList(caps: number): string[] {
  const out: string[] = [];
  if (caps & CAP_BITS.tools) out.push("tools");
  if (caps & CAP_BITS.vision) out.push("vision");
  if (caps & CAP_BITS.reasoning) out.push("reasoning");
  if (caps & CAP_BITS.coding) out.push("coding");
  if (caps & CAP_BITS.structured_output) out.push("structured");
  return out;
}

const NON_CHAT_RE =
  /(^|[-_/:])(tts|stt|whisper|embed|embedding|embedqa|rerank|guard|safeguard|moderation|aqa|image|imagen|veo|lyria|nano-banana|riva|gliner|nvclip|orpheus|decider|content-safety|pii)($|[-_/:])/i;

const VISION_RE =
  /(gemini-(?:1\.5|2|3|4|flash|pro)|gemma-[34]|claude-(?:3|4|5|opus|sonnet|haiku)|gpt-(?:4o|4\.1|4\.5|5)|(^|[-_/])o[134]($|[-_/])|(^|[-_/])vl($|[-_/])|[-_]vl\b|vision|omni|pixtral|llama-4|kimi-k(?:2\.5|3)|glm-(?:4\.[56]v|5)|qwen(?:2\.5|3)-vl)/i;

const REASONING_RE =
  /(reasoning|thinking|think|(^|[-_/])r1($|[-_/])|qwq|(^|[-_/])o[134]($|[-_/])|gpt-5|gpt-oss|gemini-(?:2\.5|3|4)|claude-(?:3\.7|4|5|opus-4|sonnet-4)|deepseek-v3\.[12]|qwen3|kimi-k(?:2\.5|3)|minimax-m[23]|glm-(?:4\.[5-9]|5)|step-[2345])/i;

const TOOLS_RE =
  /(gemini-|gemma-[34]|claude-|gpt-(?:4|5|oss)|(^|[-_/])o[134]($|[-_/])|deepseek|qwen|kimi|glm|mistral|minimax|llama-[34]|nemotron|command-r|grok|step-|laguna)/i;

/**
 * Effective capability bitmask for UI icon display.
 * Uses dictionary/override `meta.caps` when present; falls back to name-based
 * inference for chat models when the dictionary hasn't classified `caps` yet.
 */
export function effectiveModelCaps(
  modelId: string,
  meta: { kind: number; caps: number } | null
): number {
  if (meta && meta.kind !== 0 && (meta.kind & KIND_BITS.chat) === 0) return 0;
  if (NON_CHAT_RE.test(modelId)) return 0;
  if (meta && meta.caps > 0) return meta.caps;

  let caps = 0;
  if (VISION_RE.test(modelId)) caps |= CAP_BITS.vision;
  if (REASONING_RE.test(modelId)) caps |= CAP_BITS.reasoning;
  if (TOOLS_RE.test(modelId)) caps |= CAP_BITS.tools;
  return caps;
}

/** Human context window: unknown is shown as "?" (never a guessed 128k). */
export function ctxLabel(ctx: number): string {
  if (!ctx || ctx <= 0) return "?";
  if (ctx >= 1_000_000) return `${Math.round(ctx / 100_000) / 10}M`;
  if (ctx >= 1000) return `${Math.round(ctx / 1000)}k`;
  return String(ctx);
}

export function decodeMeta(tuple: ModelMetaTuple | undefined): {
  kind: number;
  caps: number;
  ctx: number;
  src: number;
} | null {
  if (!Array.isArray(tuple) || tuple.length < 4) return null;
  const [kind, caps, ctx, src] = tuple;
  if (![kind, caps, ctx, src].every((n) => typeof n === "number")) return null;
  return { kind, caps, ctx, src };
}

/** Canonical key used by `modelMeta` for a provider model row. */
export function canonLookupKey(providerId: string, modelId: string): string {
  let name = (modelId || "").trim().toLowerCase();
  // The row may show `cloudflare-ai/@cf/...`: strip the provider prefix once,
  // then the alias (`cf/@cf/...`) and the namespace (`@cf/meta/...`).
  for (const prefix of [`${providerId.toLowerCase()}/`, "cloudflare-ai/", "cf/"]) {
    if (name.startsWith(prefix)) {
      name = name.slice(prefix.length);
      break;
    }
  }
  // Strip `@cf/`, `@hf/` and one vendor segment, like the write path.
  name = name.replace(/^@(cf|hf)\//, "");
  const slash = name.indexOf("/");
  if (slash > 0) name = name.slice(slash + 1);
  // Quantization/date/latest/tag suffixes (mirrors src/models/normalize.ts).
  for (let i = 0; i < 4; i++) {
    const before = name;
    name = name
      .replace(/:(?:free|beta|preview|latest)$/i, "")
      .replace(/-latest$/i, "")
      .replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, "")
      .replace(/-(?:fp8|fp16|bf16|fp32|int4|int8|awq|gptq)$/i, "");
    if (name === before) break;
  }
  return name.replace(/[-_]{2,}/g, "-").replace(/^[-_.]+|[-_.]+$/g, "");
}
