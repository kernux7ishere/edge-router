const TOKEN_STORAGE_KEY = "edge_router_token";

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

export function setStoredToken(token: string): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {}
}

let onUnauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorizedHandler = fn;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit & { tokenOverride?: string } = {}
): Promise<T> {
  const { tokenOverride, headers, ...rest } = options;
  const token = tokenOverride ?? getStoredToken();
  const res = await fetch(path, {
    ...rest,
    headers: {
      ...(rest.body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
  });

  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && !tokenOverride && onUnauthorizedHandler) {
      onUnauthorizedHandler();
    }
    const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
    throw new ApiError(typeof msg === "string" ? msg : JSON.stringify(msg), res.status);
  }
  return data as T;
}

export interface ProviderCredentialItem {
  id: string;
  index: number;
  name: string;
  email?: string;
  maskedKey: string;
  priority: number;
  enabled: boolean;
  createdAt?: string;
  /** Why the credential was switched off (null when enabled). */
  disabledReason?: string;
  /** ISO timestamp of when it was switched off. */
  disabledAt?: string;
  proxyPoolId?: string;
}

export interface ProxyPoolEntry {
  id: string;
  url: string;
  label?: string;
  enabled: boolean;
  hasCredentials?: boolean;
}

export interface ProxyPool {
  id: string;
  name: string;
  entries: ProxyPoolEntry[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProxyAssignment {
  poolId: string;
  strategy: "none" | "round-robin" | "random";
}

export interface ProviderItem {
  id: string;
  name: string;
  isBuiltIn: boolean;
  enabled: boolean;
  keyStrategy?: "priority" | "round-robin" | "random" | "least-used";
  baseUrl: string;
  defaultBaseUrl: string;
  hasCustomEndpoint: boolean;
  proxyUrl?: string;
  hasProxy?: boolean;
  supportsProxy?: boolean;
  authType: string;
  hasOAuth?: boolean;
  authModes?: Array<"oauth" | "apikey">;
  category?: string;
  providerType?: "llm" | "search" | "fetch";
  requiresKey?: boolean;
  requiresUrl?: boolean;
  supportsApiKey?: boolean;
  description?: string;
  website?: string;
  apiKeyUrl?: string;
  signupUrl?: string;
  notice?: string;
  protocol: string;
  models: string[];
  allModels: string[];
  freeTier: boolean;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  iconUrl?: string;
  iconUpdatedAt?: number;
  keyCount: number;
  hasEnvKey?: boolean;
  keys: string[];
  credentials?: ProviderCredentialItem[];
}

export interface AdminConfigResponse {
  providers: ProviderItem[];
  hasKV: boolean;
  hasAI: boolean;
  providerStates: Record<string, { enabled: boolean }>;
  modelStates: Record<string, { enabled: boolean }>;
  customModels: Record<string, string[]>;
  removedModels: Record<string, string[]>;
  proxyPools?: ProxyPool[];
  proxyAssignments?: Record<string, ProxyAssignment>;
  proxyRelayUrl?: string;
}

export interface ApiKeyItem {
  /** Allowlist entries that match no known model or combo (flagged by the API). */
  unknownAllowedModels?: string[];
  id: string;
  name: string;
  key?: string;
  keyPreview: string;
  createdAt: string;
  requestsCount: number;
  lastUsedAt?: string;
  restricted?: boolean;
  allowedModels: string[];
  rpmLimit?: number;
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  enabled: boolean;
}

export interface ComboTarget {
  provider: string;
  model: string;
  weight?: number;
  priority?: number;
}

export interface ComboConfig {
  id: string;
  name: string;
  description?: string;
  strategy: "priority" | "round-robin" | "p2c" | "lowest-cost" | "random";
  targets: ComboTarget[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AntigravityAccount {
  index: number;
  id: string;
  name?: string;
  email: string;
  projectId: string;
  maskedToken: string;
  connectedAt: string;
  priority?: number;
  enabled?: boolean;
}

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
}

export interface AntigravityStatusResponse {
  ok: boolean;
  isConfigured: boolean;
  hasClientId: boolean;
  maskedClientId: string;
  hasTokens: boolean;
  accountCount: number;
  accounts: AntigravityAccount[];
}

export interface ModelTestResult {
  provider: string;
  model: string;
  status: number;
  latency_ms: number;
  success: boolean;
  output?: string;
  empty?: boolean;
  error?: string;
  classification: string;
}

export interface UsageRecord {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  requestCount: number;
  lastUpdated: number;
}

export interface UsageSummaryItem {
  id: string;
  name: string;
  keyPreview: string;
  daily: UsageRecord | null;
  monthly: UsageRecord | null;
}

export interface CircuitItem {
  provider: string;
  enabled?: boolean;
  state: "closed" | "open" | "half-open";
  failures: number;
  trippedAt: number | null;
}

export interface GatewaySettings {
  defaultRoutingStrategy: string;
  defaultOutputStyle: string;
  enableModalityBridge: boolean;
  enableContextCompression: boolean;
  enableJinaReader: boolean;
  enableMcpServer: boolean;
  enableQuotaSharing: boolean;
  enableCircuitBreaker?: boolean;
  disabledCircuitProviders?: string[];
}

export interface SearchConfig {
  activeProvider: string;
  searxngUrl: string;
  serperApiKey: string;
  braveApiKey: string;
  tavilyApiKey: string;
  firecrawlApiKey: string;
  exaApiKey: string;
  context7ApiKey: string;
  linkupApiKey: string;
  searchapiApiKey: string;
  ydcApiKey: string;
}
