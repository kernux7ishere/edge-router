import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import { antigravityFetch, resolveAntigravityEgress, type AntigravityEgress } from "@/config/antigravityEgress";
import { maskSecret } from "@/admin/auth";
import {
  getAntigravityOAuthCredentials,
  getStoredProviderCredentials,
  setStoredProviderCredentials,
} from "@/admin/store";
import type { EnvBindings } from "@/types/provider";

export interface AntigravityTokens {
  access_token: string;
  refresh_token: string;
  expires_at: number;
  project_id?: string;
  email?: string;
}

export function getAntigravityAuthUrl(
  redirectUri: string,
  state = "agy_auth",
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId
): string {
  if (!clientId) {
    throw new Error("Google OAuth Client ID is not configured.");
  }

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: ANTIGRAVITY_PUBLIC_CONFIG.scopes.join(" "),
    state,
    access_type: "offline",
    prompt: "consent",
  });
  return `${ANTIGRAVITY_PUBLIC_CONFIG.authorizeUrl}?${params.toString()}`;
}

export async function exchangeAntigravityCode(
  code: string,
  redirectUri: string,
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId,
  clientSecret = ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
  egress?: AntigravityEgress
): Promise<AntigravityTokens> {
  if (!clientId || !clientSecret) {
    throw new Error("Google OAuth credentials are not configured.");
  }

  const bodyParams: Record<string, string> = {
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
  };

  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
    },
    body: new URLSearchParams(bodyParams),
  };
  const response = egress
    ? await antigravityFetch(ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl, init, egress)
    : await fetch(ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl, init);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Antigravity token exchange failed: ${response.status} - ${errText}`);
  }

  const data = (await response.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  const tokens: AntigravityTokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || "",
    expires_at: Date.now() + (data.expires_in || 3600) * 1000 - 60000,
  };

  const [proj, email] = await Promise.all([
    discoverCompanionProject(tokens.access_token, egress).catch(() => ""),
    fetchGoogleUserEmail(tokens.access_token, egress).catch(() => ""),
  ]);
  tokens.project_id = proj;
  if (email) tokens.email = email;

  return tokens;
}

export async function fetchGoogleUserEmail(
  accessToken: string,
  egress?: AntigravityEgress
): Promise<string> {
  if (!accessToken) return "";
  try {
    const init: RequestInit = {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(4000) : undefined,
    };
    const res = egress
      ? await antigravityFetch(ANTIGRAVITY_PUBLIC_CONFIG.userInfoUrl, init, egress)
      : await fetch(ANTIGRAVITY_PUBLIC_CONFIG.userInfoUrl, init);
    if (!res.ok) return "";
    const u = (await res.json()) as { email?: string };
    return typeof u?.email === "string" ? u.email.trim() : "";
  } catch {
    return "";
  }
}

export interface ParsedAntigravityCredential {
  refreshToken: string;
  projectId: string;
  email: string;
  connectedAt: string;
}

export function parseAntigravityCredential(rawApiKey: string): ParsedAntigravityCredential {
  let refreshToken = (rawApiKey || "").trim();
  let projectId = "";
  let email = "";
  let connectedAt = "";
  if (refreshToken.startsWith("{")) {
    try {
      const parsed = JSON.parse(refreshToken) as Record<string, unknown>;
      refreshToken = String(parsed.refresh_token || parsed.token || "").trim();
      projectId = String(parsed.project_id || parsed.cloudaicompanionProject || "").trim();
      email = String(parsed.email || "").trim();
      connectedAt = String(parsed.connected_at || "").trim();
    } catch {}
  }
  return { refreshToken, projectId, email, connectedAt };
}

async function sha256Hex(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function antigravityAccessCacheKey(refreshToken: string): Promise<string> {
  const hex = await sha256Hex(refreshToken);
  return `agy_access_${hex.substring(0, 16)}`;
}

export async function refreshAntigravityToken(
  refreshToken: string,
  clientId = ANTIGRAVITY_PUBLIC_CONFIG.clientId,
  clientSecret = ANTIGRAVITY_PUBLIC_CONFIG.clientSecret,
  egress?: AntigravityEgress
): Promise<{ access_token: string; expires_at: number }> {
  const bodyParams: Record<string, string> = {
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
  };

  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
      "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
    },
    body: new URLSearchParams(bodyParams),
  };
  const response = egress
    ? await antigravityFetch(ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl, init, egress)
    : await fetch(ANTIGRAVITY_PUBLIC_CONFIG.tokenUrl, init);

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Failed to refresh Antigravity token: ${response.status} - ${errText}`);
  }

  const data = (await response.json()) as { access_token: string; expires_in?: number };
  return {
    access_token: data.access_token,
    expires_at: Date.now() + (data.expires_in || 3600) * 1000 - 60000,
  };
}

