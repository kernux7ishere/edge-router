/**
 * Shared vocabulary for model classification.
 *
 * Every model is described by four integers `[kind, caps, ctx, src]`:
 *  - `kind`  endpoint bitmask (see KIND)
 *  - `caps`  capability bitmask (see CAPS)
 *  - `ctx`   real context window in tokens (0 = unknown, never guessed)
 *  - `src`   provenance of the weakest source that decided the values (see SRC)
 */

/** Endpoint bitmask: which API surface can serve this model. */
export const KIND = {
  CHAT: 1,
  EMBEDDING: 2,
  IMAGE: 4,
  STT: 8,
  TTS: 16,
  DECISION: 32,
  RERANK: 64,
  /**
   * Guard/moderation classifiers. They are served by POST /v1/moderations,
   * never by chat — a guard model asked over /v1/chat/completions is refused
   * with a pointer to the moderation endpoint.
   */
  MODERATION: 128,
  /** Not routable (unknown/unclassified). */
  NONE: 0,
} as const;

/** Capability bitmask. */
export const CAPS = {
  TOOLS: 1,
  VISION: 2,
  REASONING: 4,
  CODING: 8,
  /** Structured output. models.dev has no such field (0/680 models), so this
   * only ever comes from a manual override. */
  STRUCTURED_OUTPUT: 16,
} as const;

/** Provenance: the weakest source that participated in the decision. */
export const SRC = {
  OVERRIDE: 0,
  DICT: 1,
  FAMILY: 2,
  REGEX: 3,
  DEFAULT: 4,
} as const;

export const SRC_LABEL: Record<number, string> = {
  0: "override",
  1: "dict",
  2: "family",
  3: "regex",
  4: "default",
};

/** Bump when the classification rules change; entries with src >= FAMILY are
 * re-classified afterwards (entries with src = OVERRIDE never are). */
export const META_VERSION = 1;

export interface ModelMeta {
  kind: number;
  caps: number;
  ctx: number;
  src: number;
  /** Set when the values came from the models.dev dictionary. */
  dict?: DictEntry;
  /** Set when discoverModels reported an upstream context length. */
  discoveredCtx?: number;
}

export interface DictEntry {
  /** Context window from models.dev `limit.context` (0 when absent). */
  ctx: number;
  /** Raw models.dev flags; caps are derived from them. */
  toolCall?: boolean;
  reasoning?: boolean;
  inputModalities?: string[];
  /** Non-chat kind derived from modalities / limit.output, or undefined. */
  nonChatKind?: number;
}

/** Compact storage form for the `model:meta` KV value: `[kind, caps, ctx, src, v]`. */
export type MetaTuple = [number, number, number, number, number];

export function toTuple(meta: ModelMeta, version = META_VERSION): MetaTuple {
  return [meta.kind, meta.caps, meta.ctx, meta.src, version];
}

export function fromTuple(
  tuple: readonly unknown[],
  extra?: Pick<ModelMeta, "discoveredCtx">,
): ModelMeta | null {
  if (!Array.isArray(tuple) || tuple.length < 4) return null;
  const [kind, caps, ctx, src, version] = tuple;
  if (![kind, caps, ctx, src].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  if (typeof version === "number" && version > META_VERSION) return null;
  return { kind, caps, ctx, src, ...(extra || {}) };
}

/** True when the stored values may be recomputed (never override). */
export function isReclassifiable(meta: Pick<ModelMeta, "src">): boolean {
  return meta.src >= SRC.FAMILY;
}
