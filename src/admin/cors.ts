import type { Context } from "hono";

/**
 * CORS headers for the admin API.
 *
 * The dashboard is served from the same Worker, so the only allowed origin is
 * the request's own `Host` (plus requests with no `Origin` header, e.g. curl /
 * the CLI). Sandboxed `Origin: null` (e.g. `<iframe sandbox>`) and any foreign
 * origin are refused and get **no** `Access-Control-Allow-Origin` header at all
 * — never `*` — so a cross-site page cannot read admin responses with the
 * user's stored token.
 *
 * `src/index.ts` mounts the global `cors({ origin: "*" })` middleware for
 * `/v1/*` clients; its path must exclude `/api/admin/*`, otherwise that
 * middleware would overwrite these (stricter) headers with `*`.
 */

export interface AdminCorsDecision {
  allowed: boolean;
  origin: string;
}

export function adminCorsDecision(input: { origin?: string | null; host?: string | null }): AdminCorsDecision {
  const origin = (input.origin || "").trim();
  const host = (input.host || "").trim();
  if (!origin) return { allowed: true, origin: "" };
  if (origin === "null") return { allowed: false, origin };
  // `origin.includes(host)` would accept https://host.evil.com; compare hosts.
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {
    originHost = "";
  }
  if (originHost && host && originHost === host) return { allowed: true, origin };
  return { allowed: false, origin };
}

/** Headers to set on an admin response (empty object when `origin` is refused). */
export function adminCorsHeaders(origin?: string | null, host?: string | null): Record<string, string> {
  const decision = adminCorsDecision({ origin, host });
  if (!decision.origin) return {};
  // A refused origin gets no header: the browser then blocks the read.
  if (!decision.allowed) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": decision.origin,
    "Access-Control-Allow-Credentials": "true",
    Vary: "Origin",
  };
}

/** Headers for the admin `OPTIONS` preflight. */
export function adminCorsPreflightHeaders(origin?: string | null, host?: string | null): Record<string, string> {
  const decision = adminCorsDecision({ origin, host });
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, x-api-key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (decision.origin && decision.allowed) {
    headers["Access-Control-Allow-Origin"] = decision.origin;
    headers["Access-Control-Allow-Credentials"] = "true";
  }
  return headers;
}

/** The admin CORS middleware body (shared by the router and tests). */
export async function adminCorsMiddleware(c: Context, next: () => Promise<void>): Promise<void | Response> {
  const origin = c.req.header("Origin") || "";
  const host = c.req.header("Host") || "";
  if (c.req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: adminCorsPreflightHeaders(origin, host) });
  }
  await next();
  for (const [name, value] of Object.entries(adminCorsHeaders(origin, host))) {
    c.header(name, value);
  }
}
