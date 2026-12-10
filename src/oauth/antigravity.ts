// Google Cloud Code Assist (Antigravity) OAuth lifecycle, project onboarding, and account store.

import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import {
  antigravityFetch,
  resolveAntigravityEgress,
  type AntigravityEgress,
} from "@/config/antigravityEgress";
import { maskSecret } from "@/admin/auth";
import {
  getAntigravityOAuthCredentials,
  getStoredProviderCredentials,
  setStoredProviderCredentials,
} from "@/admin/store";
import { SHARED_TEXT_ENCODER } from "@/adapters/sseStream";
import type { EnvBindings } from "@/types/provider";

export type AntigravityTokens = {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  project_id?: string;
  email?: string;
};

export type ParsedAntigravityCredential = {
  refreshToken: string;
  projectId: string;
  email: string;
  connectedAt: string;
};

export type AntigravityAccountSummary = {
  index: number;
  id: string;
  name?: string;
  email: string;
  projectId: string;
  maskedToken: string;
  connectedAt: string;
  priority: number;
  enabled: boolean;
};

const ONBOARD_ATTEMPTS = 2;
const ONBOARD_BACKOFF_MS = 2_000;
const ACCESS_CACHE_TTL_SEC = 3_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const HEX_CHARS: readonly string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);

function dispatchAgyHttp(
  url: string,
  init: RequestInit,
  egress?: AntigravityEgress,
): Promise<Response> {
  return egress ? antigravityFetch(url, init, egress) : fetch(url, init);
}

async function digestSha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", SHARED_TEXT_ENCODER.encode(value)),
  );
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += HEX_CHARS[bytes[i]];
  return out;
}

