import { ANTIGRAVITY_PUBLIC_CONFIG } from "@/config/constants";
import {
  antigravityFetch,
  resolveAntigravityEgress,
  type AntigravityEgress,
} from "@/config/antigravityEgress";
import { PROVIDER_REGISTRY } from "@/config/providers";
import { buildModelsUrl, isGoogleAiStudioKey, normalizeProviderId, stripTrailingSlashes } from "@/config/providerAliases";
import { getValidAntigravityAccessToken, listAntigravityAccounts } from "@/oauth/antigravity";
import type { EnvBindings } from "@/types/provider";
import { maskSecret } from "./auth";
import {
  getAdminConfig,
  getAdminConfigShared,
  getStoredProviderCredentials,
  type AdminConfig,
  type ProviderCredential,
} from "./store";
import { fetchExtendedProviderQuota } from "./quotaProviders";

export interface QuotaRow {
  key: string;
  name: string;
  used: number;
  total: number;
  remainingPercentage: number;
  resetAt: string | null;
  unlimited?: boolean;
  isCreditBalance?: boolean;
  currency?: string;
  unit?: string;
}

export interface QuotaConnectionSummary {
  connectionId: string;
  provider: string;
  providerName: string;
  index: number;
  name: string;
  email?: string;
  maskedKey: string;
  priority: number;
  enabled: boolean;
  authType: string;
  isEnv?: boolean;
  quotaSupported: boolean;
  /** Last fetched buckets (set by fetchConnectionQuota). */
  quotas?: QuotaRow[];
  plan?: string;
  /** Fetch error, e.g. an auth failure worth surfacing. */
  error?: string;
  /** Human hint for providers without a quota API. */
  message?: string;
}

export interface ConnectionQuotaResult {
  connectionId: string;
  provider: string;
  plan?: string;
  quotas: QuotaRow[];
  quotaSupported: boolean;
  message?: string;
  error?: string;
  fetchedAt: string;
  /** Set when the probe was cut off by the handler's total deadline (P1-C6). */
  timedOut?: boolean;
}

const QUOTA_SUPPORTED_PROVIDERS = new Set([
  "antigravity",
  "github",
  "kimi",
  "glm",
  "ollama",
  "deepseek",
  "groq",
  "openrouter",
  "cerebras",
  "sambanova",
  "mistral",
  "alibaba",
]);

function parseResetTime(resetValue: unknown): string | null {
  if (!resetValue) return null;
  try {
    if (resetValue instanceof Date) return resetValue.toISOString();
    if (typeof resetValue === "number" && Number.isFinite(resetValue)) {
      return new Date(resetValue < 1e12 ? resetValue * 1000 : resetValue).toISOString();
    }
    if (typeof resetValue === "string" && resetValue.trim()) {
      if (/^\d+$/.test(resetValue.trim())) {
        const ts = Number(resetValue.trim());
        return new Date(ts < 1e12 ? ts * 1000 : ts).toISOString();
      }
      const d = new Date(resetValue);
      return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }
  } catch {}
  return null;
}

function parseDurationMs(value: string | null): number | null {
  if (!value || !value.trim()) return null;
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let match: RegExpExecArray | null;
  let totalMs = 0;
  let matched = false;
  while ((match = re.exec(value))) {
    matched = true;
    const amount = Number(match[1]);
    const unit = match[2];
    const unitMs =
      unit === "d"
        ? 86400000
        : unit === "h"
          ? 3600000
          : unit === "m"
            ? 60000
            : unit === "ms"
              ? 1
              : 1000;
    totalMs += amount * unitMs;
  }
  return matched ? totalMs : null;
}

function resetAtFromHeader(value: string | null): string | null {
  if (!value) return null;
  const dur = parseDurationMs(value);
  if (dur !== null) return new Date(Date.now() + dur).toISOString();
  return parseResetTime(value);
}

function buildRateLimitQuota(
  headers: Headers,
  key: string,
  name: string,
  limitKey: string,
  remainingKey: string,
  resetKey: string
): QuotaRow | null {
  const limitRaw = headers.get(limitKey);
  const remainingRaw = headers.get(remainingKey);
  if (limitRaw === null || remainingRaw === null) return null;
  const limit = Number(limitRaw);
  const remaining = Number(remainingRaw);
  if (!Number.isFinite(limit) || !Number.isFinite(remaining) || limit <= 0) return null;
  const used = Math.max(0, limit - remaining);
  const remainingPercentage = Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
  return {
    key,
    name,
    used,
    total: limit,
    remainingPercentage,
    resetAt: resetAtFromHeader(headers.get(resetKey)),
  };
}

function extractRateLimitQuotas(headers: Headers): QuotaRow[] {
  const rows: QuotaRow[] = [];
  const reqRow = buildRateLimitQuota(
    headers,
    "requests",
    "Requests",
    "x-ratelimit-limit-requests",
    "x-ratelimit-remaining-requests",
    "x-ratelimit-reset-requests"
  );
  if (reqRow) rows.push(reqRow);

  const tokRow = buildRateLimitQuota(
    headers,
    "tokens",
    "Tokens",
    "x-ratelimit-limit-tokens",
    "x-ratelimit-remaining-tokens",
    "x-ratelimit-reset-tokens"
  );
  if (tokRow) rows.push(tokRow);

  return rows;
}

