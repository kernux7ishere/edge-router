/**
 * Rule-based classification of a model name — pure, no I/O.
 *
 * Order matters (first match wins): unsupported before everything, decision and
 * rerank before embedding, so `bge-reranker-v2-m3` is never treated as an
 * embedding and `llama-guard-3-8b` never as chat.
 */

import { CAPS, KIND, SRC, type DictEntry, type ModelMeta } from "./types";
import { canonicalId, sharedTokenPrefix } from "./normalize";

/** Word-bounded token: must sit between separators (or at the ends). */
const B = (alt: string) => new RegExp(`(?:^|[-_/.:])(?:${alt})(?:$|[-_/.:])`, "i");

/**
 * Guard / moderation classifiers. They used to be kind NONE ("not routable");
 * they now get KIND.MODERATION and are served by POST /v1/moderations. Kept
 * first in the first-match-wins order, so a guard model is never chat.
 */
export const RX_MODERATION = B("guard|moderation|shield|safeguard");
/** Retained name for callers that only ask "is this unsupported?". */
export const RX_UNSUPPORTED = RX_MODERATION;
export const RX_DECISION = B("clef(?:-(?:omni|flash|lite|pro))?");
export const RX_RERANK = B("rerank(?:er)?");
export const RX_EMBED = B("embed(?:ding)?s?|bge|e5|gte|minilm|nomic-embed");
export const RX_IMAGE = B("flux|stable-diffusion|sdxl|sd3|dall-e|imagen|dreamshaper|phoenix");
export const RX_STT = B("whisper|parakeet|asr|transcri(?:be|ption)s?|speech-to-text|stt|nova-\\d");
export const RX_TTS = B("tts|melotts|kokoro|bark|text-to-speech|aura-\\d");

/** The regex `kind` ladder, in evaluation order. */
const KIND_RULES: Array<{ kind: number; rx: RegExp }> = [
  { kind: KIND.EMBEDDING, rx: RX_EMBED },
  { kind: KIND.IMAGE, rx: RX_IMAGE },
  { kind: KIND.STT, rx: RX_STT },
  { kind: KIND.TTS, rx: RX_TTS },
];

/** Endpoint kind decided by name alone (ignoring dict/override/family). */
export function kindFromRegex(canon: string): number | null {
  if (RX_MODERATION.test(canon)) return KIND.MODERATION;
  if (RX_DECISION.test(canon)) return KIND.DECISION;
  if (RX_RERANK.test(canon)) return KIND.RERANK;
  for (const rule of KIND_RULES) {
    if (rule.rx.test(canon)) return rule.kind;
  }
  return null;
}

/** Kind implied by a models.dev entry's modalities / limits (step 4.1.5). */
export function kindFromDict(dict: DictEntry | undefined): number | null {
  if (!dict) return null;
  return dict.nonChatKind ?? null;
}

/** Capabilities implied by a models.dev entry. `structured_output` is absent
 * from models.dev, so bit 16 never comes from here. */
export function capsFromDictText(flags: {
  toolCall?: boolean;
  reasoning?: boolean;
  inputModalities?: string[];
}): number {
  let caps = 0;
  if (flags.toolCall) caps |= CAPS.TOOLS;
  if (flags.reasoning) caps |= CAPS.REASONING;
  if ((flags.inputModalities || []).includes("image")) caps |= CAPS.VISION;
  return caps;
}

export interface ClassifyInput {
  /** Raw model name as the user/provider reports it. */
  name: string;
  /** Provider id(s) to strip from the name. */
  providerIds?: string[];
  /** Manual override (src = OVERRIDE, never recomputed). */
  override?: Partial<Pick<ModelMeta, "kind" | "caps" | "ctx">>;
  /** models.dev entry for this canonical id, if the dictionary knows it. */
  dict?: DictEntry;
  /** Other classified models, used only to inherit caps/ctx from a family. */
  family?: Array<{ canon: string; kind: number; caps: number; ctx: number; src: number }>;
  /** Context length reported by the provider's own model discovery. */
  /** Provider-reported window, still a default-grade source. */
  discoveredCtx?: number;
  /** Provider-reported window (an alias of `discoveredCtx`). */
  discoveredProviderCtx?: number;
  /** Window from the model's own catalog/docs (known, not a guess). */
  catalogCtx?: number;
}

const isEmpty = (meta: Partial<Pick<ModelMeta, "kind" | "caps" | "ctx">>) =>
  meta.kind === undefined && meta.caps === undefined && meta.ctx === undefined;