const ONBOARD_MAX_ATTEMPTS = 2;
const ONBOARD_RETRY_DELAY_MS = 2000;

function loadCodeAssistMetadata(): Record<string, number> {
  return {
    ideType: ANTIGRAVITY_PUBLIC_CONFIG.ideType,
    platform: ANTIGRAVITY_PUBLIC_CONFIG.platform,
    pluginType: ANTIGRAVITY_PUBLIC_CONFIG.pluginType,
  };
}

function loadCodeAssistHeaders(accessToken: string): Record<string, string> {
  // The real Antigravity IDE only sends Content-Type + UA here. Extra
  // X-Goog-Api-Client / Client-Metadata headers make Google silently refuse to
  // provision a cloudaicompanionProject.
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
  };
}

/**
 * Resolves the real cloudaicompanionProject bound to an account.
 *
 * Project discovery/onboarding must run on the prod host: the daily chat host
 * rejects these calls. We never fall back to a shared project id.
 */
export async function discoverCompanionProject(
  accessToken: string,
  egress?: AntigravityEgress
): Promise<string> {
  const base = ANTIGRAVITY_PUBLIC_CONFIG.onboardingBaseUrl;
  const url = `${base}${ANTIGRAVITY_PUBLIC_CONFIG.loadCodeAssistPath}`;
  const init: RequestInit = {
    method: "POST",
    headers: loadCodeAssistHeaders(accessToken),
    body: JSON.stringify({ metadata: loadCodeAssistMetadata() }),
  };

  let data: any = null;
  try {
    const response = egress
      ? await antigravityFetch(url, init, egress)
      : await fetch(url, init);
    if (response.ok) data = await response.json();
  } catch {
    data = null;
  }

  const projectId = extractProjectId(data);
  if (projectId) return projectId;

  return onboardAntigravityProject(accessToken, pickTierId(data), egress);
}

function pickTierId(data: any): string {
  if (Array.isArray(data?.allowedTiers)) {
    for (const tier of data.allowedTiers) {
      if (tier && typeof tier === "object" && tier.isDefault === true) {
        const id = typeof tier.id === "string" ? tier.id.trim() : "";
        if (id) return id;
      }
    }
  }
  return "legacy-tier";
}

async function onboardAntigravityProject(
  accessToken: string,
  tierId: string,
  egress?: AntigravityEgress
): Promise<string> {
  const url = `${ANTIGRAVITY_PUBLIC_CONFIG.onboardingBaseUrl}${ANTIGRAVITY_PUBLIC_CONFIG.onboardUserPath}`;

  for (let attempt = 1; attempt <= ONBOARD_MAX_ATTEMPTS; attempt++) {
    try {
      const init: RequestInit = {
        method: "POST",
        headers: loadCodeAssistHeaders(accessToken),
        body: JSON.stringify({ tierId, metadata: loadCodeAssistMetadata() }),
      };
      const response = egress
        ? await antigravityFetch(url, init, egress)
        : await fetch(url, init);
      if (!response.ok) {
        if (attempt === ONBOARD_MAX_ATTEMPTS) return "";
        await new Promise((resolve) => setTimeout(resolve, ONBOARD_RETRY_DELAY_MS));
        continue;
      }

      const data = (await response.json()) as any;
      if (data?.done === true) {
        return extractProjectId(data.response) || extractProjectId(data);
      }
      if (attempt < ONBOARD_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, ONBOARD_RETRY_DELAY_MS));
      }
    } catch {
      if (attempt < ONBOARD_MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, ONBOARD_RETRY_DELAY_MS));
      }
    }
  }
  return "";
}

function extractProjectId(data: any): string {
  if (!data) return "";
  if (typeof data.cloudaicompanionProject === "string") {
    return data.cloudaicompanionProject.trim();
  }
  if (data.cloudaicompanionProject && typeof data.cloudaicompanionProject.id === "string") {
    return data.cloudaicompanionProject.id.trim();
  }
  if (typeof data.projectId === "string") return data.projectId.trim();
  return "";
}

