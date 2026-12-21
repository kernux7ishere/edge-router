// Request authentication, per-IP admin brute-force protection, and virtual key scope evaluation.

import type { Context } from "hono";
import { normalizeProviderId } from "@/config/providerAliases";
import type { EnvBindings } from "@/types/provider";
import {
  getAdminConfigShared,
  isVirtualKeyRevoked,
  lookupNewVirtualKey,
  reloadAdminConfigKeys,
  type AdminConfig,
} from "./store";

export type AuthPrincipal =
  | { kind: "master"; id: "master" }
  | {
      kind: "virtual";
      id: string;
      name: string;
      restricted?: boolean;
      allowUtilityEndpoints?: boolean;
      allowedModels: string[];
      rpmLimit?: number;
    };

type RouterCtx = Context<{ Bindings: EnvBindings; Variables: any }>;

export const ADMIN_AUTH_MAX_FAILURES = 10;
export const ADMIN_AUTH_WINDOW_MS = 5 * 60_000;
export const UNKNOWN_SK_TTL_MS = 10_000;
export const UNKNOWN_SK_MAX_ENTRIES = 1_000;

const MAX_TRACKED_IPS = 1_000;
const encoder = new TextEncoder();
const isTestEnv = typeof process !== "undefined" && Boolean(process.env?.VITEST);

interface IpFailureRecord {
  timestamps: number[];
  lockedUntil: number;
}

const ipFailures = new Map<string, IpFailureRecord>();

// Module-level isolate negative cache (never WeakMap(env.OMNI_KEYS) in workerd).
let lastNegEnvRef: object | null = null;
const unknownTokenExpiry = new Map<string, number>();

function syncNegCache(env: EnvBindings | undefined): Map<string, number> {
  const ref = (env?.OMNI_KEYS ?? env ?? null) as object | null;
  if (isTestEnv && ref && lastNegEnvRef !== ref) {
    unknownTokenExpiry.clear();
    lastNegEnvRef = ref;
  }
  return unknownTokenExpiry;
}

