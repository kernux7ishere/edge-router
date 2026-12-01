/**
 * Provider icon store & auto-discovery.
 *
 * Custom providers (e.g. an OpenAI-compatible gateway at
 * `https://api.river.ai/v1`) usually ship a favicon/logo on their website. We
 * fetch that image once, validate it is a raster image, and keep it in KV so
 * the UI can show a real logo instead of initials.
 *
 * Icons live in the KV provider credential namespace so they follow the same
 * lifecycle (deleted when the worker namespace is cleared) and never bloat the
 * admin config JSON.
 */

import type { EnvBindings } from "@/types/provider";

export interface StoredProviderIcon {
  contentType: string;
  /** Base64-encoded image bytes. */
  data: string;
  /** URL the image was downloaded from. */
  source: string;
  updatedAt: number;
}

export interface ProviderIconFetchResult {
  ok: boolean;
  error?: string;
  source?: string;
  contentType?: string;
  updatedAt?: number;
}

const ICON_KEY_PREFIX = "provider_icon:";
const MAX_ICON_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const MAX_CANDIDATES = 8;

/** Dev/test fallback when the Worker runs without a KV binding. */
const memoryIcons = new Map<string, StoredProviderIcon>();

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /^127\./,
  /^0\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^\[?::1\]?$/,
];

function iconKey(providerId: string): string {
  return ICON_KEY_PREFIX + providerId.trim().toLowerCase();
}

function isPrivateHost(host: string): boolean {
  return PRIVATE_HOST_PATTERNS.some((pattern) => pattern.test(host));
}

/**
 * Hosts derived from a provider base URL. `api.river.ai/v1` yields both
 * `api.river.ai` and `river.ai` so the marketing site favicon can be used.
 */
export function providerIconHosts(baseUrl: string | undefined): string[] {
  const raw = (baseUrl || "").trim();
  if (!raw) return [];
  try {
    const parsed = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase();
    if (!host || isPrivateHost(host)) return [];

    const hosts = [host];
    const stripped = host.replace(/^(api|www|gateway|openapi|api-v\d+)\./i, "");
    if (stripped !== host && stripped.includes(".") && !isPrivateHost(stripped)) {
      hosts.push(stripped);
    }
    return Array.from(new Set(hosts));
  } catch {
    return [];
  }
}

/** Ordered list of URLs to try when looking for a provider logo. */
export function buildProviderIconCandidates(baseUrl: string | undefined): string[] {
  const hosts = providerIconHosts(baseUrl);
  const urls: string[] = [];

  for (const host of hosts) {
    urls.push(
      `https://${host}/apple-touch-icon.png`,
      `https://${host}/favicon.ico`,
      `https://${host}/favicon.png`,
      `https://${host}/logo.png`
    );
  }
  for (const host of hosts) {
    urls.push(
      `https://icons.duckduckgo.com/ip3/${host}.ico`,
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=128`
    );
  }

  return Array.from(new Set(urls)).slice(0, MAX_CANDIDATES);
}

/** Detects raster image formats from their magic bytes (SVG is rejected). */
function sniffImageType(bytes: Uint8Array): string | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return "image/x-icon";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }
  return null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function getStoredProviderIcon(
  env: EnvBindings,
  providerId: string
): Promise<StoredProviderIcon | null> {
  const key = iconKey(providerId);
  const kv = env.OMNI_KEYS;
  if (!kv) return memoryIcons.get(key) || null;
  try {
    const raw = await kv.get(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredProviderIcon;
    if (!parsed?.data || !parsed?.contentType) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function saveStoredProviderIcon(
  env: EnvBindings,
  providerId: string,
  icon: StoredProviderIcon
): Promise<void> {
  const key = iconKey(providerId);
  if (!env.OMNI_KEYS) {
    memoryIcons.set(key, icon);
    return;
  }
  await env.OMNI_KEYS.put(key, JSON.stringify(icon));
}

export async function removeStoredProviderIcon(
  env: EnvBindings,
  providerId: string
): Promise<void> {
  const key = iconKey(providerId);
  memoryIcons.delete(key);
  if (env.OMNI_KEYS) await env.OMNI_KEYS.delete(key);
}

/**
 * Downloads the first usable raster image from an explicit icon URL or from the
 * provider's website (favicon/apple-touch-icon/logo plus public icon services).
 */
export async function resolveProviderIconImage(options: {
  iconUrl?: string;
  baseUrl?: string;
}): Promise<{ contentType: string; data: string; source: string } | null> {
  const explicit = (options.iconUrl || "").trim();
  let candidates = buildProviderIconCandidates(options.baseUrl);

  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (!/^https?:$/.test(parsed.protocol) || isPrivateHost(parsed.hostname.toLowerCase())) {
        return null;
      }
      candidates = [parsed.toString()];
    } catch {
      return null;
    }
  }

  for (const url of candidates) {
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { Accept: "image/*,*/*;q=0.8" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) continue;

      const declaredLength = Number(res.headers.get("content-length") || 0);
      if (declaredLength > MAX_ICON_BYTES) continue;

      const buffer = await res.arrayBuffer();
      if (buffer.byteLength === 0 || buffer.byteLength > MAX_ICON_BYTES) continue;

      const bytes = new Uint8Array(buffer);
      const contentType = sniffImageType(bytes);
      if (!contentType) continue;

      return { contentType, data: toBase64(bytes), source: url };
    } catch {
      // Try the next candidate: many hosts 404 or time out for missing icons.
    }
  }

  return null;
}

export async function discoverAndStoreProviderIcon(
  env: EnvBindings,
  providerId: string,
  options: { iconUrl?: string; baseUrl?: string }
): Promise<ProviderIconFetchResult> {
  const image = await resolveProviderIconImage(options);
  if (!image) {
    return { ok: false, error: "No icon found for this provider" };
  }

  const icon: StoredProviderIcon = {
    contentType: image.contentType,
    data: image.data,
    source: image.source,
    updatedAt: Date.now(),
  };
  await saveStoredProviderIcon(env, providerId, icon);

  return {
    ok: true,
    source: icon.source,
    contentType: icon.contentType,
    updatedAt: icon.updatedAt,
  };
}
