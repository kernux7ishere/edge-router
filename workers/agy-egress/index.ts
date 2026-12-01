/**
 * Serverless Antigravity egress Worker.
 *
 * `edge-router` calls this Worker through the `AGY_EGRESS` service binding and
 * passes the upstream proxy in the `x-agy-proxy` header (base64url). The proxy
 * is dialled with `cloudflare:sockets`, so no VPS relay is required: Google
 * sees the sticky residential/ISP proxy IP, not a Cloudflare datacenter IP.
 *
 * The Worker never becomes an open proxy: only HTTPS hosts on the allowlist
 * are reachable, and it is not exposed on workers.dev.
 */
import { allowedHosts, decodeProxyHeader, isAllowedHost, parseProxyUrl } from "./http";
import { tunnel } from "./tunnel";

const PROXY_HEADER = "x-agy-proxy";

const DEFAULT_ALLOWED_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "accounts.google.com",
].join(",");

interface Env {
  ALLOWED_HOSTS?: string;
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const allowed = allowedHosts(env.ALLOWED_HOSTS || DEFAULT_ALLOWED_HOSTS);

    if (!isAllowedHost(url.hostname, allowed)) {
      return json(403, { error: `host not allowed: ${url.hostname}` });
    }

    const proxyHeader = request.headers.get(PROXY_HEADER);
    if (!proxyHeader) {
      // Never fall back to direct Cloudflare egress: a missing proxy header
      // means `edge-router` is misconfigured, and silently sending Antigravity
      // traffic from a datacenter IP is exactly the ban risk this Worker
      // exists to avoid.
      return json(400, {
        error:
          "missing x-agy-proxy header; configure AGY_PROXY_URLS or a Proxy Pool for antigravity",
      });
    }

    let proxy;
    try {
      proxy = parseProxyUrl(decodeProxyHeader(proxyHeader));
    } catch (error) {
      return json(400, { error: (error as Error).message });
    }

    try {
      return await tunnel(request, url, proxy);
    } catch (error) {
      return json(502, { error: `agy-egress tunnel failed: ${(error as Error).message}` });
    }
  },
};
