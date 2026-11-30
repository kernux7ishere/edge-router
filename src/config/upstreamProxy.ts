/**
 * Upstream egress proxy helpers.
 *
 * Cloudflare Workers terminate outbound connections themselves, so they cannot
 * dial an HTTP/SOCKS proxy directly. Instead a proxy is expressed as a relay
 * URL that receives the real upstream URL and forwards the request from its own
 * egress IP (useful for providers that geo-block Cloudflare colos, e.g. Google
 * AI Studio's "User location is not supported for the API use").
 *
 * Supported relay shapes:
 *   - Template:  https://relay.example.com/?url={url}
 *                `{url}` is replaced with the URL-encoded upstream URL.
 *   - Prefix:    https://relay.example.com
 *                becomes https://relay.example.com/https://upstream.host/path
 *
 * An empty proxy leaves the request untouched.
 */

/** Placeholder-based relay template, e.g. `https://relay.example.com/?url={url}`. */
const TEMPLATE_PLACEHOLDER = /\{url(_raw)?\}/g;

export function hasUpstreamProxy(proxyUrl?: string | null): boolean {
  return Boolean((proxyUrl || "").trim());
}

export function buildProxiedUrl(
  targetUrl: string,
  proxyUrl?: string | null,
): string {
  const template = (proxyUrl || "").trim();
  if (!template) return targetUrl;

  if (template.includes("{url}") || template.includes("{url_raw}")) {
    return template.replace(
      TEMPLATE_PLACEHOLDER,
      (_match, raw: string | undefined) =>
        raw ? targetUrl : encodeURIComponent(targetUrl),
    );
  }

  return `${template.replace(/\/+$/, "")}/${targetUrl}`;
}

/**
 * Validates an admin-entered relay URL. Empty means "no proxy" and is valid.
 * Template relays must be a valid URL once the placeholder is substituted.
 */
export function isValidProxyUrl(proxyUrl?: string | null): boolean {
  const value = (proxyUrl || "").trim();
  if (!value) return true;

  const candidate = value.includes("{url}")
    ? value.replace(TEMPLATE_PLACEHOLDER, "https%3A%2F%2Fexample.com")
    : value;
  try {
    const url = new URL(candidate);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** base64url-encodes the upstream proxy URL so it is header-safe. */
export function encodeRelayProxy(proxyUrl: string): string {
  const bytes = new TextEncoder().encode(proxyUrl);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? "" : BASE64_ALPHABET[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? "" : BASE64_ALPHABET[b2 & 63];
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Header the relay reads to dial an HTTP/SOCKS5 upstream proxy. */
export const RELAY_PROXY_HEADER = "x-relay-proxy";

/**
 * `fetch` variant that transparently routes through the configured relay.
 * When `upstreamProxyUrl` is set, the relay is asked to dial that proxy first
 * (HTTP CONNECT or SOCKS5) so the upstream sees the proxy's egress IP.
 */
export function proxiedFetch(
  targetUrl: string,
  init?: RequestInit,
  proxyUrl?: string | null,
  upstreamProxyUrl?: string | null,
): Promise<Response> {
  const upstream = (upstreamProxyUrl || "").trim();
  if (!upstream) return fetch(buildProxiedUrl(targetUrl, proxyUrl), init);

  const headers = new Headers(init?.headers || {});
  headers.set(RELAY_PROXY_HEADER, encodeRelayProxy(upstream));
  return fetch(buildProxiedUrl(targetUrl, proxyUrl), { ...init, headers });
}

const UPSTREAM_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);

/** Validates an upstream proxy URL (`http(s)://` or `socks5(h)://`, auth allowed). */
export function isValidUpstreamProxyUrl(value?: string | null): boolean {
  const candidate = (value || "").trim();
  if (!candidate) return true;
  try {
    const url = new URL(candidate);
    return UPSTREAM_PROXY_PROTOCOLS.has(url.protocol) && Boolean(url.hostname);
  } catch {
    return false;
  }
}

/** Hides proxy credentials before they are returned to the dashboard. */
export function maskProxyUrl(value: string): string {
  const raw = (value || "").trim();
  if (!raw) return "";
  try {
    const url = new URL(raw);
    if (url.username) url.username = "***";
    if (url.password) url.password = "***";
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * Derives a control endpoint (e.g. /probe, /healthz) from a configured relay
 * URL, carrying over the `token` query parameter when one is embedded.
 */
export function relayControlUrl(relayUrl: string | null | undefined, path: string): string | null {
  const trimmed = (relayUrl || "").trim();
  if (!trimmed) return null;
  try {
    const candidate = trimmed.replace(TEMPLATE_PLACEHOLDER, "https%3A%2F%2Fexample.com");
    const url = new URL(candidate);
    const token = url.searchParams.get("token");
    url.pathname = path.startsWith("/") ? path : `/${path}`;
    url.search = "";
    if (token) url.searchParams.set("token", token);
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Providers whose adapters do not route through `proxiedFetch` (native SDKs,
 * SigV4 signing, event-stream framing, OAuth-only flows). The dashboard hides
 * the proxy field for these so the setting is never a silent no-op.
 */
const PROXY_UNSUPPORTED_PROVIDERS = new Set([
  "cloudflare-ai",
  "antigravity",
  "kiro",
  "bedrock",
  "bedrock-xai",
  "vertex",
  "vertex-partner",
  "ollama",
  "gemini-cli",
  "github",
  "commandcode",
  "trae",
  "zed",
]);

const PROXY_UNSUPPORTED_PROTOCOLS = new Set([
  "bedrock",
  "bedrock-xai",
  "vertex",
  "vertex-partner",
  "kiro",
  "ollama",
  "gemini-cli",
]);

export function supportsUpstreamProxy(
  providerId: string,
  protocol?: string,
): boolean {
  if (PROXY_UNSUPPORTED_PROVIDERS.has(providerId)) return false;
  if (protocol && PROXY_UNSUPPORTED_PROTOCOLS.has(protocol)) return false;
  return true;
}
