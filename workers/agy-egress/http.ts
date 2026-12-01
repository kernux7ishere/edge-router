/**
 * Pure helpers for the `agy-egress` tunnel. Kept free of `cloudflare:sockets`
 * imports so they can be unit-tested in Node.
 */

export type ProxyProtocol = "http" | "socks5" | "socks5h";

export interface ProxyConfig {
  protocol: ProxyProtocol;
  hostname: string;
  port: number;
  username?: string;
  password?: string;
}

const EMPTY = new Uint8Array(0);

export function decodeProxyHeader(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function parseProxyUrl(raw: string): ProxyConfig {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid proxy URL");
  }

  const protocol = url.protocol.replace(/:$/, "").toLowerCase();
  if (protocol === "https") {
    throw new Error(
      "HTTPS proxies are not supported (Workers cannot nest TLS); use http:// or socks5://"
    );
  }
  if (protocol !== "http" && protocol !== "socks5" && protocol !== "socks5h") {
    throw new Error(`Unsupported proxy protocol: ${protocol}`);
  }

  const defaultPort = protocol === "http" ? 80 : 1080;
  const port = url.port ? Number(url.port) : defaultPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("Invalid proxy port");
  }

  return {
    protocol,
    hostname: url.hostname,
    port,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
  };
}

export function allowedHosts(value?: string): Set<string> {
  return new Set(
    (value || "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function isAllowedHost(hostname: string, allowed: Set<string>): boolean {
  return allowed.has(hostname.toLowerCase());
}

export function basicAuth(username: string, password: string): string {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

export function buildHttpConnectRequest(
  targetHost: string,
  targetPort: number,
  proxy: ProxyConfig
): Uint8Array {
  const authority = `${targetHost}:${targetPort}`;
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
    "Proxy-Connection: keep-alive",
  ];
  if (proxy.username !== undefined) {
    lines.push(`Proxy-Authorization: ${basicAuth(proxy.username, proxy.password || "")}`);
  }
  lines.push("", "");
  return new TextEncoder().encode(lines.join("\r\n"));
}

export function buildSocks5Greeting(proxy: ProxyConfig): Uint8Array {
  if (proxy.username !== undefined) {
    return new Uint8Array([0x05, 0x02, 0x00, 0x02]);
  }
  return new Uint8Array([0x05, 0x01, 0x00]);
}

export function buildSocks5Auth(proxy: ProxyConfig): Uint8Array {
  const user = new TextEncoder().encode(proxy.username || "");
  const pass = new TextEncoder().encode(proxy.password || "");
  const out = new Uint8Array(3 + user.length + pass.length);
  out[0] = 0x01;
  out[1] = user.length;
  out.set(user, 2);
  out[2 + user.length] = pass.length;
  out.set(pass, 3 + user.length);
  return out;
}

export function buildSocks5ConnectRequest(targetHost: string, targetPort: number): Uint8Array {
  const host = new TextEncoder().encode(targetHost);
  const out = new Uint8Array(5 + host.length + 2);
  out[0] = 0x05;
  out[1] = 0x01; // CONNECT
  out[2] = 0x00; // reserved
  out[3] = 0x03; // domain name; the proxy resolves it (socks5h behaviour)
  out[4] = host.length;
  out.set(host, 5);
  out[5 + host.length] = (targetPort >> 8) & 0xff;
  out[6 + host.length] = targetPort & 0xff;
  return out;
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function encodeChunk(data: Uint8Array): Uint8Array {
  if (data.length === 0) return new TextEncoder().encode("0\r\n\r\n");
  const header = new TextEncoder().encode(`${data.length.toString(16)}\r\n`);
  const footer = new TextEncoder().encode("\r\n");
  return concatBytes(concatBytes(header, data), footer);
}

export { EMPTY };