const AGY_GROUP_CONFIGS = [
  {
    pattern: /argon/i,
    weekly: { key: "gemini_argon_weekly", name: "Gemini 4 Argon (Weekly)" },
    daily: { key: "gemini_argon_daily", name: "Gemini 4 Argon (Daily)" },
    session: { key: "gemini_argon_session", name: "Gemini 4 Argon (5h)" },
  },
  {
    pattern: /gemini/i,
    weekly: { key: "gemini_weekly", name: "Gemini (Weekly)" },
    daily: { key: "gemini_daily", name: "Gemini (Daily)" },
    session: { key: "gemini_session", name: "Gemini (5h)" },
  },
  {
    pattern: /claude|gpt/i,
    weekly: { key: "claude_gpt_weekly", name: "Claude & GPT (Weekly)" },
    daily: { key: "claude_gpt_daily", name: "Claude & GPT (Daily)" },
    session: { key: "claude_gpt_session", name: "Claude & GPT (5h)" },
  },
];

type AgyBucketWindow = "weekly" | "daily" | "session";

/** Bucket window from its name/id first, then its `window` field. */
function antigravityBucketWindow(bucket: any): AgyBucketWindow | null {
  const text = `${bucket?.bucketId || ""} ${bucket?.displayName || ""}`.toLowerCase();
  const windowType = String(bucket?.window || "").toLowerCase();
  if (windowType === "weekly" || text.includes("weekly")) return "weekly";
  // The `daily` bucket is its own daily quota, not the 5h session window.
  if (windowType === "daily" || windowType === "day" || text.includes("daily")) return "daily";
  if (
    windowType === "5h" ||
    text.includes("five hour") ||
    /\b5h\b/.test(text) ||
    text.includes("session")
  ) {
    return "session";
  }
  return null;
}

export function parseAntigravityWeeklySummary(data: any): Record<string, QuotaRow> {
  if (!data || typeof data !== "object") return {};
  const groups = Array.isArray(data.groups)
    ? data.groups
    : Array.isArray(data.quotaSummary?.groups)
      ? data.quotaSummary.groups
      : null;
  if (!groups) return {};

  const result: Record<string, QuotaRow> = {};
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const displayName = String(group.displayName || "");
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const window = antigravityBucketWindow(bucket);
      if (!window) continue;
      // A disabled window does not exist for this account: hide it instead of
      // rendering it as a 0% quota.
      if (bucket.disabled === true) continue;

      const remainingFraction = Number(bucket.remainingFraction);
      if (!Number.isFinite(remainingFraction)) continue;

      for (const cfg of AGY_GROUP_CONFIGS) {
        if (cfg.pattern.test(displayName)) {
          const target = cfg[window];
          if (result[target.key]) break;
          const total = 1000;
          const remaining = Math.round(total * Math.max(0, Math.min(1, remainingFraction)));
          const used = Math.max(0, total - remaining);
          result[target.key] = {
            key: target.key,
            name: target.name,
            used,
            total,
            remainingPercentage: Math.round(Math.max(0, Math.min(1, remainingFraction)) * 100),
            resetAt: parseResetTime(bucket.resetTime),
          };
          break;
        }
      }
    }
  }
  return result;
}

