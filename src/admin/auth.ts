import type { Context } from "hono";
import { getAdminConfigShared, lookupNewVirtualKey, reloadAdminConfigKeys } from "./store";
import { normalizeProviderId } from "@/config/providerAliases";
import type { EnvBindings } from "@/types/provider";

// AUTH_TOKEN resolution order:
//   1. cfg.authToken stored in Cloudflare KV (set via admin panel) — survives redeploys
//   2. c.env.AUTH_TOKEN from Worker secrets / .dev.vars / wrangler.toml
// Without either configured, all protected routes fail closed (HTTP 401).

export type AuthPrincipal =
  | { kind: "master"; id: "master" }
  | {
      kind: "virtual";
      id: string;
      name: string;
      restricted?: boolean;
      allowedModels: string[];
      rpmLimit?: number;
    };

type AnyCtx = Context<{ Bindings: EnvBindings; Variables: any }>;

/**
 * Bearer token of a request: `Authorization: Bearer …` or `x-api-key`.
 *
 * A `?token=` query parameter is deliberately NOT accepted: URLs end up in
 * access logs, browser history, proxies and shared links, which leaks the
 * master token. Every caller passes the credential in a header.
 */
export function extractBearer(c: AnyCtx): string {
  const h = c.req.header("Authorization") || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const xApiKey = c.req.header("x-api-key") || "";
  if (xApiKey) return xApiKey.trim();
  return "";
}

/** Client IP for the admin brute-force limiter (never trusts a raw XFF list). */
function clientIp(c: AnyCtx): string {
  return (
    c.req.header("CF-Connecting-IP")?.trim() ||
    c.req.header("x-real-ip")?.trim() ||
    // First XFF hop: the client as seen by the edge (Cloudflare rewrites it).
    (c.req.header("x-forwarded-for") || "").split(",")[0]?.trim() ||
    "unknown"
  );
}

/**
 * Per-IP brute-force guard for the admin API (isolate-local).
 *
 * Every rejected admin authentication (wrong/missing token on any
 * `/api/admin/*` route, including the dashboard's first `/api/admin/config`
 * call) records one failure for the client IP. After
 * `ADMIN_AUTH_MAX_FAILURES` failures inside `ADMIN_AUTH_WINDOW_MS` the IP is
 * answered `429` with `Retry-After` *before* the token is even compared, so a
 * brute force cannot continue. A successful admin authentication clears the
 * counter. The map is per isolate (Workers cannot share memory cheaply); it
 * still makes guessing impractical from one client and is deliberately not
 * KV-backed to avoid write amplification on attacks.
 */
export const ADMIN_AUTH_MAX_FAILURES = 10;
export const ADMIN_AUTH_WINDOW_MS = 5 * 60_000;
/** Hard cap on tracked IPs so a spoofed-IP flood cannot grow the map. */
const ADMIN_AUTH_MAX_TRACKED_IPS = 1_000;

interface AuthFailureEntry {
  /** Failure timestamps inside the current window. */
  hits: number[];
  blockedUntil: number;
}

const adminAuthFailures = new Map<string, AuthFailureEntry>();

/** Test helper: forget every recorded admin auth failure. */
export function resetAdminAuthLimiter(): void {
  adminAuthFailures.clear();
}

function pruneAuthFailures(entry: AuthFailureEntry, now: number): void {
  const cutoff = now - ADMIN_AUTH_WINDOW_MS;
  entry.hits = entry.hits.filter((ts) => ts > cutoff);
}

/**
 * 429 for an admin IP that exhausted its failure budget, or `null` when the
 * request may proceed. Call before verifying the admin token.
 */
export function adminAuthBlocked(c: AnyCtx): Response | null {
  const ip = clientIp(c);
  const entry = adminAuthFailures.get(ip);
  if (!entry) return null;
  const now = Date.now();
  if (entry.blockedUntil > now) {
    const retryAfter = Math.max(1, Math.ceil((entry.blockedUntil - now) / 1000));
    return Response.json(
      {
        error: {
          message: `Too many failed admin authentication attempts; retry in ${retryAfter}s`,
          type: "rate_limit",
          code: "admin_auth_rate_limited",
          retry_after: retryAfter,
        },
      },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }
  pruneAuthFailures(entry, now);
  if (entry.hits.length === 0) adminAuthFailures.delete(ip);
  return null;
}

/** Records one failed admin authentication for the client IP. */
export function recordAdminAuthFailure(c: AnyCtx): void {
  const ip = clientIp(c);
  const now = Date.now();
  let entry = adminAuthFailures.get(ip);
  if (!entry) {
    if (adminAuthFailures.size >= ADMIN_AUTH_MAX_TRACKED_IPS) {
      // Evict the oldest tracker instead of growing without bound.
      const oldest = adminAuthFailures.keys().next().value;
      if (oldest !== undefined) adminAuthFailures.delete(oldest);
    }
    entry = { hits: [], blockedUntil: 0 };
    adminAuthFailures.set(ip, entry);
  }
  pruneAuthFailures(entry, now);
  entry.hits.push(now);
  if (entry.hits.length >= ADMIN_AUTH_MAX_FAILURES) {
    entry.blockedUntil = now + ADMIN_AUTH_WINDOW_MS;
    entry.hits = [];
  }
}

/** A successful admin authentication: the IP is no longer suspect. */
export function recordAdminAuthSuccess(c: AnyCtx): void {
  adminAuthFailures.delete(clientIp(c));
}

export async function resolvePrincipal(
  c: AnyCtx,
  token: string,
  preloadedConfig?: import("./store").AdminConfig
): Promise<AuthPrincipal | null> {
  let cfg = preloadedConfig ?? (await getAdminConfigShared(c.env));
  const master = (cfg.authToken && cfg.authToken.trim()) || c.env.AUTH_TOKEN;
  if (!master) return null;

  if (token && token === master) {
    return { kind: "master", id: "master" };
  }

  // Virtual (client) API keys are self-issued: `sk-` plus legacy `sk-vr-`/`sk-er-`.
  // Matching is prefix-only; the exact key must still exist in the key store.
  if (token.startsWith("sk-")) {
    const found = principalForVirtualKey(cfg, token);
    if (found) return found;
    // A key created a moment ago can be missing from this isolate's cached
    // copy (another POP wrote it, or the cache predates the write). Re-read
    // before answering 401 — a freshly issued key used immediately must work,
    // and a bad key still ends as 401. `reloadAdminConfigKeys` is throttled and
    // only returns a genuinely newer stored copy.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise<void>((resolve) => setTimeout(resolve, 150));
      const fresh = await reloadAdminConfigKeys(c.env, { force: attempt > 0 });
      if (!fresh) break;
      cfg = fresh;
      const retried = principalForVirtualKey(cfg, token);
      if (retried) return retried;
    }
    // The key may be too new for this colo's config document: its per-key
    // record propagates on its own, so a freshly issued key works on first use
    // instead of answering 401 for the propagation window.
    const fast = await lookupNewVirtualKey(c.env, token);
    if (fast) {
      return principalForVirtualKey({ virtualKeys: { [token]: fast } } as import("./store").AdminConfig, token);
    }
  }

  return null;
}