export async function getValidAntigravityAccessToken(
  env: EnvBindings,
  preselected?: { apiKey: string },
  egress?: AntigravityEgress,
  options: {
    /**
     * Never write to KV (status reads). A cached access token is still used;
     * otherwise the token is refreshed live without being cached. Project
     * discovery (which can create/onboard a project) is skipped in this mode.
     */
    readOnly?: boolean;
  } = {},
): Promise<{ accessToken: string; projectId: string }> {
  const { clientId, clientSecret } = await getAntigravityOAuthCredentials(env);

  const credential =
    preselected ?? (await (await import("@/routing/keyPool")).selectActiveCredential(env, "antigravity"));

  // Admin flows call this without an explicit egress. Still keep token refresh
  // and project discovery on the same sticky proxy as generation.
  const resolvedEgress: AntigravityEgress | undefined =
    egress ?? resolveAntigravityEgress(env, credential.apiKey);

  if (!credential.apiKey && !env.ANTIGRAVITY_REFRESH_TOKEN && !env.ANTIGRAVITY_ACCESS_TOKEN) {
    throw new Error("Antigravity is not configured. Complete OAuth login or import credentials.");
  }

  if (!credential.apiKey && env.ANTIGRAVITY_ACCESS_TOKEN) {
    return {
      accessToken: env.ANTIGRAVITY_ACCESS_TOKEN,
      projectId: env.ANTIGRAVITY_PROJECT_ID || "",
    };
  }

  let refreshToken = env.ANTIGRAVITY_REFRESH_TOKEN || "";
  let projectId = env.ANTIGRAVITY_PROJECT_ID || "";

  if (credential.apiKey) {
    try {
      const parsed = JSON.parse(credential.apiKey);
      refreshToken = parsed.refresh_token || parsed.token || "";
      projectId = parsed.project_id || projectId;
    } catch {
      refreshToken = credential.apiKey;
    }
  }

  if (env.OMNI_CACHE && refreshToken) {
    const cacheKey = await antigravityAccessCacheKey(refreshToken);

    const cached = await env.OMNI_CACHE.get(cacheKey);
    if (cached) {
      return { accessToken: cached, projectId };
    }

    const renewed = await refreshAntigravityToken(
      refreshToken,
      clientId,
      clientSecret || env.ANTIGRAVITY_CLIENT_SECRET,
      resolvedEgress
    );
    if (!projectId && !options.readOnly) {
      projectId = await discoverCompanionProject(renewed.access_token, resolvedEgress).catch(() => "");
    }

    if (!options.readOnly) {
      await env.OMNI_CACHE.put(cacheKey, renewed.access_token, { expirationTtl: 3000 });
    }
    return { accessToken: renewed.access_token, projectId };
  }

  const renewed = await refreshAntigravityToken(
    refreshToken,
    clientId,
    clientSecret || env.ANTIGRAVITY_CLIENT_SECRET,
    resolvedEgress
  );
  if (!projectId && !options.readOnly) {
    projectId = await discoverCompanionProject(renewed.access_token, resolvedEgress).catch(() => "");
  }
  return { accessToken: renewed.access_token, projectId };
}

export interface AntigravityAccountSummary {
  index: number;
  id: string;
  name?: string;
  email: string;
  projectId: string;
  maskedToken: string;
  connectedAt: string;
  priority: number;
  enabled: boolean;
}

export async function upsertAntigravityAccount(
  env: EnvBindings,
  input: { refreshToken: string; projectId?: string; email?: string }
): Promise<void> {
  const existing = await getStoredProviderCredentials(env, "antigravity");
  const normEmail = (input.email || "").trim().toLowerCase();
  const payload = JSON.stringify({
    refresh_token: input.refreshToken.trim(),
    project_id: (input.projectId || "").trim(),
    email: (input.email || "").trim(),
    connected_at: new Date().toISOString(),
  });

  let replaced = false;
  const updated = existing.map((item) => {
    const parsed = parseAntigravityCredential(item.apiKey);
    const sameToken = parsed.refreshToken && parsed.refreshToken === input.refreshToken.trim();
    const sameEmail = normEmail && parsed.email && parsed.email.toLowerCase() === normEmail;
    if (!replaced && (sameToken || sameEmail)) {
      replaced = true;
      return { ...item, apiKey: payload };
    }
    return item;
  });
  if (!replaced) {
    const maxPriority = existing.reduce((max, c, idx) => Math.max(max, c.priority ?? idx + 1), 0);
    updated.push({
      apiKey: payload,
      name: (input.email || "").trim() || undefined,
      priority: maxPriority + 1,
      enabled: true,
    });
  }
  await setStoredProviderCredentials(env, "antigravity", updated);
}