async function fetchAntigravityQuota(
  env: EnvBindings,
  cred: ProviderCredential,
  baseUrl?: string
): Promise<Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">> {
  const egress = resolveAntigravityEgress(env, cred.apiKey);
  const agyFetch = (url: string, init: RequestInit): Promise<Response> =>
    egress ? antigravityFetch(url, init, egress) : fetch(url, init);
  const { accessToken, projectId: tokenProjectId } = await getValidAntigravityAccessToken(
    env,
    { apiKey: cred.apiKey },
    egress
  );
  const runtimeBase = stripTrailingSlashes(baseUrl || ANTIGRAVITY_PUBLIC_CONFIG.runtimeBaseUrl);

  let subscriptionInfo: any = null;
  try {
    const subRes = await agyFetch(`${runtimeBase}${ANTIGRAVITY_PUBLIC_CONFIG.loadCodeAssistPath}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY", platform: "LINUX" }, mode: 1 }),
      signal: AbortSignal.timeout(8000),
    });
    if (subRes.ok) subscriptionInfo = await subRes.json().catch(() => null);
  } catch {}

  const projectId =
    (typeof subscriptionInfo?.cloudaicompanionProject === "string"
      ? subscriptionInfo.cloudaicompanionProject
      : subscriptionInfo?.cloudaicompanionProject?.id) ||
    tokenProjectId ||
    "";

  const plan =
    subscriptionInfo?.paidTier?.name ||
    subscriptionInfo?.currentTier?.name ||
    (subscriptionInfo?.paidTier?.id && subscriptionInfo.paidTier.id !== "free-tier"
      ? subscriptionInfo.paidTier.id
      : "Free");

  const modelsRes = await agyFetch(`${runtimeBase}${ANTIGRAVITY_PUBLIC_CONFIG.fetchAvailableModelsPath}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
      "Content-Type": "application/json",
      "X-Client-Name": "antigravity",
    },
    body: JSON.stringify(projectId ? { project: projectId } : {}),
    signal: AbortSignal.timeout(10000),
  });

  if (modelsRes.status === 401 || modelsRes.status === 403) {
    return {
      plan,
      quotas: [],
      quotaSupported: true,
      message: `Antigravity quota API returned ${modelsRes.status}. Chat may still work.`,
    };
  }
  if (!modelsRes.ok) {
    return {
      plan,
      quotas: [],
      quotaSupported: true,
      error: `Antigravity quota API error (${modelsRes.status})`,
    };
  }

  const modelsData = (await modelsRes.json().catch(() => ({}))) as any;
  const perModel: Record<string, QuotaRow> = {};
  const paidTierId = subscriptionInfo?.paidTier?.id;
  const isFreeTier = !paidTierId || paidTierId === "free-tier";

  if (!isFreeTier && modelsData?.models && typeof modelsData.models === "object") {
    for (const [modelKey, info] of Object.entries<any>(modelsData.models)) {
      if (!info?.quotaInfo || info.isInternal) continue;
      const frac = Number(info.quotaInfo.remainingFraction ?? 0);
      const clamped = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
      const total = 1000;
      const remaining = Math.round(total * clamped);
      perModel[modelKey] = {
        key: modelKey,
        name: info.displayName || modelKey,
        used: total - remaining,
        total,
        remainingPercentage: Math.round(clamped * 100),
        resetAt: parseResetTime(info.quotaInfo.resetTime),
      };
    }
  }

  let summaryMap: Record<string, QuotaRow> = {};
  try {
    const summaryRes = await agyFetch(`${runtimeBase}/v1internal:retrieveUserQuotaSummary`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": ANTIGRAVITY_PUBLIC_CONFIG.userAgent,
        "Content-Type": "application/json",
        "X-Client-Name": "antigravity",
      },
      body: JSON.stringify(projectId ? { project: projectId } : {}),
      signal: AbortSignal.timeout(8000),
    });
    if (summaryRes.ok) {
      const summaryJson = await summaryRes.json().catch(() => null);
      summaryMap = parseAntigravityWeeklySummary(summaryJson);
    }
  } catch {}

  const rows: QuotaRow[] = [];
  const entries = Object.entries(perModel);
  const argonModels = entries.filter(([k]) => k.startsWith("gemini-") && k.includes("argon"));
  const geminiModels = entries.filter(
    ([k]) => k.startsWith("gemini-") && !k.includes("image") && !k.includes("argon")
  );
  const claudeModels = entries.filter(([k]) => k.startsWith("claude-"));
  const imageModels = entries.filter(([k]) => k.includes("image"));

  if (summaryMap.gemini_session) {
    rows.push(summaryMap.gemini_session);
  } else if (geminiModels.length > 0) {
    const rep = geminiModels.reduce((min, cur) =>
      cur[1].remainingPercentage < min[1].remainingPercentage ? cur : min
    )[1];
    rows.push({ ...rep, key: "gemini", name: "Gemini (Flash / Pro)" });
  }
  if (summaryMap.gemini_daily) rows.push(summaryMap.gemini_daily);
  if (summaryMap.gemini_weekly) rows.push(summaryMap.gemini_weekly);

  if (summaryMap.gemini_argon_session) {
    rows.push(summaryMap.gemini_argon_session);
  } else if (!summaryMap.gemini_argon_weekly && argonModels.length > 0) {
    const rep = argonModels.reduce((min, cur) =>
      cur[1].remainingPercentage < min[1].remainingPercentage ? cur : min
    )[1];
    rows.push({ ...rep, key: "gemini_argon", name: "Gemini 4 Argon" });
  }
  if (summaryMap.gemini_argon_daily) rows.push(summaryMap.gemini_argon_daily);
  if (summaryMap.gemini_argon_weekly) rows.push(summaryMap.gemini_argon_weekly);

  if (summaryMap.claude_gpt_session) {
    rows.push(summaryMap.claude_gpt_session);
  } else if (claudeModels.length > 0) {
    const rep = claudeModels.reduce((min, cur) =>
      cur[1].remainingPercentage < min[1].remainingPercentage ? cur : min
    )[1];
    rows.push({ ...rep, key: "claude", name: "Claude (Sonnet / Opus)" });
  }
  if (summaryMap.claude_gpt_daily) rows.push(summaryMap.claude_gpt_daily);
  if (summaryMap.claude_gpt_weekly) rows.push(summaryMap.claude_gpt_weekly);

  for (const [, q] of imageModels) rows.push(q);

  if (rows.length === 0 && entries.length > 0) {
    for (const [, q] of entries.slice(0, 8)) rows.push(q);
  }

  return {
    plan,
    quotas: rows,
    quotaSupported: true,
    ...(rows.length === 0 ? { message: "Connected — no active quota buckets returned." } : {}),
  };
}

