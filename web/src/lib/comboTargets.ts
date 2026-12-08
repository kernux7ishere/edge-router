import type { ComboTarget } from "./api";

/**
 * Editor-only view of a combo target: the persisted fields plus a stable key so
 * React can keep reorderable rows in place. `uiId` is stripped before saving
 * (see `toPersistedTargets`) and never sent to the API.
 */
export interface DraftComboTarget extends ComboTarget {
  uiId?: string;
}

let uiIdCounter = 0;

/**
 * Generates a unique key for a target row. `crypto.randomUUID` when available
 * (browsers), otherwise a counter — no randomness needed for a React key.
 */
export function newTargetId(): string {
  // Workers types do not declare `crypto` on the global object; browsers do.
  const cryptoObj = typeof globalThis !== "undefined" ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    try {
      return cryptoObj.randomUUID();
    } catch {}
  }
  uiIdCounter += 1;
  return `t${uiIdCounter}`;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Gives every target a stable `uiId`, keeping any it already has (a target id
 * that repeats or is missing gets a fresh one). Used when loading saved combos
 * and when adding rows, so old persisted combos without ids still get keys.
 */
export function assignTargetIds<T extends ComboTarget>(
  targets: T[],
  makeId: () => string = newTargetId
): Array<T & { uiId: string }> {
  const seen = new Set<string>();
  return targets.map((target) => {
    const existing = (target as { uiId?: unknown }).uiId;
    const keep = nonEmpty(existing) && !seen.has(existing);
    const uiId = keep ? existing : makeId();
    seen.add(uiId);
    return { ...target, uiId };
  });
}

/** Drops the editor-only `uiId` and renumbers priorities 1..n for the API. */
export function toPersistedTargets<T extends ComboTarget & { uiId?: string }>(
  targets: T[]
): ComboTarget[] {
  return targets.map(({ uiId: _uiId, ...rest }, i) => ({
    provider: rest.provider,
    model: rest.model,
    ...(rest.weight === undefined ? {} : { weight: rest.weight }),
    priority: i + 1,
  }));
}

/** Reorder helper shared by the up/down buttons. */
export function moveItem<T>(items: T[], idx: number, dir: -1 | 1): T[] {
  const nextIdx = idx + dir;
  if (nextIdx < 0 || nextIdx >= items.length) return items;
  const copy = [...items];
  [copy[idx], copy[nextIdx]] = [copy[nextIdx], copy[idx]];
  return copy;
}

/** Stable React key for a target row, falling back to the index for legacy rows. */
export function targetKey(target: { uiId?: string } | ComboTarget, index: number): string {
  return ("uiId" in target && target.uiId) || `#${index}`;
}
