/**
 * Pure helpers behind the "Allowed models" picker. Kept free of React so the
 * selection rules are unit tested.
 *
 * Two rules matter:
 *  - Allowlists store the canonical `provider/model` value (wildcards are
 *    `provider/*`). The picker must compare exactly that value — comparing the
 *    bare model id made `river/*` impossible to select/deselect and made the
 *    same bare id under two providers collide.
 *  - Clicking a provider name toggles its `provider/*` wildcard.
 */

/** Added-set of canonical, trimmed, lower-cased allowlist values. */
export function addedValueSet(values: string[] | undefined): Set<string> {
  return new Set(
    (values || [])
      .map((v) => (v || "").trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isValueSelected(set: Set<string>, value: string): boolean {
  const v = (value || "").trim().toLowerCase();
  return Boolean(v) && set.has(v);
}

export function wildcardValueFor(providerId: string): string {
  return `${(providerId || "").trim()}/*`;
}

export interface PickerItem {
  value: string;
  providerId?: string;
}

export type PickerSplit<T> = { added: T[]; rest: T[] };

/** Split a provider's items into selected (first) and unselected groups. */
export function partitionPickerItems<T extends PickerItem>(items: T[], set: Set<string>): PickerSplit<T> {
  const added: T[] = [];
  const rest: T[] = [];
  for (const item of items) (isValueSelected(set, item.value) ? added : rest).push(item);
  return { added, rest };
}

/** Prove an allowlist value is unique/de-duplicated before adding. */
export function appendUnique(values: string[], additions: string[]): string[] {
  const seen = new Set(values.map((v) => v.trim().toLowerCase()));
  const next = [...values];
  for (const raw of additions) {
    const value = (raw || "").trim();
    if (!value) continue;
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(value);
  }
  return next;
}

/** Remove values by canonical (case-insensitive) match. */
export function removeValues(values: string[], removals: string[]): string[] {
  const drop = new Set(removals.map((v) => (v || "").trim().toLowerCase()));
  return values.filter((v) => !drop.has((v || "").trim().toLowerCase()));
}