async function fetchDeepseekQuota(
  apiKey: string
): Promise<Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">> {
  const res = await fetch("https://api.deepseek.com/user/balance", {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403) {
    return { plan: "DeepSeek", quotas: [], quotaSupported: true, error: "Authentication failed (401/403)" };
  }
  if (!res.ok) {
    return { plan: "DeepSeek", quotas: [], quotaSupported: true, error: `DeepSeek balance API error (${res.status})` };
  }
  const data = (await res.json().catch(() => null)) as any;
  const list = Array.isArray(data?.balance_infos) ? data.balance_infos : [];
  const quotas: QuotaRow[] = [];
  for (const item of list) {
    const currency = typeof item?.currency === "string" ? item.currency.toUpperCase() : "";
    if (!currency) continue;
    const total = Number(item.total_balance ?? item.totalBalance ?? 0) || 0;
    quotas.push({
      key: `balance_${currency}`,
      name: `Balance (${currency})`,
      used: 0,
      total: Math.max(0, total),
      remainingPercentage: total > 0 ? 100 : 0,
      resetAt: null,
      isCreditBalance: true,
      currency,
    });
  }
  const isAvailable = data?.is_available === true || data?.isAvailable === true;
  return {
    plan: isAvailable ? "DeepSeek" : "Insufficient Balance",
    quotas,
    quotaSupported: true,
    ...(quotas.length === 0 ? { message: "Connected — no balance data returned." } : {}),
  };
}

async function fetchOpenRouterQuota(
  apiKey: string
): Promise<Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">> {
  const res = await fetch("https://openrouter.ai/api/v1/key", {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403) {
    return { plan: "OpenRouter", quotas: [], quotaSupported: true, error: "Authentication failed (401/403)" };
  }
  if (!res.ok) {
    return { plan: "OpenRouter", quotas: [], quotaSupported: true, error: `OpenRouter key API error (${res.status})` };
  }
  const json = (await res.json().catch(() => null)) as any;
  const d = json?.data || json || {};
  const quotas: QuotaRow[] = [];
  const limit = typeof d.limit === "number" ? d.limit : null;
  const remaining = typeof d.limit_remaining === "number" ? d.limit_remaining : null;
  const usage = typeof d.usage === "number" ? d.usage : 0;

  if (limit !== null && limit > 0) {
    const rem = remaining !== null ? Math.max(0, remaining) : Math.max(0, limit - usage);
    const used = Math.max(0, limit - rem);
    quotas.push({
      key: "credits",
      name: "Key Limit ($)",
      used: Math.round(used * 10000) / 10000,
      total: Math.round(limit * 10000) / 10000,
      remainingPercentage: Math.max(0, Math.min(100, Math.round((rem / limit) * 100))),
      resetAt: null,
      unit: "USD",
    });
  } else {
    quotas.push({
      key: "usage",
      name: "Usage ($)",
      used: Math.round(usage * 10000) / 10000,
      total: 0,
      remainingPercentage: 100,
      resetAt: null,
      unlimited: true,
      unit: "USD",
    });
  }

  return {
    plan: d.is_free_tier ? "Free Tier" : "OpenRouter",
    quotas,
    quotaSupported: true,
  };
}

async function fetchOpenAICompatHeaderQuota(
  providerId: string,
  apiKey: string,
  baseUrl: string
): Promise<Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">> {
  const cleanBase = stripTrailingSlashes(baseUrl);
  if (!cleanBase) {
    return { quotas: [], quotaSupported: false, message: "No endpoint configured." };
  }
  const modelsUrl = buildModelsUrl(cleanBase);
  const res = await fetch(modelsUrl, {
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403) {
    return { quotas: [], quotaSupported: true, error: `Authentication failed (${res.status})` };
  }
  if (!res.ok) {
    return { quotas: [], quotaSupported: false, message: `Upstream returned HTTP ${res.status}` };
  }
  const quotas = extractRateLimitQuotas(res.headers);
  if (quotas.length === 0) {
    return {
      quotas: [],
      quotaSupported: false,
      message: `Connected (${providerId}) — no rate-limit headers exposed on /models.`,
    };
  }
  return {
    plan: PROVIDER_REGISTRY[providerId]?.name || providerId,
    quotas,
    quotaSupported: true,
  };
}

/**
 * Split quota connection summaries into those that actually carry quota data
 * (main grid) and the remaining connected-but-unsupported connections.
 *
 * `quotaSupported` is a static "this provider has a quota API" flag, but some
 * providers only expose numbers through the generic /models rate-limit probe
 * and often return none. A connection with no buckets, no balance and no quota
 * data is a placeholder card, so it is demoted to the unsupported list instead
 * of filling the main grid (the Bug 25 symptom).
 */
