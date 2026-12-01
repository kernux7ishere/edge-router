import crypto from "node:crypto";
import type { EnvBindings } from "@/types/provider";
import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { normalizeProviderId } from "@/config/providerAliases";
import { getStoredProviderCredentials, setStoredProviderCredentials } from "@/admin/store";

export type OAuthFlowKind = "pkce" | "callback" | "device_code";

export interface OAuthSessionRecord {
  provider: string;
  flowType: OAuthFlowKind;
  state?: string;
  codeVerifier?: string;
  redirectUri?: string;
  extra?: Record<string, any>;
  createdAt: number;
}

const memorySessions = new Map<string, OAuthSessionRecord>();

export async function saveOAuthSession(
  env: EnvBindings,
  key: string,
  record: OAuthSessionRecord
): Promise<void> {
  memorySessions.set(key, record);
  if (env.OMNI_KEYS) {
    await env.OMNI_KEYS.put(`oauth_sess:${key}`, JSON.stringify(record), { expirationTtl: 900 }).catch(() => {});
  }
}

export async function loadOAuthSession(
  env: EnvBindings,
  key: string
): Promise<OAuthSessionRecord | null> {
  if (env.OMNI_KEYS) {
    const raw = await env.OMNI_KEYS.get(`oauth_sess:${key}`).catch(() => null);
    if (raw) {
      try {
        return JSON.parse(raw) as OAuthSessionRecord;
      } catch {}
    }
  }
  return memorySessions.get(key) || null;
}

export async function deleteOAuthSession(env: EnvBindings, key: string): Promise<void> {
  memorySessions.delete(key);
  if (env.OMNI_KEYS) {
    await env.OMNI_KEYS.delete(`oauth_sess:${key}`).catch(() => {});
  }
}

export function base64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generatePkcePair(byteLen = 32): Promise<{ codeVerifier: string; codeChallenge: string }> {
  const bytes = crypto.randomBytes(byteLen);
  const codeVerifier = base64Url(bytes);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64Url(new Uint8Array(digest));
  return { codeVerifier, codeChallenge };
}

export function decodeJwtEmail(token?: string | null): string {
  if (!token || typeof token !== "string") return "";
  const parts = token.split(".");
  if (parts.length < 2) return "";
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
    const payload = JSON.parse(atob(b64 + pad));
    return String(payload.email || payload.preferred_username || "").trim();
  } catch {
    return "";
  }
}

export interface OAuthProviderMeta {
  flowType: OAuthFlowKind;
  clientId?: string;
  clientSecret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  deviceCodeUrl?: string;
  refreshUrl?: string;
  scope?: string;
  redirectUri?: string;
}

export const OAUTH_PROVIDER_META: Record<string, OAuthProviderMeta> = {
  antigravity: {
    flowType: "callback",
    clientId: ANTIGRAVITY_PUBLIC_CONFIG.clientId,
    clientSecret: ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
    authorizeUrl: ANTIGRAVITY_PUBLIC_CONFIG.authorizeUrl,
    tokenUrl: ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl,
    redirectUri: "http://127.0.0.1:443/callback",
  },
  github: {
    flowType: "device_code",
    clientId: "Iv1.b507a08c87ecfe98",
    deviceCodeUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scope: "read:user",
  },
  glm: {
    flowType: "device_code",
    deviceCodeUrl: "https://zcode.z.ai/api/v1/oauth/cli/init",
    tokenUrl: "https://zcode.z.ai/api/v1/oauth/cli/poll",
  },
  kimi: {
    flowType: "device_code",
    clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
    deviceCodeUrl: "https://auth.kimi.com/api/oauth/device_authorization",
    tokenUrl: "https://auth.kimi.com/api/oauth/token",
  },
};

export function parseStoredOAuthCredential(raw: string): Record<string, any> | null {
  const trimmed = (raw || "").trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

async function persistRefreshedCredential(
  env: EnvBindings,
  providerId: string,
  rawCredential: string,
  updatedObj: Record<string, any>
): Promise<void> {
  try {
    const list = await getStoredProviderCredentials(env, providerId);
    const idx = list.findIndex((c) => c.apiKey === rawCredential);
    if (idx !== -1) {
      list[idx] = { ...list[idx], apiKey: JSON.stringify(updatedObj) };
      await setStoredProviderCredentials(env, providerId, list);
    }
  } catch {}
}

/**
 * Ensures an OAuth JSON credential has a fresh accessToken (refreshing via KV cache
 * and persisting rotated refresh tokens when needed). Plain API keys pass through untouched.
 */
export async function getValidProviderAccessToken(
  env: EnvBindings,
  providerId: string,
  rawCredential: string
): Promise<string> {
  providerId = normalizeProviderId(providerId);
  const parsed = parseStoredOAuthCredential(rawCredential);
  if (!parsed) return rawCredential;

  const accessToken = String(parsed.accessToken || parsed.access_token || parsed.apiKey || "").trim();
  const refreshToken = String(parsed.refreshToken || parsed.refresh_token || "").trim();
  const expiresAt = Number(parsed.expiresAt || parsed.expires_at || 0);

  if (!refreshToken) return rawCredential;
  if (accessToken && expiresAt > Date.now() + 120_000) {
    return rawCredential;
  }

  const cacheKey = `oauth_tok:${providerId}:${refreshToken.slice(0, 20).replace(/[^a-zA-Z0-9]/g, "_")}`;
  if (env.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) {
      try {
        const cObj = JSON.parse(cached);
        if (cObj.accessToken) {
          return JSON.stringify({ ...parsed, ...cObj });
        }
      } catch {}
    }
  }

  const meta = OAUTH_PROVIDER_META[providerId];
  let renewed: { accessToken: string; refreshToken?: string; expiresIn?: number; extra?: Record<string, any> } | null = null;

  try {
    if (providerId === "kimi") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "X-Msh-Platform": "kimi_cli",
          "X-Msh-Version": "1.12.0",
          "X-Msh-Device-Id": parsed.deviceId || "edgerouter-worker",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId!,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    } else if (meta?.tokenUrl && meta?.clientId) {
      // github (device flow) and any future client_id token endpoint
      const res = await fetch(meta.tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    }
  } catch {}

  if (!renewed?.accessToken) return rawCredential;

  const nextExpiresAt = Date.now() + (renewed.expiresIn || 3600) * 1000;
  const updatedObj = {
    ...parsed,
    accessToken: renewed.accessToken,
    refreshToken: renewed.refreshToken || refreshToken,
    expiresAt: nextExpiresAt,
    ...(renewed.extra || {}),
  };

  if (env.OMNI_CACHE) {
    const ttl = Math.max(60, Math.min(3000, (renewed.expiresIn || 3600) - 120));
    await env.OMNI_CACHE.put(
      cacheKey,
      JSON.stringify({
        accessToken: updatedObj.accessToken,
        refreshToken: updatedObj.refreshToken,
        expiresAt: nextExpiresAt,
      }),
      { expirationTtl: ttl }
    ).catch(() => {});
  }

  if (renewed.refreshToken && renewed.refreshToken !== refreshToken) {
    await persistRefreshedCredential(env, providerId, rawCredential, updatedObj);
  }

  return JSON.stringify(updatedObj);
}
