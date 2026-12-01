import type { EnvBindings } from "@/types/provider";
import { encodeRelayProxy, proxiedFetch } from "./upstreamProxy";
import { stickyIndex } from "./sticky";

/** Header understood by the `agy-egress` Worker (base64url proxy URL). */
export const AGY_PROXY_HEADER = "x-agy-proxy";

export interface AntigravityEgress {
  env: EnvBindings;
  /** Legacy relay URL (the relay dials the proxy itself). */
  relayUrl?: string;
  /** Upstream HTTP/SOCKS5 proxy the `agy-egress` Worker should dial. */
  upstreamProxyUrl?: string;
}

/**
 * Parses `AGY_PROXY_URLS` (comma or newline separated) and assigns a stable
 * proxy to a credential. One account always maps to the same entry, so a
 * proxy pool behaves like "one sticky IP per account" instead of rotating.
 *
 * A single entry is shared by every account only when the operator configured
 * just one proxy. Prefer one proxy per account.
 */
export function selectAntigravityProxy(
  credentialKey: string,
  configured?: string
): string | undefined {
  const entries = (configured || "")
    .split(/[\n,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  return entries[stickyIndex(credentialKey || "antigravity", entries.length)];
}

/**
 * Builds an egress descriptor from the sticky `AGY_PROXY_URLS` list alone.
 *
 * Admin paths (quota, model discovery) have the credential but not the
 * per-request cascade options, so they derive the same sticky proxy here. This
 * keeps read-only Antigravity calls on the account's usual IP instead of
 * leaking a Cloudflare datacenter IP under the same token.
 */
export function resolveAntigravityEgress(
  env: EnvBindings,
  credentialKey?: string
): AntigravityEgress | undefined {
  const upstreamProxyUrl = selectAntigravityProxy(credentialKey || "antigravity", env.AGY_PROXY_URLS);
  if (!upstreamProxyUrl) return undefined;
  return { env, upstreamProxyUrl };
}

/**
 * Sends an Antigravity request through the configured egress path.
 *
 * Precedence:
 *   1. A manual relay URL (legacy Egress Proxy / Proxy Pool) wins.
 *   2. `AGY_EGRESS` service binding + upstream proxy (the serverless tunnel).
 *   3. Plain `fetch` (direct Cloudflare egress, highest ban risk).
 */
export function antigravityFetch(
  targetUrl: string,
  init: RequestInit,
  egress: AntigravityEgress
): Promise<Response> {
  const { env, relayUrl, upstreamProxyUrl } = egress;

  if (relayUrl) {
    return proxiedFetch(targetUrl, init, relayUrl, upstreamProxyUrl);
  }

  if (upstreamProxyUrl) {
    if (!env.AGY_EGRESS) {
      return Promise.reject(
        new Error(
          "Antigravity proxy is configured but the AGY_EGRESS binding is missing. " +
            "Deploy workers/agy-egress and uncomment the [[services]] binding in " +
            "edge-router/wrangler.toml."
        )
      );
    }
    const headers = new Headers(init.headers || {});
    headers.set(AGY_PROXY_HEADER, encodeRelayProxy(upstreamProxyUrl));
    return env.AGY_EGRESS.fetch(targetUrl, { ...init, headers });
  }

  return fetch(targetUrl, init);
}
