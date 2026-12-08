/**
 * KV `get()` accepts at most 100 keys per call (GET_BULK: "You can request a
 * maximum of 100 keys"). A first Sync compiles a large provider (Cloudflare,
 * Antigravity, …) in batches whose *route* pass touches more than 100 names at
 * once, so the bulk read threw and the whole compile failed — the live symptom
 * was a stale compiled list missing a whole provider.
 *
 * `getMany` splits any batch into ≤ 100-key calls and merges the maps.
 */

/** Cloudflare's documented maximum for a batch `get`. */
export const KV_BULK_GET_LIMIT = 100;

/** The batch overload only (callers pass arrays and read the returned map). */
export type BulkKvGet = {
  get(keys: string[], type?: "text"): Promise<Map<string, string | null>>;
};

export async function getMany(
  kv: BulkKvGet,
  keys: string[],
): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const unique = Array.from(new Set(keys));
  for (let i = 0; i < unique.length; i += KV_BULK_GET_LIMIT) {
    const slice = unique.slice(i, i + KV_BULK_GET_LIMIT);
    const values = await kv.get(slice, "text");
    if (values instanceof Map) {
      for (const [key, value] of values) out.set(key, value);
    }
  }
  return out;
}