function principalForVirtualKey(cfg: import("./store").AdminConfig, token: string): AuthPrincipal | null {
  const vk = cfg.virtualKeys?.[token];
  if (!vk || vk.enabled === false) return null;
  return {
    kind: "virtual",
    id: vk.id,
    name: vk.name,
    restricted: vk.restricted,
    allowedModels: vk.allowedModels || [],
    rpmLimit: vk.rpmLimit,
  };
}

export function unauthorized(): Response {
  return Response.json(
    { error: { message: "Unauthorized — invalid or missing Bearer token", type: "unauthorized" } },
    { status: 401 }
  );
}

export function forbidden(reason = "Access denied"): Response {
  return Response.json(
    { error: { message: reason, type: "forbidden" } },
    { status: 403 }
  );
}

export function isPrincipalRestricted(principal?: AuthPrincipal | null): boolean {
  if (!principal || principal.kind === "master") return false;
  if (principal.restricted === true) return true;
  if (principal.restricted === false) return false;
  const list = principal.allowedModels || [];
  if (list.length === 0 || list.includes("*")) return false;
  return true;
}

export function isModelAllowed(
  principal: AuthPrincipal,
  model: string,
  providerId?: string
): boolean {
  // A restricted virtual key with no allowlist can use nothing (deny-all).
  if (isPrincipalRestricted(principal) && principal.kind === "virtual" && (principal.allowedModels || []).length === 0) {
    return false;
  }
  if (!isPrincipalRestricted(principal)) return true;
  const list = principal.kind === "virtual" ? principal.allowedModels || [] : [];
  // A restricted virtual key with no allowlist can use nothing.
  if (list.length === 0) return false;

  const rawModel = (model || "").trim();
  const normProvider = providerId ? normalizeProviderId(providerId).toLowerCase() : "";
  const cleanSubModel =
    normProvider && rawModel.toLowerCase().startsWith(`${normProvider}/`)
      ? rawModel.slice(normProvider.length + 1)
      : rawModel;

  return list.some((rawPattern) => {
    const pattern = (rawPattern || "").trim();
    if (!pattern) return false;
    if (pattern === "*") return true;

    if (pattern.endsWith("/*")) {
      const rawPrefix = pattern.slice(0, -2);
      const normPrefix = normalizeProviderId(rawPrefix).toLowerCase();
      if (normProvider) {
        return normProvider === normPrefix;
      }
      const lowerModel = rawModel.toLowerCase();
      return (
        lowerModel.startsWith(`${rawPrefix.toLowerCase()}/`) ||
        lowerModel.startsWith(`${normPrefix}/`)
      );
    }

    const lowerPattern = pattern.toLowerCase();
    const lowerModel = rawModel.toLowerCase();
    if (lowerModel === lowerPattern) return true;

    if (normProvider) {
      const fullCanonical = `${normProvider}/${cleanSubModel}`.toLowerCase();
      if (fullCanonical === lowerPattern) return true;

      const slashIdx = pattern.indexOf("/");
      if (slashIdx !== -1) {
        const patProv = normalizeProviderId(pattern.slice(0, slashIdx)).toLowerCase();
        const patModel = pattern.slice(slashIdx + 1).toLowerCase();
        if (patProv === normProvider && patModel === cleanSubModel.toLowerCase()) {
          return true;
        }
      }
    } else {
      const slashIdx = pattern.indexOf("/");
      if (slashIdx !== -1) {
        const patProv = normalizeProviderId(pattern.slice(0, slashIdx)).toLowerCase();
        const patModel = pattern.slice(slashIdx + 1).toLowerCase();
        if (`${patProv}/${patModel}` === lowerModel) return true;
      }
    }

    return false;
  });
}

export function maskSecret(value: string | undefined): string {
  if (!value) return "";
  if (value.length <= 8) return "****";
  return value.slice(0, 4) + "****" + value.slice(-4);
}

/**
 * Deprecated no-op kept for API compatibility. Per-key `requestsCount` /
 * `lastUsedAt` are now maintained server-side by `recordUsage` (batched with
 * the usage write, see `startVirtualKeyCounterFlush` in `routes.ts`); they no
 * longer need a write on the request path.
 */
export function recordVirtualKeyUse(
  _env: EnvBindings,
  _keyId: string,
  _ctx?: ExecutionContext
): void {
  // no-op — see the doc comment above
}
