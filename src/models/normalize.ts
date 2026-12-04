/**
 * Name normalization — pure functions, no I/O.
 *
 * Two views of the same model name:
 *  - `canonicalId` — aggressive: used to look up metadata and inherit a family.
 *  - `routeGroup`  — conservative: only names that are truly the same model
 *    share a group, because a group is a fallback set.
 */

const QUANT_SUFFIX = /-(?:fp8|fp16|bf16|fp32|int4|int8|awq|gptq)$/i;
const DATE_SUFFIX = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;
const TAG_SUFFIX = /:(?:free|beta|preview|latest)$/i;
const LATEST_SUFFIX = /-latest$/i;
/** Vendor namespace prefixes that carry no model identity. */
const NS_PREFIX = /^(?:@cf|@hf|@fal|@together|@gradient|vendor)\//i;

/**
 * Strips provider/vendor prefixes (`@cf/`, `@hf/`, `vendor/…/`, `providerId/`).
 * The caller passes the provider id (and its aliases) so `river/deepseek-ai/x`
 * becomes `deepseek-ai/x`; nested vendor namespaces are removed too, leaving
 * the model name itself.
 */
export function stripProviderPrefix(raw: string, providerIds: string[] = []): string {
  let name = (raw || "").trim();
  if (!name) return "";
  name = name.replace(/^\/+|\/+$/g, "");

  // Explicit provider prefix first (longest id wins).
  const ids = providerIds
    .map((id) => (id || "").trim().toLowerCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const lower = name.toLowerCase();
  for (const id of ids) {
    if (lower.startsWith(`${id}/`)) {
      name = name.slice(id.length + 1);
      break;
    }
  }

  // `@cf/…`, `@hf/…`
  name = name.replace(NS_PREFIX, "");

  // `vendor/model` — a single leading namespace segment. Keep deeper names
  // (`deepseek-ai/DeepSeek-V4.1-Flash`) intact apart from their first segment.
  const slash = name.indexOf("/");
  if (slash > 0) name = name.slice(slash + 1);

  return name;
}

/** Lowercase, drop quantization/date/latest/tag suffixes. Canonical lookup key. */
export function canonicalId(raw: string, providerIds: string[] = []): string {
  let name = stripProviderPrefix(raw, providerIds).toLowerCase();
  if (!name) return "";
  // Strip repeatedly: `-instruct-fp8`, `-0901-latest`, `:free`.
  for (let i = 0; i < 4; i++) {
    const before = name;
    name = name
      .replace(TAG_SUFFIX, "")
      .replace(LATEST_SUFFIX, "")
      .replace(DATE_SUFFIX, "")
      .replace(QUANT_SUFFIX, "");
    if (name === before) break;
  }
  return name.replace(/[-_]{2,}/g, "-").replace(/^[-_.]+|[-_.]+$/g, "");
}

/**
 * Fallback grouping key. Only removes the provider prefix, quantization suffix
 * and `:free`-style tags. Version numbers, sizes, `-turbo`, `-fast`, `-preview`,
 * `-instruct`, `-mini`, `-flash`, `-pro`, `-max`, `-distill-*` are kept, so two
 * targets share a group only when they really are the same model.
 */
export function routeGroup(raw: string, providerIds: string[] = []): string {
  let name = stripProviderPrefix(raw, providerIds).toLowerCase();
  if (!name) return "";
  for (let i = 0; i < 3; i++) {
    const before = name;
    name = name.replace(TAG_SUFFIX, "").replace(QUANT_SUFFIX, "");
    if (name === before) break;
  }
  return name.replace(/^[-_.]+|[-_.]+$/g, "");
}

/** Tokens of a canonical id (`llama-3.3-70b-instruct` → [llama, 3.3, 70b, instruct]). */
export function canonicalTokens(canon: string): string[] {
  return (canon || "").split(/[-_/.:]+/).filter(Boolean);
}

/**
 * Family similarity between two canonical ids: the number of shared leading
 * tokens (0..n). Family inheritance requires at least 2.
 */
export function sharedTokenPrefix(a: string, b: string): number {
  const ta = canonicalTokens(a);
  const tb = canonicalTokens(b);
  let i = 0;
  while (i < ta.length && i < tb.length && ta[i] === tb[i]) i++;
  return i;
}
