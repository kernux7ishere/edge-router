#!/usr/bin/env node
/**
 * EdgeRouter egress relay
 * -----------------------
 * A tiny forward relay that lets a Cloudflare Worker send requests to providers
 * whose API hosts reject Cloudflare's egress location (for example Google AI
 * Studio's "User location is not supported for the API use").
 *
 * Run it on any host in a supported region (VPS, Fly.io, Railway, Render, ...):
 *
 *   RELAY_TOKEN=change-me node server.mjs
 *
 * Then set the provider's "Egress Proxy URL" in the EdgeRouter dashboard to:
 *
 *   https://relay.example.com/?url={url}
 *
 * Supported request shapes:
 *   GET|POST /?url=<url-encoded target>     (template relay, recommended)
 *   GET|POST /https://host/path?query       (prefix relay)
 *
 * Configuration (environment variables):
 *   PORT            listen port (default 8787)
 *   RELAY_TOKEN     shared secret; when set, requests must send
 *                   `x-relay-token: <token>` (or `?token=<token>`)
 *   ALLOWED_HOSTS   comma-separated host allowlist. Supports wildcards:
 *                   `generativelanguage.googleapis.com,*.googleapis.com`
 *   MAX_BODY_BYTES  reject request bodies larger than this (default 32 MiB)
 *   RELAY_TIMEOUT_MS upstream request timeout (default 600000 = 10 min)
 *
 * No npm dependencies. Requires Node.js 18+ (global fetch / streams).
 */

import http from "node:http";
import { Readable } from "node:stream";

const PORT = Number(process.env.PORT || 8787);
const RELAY_TOKEN = (process.env.RELAY_TOKEN || "").trim();
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES || 32 * 1024 * 1024);
const RELAY_TIMEOUT_MS = Number(process.env.RELAY_TIMEOUT_MS || 10 * 60 * 1000);

const DEFAULT_ALLOWED_HOSTS = ["generativelanguage.googleapis.com"];
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS || "")
  .split(",")
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);
const allowedHosts = ALLOWED_HOSTS.length > 0 ? ALLOWED_HOSTS : DEFAULT_ALLOWED_HOSTS;

/** Headers that must never be forwarded to the upstream. */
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
  "cookie",
  // Client IP / geo hints must not follow the request: the whole point is that
  // the upstream sees the relay's region, not the caller's.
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

/** Headers that must not be relayed back to the caller. */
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

function hostMatches(host, pattern) {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".googleapis.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

function hostAllowed(host) {
  return allowedHosts.some((pattern) => hostMatches(host, pattern));
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  });
  res.end(body);
}

/**
 * Extracts the upstream target from the request URL. Supports both
 * `/?url=<encoded>` and `/https://host/path?query` shapes.
 */
function resolveTarget(reqUrl) {
  // Template form: /?url=...
  const parsed = new URL(reqUrl, "http://relay.invalid");
  const queryTarget = parsed.searchParams.get("url");
  if (queryTarget) return queryTarget;

  // Prefix form: /https://host/path?query — keep the query intact.
  const raw = reqUrl.startsWith("/") ? reqUrl.slice(1) : reqUrl;
  if (/^https?:\/\//i.test(raw)) return raw;
  return "";
}

function checkToken(req, parsed) {
  if (!RELAY_TOKEN) return true;
  const header = req.headers["x-relay-token"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (provided && provided === RELAY_TOKEN) return true;
  return parsed.searchParams.get("token") === RELAY_TOKEN;
}

async function handle(req, res) {
  const parsed = new URL(req.url || "/", "http://relay.invalid");

  if (parsed.pathname === "/" && !parsed.searchParams.get("url") && !/^\/https?:\/\//i.test(req.url || "")) {
    json(res, 200, {
      ok: true,
      service: "edgerouter-egress-relay",
      allowedHosts,
      usage: "POST /?url=<encoded upstream url>",
    });
    return;
  }

  if (!checkToken(req, parsed)) {
    json(res, 401, { error: { message: "Invalid or missing relay token", type: "relay_auth" } });
    return;
  }

  const target = resolveTarget(req.url || "");
  let targetUrl;
  try {
    targetUrl = new URL(target);
  } catch {
    json(res, 400, { error: { message: "Missing or invalid upstream url", type: "relay_bad_request" } });
    return;
  }

  if (targetUrl.protocol !== "https:" && targetUrl.protocol !== "http:") {
    json(res, 400, { error: { message: "Only http(s) upstreams are allowed", type: "relay_bad_request" } });
    return;
  }

  const host = targetUrl.hostname.toLowerCase();
  if (!hostAllowed(host)) {
    json(res, 403, {
      error: {
        message: `Host "${host}" is not in ALLOWED_HOSTS (${allowedHosts.join(", ")})`,
        type: "relay_host_blocked",
      },
    });
    return;
  }

  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (REQUEST_HEADER_BLOCKLIST.has(name.toLowerCase())) continue;
    headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }

  const method = (req.method || "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  const declaredLength = Number(req.headers["content-length"] || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    json(res, 413, { error: { message: "Request body too large", type: "relay_body_too_large" } });
    return;
  }

  let upstream;
  try {
    upstream = await fetch(targetUrl, {
      method,
      headers,
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: hasBody ? "half" : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    });
  } catch (err) {
    json(res, 502, {
      error: {
        message: `Relay upstream error: ${err instanceof Error ? err.message : String(err)}`,
        type: "relay_upstream_error",
      },
    });
    return;
  }

  const responseHeaders = {
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "*",
  };
  upstream.headers.forEach((value, name) => {
    if (RESPONSE_HEADER_BLOCKLIST.has(name.toLowerCase())) return;
    responseHeaders[name] = value;
  });

  res.writeHead(upstream.status, responseHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }

  const reader = upstream.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) {
        await new Promise((resolve) => res.once("drain", resolve));
      }
    }
    res.end();
  } catch (err) {
    res.destroy(err instanceof Error ? err : undefined);
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }

  if ((req.url || "").split("?")[0] === "/healthz") {
    json(res, 200, { ok: true, allowedHosts, auth: Boolean(RELAY_TOKEN) });
    return;
  }

  handle(req, res).catch((err) => {
    if (!res.headersSent) {
      json(res, 500, {
        error: { message: err instanceof Error ? err.message : String(err), type: "relay_internal" },
      });
    } else {
      res.destroy();
    }
  });
});

server.listen(PORT, () => {
  console.log(`[edge-router-relay] listening on :${PORT}`);
  console.log(`[edge-router-relay] allowed hosts: ${allowedHosts.join(", ")}`);
  if (!RELAY_TOKEN) {
    console.warn("[edge-router-relay] RELAY_TOKEN is not set — the relay is open to anyone who can reach it.");
  }
});