export function partitionQuotaConnections(connections: QuotaConnectionSummary[]): {
  supported: QuotaConnectionSummary[];
  unsupported: QuotaConnectionSummary[];
} {
  const supported: QuotaConnectionSummary[] = [];
  const unsupported: QuotaConnectionSummary[] = [];
  for (const conn of connections) {
    // A static "supported" provider still has no data until it answers: only a
    // fetched result with buckets belongs in the main grid. Auth failures keep
    // their card so the admin sees the broken connection.
    const hasData = Array.isArray(conn.quotas) && conn.quotas.length > 0;
    const authFailure = conn.quotaSupported && Boolean(conn.error);
    const isSupported =
      conn.quotaSupported && QUOTA_SUPPORTED_PROVIDERS.has(conn.provider) && (hasData || authFailure);
    (isSupported ? supported : unsupported).push(
      isSupported ? conn : { ...conn, quotaSupported: false }
    );
  }
  return { supported, unsupported };
}

export async function listQuotaConnections(
  env: EnvBindings,
  preloadedConfig?: AdminConfig,
): Promise<QuotaConnectionSummary[]> {
  const cfg = preloadedConfig ?? (await getAdminConfig(env));
  const results: QuotaConnectionSummary[] = [];

  const allProviders = [
    ...Object.entries(PROVIDER_REGISTRY).map(([id, p]) => ({
      id,
      name: p.name,
      authType: p.authType,
    })),
    ...Object.entries(cfg.customProviders || {}).map(([id, cp]) => ({
      id,
      name: cp.name,
      authType: cp.protocol === "anthropic" ? "anthropic" : "bearer",
    })),
  ];

  for (const prov of allProviders) {
    if (prov.id === "antigravity") {
      const accounts = await listAntigravityAccounts(env);
      for (const acc of accounts) {
        results.push({
          connectionId: `antigravity:${acc.id}`,
          provider: "antigravity",
          providerName: prov.name,
          index: acc.index,
          name: acc.name || acc.email || `Account #${acc.index + 1}`,
          email: acc.email,
          maskedKey: acc.maskedToken,
          priority: acc.priority,
          enabled: acc.enabled,
          authType: "oauth",
          quotaSupported: true,
        });
      }
      continue;
    }

    const stored = await getStoredProviderCredentials(env, prov.id);
    stored.forEach((cred, idx) => {
      let email: string | undefined;
      let rawForMask = cred.apiKey;
      if (cred.apiKey.trim().startsWith("{")) {
        try {
          const p = JSON.parse(cred.apiKey);
          if (typeof p.email === "string" && p.email) email = p.email;
          rawForMask = String(p.accessToken || p.access_token || p.apiKey || p.refreshToken || cred.apiKey);
        } catch {}
      }
      results.push({
        connectionId: `${prov.id}:${cred.id || `idx_${idx}`}`,
        provider: prov.id,
        providerName: prov.name,
        index: idx,
        name: cred.name || email || `Key #${idx + 1}`,
        ...(email ? { email } : {}),
        maskedKey: maskSecret(rawForMask),
        priority: cred.priority ?? idx + 1,
        enabled: cred.enabled !== false,
        authType: prov.authType,
        quotaSupported: QUOTA_SUPPORTED_PROVIDERS.has(prov.id),
      });
    });
  }

  return results;
}

/** Per-connection probe budget of `GET /quotas` (bounds worst-case handler time). */
export const QUOTA_PROBE_TIMEOUT_MS = 8_000;