async function requestOAuthToken(
  formFields: Record<string, string>,
  errorPrefix: string,
  egress?: AntigravityEgress,
): Promise<{ access_token: string; refresh_token?: string; expires_at: number }> {
  const res = await dispatchAgyHttp(
    ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
      },
      body: new URLSearchParams(formFields),
    },
    egress,
  );

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`${errorPrefix}: ${res.status} - ${body}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in || 3600) * 1000 - TOKEN_EXPIRY_SKEW_MS,
  };
}

function codeAssistMetadata(): Record<string, number> {
  return {
    ideType: ANTIGRAVITY_PUBLIC_CONFIG.ideType,
    platform: ANTIGRAVITY_PUBLIC_CONFIG.platform,
    pluginType: ANTIGRAVITY_PUBLIC_CONFIG.pluginType,
  };
}

function codeAssistHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
  };
}

function readCompanionProjectId(payload: any): string {
  if (!payload || typeof payload !== "object") return "";
  const comp = payload.cloudaicompanionProject;
  if (typeof comp === "string") return comp.trim();
  if (comp && typeof comp.id === "string") return comp.id.trim();
  return typeof payload.projectId === "string" ? payload.projectId.trim() : "";
}

function selectDefaultTier(payload: any): string {
  const tiers = payload?.allowedTiers;
  if (Array.isArray(tiers)) {
    for (let i = 0; i < tiers.length; i++) {
      const tier = tiers[i];
      if (tier && typeof tier === "object" && tier.isDefault === true && typeof tier.id === "string") {
        const trimmed = tier.id.trim();
        if (trimmed) return trimmed;
      }
    }
  }
  return "legacy-tier";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function provisionCompanionProject(
  accessToken: string,
  tierId: string,
  egress?: AntigravityEgress,
): Promise<string> {
  const endpoint = `${ANTIGRAVITY_PUBLIC_CONFIG.onboardingBaseUrl}${ANTIGRAVITY_PUBLIC_CONFIG.onboardUserPath}`;
  const body = JSON.stringify({ tierId, metadata: codeAssistMetadata() });

  for (let attempt = 1; attempt <= ONBOARD_ATTEMPTS; attempt++) {
    try {
      const res = await dispatchAgyHttp(
        endpoint,
        { method: "POST", headers: codeAssistHeaders(accessToken), body },
        egress,
      );
      if (res.ok) {
        const json = (await res.json()) as any;
        if (json?.done === true) {
          return readCompanionProjectId(json.response) || readCompanionProjectId(json);
        }
      }
    } catch {
      // Retry below when attempts remain
    }
    if (attempt < ONBOARD_ATTEMPTS) await sleep(ONBOARD_BACKOFF_MS);
  }
  return "";
}

export function getAntigravityAuthUrl(
  redirectUri: string,
  state = "agy_auth",
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId,
): string {
  if (!clientId) throw new Error("Google OAuth Client ID is not configured.");

  const query = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: ANTIGRAVITY_PUBLIC_CONFIG.scopes.join(" "),
    state,
    access_type: "offline",
    prompt: "consent",
  });
  return `${ANTIGRAVITY_PUBLIC_CONFIG.authorizeUrl}?${query.toString()}`;
}

export async function fetchGoogleUserEmail(
  accessToken: string,
  egress?: AntigravityEgress,
): Promise<string> {
  if (!accessToken) return "";
  try {
    const res = await dispatchAgyHttp(
      ANTIGRAVITY_PUBLIC_CONFIG.userInfoUrl,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal:
          typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
            ? AbortSignal.timeout(4_000)
            : undefined,
      },
      egress,
    );
    if (!res.ok) return "";
    const profile = (await res.json()) as { email?: unknown };
    return typeof profile?.email === "string" ? profile.email.trim() : "";
  } catch {
    return "";
  }
}

export async function discoverCompanionProject(
  accessToken: string,
  egress?: AntigravityEgress,
): Promise<string> {
  const endpoint = `${ANTIGRAVITY_PUBLIC_CONFIG.onboardingBaseUrl}${ANTIGRAVITY_PUBLIC_CONFIG.loadCodeAssistPath}`;
  let payload: any = null;

  try {
    const res = await dispatchAgyHttp(
      endpoint,
      {
        method: "POST",
        headers: codeAssistHeaders(accessToken),
        body: JSON.stringify({ metadata: codeAssistMetadata() }),
      },
      egress,
    );
    if (res.ok) payload = await res.json();
  } catch {
    payload = null;
  }

  return readCompanionProjectId(payload) || provisionCompanionProject(accessToken, selectDefaultTier(payload), egress);
}

export async function exchangeAntigravityCode(
  code: string,
  redirectUri: string,
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId,
  clientSecret = ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
  egress?: AntigravityEgress,
): Promise<AntigravityTokens> {
  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth credentials are not configured.");
  }

  const exchanged = await requestOAuthToken(
    {
      grant_type: "authorization_code",
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: redirectUri,
    },
    "Antigravity token exchange failed",
    egress,
  );

  const [projectId, email] = await Promise.all([
    discoverCompanionProject(exchanged.access_token, egress).catch(() => ""),
    fetchGoogleUserEmail(exchanged.access_token, egress).catch(() => ""),
  ]);

  const tokens: AntigravityTokens = {
    access_token: exchanged.access_token,
    refresh_token: exchanged.refresh_token || "",
    expires_at: exchanged.expires_at,
    project_id: projectId,
  };
  if (email) tokens.email = email;
  return tokens;
}

export async function refreshAntigravityToken(
  refreshToken: string,
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId,
  clientSecret = ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
  egress?: AntigravityEgress,
): Promise<{ access_token: string; expires_at: number }> {
  const refreshed = await requestOAuthToken(
    {
      grant_type: "refresh_token",
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
    },
    "Failed to refresh Antigravity token",
    egress,
  );
  return { access_token: refreshed.access_token, expires_at: refreshed.expires_at };
}

export function parseAntigravityCredential(rawApiKey: string): ParsedAntigravityCredential {
  const trimmed = rawApiKey ? rawApiKey.trim() : "";
  if (!trimmed.startsWith("{")) {
    return { refreshToken: trimmed, projectId: "", email: "", connectedAt: "" };
  }
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    return {
      refreshToken: String(obj.refresh_token || obj.token || "").trim(),
      projectId: String(obj.project_id || obj.cloudaicompanionProject || "").trim(),
      email: String(obj.email || "").trim(),
      connectedAt: String(obj.connected_at || "").trim(),
    };
  } catch {
    return { refreshToken: trimmed, projectId: "", email: "", connectedAt: "" };
  }
}

export async function antigravityAccessCacheKey(refreshToken: string): Promise<string> {
  return `agy_access_${(await digestSha256Hex(refreshToken)).slice(0, 16)}`;
}

async function derivedAccountId(refreshToken: string, index: number): Promise<string> {
  return refreshToken ? (await digestSha256Hex(refreshToken)).slice(0, 12) : `idx_${index}`;
}

export async function getValidAntigravityAccessToken(
  env: EnvBindings,
  preselected?: { apiKey: string },
  egress?: AntigravityEgress,
  options: { readOnly?: boolean } = {},
): Promise<{ accessToken: string; projectId: string }> {
  const { clientId, clientSecret } = await getAntigravityOAuthCredentials(env);
  const credential =
    preselected ??
    (await (await import("@/routing/keyPool")).selectActiveCredential(env, "antigravity"));
  const resolvedEgress = egress ?? resolveAntigravityEgress(env, credential.apiKey);

  if (!credential.apiKey && !env.ANTIGRAVITY_REFRESH_TOKEN && !env.ANTIGRAVITY_ACCESS_TOKEN) {
    throw new Error("Antigravity is not configured. Complete OAuth login or import credentials.");
  }

  if (!credential.apiKey && env.ANTIGRAVITY_ACCESS_TOKEN) {
    return {
      accessToken: env.ANTIGRAVITY_ACCESS_TOKEN,
      projectId: env.ANTIGRAVITY_PROJECT_ID || "",
    };
  }

  const parsed = credential.apiKey ? parseAntigravityCredential(credential.apiKey) : null;
  const refreshToken = parsed ? parsed.refreshToken : env.ANTIGRAVITY_REFRESH_TOKEN || "";
  let projectId = parsed?.projectId || env.ANTIGRAVITY_PROJECT_ID || "";

  let cacheKey: string | null = null;
  if (env.OMNI_CACHE && refreshToken) {
    cacheKey = await antigravityAccessCacheKey(refreshToken);
    const cachedToken = await env.OMNI_CACHE.get(cacheKey);
    if (cachedToken) return { accessToken: cachedToken, projectId };
  }

  const renewed = await refreshAntigravityToken(
    refreshToken,
    clientId,
    clientSecret || env.ANTIGRAVITY_CLIENT_SECRET,
    resolvedEgress,
  );

  if (!projectId && !options.readOnly) {
    projectId = await discoverCompanionProject(renewed.access_token, resolvedEgress).catch(() => "");
  }

  if (env.OMNI_CACHE && cacheKey && !options.readOnly) {
    await env.OMNI_CACHE.put(cacheKey, renewed.access_token, { expirationTtl: ACCESS_CACHE_TTL_SEC });
  }

  return { accessToken: renewed.access_token, projectId };
}

export async function upsertAntigravityAccount(
  env: EnvBindings,
  input: { refreshToken: string; projectId?: string; email?: string },
): Promise<void> {
  const existing = await getStoredProviderCredentials(env, "antigravity");
  const cleanRefresh = input.refreshToken.trim();
  const cleanEmail = (input.email || "").trim();
  const lowerEmail = cleanEmail.toLowerCase();

  const serialized = JSON.stringify({
    refresh_token: cleanRefresh,
    project_id: (input.projectId || "").trim(),
    email: cleanEmail,
    connected_at: new Date().toISOString(),
  });

  let updatedExisting = false;
  const next = existing.map((cred) => {
    if (updatedExisting) return cred;
    const parsed = parseAntigravityCredential(cred.apiKey);
    const matchToken = Boolean(parsed.refreshToken && parsed.refreshToken === cleanRefresh);
    const matchEmail = Boolean(lowerEmail && parsed.email.toLowerCase() === lowerEmail);
    if (matchToken || matchEmail) {
      updatedExisting = true;
      return { ...cred, apiKey: serialized };
    }
    return cred;
  });

  if (!updatedExisting) {
    const highestPriority = existing.reduce((acc, item, idx) => Math.max(acc, item.priority ?? idx + 1), 0);
    next.push({
      apiKey: serialized,
      name: cleanEmail || undefined,
      priority: highestPriority + 1,
      enabled: true,
    });
  }

  await setStoredProviderCredentials(env, "antigravity", next);
}

export async function listAntigravityAccounts(
  env: EnvBindings,
  options: { persist?: boolean } = {},
): Promise<AntigravityAccountSummary[]> {
  const allowPersist = options.persist !== false;
  const creds = await getStoredProviderCredentials(env, "antigravity");
  if (creds.length === 0) return [];

  const updated = creds.slice();
  const summaries: AntigravityAccountSummary[] = [];
  let changed = false;

  for (let i = 0; i < creds.length; i++) {
    const cred = creds[i];
    const parsed = parseAntigravityCredential(cred.apiKey);
    let email = parsed.email;

    if (!email && parsed.refreshToken) {
      try {
        const tok = await getValidAntigravityAccessToken(env, { apiKey: cred.apiKey }, undefined, {
          readOnly: !allowPersist,
        });
        const resolvedEmail = await fetchGoogleUserEmail(
          tok.accessToken,
          resolveAntigravityEgress(env, cred.apiKey),
        );
        if (resolvedEmail) {
          email = resolvedEmail;
          updated[i] = {
            ...cred,
            apiKey: JSON.stringify({
              refresh_token: parsed.refreshToken,
              project_id: parsed.projectId || tok.projectId || "",
              email: resolvedEmail,
              connected_at: parsed.connectedAt || new Date().toISOString(),
            }),
          };
          changed = true;
        }
      } catch {
        // Non-fatal profile resolution failure
      }
    }

    const id = cred.id || (await derivedAccountId(parsed.refreshToken, i));
    summaries.push({
      index: i,
      id,
      name: cred.name || email || `Account #${i + 1}`,
      email,
      projectId: parsed.projectId || "",
      maskedToken: parsed.refreshToken ? maskSecret(parsed.refreshToken) : "****",
      connectedAt: parsed.connectedAt,
      priority: cred.priority ?? i + 1,
      enabled: cred.enabled !== false,
    });
  }

  if (changed && allowPersist) {
    await setStoredProviderCredentials(env, "antigravity", updated).catch(() => {});
  }

  return summaries;
}