function cacheUnknownToken(cache: Map<string, number>, token: string, now: number): void {
  if (cache.size >= UNKNOWN_SK_MAX_ENTRIES) {
    for (const [key, exp] of cache) {
      if (exp <= now) cache.delete(key);
    }
    while (cache.size >= UNKNOWN_SK_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(token, now + UNKNOWN_SK_TTL_MS);
}

export function clearUnknownSkToken(env: EnvBindings | undefined, token?: string): void {
  const cache = syncNegCache(env);
  if (token) cache.delete(token);
  else cache.clear();
}

export function resetAdminAuthLimiter(): void {
  ipFailures.clear();
  unknownTokenExpiry.clear();
  lastNegEnvRef = null;
}

export function extractBearer(c: RouterCtx): string {
  const authHeader = c.req.header("Authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) return authHeader.slice(7).trim();
  const apiKeyHeader = c.req.header("x-api-key") ?? "";
  return apiKeyHeader ? apiKeyHeader.trim() : "";
}

function resolveClientIp(c: RouterCtx): string {
  const cfIp = c.req.header("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp;
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xffFirst = (c.req.header("x-forwarded-for") ?? "").split(",")[0]?.trim();
  return xffFirst || "unknown";
}

function constantTimeMatch(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  if (a.byteLength !== b.byteLength) return false;
  if (a.byteLength === 0) return true;

  const subtle = (typeof crypto !== "undefined" ? crypto.subtle : undefined) as
    | (SubtleCrypto & {
        timingSafeEqual?: (x: ArrayBufferView | ArrayBuffer, y: ArrayBufferView | ArrayBuffer) => boolean;
      })
    | undefined;
  if (typeof subtle?.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }

  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function trimExpiredFailures(rec: IpFailureRecord, now: number): void {
  const floor = now - ADMIN_AUTH_WINDOW_MS;
  rec.timestamps = rec.timestamps.filter((ts) => ts > floor);
}

export function adminAuthBlocked(c: RouterCtx): Response | null {
  const ip = resolveClientIp(c);
  const rec = ipFailures.get(ip);
  if (!rec) return null;

  const now = Date.now();
  if (rec.lockedUntil > now) {
    const retryAfter = Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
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

  trimExpiredFailures(rec, now);
  if (rec.timestamps.length === 0) ipFailures.delete(ip);
  return null;
}

export function recordAdminAuthFailure(c: RouterCtx): void {
  const ip = resolveClientIp(c);
  const now = Date.now();
  let rec = ipFailures.get(ip);
  if (!rec) {
    if (ipFailures.size >= MAX_TRACKED_IPS) {
      const oldest = ipFailures.keys().next().value;
      if (oldest !== undefined) ipFailures.delete(oldest);
    }
    rec = { timestamps: [], lockedUntil: 0 };
    ipFailures.set(ip, rec);
  }

  trimExpiredFailures(rec, now);
  rec.timestamps.push(now);
  if (rec.timestamps.length >= ADMIN_AUTH_MAX_FAILURES) {
    rec.lockedUntil = now + ADMIN_AUTH_WINDOW_MS;
    rec.timestamps = [];
  }
}

export function recordAdminAuthSuccess(c: RouterCtx): void {
  ipFailures.delete(resolveClientIp(c));
}

function toVirtualPrincipal(cfg: AdminConfig, token: string): AuthPrincipal | null {
  const entry = cfg.virtualKeys?.[token];
  if (!entry || entry.enabled === false) return null;
  return {
    kind: "virtual",
    id: entry.id,
    name: entry.name,
    restricted: entry.restricted,
    allowUtilityEndpoints: entry.allowUtilityEndpoints === true,
    allowedModels: entry.allowedModels ?? [],
    rpmLimit: entry.rpmLimit,
  };
}

export async function resolvePrincipal(
  c: RouterCtx,
  token: string,
  preloadedConfig?: AdminConfig,
): Promise<AuthPrincipal | null> {
  let cfg = preloadedConfig ?? (await getAdminConfigShared(c.env));
  const masterSecret = cfg.authToken?.trim() || c.env.AUTH_TOKEN;
  if (!masterSecret) return null;

  if (token && constantTimeMatch(token, masterSecret)) {
    return { kind: "master", id: "master" };
  }

  if (!token.startsWith("sk-")) return null;

  // Enforce fast revocation before accepting any cached or overlay virtual key.
  if (await isVirtualKeyRevoked(c.env, token)) {
    return null;
  }

  const negCache = syncNegCache(c.env);
  const hit = toVirtualPrincipal(cfg, token);
  if (hit) {
    negCache.delete(token);
    return hit;
  }

  const now = Date.now();
  const negExp = negCache.get(token);
  if (negExp !== undefined) {
    if (negExp > now) return null;
    negCache.delete(token);
  }

  if (c.env?.OMNI_KEYS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise<void>((r) => setTimeout(r, 150));
      const reloaded = await reloadAdminConfigKeys(c.env, { force: attempt > 0 });
      if (reloaded) {
        cfg = reloaded;
        const found = toVirtualPrincipal(cfg, token);
        if (found) {
          negCache.delete(token);
          return found;
        }
      }
      if (attempt === 0) {
        const overlay = await lookupNewVirtualKey(c.env, token);
        if (overlay) {
          negCache.delete(token);
          return toVirtualPrincipal({ virtualKeys: { [token]: overlay } } as AdminConfig, token);
        }
      }
    }

    const lateOverlay = await lookupNewVirtualKey(c.env, token);
    if (lateOverlay) {
      negCache.delete(token);
      return toVirtualPrincipal({ virtualKeys: { [token]: lateOverlay } } as AdminConfig, token);
    }
  }

  cacheUnknownToken(negCache, token, Date.now());
  return null;
}

export function unauthorized(): Response {
  return Response.json(
    { error: { message: "Unauthorized — invalid or missing Bearer token", type: "unauthorized" } },
    { status: 401 },
  );
}

export function forbidden(reason = "Access denied"): Response {
  return Response.json({ error: { message: reason, type: "forbidden" } }, { status: 403 });
}

export function isPrincipalRestricted(principal?: AuthPrincipal | null): boolean {
  if (!principal || principal.kind === "master") return false;
  if (typeof principal.restricted === "boolean") return principal.restricted;
  const allow = principal.allowedModels ?? [];
  return allow.length > 0 && !allow.includes("*");
}

function matchesAllowPattern(
  rawPattern: string,
  rawModel: string,
  normProvider: string,
  subModel: string,
): boolean {
  const pattern = rawPattern.trim();
  if (!pattern) return false;
  if (pattern === "*") return true;

  const lowerModel = rawModel.toLowerCase();

  if (pattern.endsWith("/*")) {
    const rawPrefix = pattern.slice(0, -2);
    const normPrefix = normalizeProviderId(rawPrefix).toLowerCase();
    if (normProvider) return normProvider === normPrefix;
    return (
      lowerModel.startsWith(`${rawPrefix.toLowerCase()}/`) ||
      lowerModel.startsWith(`${normPrefix}/`)
    );
  }

  const lowerPattern = pattern.toLowerCase();
  if (lowerModel === lowerPattern) return true;

  const slash = pattern.indexOf("/");
  if (normProvider) {
    if (`${normProvider}/${subModel}`.toLowerCase() === lowerPattern) return true;
    if (slash > 0) {
      const pProv = normalizeProviderId(pattern.slice(0, slash)).toLowerCase();
      const pMod = pattern.slice(slash + 1).toLowerCase();
      return pProv === normProvider && pMod === subModel.toLowerCase();
    }
    return false;
  }

  if (slash > 0) {
    const pProv = normalizeProviderId(pattern.slice(0, slash)).toLowerCase();
    const pMod = pattern.slice(slash + 1).toLowerCase();
    return `${pProv}/${pMod}` === lowerModel;
  }

  return false;
}

export function isModelAllowed(
  principal: AuthPrincipal,
  model: string,
  providerId?: string,
): boolean {
  if (!isPrincipalRestricted(principal)) return true;
  const allowlist = principal.kind === "virtual" ? principal.allowedModels ?? [] : [];
  if (allowlist.length === 0) return false;

  const rawModel = (model ?? "").trim();
  const normProvider = providerId ? normalizeProviderId(providerId).toLowerCase() : "";
  const subModel =
    normProvider && rawModel.toLowerCase().startsWith(`${normProvider}/`)
      ? rawModel.slice(normProvider.length + 1)
      : rawModel;

  return allowlist.some((entry) => matchesAllowPattern(entry || "", rawModel, normProvider, subModel));
}

export function maskSecret(value: string | undefined): string {
  if (!value) return "";
  return value.length <= 8 ? "****" : `${value.slice(0, 4)}****${value.slice(-4)}`;
}

/** @deprecated Kept for backwards compatibility; usage counters are batched inside `recordUsage`. */
export function recordVirtualKeyUse(
  _env: EnvBindings,
  _keyId: string,
  _ctx?: ExecutionContext,
): void {
  // no-op
}