export async function fetchConnectionQuota(
  env: EnvBindings,
  providerId: string,
  target: { index?: number; id?: string },
  options: { timeoutMs?: number; config?: AdminConfig } = {},
): Promise<ConnectionQuotaResult> {
  const normId = normalizeProviderId(providerId);
  // One config read per request, shared by every connection (was N+1).
  const cfg = options.config ?? (await getAdminConfig(env));
  const stored = await getStoredProviderCredentials(env, normId);
  const idx =
    typeof target.index === "number" && target.index >= 0 && target.index < stored.length
      ? target.index
      : stored.findIndex((c, i) => c.id === target.id || `idx_${i}` === target.id);

  const fetchedAt = new Date().toISOString();
  if (idx === -1 || !stored[idx]) {
    return {
      connectionId: `${normId}:${target.id || target.index || 0}`,
      provider: normId,
      quotas: [],
      quotaSupported: false,
      error: "Connection not found",
      fetchedAt,
    };
  }

  const cred = stored[idx];
  const connectionId = `${normId}:${cred.id || `idx_${idx}`}`;
  const customBaseUrl =
    cfg.providerBaseUrls?.[normId] ||
    cfg.customProviders?.[normId]?.baseUrl ||
    PROVIDER_REGISTRY[normId]?.baseUrl ||
    "";

  const probe = (async (): Promise<ConnectionQuotaResult> => {
    try {
      if (normId === "antigravity") {
        const res = await fetchAntigravityQuota(env, cred, customBaseUrl);
        return { connectionId, provider: normId, fetchedAt, ...res };
      }
      const extended = await fetchExtendedProviderQuota(env, normId, cred.apiKey);
      if (extended) {
        return { connectionId, provider: normId, fetchedAt, ...extended };
      }
      if (normId === "deepseek") {
        const res = await fetchDeepseekQuota(cred.apiKey);
        return { connectionId, provider: normId, fetchedAt, ...res };
      }
      if (normId === "openrouter") {
        const res = await fetchOpenRouterQuota(cred.apiKey);
        return { connectionId, provider: normId, fetchedAt, ...res };
      }
      if (normId === "gemini") {
        const useBearer = isGoogleAiStudioKey(cred.apiKey);
        const url = useBearer
          ? "https://generativelanguage.googleapis.com/v1beta/openai/models"
          : `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(cred.apiKey)}`;
        const res = await fetch(url, {
          headers: useBearer ? { Authorization: `Bearer ${cred.apiKey}` } : {},
          signal: AbortSignal.timeout(8000),
        });
        if (res.status === 401 || res.status === 403) {
          return {
            connectionId,
            provider: normId,
            quotas: [],
            quotaSupported: false,
            error: `Authentication failed (${res.status})`,
            fetchedAt,
          };
        }
        return {
          connectionId,
          provider: normId,
          plan: "Google AI Studio",
          quotas: [],
          quotaSupported: false,
          message: "Connected — Google AI Studio does not expose a quota API.",
          fetchedAt,
        };
      }
      if (customBaseUrl && normId !== "cloudflare-ai") {
        const res = await fetchOpenAICompatHeaderQuota(normId, cred.apiKey, customBaseUrl);
        return { connectionId, provider: normId, fetchedAt, ...res };
      }

      return {
        connectionId,
        provider: normId,
        quotas: [],
        quotaSupported: false,
        message: `Quota API not available for ${normId}.`,
        fetchedAt,
      };
    } catch (err: unknown) {
      return {
        connectionId,
        provider: normId,
        quotas: [],
        quotaSupported: QUOTA_SUPPORTED_PROVIDERS.has(normId),
        error: err instanceof Error ? err.message : String(err),
        fetchedAt,
      };
    }
  })();

  const timeoutMs = options.timeoutMs ?? QUOTA_PROBE_TIMEOUT_MS;
  if (!(timeoutMs > 0)) return probe;
  // P1-C6: every probe is bounded. Individual upstream calls already carry
  // AbortSignal timeouts, but chained calls (token -> models -> summary)
  // multiplied them; one budget per connection keeps the handler deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<ConnectionQuotaResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({
        connectionId,
        provider: normId,
        quotas: [],
        quotaSupported: QUOTA_SUPPORTED_PROVIDERS.has(normId),
        error: `Quota probe timed out after ${timeoutMs}ms`,
        timedOut: true,
        fetchedAt: new Date().toISOString(),
      });
    }, timeoutMs);
  });
  try {
    return await Promise.race([probe, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Cached quota reads (P1-C6)
//
// `GET /api/admin/quotas` probes every connection live; each probe is several
// upstream calls (Antigravity: token + models + summary) that cost seconds and
// real quota-budget on the provider side. A short TTL cache plus in-flight
// dedup keeps a dashboard refresh (or two tabs) from re-probing the same key
// within a minute, and successful reads are shared across isolates in KV.
// ---------------------------------------------------------------------------

/** KV-backed results are reused for this long (the dashboard refreshes ~60 s). */
export const QUOTA_CACHE_TTL_MS = 90_000;
/** Isolate-local results (including "no quota API" answers) live this long. */
export const QUOTA_MEMO_TTL_MS = 90_000;
const QUOTA_KV_CHECK_TTL_MS = 60_000;
export interface QuotaListProbeResult {
  connections: QuotaConnectionSummary[];
  unsupported: QuotaConnectionSummary[];
  /** Connections the pass did not get a live answer for (deadline). */
  timedOut: boolean;
}

/**
 * `GET /api/admin/quotas` body: lists the connections, live-probes the
 * quota-capable ones with a cache, a concurrency cap and **one total
 * deadline** covering the listing too (P1-C6). On deadline the static
 * connection list is still answered, with a "retry" placeholder per row.
 */
export async function listAndProbeQuotas(
  env: EnvBindings,
  options: { concurrency?: number; deadlineMs?: number; force?: boolean; probeTimeoutMs?: number } = {},
): Promise<QuotaListProbeResult> {
  const deadlineMs = Math.max(1, options.deadlineMs ?? 12_000);
  const started = Date.now();

  let timer: ReturnType<typeof setTimeout> | undefined;
  // Shared-registry marker: readable from any copy of this module (spies).
  const marker = Symbol.for("edge-router.quota-probe-timeout");
  const isTimeoutMarker = (value: unknown): boolean =>
    typeof value === "symbol" && value === marker;
  const deadline = new Promise<typeof QUOTA_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(QUOTA_TIMEOUT), deadlineMs);
  });

  const all: QuotaConnectionSummary[] = [];
  const work = (async (): Promise<QuotaListProbeResult> => {
    // ONE config read for the listing and every probe of this request.
    const cfg = await getAdminConfigShared(env);
    all.push(...(await listQuotaConnections(env, cfg)));
    const probed = await probeQuotaConnections(env, all, {
      config: cfg,
      ...options,
      // Whatever the listing consumed is no longer available to the probes.
      deadlineMs: Math.max(1, deadlineMs - (Date.now() - started)),
    });
    const { supported, unsupported } = Array.isArray(probed)
      ? partitionQuotaConnections(probed)
      : partitionQuotaConnections(all.map((conn) => quotaDeadlineResult(conn)));
    return { connections: supported, unsupported, timedOut: !Array.isArray(probed) };
  })();

  try {
    const result = await Promise.race([work, deadline]);
    if (result === QUOTA_TIMEOUT || isTimeoutMarker(result)) {
      // Listing (or the pass) outlived the deadline: answer the static rows.
      const { supported, unsupported } = partitionQuotaConnections(
        all.map((conn) => quotaDeadlineResult(conn)),
      );
      return { connections: supported, unsupported, timedOut: true };
    }
    return result as QuotaListProbeResult;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Marker returned by `probeQuotaConnections` when the total deadline hit. */
export const QUOTA_TIMEOUT: unique symbol = Symbol.for("edge-router.quota-probe-timeout");
export type QuotaProbeOutcome = QuotaConnectionSummary[] | typeof QUOTA_TIMEOUT;
/** Upper bound of concurrent live probes per invocation. */
export const QUOTA_PROBE_CONCURRENCY = 4;

type QuotaResultPayload = Omit<ConnectionQuotaResult, "connectionId" | "provider" | "fetchedAt">;

interface MemoEntry {
  at: number;
  result: ConnectionQuotaResult;
}

const quotaMemo = new Map<string, MemoEntry>();
const quotaInflight = new Map<string, Promise<ConnectionQuotaResult>>();
const quotaKvChecked = new Map<string, number>();

/** Test helper: forget every cached/in-flight quota read. */
export function resetQuotaCache(): void {
  quotaMemo.clear();
  quotaInflight.clear();
  quotaKvChecked.clear();
}

function memoKey(providerId: string, target: { index?: number; id?: string }): string {
  return `${providerId}:${target.id ?? (typeof target.index === "number" ? `idx_${target.index}` : "any")}`;
}

/** The cache is keyed by connection id; the KV blob is per provider. */
function quotaKvKey(providerId: string): string {
  return `quota_cache_v1:${providerId}`;
}

function ageMemoized(result: ConnectionQuotaResult, ageMs: number): ConnectionQuotaResult {
  return {
    ...result,
    fetchedAt: new Date(Date.now() - Math.max(0, Math.min(ageMs, QUOTA_CACHE_TTL_MS))).toISOString(),
  };
}

async function readKvQuotaCache(
  env: EnvBindings,
  providerId: string,
  connectionId: string,
): Promise<ConnectionQuotaResult | null> {
  const kv = env.OMNI_CACHE;
  if (!kv) return null;
  const raw = await kv.get(quotaKvKey(providerId)).catch(() => null);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      fetchedAt?: number;
      connections?: Record<string, QuotaResultPayload & { fetchedAt?: string | number }>;
    };
    const at = Number(parsed?.fetchedAt);
    if (!Number.isFinite(at) || Date.now() - at > QUOTA_CACHE_TTL_MS) return null;
    const entry = parsed.connections?.[connectionId];
    if (!entry) return null;
    const { fetchedAt: entryFetchedAt, ...payload } = entry;
    return {
      connectionId,
      provider: providerId,
      ...payload,
      fetchedAt:
        typeof entryFetchedAt === "string"
          ? entryFetchedAt
          : typeof entryFetchedAt === "number"
            ? new Date(entryFetchedAt).toISOString()
            : new Date(at).toISOString(),
    };
  } catch {
    return null;
  }
}

