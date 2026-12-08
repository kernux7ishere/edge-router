import type { AdminConfig, ProxyEntry, ProxyPool, ProxyStrategy } from "@/admin/store";
import type { ProviderCredential } from "@/admin/store";
import { normalizeProviderId } from "@/config/providerAliases";
import { stickyIndex } from "@/config/sticky";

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
  stickyKey = "",
): string | undefined {
  const entries = enabledEntries(pool);
  if (entries.length === 0) return undefined;
  if (entries.length === 1) return entries[0].url;

  // A sticky key (e.g. an account credential) always maps to the same entry,
  // even across isolates. This is what prevents one account from hopping
  // between proxy IPs on every request.
  if (stickyKey) return entries[stickyIndex(stickyKey, entries.length)].url;

  if (strategy === "none") return entries[0].url;

  if (strategy === "random") {
    return entries[Math.floor(Math.random() * entries.length)].url;
  }

  const key = `${cursorKey}:${pool?.id ?? ""}`;
  const current = rotationIndex[key] || 0;
  rotationIndex[key] = (current + 1) % entries.length;
  return entries[current % entries.length].url;
}

export interface ResolveProxyOptions {
  /**
   * Allow returning an upstream proxy without a relay URL. Used by providers
   * that can dial the proxy themselves via a service binding (Antigravity).
   */
  allowNoRelay?: boolean;
  /** Deterministic entry assignment instead of round-robin. */
  stickyKey?: string;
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
  credential?: Pick<ProviderCredential, "proxyPoolId"> & { apiKey?: string },
  options: ResolveProxyOptions = {},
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
  const globalRelay = (cfg.gatewaySettings?.proxyRelayUrl || "").trim();
  const pool = poolId ? cfg.proxyPools?.[poolId] : undefined;
  // A pool's own relay comes first: the relay should sit near the pool's
  // region (that is the point of the setting), then the provider relay, then
  // the global default.
  const relayUrl =
    ((pool?.relayUrl || "").trim() || providerRelay || globalRelay).trim() || undefined;

  // No pool → retain only the previous explicit per-provider relay behaviour.
  // Merely configuring a global relay must not enable proxying for everyone.
  if (!poolId) return providerRelay && relayUrl ? { relayUrl } : {};

  // Cloudflare Workers cannot dial a proxy directly; providers that egress via
  // a service binding (Antigravity) may opt out of the relay requirement.
  if (!relayUrl && !options.allowNoRelay) return {};
  const upstreamProxyUrl = selectProxyEntry(
    pool,
    strategy,
    `${pid}:${poolId}`,
    options.stickyKey || "",
  );

  // An explicitly assigned but disabled/empty pool must not silently degrade
  // to direct relay egress: that would violate the pool's disabled state.
  if (!upstreamProxyUrl) return {};
  return {
    ...(relayUrl ? { relayUrl } : {}),
    upstreamProxyUrl,
    poolId,
  };
}
