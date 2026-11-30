import type { AdminConfig, ProxyEntry, ProxyPool, ProxyStrategy } from "@/admin/store";
import type { ProviderCredential } from "@/admin/store";
import { normalizeProviderId } from "@/config/providerAliases";

/** In-memory round-robin cursors, keyed by provider + pool. */
const rotationIndex: Record<string, number> = {};

/** Test helper: clears rotation cursors. */
export function __resetProxyRotationForTests(): void {
  for (const key of Object.keys(rotationIndex)) delete rotationIndex[key];
}

function enabledEntries(pool: ProxyPool | undefined): ProxyEntry[] {
  if (!pool || pool.enabled === false) return [];
  return (pool.entries || []).filter((entry) => entry.enabled !== false && Boolean(entry.url?.trim()));
}

/** Picks one entry from a pool according to the rotation strategy. */
export function selectProxyEntry(
  pool: ProxyPool | undefined,
  strategy: ProxyStrategy = "round-robin",
  cursorKey = "",
): string | undefined {
  const entries = enabledEntries(pool);
  if (entries.length === 0) return undefined;
  if (entries.length === 1 || strategy === "none") return entries[0].url;

  if (strategy === "random") {
    return entries[Math.floor(Math.random() * entries.length)].url;
  }

  const key = `${cursorKey}:${pool?.id ?? ""}`;
  const current = rotationIndex[key] || 0;
  rotationIndex[key] = (current + 1) % entries.length;
  return entries[current % entries.length].url;
}

export interface ResolvedRequestProxy {
  /** Relay URL to send the request through (empty = direct egress). */
  relayUrl?: string;
  /** Upstream HTTP/SOCKS5 proxy the relay should dial. */
  upstreamProxyUrl?: string;
  /** Pool that produced the proxy (for diagnostics). */
  poolId?: string;
}

/**
 * Resolves which relay + upstream proxy a request should use.
 *
 * Precedence (highest first):
 *   1. Connection override: `credential.proxyPoolId` ("none" forces direct).
 *   2. Provider assignment (`proxyAssignments[providerId]`).
 *   3. Direct (no pool).
 *
 * The relay URL itself is `providerProxyUrls[providerId]` when set (per-provider
 * override from v1) otherwise `gatewaySettings.proxyRelayUrl`.
 *
 * Providers without a connection stay direct unless assigned a pool.
 */
export function resolveRequestProxy(
  cfg: Pick<AdminConfig, "providerProxyUrls" | "proxyPools" | "proxyAssignments" | "gatewaySettings">,
  providerId: string,
  credential?: Pick<ProviderCredential, "proxyPoolId">,
): ResolvedRequestProxy {
  const pid = normalizeProviderId(providerId);
  const override = (credential?.proxyPoolId || "").trim();
  const assignment = cfg.proxyAssignments?.[pid];

  // Explicit per-connection opt-out wins over everything.
  if (override === "none") return {};

  const poolId = override || (assignment?.poolId || "").trim();
  if (poolId === "none") return {};

  // Only the provider assignment carries a strategy; a connection-level pool
  // override (the same pool inherited from the assignment, or a different one)
  // keeps the assigned strategy, otherwise defaults to round-robin.
  const strategy: ProxyStrategy = assignment?.strategy || "round-robin";

  const providerRelay = (cfg.providerProxyUrls?.[pid] || "").trim();
  const relayUrl =
    (providerRelay || cfg.gatewaySettings?.proxyRelayUrl || "").trim() || undefined;

  // No pool → retain only the previous explicit per-provider relay behaviour.
  // Merely configuring a global relay must not enable proxying for everyone.
  if (!poolId) return providerRelay && relayUrl ? { relayUrl } : {};

  // Cloudflare Workers cannot dial a proxy directly; require a configured relay.
  if (!relayUrl) return {};

  const pool = cfg.proxyPools?.[poolId];
  const upstreamProxyUrl = selectProxyEntry(pool, strategy, `${pid}:${poolId}`);

  // An explicitly assigned but disabled/empty pool must not silently degrade
  // to direct relay egress: that would violate the pool's disabled state.
  if (!upstreamProxyUrl) return {};
  return { relayUrl, upstreamProxyUrl, poolId };
}
