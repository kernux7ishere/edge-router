/**
 * Deterministic "sticky" assignment helpers.
 *
 * These are used where a request must keep landing on the same external
 * resource (for example a proxy IP per Antigravity account). Unlike a
 * round-robin cursor they need no shared state, so they survive isolate
 * restarts and are identical across every Cloudflare colo.
 */

/** FNV-1a 32-bit hash. Cheap, stable, good enough for bucketing. */
export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Maps a seed onto a list index. The same seed always selects the same entry,
 * which is what keeps one account bound to one proxy/IP.
 */
export function stickyIndex(seed: string, size: number): number {
  if (size <= 0) return 0;
  return fnv1a(seed) % size;
}
