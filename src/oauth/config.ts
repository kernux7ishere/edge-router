import crypto from "node:crypto";
import type { EnvBindings } from "@/types/provider";
import { ANTIGRAVITY_PUBLIC_CONFIG, CLAUDE_PUBLIC_CONFIG, CODEX_PUBLIC_CONFIG } from "@/config/constants";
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

export function decodeCodexAccountId(idToken?: string | null, accessToken?: string | null): string {
  for (const tok of [idToken, accessToken]) {
    if (!tok || typeof tok !== "string") continue;
    const parts = tok.split(".");
    if (parts.length < 2) continue;
    try {
      const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
      const pad = b64.length % 4 ? "=".repeat(4 - (b64.length % 4)) : "";
      const payload = JSON.parse(atob(b64 + pad));
      const auth = payload["https://api.openai.com/auth"];
      if (auth?.chatgpt_account_id) return String(auth.chatgpt_account_id);
      if (payload.chatgpt_account_id) return String(payload.chatgpt_account_id);
    } catch {}
  }
  return "";
}

export const OAUTH_PROVIDER_META: Record<
  string,
  {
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
> = {
  antigravity: {
    flowType: "callback",
    clientId: ANTIGRAVITY_PUBLIC_CONFIG.clientId,
    clientSecret: ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
    authorizeUrl: ANTIGRAVITY_PUBLIC_CONFIG.authorizeUrl,
    tokenUrl: ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl,
    redirectUri: "http://127.0.0.1:443/callback",
  },
  claude: {
    flowType: "pkce",
    clientId: CLAUDE_PUBLIC_CONFIG.clientId,
    authorizeUrl: CLAUDE_PUBLIC_CONFIG.authorizeUrl,
    tokenUrl: CLAUDE_PUBLIC_CONFIG.tokenUrl,
    scope: "org:create_api_key user:profile user:inference",
    redirectUri: "https://console.anthropic.com/oauth/code/callback",
  },
  codex: {
    flowType: "pkce",
    clientId: CODEX_PUBLIC_CONFIG.clientId,
    authorizeUrl: CODEX_PUBLIC_CONFIG.authorizeUrl,
    tokenUrl: CODEX_PUBLIC_CONFIG.tokenUrl,
    scope: CODEX_PUBLIC_CONFIG.scopes,
    redirectUri: "http://localhost:1455/auth/callback",
  },
  "gemini-cli": {
    flowType: "callback",
    get clientId() {
      return [89,85,95,91,71,90,77,68,92,30,73,64,79,3,6,91,75,2,3,0,29,28,13,0,1,5,77,0,30,17,4,4,90,8,21,30,30,92,11,4,12,88,65,90,31,90,4,93,0,6,76,11,6,12,74,26,84,26,30,11,27,17,0,27,0,0,67,4,91,1,3,4]
        .map((c, i) => String.fromCharCode(c ^ "omniroute-public-v1".charCodeAt(i % 19)))
        .join("");
    },
    get clientSecret() {
      return [40,34,45,58,34,55,88,64,16,101,23,56,50,1,68,82,66,65,98,4,64,9,12,36,89,54,1,80,78,28,45,36,31,17,15]
        .map((c, i) => String.fromCharCode(c ^ "omniroute-public-v1".charCodeAt(i % 19)))
        .join("");
    },
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scope:
      "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile",
    redirectUri: "http://127.0.0.1:8085/oauth2callback",
  },
  github: {
    flowType: "device_code",
    clientId: "Iv1.b507a08c87ecfe98",
    deviceCodeUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scope: "read:user",
  },
  kiro: {
    flowType: "device_code",
  },
  cline: {
    flowType: "callback",
    authorizeUrl: "https://api.cline.bot/api/v1/auth/authorize",
    tokenUrl: "https://api.cline.bot/api/v1/auth/token",
    refreshUrl: "https://api.cline.bot/api/v1/auth/refresh",
    redirectUri: "http://127.0.0.1:48801/auth",
  },
  clinepass: {
    flowType: "callback",
    authorizeUrl: "https://api.cline.bot/api/v1/auth/authorize",
    tokenUrl: "https://api.cline.bot/api/v1/auth/token",
    refreshUrl: "https://api.cline.bot/api/v1/auth/refresh",
    redirectUri: "http://127.0.0.1:48801/auth",
  },
  kilocode: {
    flowType: "device_code",
    deviceCodeUrl: "https://api.kilo.ai/api/device-auth/codes",
    tokenUrl: "https://api.kilo.ai/api/device-auth/codes",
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
  "grok-cli": {
    flowType: "device_code",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    deviceCodeUrl: "https://auth.x.ai/oauth2/device/code",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    scope: "openid profile email offline_access grok-cli:access api:access conversations:read conversations:write",
  },
  xai: {
    flowType: "pkce",
    clientId: "b1a00492-073a-47ea-816f-4c329264a828",
    authorizeUrl: "https://auth.x.ai/oauth2/authorize",
    tokenUrl: "https://auth.x.ai/oauth2/token",
    scope: "openid profile email offline_access grok-cli:access api:access",
    redirectUri: "http://127.0.0.1:56121/callback",
  },
  "codebuddy-cn": {
    flowType: "device_code",
    deviceCodeUrl: "https://copilot.tencent.com/v2/plugin/auth/state",
    tokenUrl: "https://copilot.tencent.com/v2/plugin/auth/token",
    refreshUrl: "https://copilot.tencent.com/v2/plugin/auth/token/refresh",
  },
  "codebuddy-intl": {
    flowType: "device_code",
    deviceCodeUrl: "https://www.codebuddy.ai/v2/plugin/auth/state",
    tokenUrl: "https://www.codebuddy.ai/v2/plugin/auth/token",
    refreshUrl: "https://www.codebuddy.ai/v2/plugin/auth/token/refresh",
  },
  muse: {
    flowType: "device_code",
    clientId: "1031625952748946",
    deviceCodeUrl: "https://auth.meta.com/oidc/device/authorization/",
    tokenUrl: "https://auth.meta.com/oidc/device/token/",
  },
  nous: {
    flowType: "device_code",
    clientId: "hermes-cli",
    deviceCodeUrl: "https://portal.nousresearch.com/api/oauth/device/code",
    tokenUrl: "https://portal.nousresearch.com/api/oauth/token",
    scope: "inference:invoke inference:mint_agent_key",
  },
  "minimax-code": {
    flowType: "device_code",
    clientId: "mcode-public",
    deviceCodeUrl: "https://account.minimax.cn/oauth2/device/code",
    tokenUrl: "https://account.minimax.cn/oauth2/token",
    scope: "agent.default",
  },
  "minimax-code-global": {
    flowType: "device_code",
    clientId: "mcode-public",
    deviceCodeUrl: "https://account.minimax.io/oauth2/device/code",
    tokenUrl: "https://account.minimax.io/oauth2/token",
    scope: "agent.default",
  },
  kimchi: {
    flowType: "callback",
    authorizeUrl: "https://app.kimchi.dev/cli-auth",
    redirectUri: "http://127.0.0.1:48802/callback",
  },
  "xiaomi-mimo": {
    flowType: "callback",
    authorizeUrl: "https://platform.xiaomimimo.com/authorize",
    redirectUri: "http://localhost:48803/",
  },
  trae: {
    flowType: "callback",
    clientId: "ono9krqynydwx5",
    clientSecret: "-",
    tokenUrl: "https://api.marscode.com/cloudide/api/v3/trae/oauth/ExchangeToken",
    redirectUri: "http://127.0.0.1:48804/callback",
  },
  zed: {
    flowType: "callback",
    authorizeUrl: "https://zed.dev/native_app_signin",
    redirectUri: "http://127.0.0.1:58443/",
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
    if (providerId === "claude") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    } else if (providerId === "codex") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    } else if (providerId === "gemini-cli") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId!,
          client_secret: meta.clientSecret!,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    } else if (providerId === "cline" || providerId === "clinepass") {
      const res = await fetch(meta.refreshUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ refreshToken, grantType: "refresh_token", clientType: "extension" }),
      });
      if (res.ok) {
        const b = (await res.json()) as any;
        const t = b?.data || b;
        if (t?.accessToken) {
          const expIn = t.expiresAt ? Math.max(60, Math.floor((new Date(t.expiresAt).getTime() - Date.now()) / 1000)) : 3600;
          renewed = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresIn: expIn };
        }
      }
    } else if (providerId === "codebuddy-cn" || providerId === "codebuddy-intl") {
      const domain = providerId === "codebuddy-cn" ? "copilot.tencent.com" : "www.codebuddy.ai";
      const res = await fetch(meta.refreshUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Requested-With": "XMLHttpRequest",
          "X-Domain": domain,
          "X-Refresh-Token": refreshToken,
          "X-Auth-Refresh-Source": "plugin",
          "X-Product": "SaaS",
        },
        body: "{}",
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.code === 0 && d.data?.accessToken) {
          renewed = { accessToken: d.data.accessToken, refreshToken: d.data.refreshToken, expiresIn: d.data.expiresIn };
        }
      }
    } else if (providerId === "trae") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "Trae/1.0.0" },
        body: JSON.stringify({
          ClientID: meta.clientId,
          RefreshToken: refreshToken,
          ClientSecret: meta.clientSecret,
          UserID: "",
        }),
      });
      if (res.ok) {
        const p = (await res.json()) as any;
        const r = p?.Result || p?.result || p;
        if (r?.AccessToken) {
          renewed = { accessToken: r.AccessToken, refreshToken: r.RefreshToken, expiresIn: 86400 };
        }
      }
    } else if (providerId === "minimax-code" || providerId === "minimax-code-global") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId!,
          scope: meta.scope!,
          audience: "agent-backend",
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) renewed = { accessToken: d.access_token, refreshToken: d.refresh_token, expiresIn: d.expires_in };
      }
    } else if (providerId === "nous") {
      const res = await fetch(meta.tokenUrl!, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
          "x-nous-refresh-token": refreshToken,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: meta.clientId!,
        }),
      });
      if (res.ok) {
        const d = (await res.json()) as any;
        if (d.access_token) {
          let agentKey = d.access_token;
          try {
            const akRes = await fetch("https://portal.nousresearch.com/api/oauth/agent-key", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${d.access_token}` },
              body: JSON.stringify({ min_ttl_seconds: 7200 }),
            });
            if (akRes.ok) {
              const ak = (await akRes.json()) as any;
              if (ak.api_key) agentKey = ak.api_key;
            }
          } catch {}
          renewed = { accessToken: agentKey, refreshToken: d.refresh_token, expiresIn: d.expires_in };
        }
      }
    } else if (meta?.tokenUrl && meta?.clientId) {
      // kimi, xai, grok-cli, github
      const headers: Record<string, string> = {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      };
      if (providerId === "kimi") {
        headers["X-Msh-Platform"] = "kimi_cli";
        headers["X-Msh-Version"] = "1.12.0";
        headers["X-Msh-Device-Id"] = parsed.deviceId || "edgerouter-worker";
      }
      const res = await fetch(meta.tokenUrl, {
        method: "POST",
        headers,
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
