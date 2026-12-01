/**
 * Vitest stub for `cloudflare:sockets`.
 *
 * The tests inject a fake socket factory on `globalThis.__AGY_TEST_CONNECT__`.
 * Production code still imports the real runtime module.
 */
export function connect(): any {
  const factory = (globalThis as any).__AGY_TEST_CONNECT__;
  if (typeof factory !== "function") {
    throw new Error("cloudflare:sockets stub has no test factory installed");
  }
  return factory();
}
