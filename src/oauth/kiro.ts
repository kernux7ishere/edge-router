/**
 * Kiro AI OAuth — Token Management (AWS CodeWhisperer / Amazon Q)
 */

import type { EnvBindings } from "@/types/provider";

const KIRO_SOCIAL_TOKEN_URL = "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken";

function kiroOidcTokenUrl(region = "us-east-1"): string {
  return `https://oidc.${region}.amazonaws.com/token`;
}

function kiroOidcRegisterUrl(region = "us-east-1"): string {
  return `https://oidc.${region}.amazonaws.com/client/register`;
}

export type KiroAuthMethod = "builder-id" | "idc" | "social" | "api_key" | "imported";

export interface KiroTokenData {
  accessToken: string;
  refreshToken?: string;
  clientId?: string;
  clientSecret?: string;
  region?: string;
  authMethod?: KiroAuthMethod;
  profileArn?: string;
  expires_at?: number;
}

export interface KiroRenewedToken {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
}

export function parseKiroCredential(raw: string): KiroTokenData {
  const trimmed = (raw || "").trim();
  if (!trimmed) return { accessToken: "" };

  try {
    const parsed = JSON.parse(trimmed);
    return {
      accessToken: parsed.accessToken || parsed.access_token || "",
      refreshToken: parsed.refreshToken || parsed.refresh_token || "",
      clientId: parsed.clientId || parsed.client_id || "",
      clientSecret: parsed.clientSecret || parsed.client_secret || "",
      region: parsed.region || "us-east-1",
      authMethod: parsed.authMethod || parsed.auth_method || "builder-id",
      profileArn: parsed.profileArn || parsed.profile_arn || "",
      expires_at: parsed.expires_at || 0,
    };
  } catch {
    return { accessToken: trimmed, authMethod: "api_key" };
  }
}

async function refreshViaAwsOidc(data: KiroTokenData): Promise<KiroRenewedToken | null> {
  const region = data.region || "us-east-1";
  const endpoint = kiroOidcTokenUrl(region);

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      clientId: data.clientId,
      clientSecret: data.clientSecret,
      refreshToken: data.refreshToken,
      grantType: "refresh_token",
    }),
  });

  if (res.ok) {
    const tokens = (await res.json()) as any;
    return {
      accessToken: tokens.accessToken || tokens.access_token || "",
      refreshToken: tokens.refreshToken || tokens.refresh_token || data.refreshToken,
      expiresIn: tokens.expiresIn || tokens.expires_in,
    };
  }

  const errText = await res.text().catch(() => "");

  let awsErrorType = "";
  try {
    awsErrorType = JSON.parse(errText).__type || JSON.parse(errText).error || "";
  } catch {}

  if (
    awsErrorType === "InvalidGrantException" ||
    awsErrorType === "ExpiredTokenException" ||
    awsErrorType === "invalid_grant"
  ) {
    console.warn("[EdgeRouter Kiro] AWS SSO OIDC token expired/revoked — re-authentication required.");
    return null;
  }

  console.warn("[EdgeRouter Kiro] OIDC refresh failed, attempting public client re-registration...");
  try {
    const regRes = await fetch(kiroOidcRegisterUrl(region), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        clientName: "kiro-oauth-client",
        clientType: "public",
        scopes: [
          "codewhisperer:completions",
          "codewhisperer:analysis",
          "codewhisperer:conversations",
        ],
        grantTypes: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"],
        issuerUrl: "https://identitycenter.amazonaws.com/ssoins-722374e8c3c8e6c6",
      }),
    });

    if (regRes.ok) {
      const newClient = (await regRes.json()) as any;
      const retryRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          clientId: newClient.clientId,
          clientSecret: newClient.clientSecret,
          refreshToken: data.refreshToken,
          grantType: "refresh_token",
        }),
      });

      if (retryRes.ok) {
        const retryTokens = (await retryRes.json()) as any;
        return {
          accessToken: retryTokens.accessToken || "",
          refreshToken: retryTokens.refreshToken || data.refreshToken,
          expiresIn: retryTokens.expiresIn,
        };
      }
    }
  } catch (reRegErr) {
    console.warn("[EdgeRouter Kiro] OIDC client re-registration failed:", reRegErr);
  }

  console.error("[EdgeRouter Kiro] AWS SSO OIDC token refresh failed.", errText.slice(0, 200));
  return null;
}

