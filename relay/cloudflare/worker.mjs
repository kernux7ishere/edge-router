/**
 * EdgeRouter egress relay — Cloudflare Worker variant (experimental).
 *
 * Deploys as a standalone Worker with Smart Placement enabled so it runs close
 * to the upstream (and therefore talks to Google from a supported region).
 *
 *   cd relay/cloudflare
 *   npx wrangler secret put RELAY_TOKEN
 *   npx wrangler deploy
 *
 * Then set the provider's "Egress Proxy URL" to:
 *   https://<worker-name>.<account>.workers.dev/?url={url}
 *
 * Smart Placement works well for provider APIs but is not a hard guarantee; if
 * the location error persists, run the Node relay in relay/server.mjs on a VPS
 * in a supported region instead.
 */

const REQUEST_HEADER_BLOCKLIST = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "accept-encoding",
  "x-relay-token",
  "x-relay-proxy",
  "cookie",
  // Client IP / geo hints must not follow the request: the upstream should see
  // the relay's region, not the caller's.
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "true-client-ip",
  "cdn-loop",
]);

const RESPONSE_HEADER_BLOCKLIST = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-encoding",
  "content-length",
  "set-cookie",
]);

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    },
  });
}

function hostAllowed(host, patterns) {
  const h = host.toLowerCase();
  return patterns.some((pattern) => {
    const p = pattern.trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith("*.")) {
      const suffix = p.slice(1);
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return h === p;
  });
}

function resolveTarget(url) {
  const queryTarget = url.searchParams.get("url");
  if (queryTarget) return queryTarget;
  const raw = url.pathname.slice(1) + url.search;
  return /^https?:\/\//i.test(raw) ? raw : "";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    const allowedHosts = (env.ALLOWED_HOSTS || "generativelanguage.googleapis.com")
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        },
      });
    }

    if (url.pathname === "/healthz" && !url.searchParams.get("url")) {
      return json(200, { ok: true, allowedHosts, auth: Boolean(env.RELAY_TOKEN) });
    }

    if (url.pathname === "/" && !url.searchParams.get("url")) {
      return json(200, {
        ok: true,
        service: "edgerouter-egress-relay",
        allowedHosts,
        usage: "POST /?url=<encoded upstream url>",
      });
    }

    if (env.RELAY_TOKEN) {
      const provided = request.headers.get("x-relay-token");
      if (provided !== env.RELAY_TOKEN && url.searchParams.get("token") !== env.RELAY_TOKEN) {
        return json(401, { error: { message: "Invalid or missing relay token", type: "relay_auth" } });
      }
    }

    let targetUrl;
    try {
      targetUrl = new URL(resolveTarget(url));
    } catch {
      return json(400, { error: { message: "Missing or invalid upstream url", type: "relay_bad_request" } });
    }

    if (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") {
      return json(400, { error: { message: "Only http(s) upstreams are allowed", type: "relay_bad_request" } });
    }

    if (!hostAllowed(targetUrl.hostname, allowedHosts)) {
      return json(403, {
        error: {
          message: `Host "${targetUrl.hostname}" is not in ALLOWED_HOSTS (${allowedHosts.join(", ")})`,
          type: "relay_host_blocked",
        },
      });
    }

    const headers = new Headers(request.headers);
    for (const name of REQUEST_HEADER_BLOCKLIST) headers.delete(name);

    let upstream;
    try {
      upstream = await fetch(targetUrl.toString(), {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        redirect: "manual",
      });
    } catch (err) {
      return json(502, {
        error: {
          message: `Relay upstream error: ${err instanceof Error ? err.message : String(err)}`,
          type: "relay_upstream_error",
        },
      });
    }

    const responseHeaders = new Headers(upstream.headers);
    for (const name of RESPONSE_HEADER_BLOCKLIST) responseHeaders.delete(name);
    responseHeaders.set("access-control-allow-origin", "*");
    responseHeaders.set("access-control-expose-headers", "*");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  },
};