export function classifyModel(input: ClassifyInput): ModelMeta {
  if (input.override && !isEmpty(input.override)) {
    const { kind, caps, ctx } = input.override;
    return {
      kind: kind ?? KIND.CHAT,
      caps: caps ?? 0,
      ctx: ctx ?? 0,
      src: SRC.OVERRIDE,
      ...(input.discoveredCtx ? { discoveredCtx: input.discoveredCtx } : {}),
    };
  }

  const canon = canonicalId(input.name, input.providerIds || []);
  const dictKind = kindFromDict(input.dict);

  // --- kind (first match wins) ---
  const regexKind = kindFromRegex(canon);
  let kind: number;
  let kindSrc: number;
  if (
    regexKind === KIND.NONE ||
    regexKind === KIND.MODERATION ||
    regexKind === KIND.DECISION ||
    regexKind === KIND.RERANK
  ) {
    // Moderation / unclassified / decision / rerank always win, dict or not.
    kind = regexKind;
    kindSrc = SRC.REGEX;
  } else if (dictKind !== null) {
    kind = dictKind;
    kindSrc = SRC.DICT;
  } else if (regexKind !== null) {
    kind = regexKind;
    kindSrc = SRC.REGEX;
  } else {
    kind = KIND.CHAT;
    // "Chat" is not a positive finding: it only becomes dict-sourced when the
    // dictionary actually describes the model and nothing says otherwise.
    kindSrc = input.dict ? SRC.DICT : SRC.FAMILY;
  }

  // --- caps / ctx: dict > family > discovery > unknown ---
  const dictCaps = input.dict
    ? capsFromDictText({
        toolCall: input.dict.toolCall,
        reasoning: input.dict.reasoning,
        inputModalities: input.dict.inputModalities,
      })
    : undefined;
  const dictCtx = input.dict?.ctx && input.dict.ctx > 0 ? input.dict.ctx : undefined;

  let caps = dictCaps ?? 0;
  let ctx = dictCtx ?? 0;
  // Start pessimistic: values nobody supplied are "default".
  let capSrc: number = SRC.DEFAULT;

  const familyMatch =
    dictCaps === undefined || dictCtx === undefined
      ? // Never inherit kind — only caps/ctx, and only from entries of the same kind.
        pickFamily(canon, kind, input.family || [])
      : null;
  if (familyMatch) {
    // Conservative caps inheritance: `tools` always, `reasoning` only when the
    // trailing token proves it is the same family (e.g. deepseek-r1-0528 ←
    // deepseek-r1). Never `vision` — a sibling's image support does not carry
    // over (approved Phase 1 decision).
    const sameTail = hasSharedTail(canon, familyMatch.canon);
    const inheritable = CAPS.TOOLS | (sameTail ? CAPS.REASONING : 0);
    caps = dictCaps ?? familyMatch.caps & inheritable;
    ctx = dictCtx ?? familyMatch.ctx;
    capSrc = SRC.FAMILY;
  }

  // Whatever the dict supplied is provenance "dict" (weaker than a family edge
  // only when the dict is the sole source, which it is here by construction).
  if (dictCaps !== undefined || dictCtx !== undefined) {
    capSrc = Math.min(capSrc, SRC.DICT);
  }

  const providerCtx = input.discoveredCtx ?? input.discoveredProviderCtx ?? 0;
  if ((!ctx || ctx <= 0) && providerCtx > 0) {
    // Provider-reported context length: better than nothing, but still a
    // default-grade source (spec 4.2). It does not downgrade a family match.
    ctx = providerCtx;
    capSrc = Math.max(capSrc, SRC.DEFAULT);
  }
  // A static catalog window is known, not guessed: it outlives the "unknown
  // (default)" grade the provider-reported ctx gets.
  if ((!ctx || ctx <= 0) && input.catalogCtx && input.catalogCtx > 0) {
    ctx = input.catalogCtx;
    if (capSrc > SRC.FAMILY) capSrc = SRC.FAMILY;
  }

  // The stored `src` is the weakest source that participated.
  const src = Math.max(kindSrc, capSrc);
  return {
    kind,
    caps,
    ctx,
    src,
    ...(input.dict ? { dict: input.dict } : {}),
    ...(input.discoveredCtx ? { discoveredCtx: input.discoveredCtx } : {}),
  };
}

/**
 * Picks the closest family entry: same kind, at least 2 shared leading tokens,
 * preferring a shared trailing token (`…-flash`), then the highest version /
 * size number. Heuristic — the UI must show the `src` badge.
 */
export function pickFamily(
  canon: string,
  kind: number,
  pool: Array<{ canon: string; kind: number; caps: number; ctx: number; src: number }>,
): (typeof pool)[number] | null {
  const tokens = canon.split(/[-_/.:]+/).filter(Boolean);
  const tail = tokens[tokens.length - 1] || "";
  let best: (typeof pool)[number] | null = null;
  let bestScore = -1;
  for (const entry of pool) {
    if (entry.kind !== kind) continue;
    if (entry.canon === canon) continue;
    const shared = sharedTokenPrefix(canon, entry.canon);
    if (shared < 2) continue;
    const entryTokens = entry.canon.split(/[-_/.:]+/).filter(Boolean);
    const tailMatch = tail && entryTokens[entryTokens.length - 1] === tail ? 1 : 0;
    const version = highestNumber(entry.canon);
    const score = tailMatch * 1000 + shared * 10 + version * 0.001;
    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

/**
 * True when the shorter name is a prefix of the longer one on token boundaries
 * and the extra token is a date/version (`deepseek-r1-0528` ← `deepseek-r1`), or
 * when both share the same meaningful trailing token (`…-flash`, `…-pro`).
 * Numbers are compared as strings, so `3.9` never equals `3.8`.
 */
export function hasSharedTail(a: string, b: string): boolean {
  const tokensOf = (name: string) => name.split(/[-_/.:]+/).filter(Boolean);
  const ta = tokensOf(a);
  const tb = tokensOf(b);
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  // Prefix + date/version suffix: same family, newer snapshot.
  if (short.length >= 2 && long.length > short.length) {
    const isPrefix = short.every((token, i) => long[i] === token);
    if (isPrefix && long.slice(short.length).every((token) => /^\d{2,8}$|^v?\d+(\.\d+)+$/.test(token))) {
      return true;
    }
  }
  // Same meaningful trailing token (`flash`, `pro`, `turbo`…).
  const tail = (tokens: string[]) => {
    const last = tokens[tokens.length - 1] || "";
    return /^\d+(\.\d+)?[a-z]?$/.test(last) ? "" : last;
  };
  const sa = tail(ta);
  const sb = tail(tb);
  return Boolean(sa) && sa === sb;
}

function highestNumber(name: string): number {
  let max = 0;
  for (const match of name.matchAll(/\d+(?:\.\d+)?/g)) {
    const value = Number(match[0]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  return max;
}
