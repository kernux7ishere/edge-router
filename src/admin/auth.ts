import type { Context } from "hono";
import { getAdminConfig } from "./store";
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

export function extractBearer(c: AnyCtx): string {
  const h = c.req.header("Authorization") || "";
  if (h.startsWith("Bearer ")) return h.slice(7).trim();
  const xApiKey = c.req.header("x-api-key") || "";
  if (xApiKey) return xApiKey.trim();
  const q = c.req.query("token");
  if (q) return q.trim();
  return "";
}

export async function resolvePrincipal(
  c: AnyCtx,
  token: string,
  preloadedConfig?: import("./store").AdminConfig
): Promise<AuthPrincipal | null> {
  const cfg = preloadedConfig ?? (await getAdminConfig(c.env));
  const master = (cfg.authToken && cfg.authToken.trim()) || c.env.AUTH_TOKEN;
  if (!master) return null;

  if (token && token === master) {
    return { kind: "master", id: "master" };
  }

  // Virtual (client) API keys are self-issued: `sk-` plus legacy `sk-vr-`/`sk-er-`.
  // Matching is prefix-only; the exact key must still exist in the key store.
  if (token.startsWith("sk-")) {
    const vk = cfg.virtualKeys?.[token];
    if (vk && vk.enabled !== false) {
      return {
        kind: "virtual",
        id: vk.id,
        name: vk.name,
        restricted: vk.restricted,
        allowedModels: vk.allowedModels || [],
        rpmLimit: vk.rpmLimit,
      };
    }
  }

  return null;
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

export function recordVirtualKeyUse(
  _env: EnvBindings,
  _keyId: string,
  _ctx?: ExecutionContext
): void {
  // Intentional no-op to avoid KV write contention on every request.
}