/**
 * Lists the connected Antigravity accounts.
 *
 * `persist: false` (status reads) keeps this a pure read: emails resolved live
 * are returned but never written back to KV (P2: a GET must not write).
 */
export async function listAntigravityAccounts(
  env: EnvBindings,
  options: { persist?: boolean } = {},
): Promise<AntigravityAccountSummary[]> {
  const persist = options.persist !== false;
  const creds = await getStoredProviderCredentials(env, "antigravity");
  if (creds.length === 0) return [];

  let dirty = false;
  const updatedCreds = [...creds];
  const summaries: AntigravityAccountSummary[] = [];

  for (let i = 0; i < creds.length; i++) {
    const parsed = parseAntigravityCredential(creds[i].apiKey);
    let email = parsed.email;
    const projectId = parsed.projectId || "";

    if (!email && parsed.refreshToken) {
      try {
        const tok = await getValidAntigravityAccessToken(env, { apiKey: creds[i].apiKey }, undefined, {
          readOnly: !persist,
        });
        const resolved = await fetchGoogleUserEmail(
          tok.accessToken,
          resolveAntigravityEgress(env, creds[i].apiKey)
        );
        if (resolved) {
          email = resolved;
          updatedCreds[i] = {
            ...creds[i],
            apiKey: JSON.stringify({
              refresh_token: parsed.refreshToken,
              project_id: parsed.projectId || tok.projectId || "",
              email: resolved,
              connected_at: parsed.connectedAt || new Date().toISOString(),
            }),
          };
          dirty = true;
        }
      } catch {}
    }

    const id = creds[i].id || (parsed.refreshToken ? (await sha256Hex(parsed.refreshToken)).substring(0, 12) : `idx_${i}`);
    summaries.push({
      index: i,
      id,
      name: creds[i].name || email || `Account #${i + 1}`,
      email,
      projectId,
      maskedToken: parsed.refreshToken ? maskSecret(parsed.refreshToken) : "****",
      connectedAt: parsed.connectedAt,
      priority: creds[i].priority ?? i + 1,
      enabled: creds[i].enabled !== false,
    });
  }

  if (dirty) {
    if (persist) {
      await setStoredProviderCredentials(env, "antigravity", updatedCreds).catch(() => {});
    }
  }

  return summaries;
}

export async function removeAntigravityAccounts(
  env: EnvBindings,
  target: { index?: number; id?: string; all?: boolean }
): Promise<{ removed: number; accounts: AntigravityAccountSummary[] }> {
  const creds = await getStoredProviderCredentials(env, "antigravity");
  if (creds.length === 0) return { removed: 0, accounts: [] };

  const toDeleteTokens: string[] = [];
  let remaining = creds;

  if (target.all) {
    for (const c of creds) {
      const p = parseAntigravityCredential(c.apiKey);
      if (p.refreshToken) toDeleteTokens.push(p.refreshToken);
    }
    remaining = [];
  } else {
    const kept: typeof creds = [];
    for (let i = 0; i < creds.length; i++) {
      const p = parseAntigravityCredential(creds[i].apiKey);
      // `listAntigravityAccounts()` exposes the stored credential id when present
      // (setStoredProviderCredentials assigns a random one), so accept that as well
      // as the legacy token-hash / index ids. Without this, deleting by the id shown
      // in the UI never matches and returns "Antigravity account not found".
      const candidateIds = new Set<string>([
        p.refreshToken ? (await sha256Hex(p.refreshToken)).substring(0, 12) : `idx_${i}`,
        `idx_${i}`,
      ]);
      const storedId = creds[i].id;
      if (storedId) candidateIds.add(storedId.trim());
      const matchById =
        typeof target.id === "string" && target.id.trim() !== "" && candidateIds.has(target.id.trim());
      const matchByIndex = typeof target.index === "number" && Number.isInteger(target.index) && i === target.index;
      if (matchById || matchByIndex) {
        if (p.refreshToken) toDeleteTokens.push(p.refreshToken);
      } else {
        kept.push(creds[i]);
      }
    }
    remaining = kept;
  }

  const removed = creds.length - remaining.length;
  if (removed > 0) {
    await setStoredProviderCredentials(env, "antigravity", remaining);
    if (env.OMNI_CACHE) {
      await Promise.all(
        toDeleteTokens.map(async (rt) => {
          const ck = await antigravityAccessCacheKey(rt);
          await env.OMNI_CACHE!.delete(ck).catch(() => {});
        })
      );
    }
  }

  const accounts = await listAntigravityAccounts(env);
  return { removed, accounts };
}
