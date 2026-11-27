import type { Context } from "hono";
import { getAdminConfig } from "./store";
import type { EnvBindings } from "@/types/provider";

// AUTH_TOKEN resolution order:
//   1. cfg.authToken stored in Cloudflare KV (set via admin panel) — survives redeploys
//   2. c.env.AUTH_TOKEN from Worker secrets / .dev.vars / wrangler.toml
// Without either configured, all protected routes fail closed (HTTP 401).

export type AuthPrincipal =
  | { kind: "master"; id: "master" }
  | { kind: "virtual"; id: string; name: string; allowedModels: string[]; rpmLimit?: number };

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
  token: string
): Promise<AuthPrincipal | null> {
  const cfg = await getAdminConfig(c.env);
  const master = (cfg.authToken && cfg.authToken.trim()) || c.env.AUTH_TOKEN;
  if (!master) return null;

  if (token && token === master) {
    return { kind: "master", id: "master" };
  }

  if (token.startsWith("sk-vr-") || token.startsWith("sk-er-")) {
    const vk = cfg.virtualKeys?.[token];
    if (vk && vk.enabled !== false) {
      return {
        kind: "virtual",
        id: vk.id,
        name: vk.name,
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

export function isModelAllowed(principal: AuthPrincipal, model: string): boolean {
  if (principal.kind === "master") return true;
  if (!principal.allowedModels || principal.allowedModels.length === 0) return true;
  return principal.allowedModels.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.endsWith("/*")) {
      return model.startsWith(pattern.slice(0, -1));
    }
    return model === pattern;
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