export async function removeAntigravityAccounts(
  env: EnvBindings,
  target: { index?: number; id?: string; all?: boolean },
): Promise<{ removed: number; accounts: AntigravityAccountSummary[] }> {
  const creds = await getStoredProviderCredentials(env, "antigravity");
  if (creds.length === 0) return { removed: 0, accounts: [] };

  const purgedRefreshTokens: string[] = [];
  let remaining = creds;

  if (target.all) {
    for (const cred of creds) {
      const { refreshToken } = parseAntigravityCredential(cred.apiKey);
      if (refreshToken) purgedRefreshTokens.push(refreshToken);
    }
    remaining = [];
  } else {
    const targetId = typeof target.id === "string" ? target.id.trim() : "";
    const kept: typeof creds = [];

    for (let i = 0; i < creds.length; i++) {
      const cred = creds[i];
      const { refreshToken } = parseAntigravityCredential(cred.apiKey);
      const fallbackId = await derivedAccountId(refreshToken, i);
      const matchesId =
        targetId.length > 0 &&
        (targetId === fallbackId || targetId === `idx_${i}` || targetId === cred.id?.trim());
      const matchesIndex =
        typeof target.index === "number" && Number.isInteger(target.index) && target.index === i;

      if (matchesId || matchesIndex) {
        if (refreshToken) purgedRefreshTokens.push(refreshToken);
      } else {
        kept.push(cred);
      }
    }
    remaining = kept;
  }

  const removed = creds.length - remaining.length;
  if (removed > 0) {
    await setStoredProviderCredentials(env, "antigravity", remaining);
    if (env.OMNI_CACHE && purgedRefreshTokens.length > 0) {
      await Promise.all(
        purgedRefreshTokens.map(async (rt) => {
          const cacheKey = await antigravityAccessCacheKey(rt);
          await env.OMNI_CACHE!.delete(cacheKey).catch(() => {});
        }),
      );
    }
  }

  return { removed, accounts: await listAntigravityAccounts(env) };
}
