import type { EnvBindings } from "@/types/provider";
import { encodeRelayProxy, proxiedFetch } from "./upstreamProxy";
import { stickyIndex } from "./sticky";
import { egressFetchWithFallback, type EgressSetting } from "@/routing/egress";

export interface AntigravityEgress {
  env: EnvBindings;
  /** Legacy relay URL (the relay dials the proxy itself). */
  relayUrl?: string;
  /** Upstream HTTP/SOCKS5 proxy a relay (Proxy Pool / Egress Relay) dials. */
  upstreamProxyUrl?: string;
  /** Per-provider Durable-Object egress setting (used only without a proxy). */
  doSetting?: EgressSetting;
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
 *   2. Plain `fetch` (direct egress; highest ban risk, only when no relay).
 */
export async function antigravityFetch(
  targetUrl: string,
  init: RequestInit,
  egress: AntigravityEgress
): Promise<Response> {
  const { env, relayUrl, upstreamProxyUrl, doSetting } = egress;

  if (relayUrl) {
    return proxiedFetch(targetUrl, init, relayUrl, upstreamProxyUrl);
  }

  if (upstreamProxyUrl) {
    // A bare HTTP/SOCKS5 proxy needs a relay that can dial it; the separate
    // egress Worker was removed so the gateway deploys as a single Worker and
    // the relay is the only component that can reach such a proxy. Refuse
    // instead of silently egressing from a Cloudflare IP (highest ban risk).
    return Promise.reject(
      new Error(
        "Antigravity has an upstream proxy configured but no relay can dial it. " +
          "Assign a Proxy Pool with a relay URL (Egress Relay), or clear AGY_PROXY_URLS."
      )
    );
  }

  // No manual egress: the provider's own setting decides (default: direct —
  // Antigravity is not geo-restricted like Gemini).
  return (await egressFetchWithFallback(env, "antigravity", targetUrl, init, undefined, doSetting)).response;
}