async function writeKvQuotaCache(
  env: EnvBindings,
  providerId: string,
  connectionId: string,
  result: ConnectionQuotaResult,
): Promise<void> {
  const kv = env.OMNI_CACHE;
  if (!kv || result.error) return;
  const raw = await kv.get(quotaKvKey(providerId)).catch(() => null);
  let connections: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as { fetchedAt?: number; connections?: Record<string, unknown> };
      connections = parsed.connections || {};
    } catch {
      connections = {};
    }
  }
  const { connectionId: _id, provider: _provider, fetchedAt, ...payload } = result;
  connections[connectionId] = { ...payload, fetchedAt };
  const now = Date.now();
  await kv
    .put(
      quotaKvKey(providerId),
      JSON.stringify({ fetchedAt: now, connections }),
      { expirationTtl: Math.max(1, Math.ceil(QUOTA_CACHE_TTL_MS / 1000) * 2) },
    )
    .catch(() => {});
}

/**
 * Like `fetchConnectionQuota`, but served from a short-lived cache:
 *  1. isolate memo (< 90 s) — no KV, no upstream;
 *  2. in-flight dedup — concurrent callers share one probe;
 *  3. KV cache shared across isolates (< 90 s), checked at most once per
 *     provider per 60 s so a burst does not cost a KV read each;
 *  4. a live probe, whose successful result is memoized and written to KV.
 * Pass `{ force: true }` (manual refresh) to bypass all of it.
 */
