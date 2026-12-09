/**
 * Outbound URL safety (SSRF guard) and secret redaction helpers.
 *
 * Shared across admin URL validation, proxy/relay checks, web fetch, EgressDO,
 * and error/log sanitization. Zero external dependencies, O(1) CPU.
 */

export interface SafeUrlOptions {
  /** Allow `http://localhost` / `127.0.0.1` (only for local Ollama setups). */
  allowLocalhost?: boolean;
  /** Allow `http:` in addition to `https:` (default true for public APIs/relays). */
  allowHttp?: boolean;
  /** Allow `socks5:` / `socks5h:` protocols (for upstream proxy entries). */
  allowSocks?: boolean;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata (169.254.169.254)
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(host: string): boolean {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
  if (!bare.includes(":")) return false;
  if (bare === "::" || bare === "::1") return true;
  // IPv4-mapped IPv6 (`::ffff:127.0.0.1` or `::ffff:7f00:1`)
  if (bare.startsWith("::ffff:")) {
    const rest = bare.slice(7);
    if (isPrivateIpv4(rest)) return true;
    const hexParts = rest.split(":");
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        if (isPrivateIpv4(ipv4)) return true;
      }
    }
  }
  // Unique local (fc00::/7) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(bare) || /^fe[89ab][0-9a-f]:/.test(bare)) return true;
  return false;
}

function isLocalhostName(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower.endsWith(".localhost")
  );
}

/** Validates an outbound URL against SSRF (private/loopback/metadata targets). */
export function validateSafeOutboundUrl(
  rawUrl: string,
  options: SafeUrlOptions = {},
): { ok: true; url: URL } | { ok: false; reason: string } {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return { ok: false, reason: "URL is required" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid URL syntax" };
  }

  const allowedProtocols = new Set<string>(["https:"]);
  if (options.allowHttp !== false) allowedProtocols.add("http:");
  if (options.allowSocks) {
    allowedProtocols.add("socks5:");
    allowedProtocols.add("socks5h:");
  }
  if (!allowedProtocols.has(parsed.protocol)) {
    return { ok: false, reason: `Unsupported URL protocol "${parsed.protocol}"` };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) return { ok: false, reason: "URL must include a hostname" };

  if (options.allowLocalhost && isLocalhostName(hostname)) {
    return { ok: true, url: parsed };
  }

  if (BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost") || hostname.endsWith(".internal")) {
    return { ok: false, reason: `Blocked internal hostname "${hostname}"` };
  }
  if (isPrivateIpv4(hostname) || isPrivateIpv6(hostname)) {
    return { ok: false, reason: `Blocked private or loopback IP "${hostname}"` };
  }
  return { ok: true, url: parsed };
}

export function isSafeOutboundUrl(rawUrl: string, options: SafeUrlOptions = {}): boolean {
  return validateSafeOutboundUrl(rawUrl, options).ok;
}

/**
 * Strips echoed API keys, bearer tokens, and secret query params from upstream
 * error excerpts and logs before surfacing or writing them.
 */
export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, "$1[REDACTED]")
    .replace(/([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s"'<>]+/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_\-]{12,}|AIza[0-9A-Za-z_\-]{20,}|gsk_[0-9A-Za-z]{16,})\b/g, "[REDACTED]");
}
