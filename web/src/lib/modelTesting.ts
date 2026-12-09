import { KIND_BITS } from "./modelMeta";

/**
 * Framework-free helpers shared by the provider model list UI. Kept out of the
 * components so the selection rules (what "Test Models" may send, what
 * "Disable failed" may disable) can be unit tested in node.
 */

export type MetaLookup = (providerId: string, modelId: string) => { kind: number } | null;

/** Test Models exercises chat completions and moderation guards (plus unclassified rows). */
export function isTestableMeta(meta: { kind: number } | null): boolean {
  return meta === null || meta.kind === KIND_BITS.chat || meta.kind === KIND_BITS.moderation;
}

/**
 * Restrict a test selection to chat rows (or rows without metadata, which stay
 * testable). `Test all` passes `undefined` and gets the same filter.
 */
export function testableModels(
  models: string[] | undefined,
  providerId: string,
  metaFor: MetaLookup,
): string[] {
  if (!models) return [];
  return models.filter((m) => isTestableMeta(metaFor(providerId, m)));
}

/**
 * Keep only the failed results whose row can be disabled via a failed test:
 * chat-kind (or unclassified) rows. An embedding/decision row never gets
 * disabled because a chat probe failed.
 */
export function disableCandidates<T extends { model: string }>(
  failures: T[],
  providerId: string,
  metaFor: MetaLookup,
): T[] {
  return failures.filter((r) => isTestableMeta(metaFor(providerId, r.model)));
}

/** Caps that the override modal does not expose as checkboxes. */
export function unknownCaps(caps: number, knownBits: number): number {
  return caps & ~knownBits;
}

/** Toggle one known cap bit while preserving every unknown bit. */
export function setCapBit(caps: number, bit: number, on: boolean): number {
  return on ? caps | bit : caps & ~bit;
}