export async function fetchConnectionQuotaCached(
  env: EnvBindings,
  providerId: string,
  target: { index?: number; id?: string },
  options: { force?: boolean; timeoutMs?: number; config?: AdminConfig } = {},
): Promise<ConnectionQuotaResult> {
  const normId = normalizeProviderId(providerId);
  const key = memoKey(normId, target);
  const now = Date.now();

  if (!options.force) {
    const hit = quotaMemo.get(key);
    if (hit && now - hit.at < QUOTA_MEMO_TTL_MS) return ageMemoized(hit.result, now - hit.at);
  }
  const inflight = quotaInflight.get(key);
  if (inflight) return inflight;

  const run = (async (): Promise<ConnectionQuotaResult> => {
    // Resolving the connection id is a cheap stored-credential read.
    let connectionId = "";
    if (!options.force) {
      const stored = await getStoredProviderCredentials(env, normId).catch(() => []);
      const idx =
        typeof target.index === "number" && target.index >= 0 && target.index < stored.length
          ? target.index
          : stored.findIndex((c, i) => c.id === target.id || `idx_${i}` === target.id);
      if (idx === -1) {
        // Unknown connection: let the real fetch report "Connection not found".
        return fetchConnectionQuota(env, normId, target, { config: options.config });
      }
      connectionId = `${normId}:${stored[idx].id || `idx_${idx}`}`;

      if (now - (quotaKvChecked.get(normId) ?? 0) >= QUOTA_KV_CHECK_TTL_MS) {
        quotaKvChecked.set(normId, now);
        const cached = await readKvQuotaCache(env, normId, connectionId);
        if (cached) {
          quotaMemo.set(key, { at: Date.now(), result: cached });
          return cached;
        }
      }
    }

    // Per-connection probe budget: one slow upstream cannot outlive the
    // handler deadline of `GET /quotas` (P1-C6).
    const result = await fetchConnectionQuota(env, normId, target, {
      timeoutMs: options.timeoutMs ?? QUOTA_PROBE_TIMEOUT_MS,
      config: options.config,
    });
    quotaMemo.set(key, { at: Date.now(), result });
    if (!result.error) {
      void writeKvQuotaCache(env, normId, result.connectionId, result).catch(() => {});
    }
    return result;
  })();

  quotaInflight.set(key, run);
  try {
    return await run;
  } finally {
    quotaInflight.delete(key);
  }
}

/** Runs `worker` over `items` with at most `limit` calls in flight. */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Placeholder answer for a connection whose probe ran out of the handler deadline. */
export function quotaDeadlineResult(conn: QuotaConnectionSummary): QuotaConnectionSummary {
  return {
    ...conn,
    quotas: [],
    quotaSupported: false,
    message: "Quota check timed out for this connection — refresh to retry.",
  };
}

/**
 * Live-probes the quota-capable connections with a concurrency cap and a total
 * deadline (P1-C6). Connections that do not finish in time answer with
 * `quotaDeadlineResult` instead of hanging the whole dashboard.
 */
export async function probeQuotaConnections(
  env: EnvBindings,
  connections: QuotaConnectionSummary[],
  options: { concurrency?: number; deadlineMs?: number; force?: boolean; probeTimeoutMs?: number; config?: AdminConfig } = {},
): Promise<QuotaProbeOutcome> {
  const concurrency = Math.max(1, options.concurrency ?? QUOTA_PROBE_CONCURRENCY);
  const deadlineMs = Math.max(1, options.deadlineMs ?? 12_000);
  const probeTimeoutMs = Math.max(1, Math.min(options.probeTimeoutMs ?? QUOTA_PROBE_TIMEOUT_MS, deadlineMs));

  const probes = connections.map(async (conn) => {
    if (!conn.quotaSupported) return conn;
    try {
      const result = await fetchConnectionQuotaCached(
        env,
        conn.provider,
        { index: conn.index, id: conn.connectionId },
        { force: options.force, timeoutMs: probeTimeoutMs, config: options.config },
      );
      return {
        ...conn,
        quotas: result.quotas || [],
        plan: result.plan,
        quotaSupported: result.quotaSupported !== false,
        error: result.error,
        message: result.message,
      };
    } catch (err) {
      return { ...conn, quotas: [], error: err instanceof Error ? err.message : String(err) };
    }
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof QUOTA_TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(QUOTA_TIMEOUT), deadlineMs);
  });
  try {
    const completed = await Promise.race([
      runWithConcurrency(probes, concurrency, (p) => p),
      deadline,
    ]);
    // A spy on this module makes `QUOTA_TIMEOUT` a different binding inside the
    // test; recognise the shared registry symbol either way.
    const timedOut =
      completed === QUOTA_TIMEOUT ||
      (typeof completed === "symbol" && completed === Symbol.for("edge-router.quota-probe-timeout"));
    return timedOut ? QUOTA_TIMEOUT : (completed as QuotaConnectionSummary[]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