async function refreshViaSocial(data: KiroTokenData): Promise<KiroRenewedToken | null> {
  const res = await fetch(KIRO_SOCIAL_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ refreshToken: data.refreshToken }),
  });

  if (res.ok) {
    const tokens = (await res.json()) as any;
    return {
      accessToken: tokens.accessToken || tokens.access_token || "",
      refreshToken: tokens.refreshToken || tokens.refresh_token || data.refreshToken,
      expiresIn: tokens.expiresIn || tokens.expires_in,
    };
  }

  const errText = await res.text().catch(() => "");
  console.error("[EdgeRouter Kiro] Social token refresh failed:", res.status, errText.slice(0, 200));
  return null;
}

export async function getValidKiroAccessToken(
  rawCredential: string,
  env: EnvBindings
): Promise<{ accessToken: string; profileArn: string }> {
  const data = parseKiroCredential(rawCredential);

  if (!data.accessToken && !data.refreshToken) {
    throw new Error("Kiro: empty credential. Import Kiro IDE tokens in the admin panel.");
  }

  if (data.authMethod === "api_key") {
    return { accessToken: data.accessToken, profileArn: data.profileArn || "" };
  }

  const cacheKey = data.refreshToken
    ? `kiro_access_${data.refreshToken.slice(0, 24).replace(/[^a-zA-Z0-9]/g, "_")}`
    : "";

  if (cacheKey && env.OMNI_CACHE) {
    const cached = await env.OMNI_CACHE.get(cacheKey).catch(() => null);
    if (cached) {
      return { accessToken: cached, profileArn: data.profileArn || "" };
    }
  }

  if (data.accessToken && data.expires_at && Date.now() < data.expires_at - 120_000) {
    if (cacheKey && env.OMNI_CACHE) {
      const ttlSec = Math.floor((data.expires_at - Date.now() - 120_000) / 1000);
      if (ttlSec > 0) {
        await env.OMNI_CACHE.put(cacheKey, data.accessToken, { expirationTtl: Math.min(ttlSec, 3000) }).catch(() => {});
      }
    }
    return { accessToken: data.accessToken, profileArn: data.profileArn || "" };
  }

  if (!data.refreshToken) {
    if (data.accessToken) {
      return { accessToken: data.accessToken, profileArn: data.profileArn || "" };
    }
    throw new Error("Kiro: refresh_token missing and accessToken expired. Re-import tokens.");
  }

  let renewed: KiroRenewedToken | null = null;

  const isAwsOidc =
    (data.authMethod === "builder-id" || data.authMethod === "idc") &&
    Boolean(data.clientId) &&
    Boolean(data.clientSecret);

  if (isAwsOidc) {
    renewed = await refreshViaAwsOidc(data);
  } else {
    renewed = await refreshViaSocial(data);
  }

  if (!renewed || !renewed.accessToken) {
    if (data.accessToken) {
      console.warn("[EdgeRouter Kiro] Refresh failed, falling back to existing accessToken.");
      return { accessToken: data.accessToken, profileArn: data.profileArn || "" };
    }
    throw new Error("Kiro: token refresh failed. Re-authentication required.");
  }

  if (cacheKey && env.OMNI_CACHE) {
    const ttlSec = renewed.expiresIn ? Math.min(renewed.expiresIn - 120, 3000) : 3000;
    await env.OMNI_CACHE.put(cacheKey, renewed.accessToken, { expirationTtl: Math.max(ttlSec, 60) }).catch(() => {});
  }

  return { accessToken: renewed.accessToken, profileArn: data.profileArn || "" };
}

export function kiroRuntimeUrls(
  region = "us-east-1",
  authMethod?: KiroAuthMethod
): { primary: string; fallback: string | null } {
  const awsUrl = `https://codewhisperer.${region}.amazonaws.com/generateAssistantResponse`;
  const brandedUrl = "https://runtime.us-east-1.kiro.dev/generateAssistantResponse";

  if (authMethod === "idc" || authMethod === "api_key") {
    return { primary: awsUrl, fallback: null };
  }

  if (region === "us-east-1") {
    return { primary: brandedUrl, fallback: awsUrl };
  }

  return { primary: awsUrl, fallback: null };
}
