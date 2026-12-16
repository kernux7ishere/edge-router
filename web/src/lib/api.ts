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

/** How long a single dashboard request may take before it is aborted. */
export const API_TIMEOUT_MS = 8_000;

/**
 * The NDJSON "Test Models" stream legitimately runs for minutes (40 models ×
 * retries), so its ceiling is the *gap between lines*, not the total time: a
 * stream that produces no line for this long is dead.
 */
export const API_STREAM_IDLE_TIMEOUT_MS = 60_000;

/** `fetch` failure code used when the timeout fired (status 0, never a HTTP code). */
export const API_TIMEOUT_STATUS = 0;

/**
 * `fetch` with a hard timeout. Every dashboard call goes through here: on a
 * slow mobile link a response (the `/config` payload is large) could otherwise
 * hang forever, leaving the UI on a spinner with no way out.
 *
 * A timeout surfaces as an `ApiError` (status `API_TIMEOUT_STATUS`) with a
 * readable message, exactly like an HTTP failure, so existing `catch` blocks
 * keep working. `signal: null` disables the timeout explicitly.
 */
export async function fetchWithTimeout(
  path: string,
  init: RequestInit = {},
  timeoutMs: number = API_TIMEOUT_MS,
  controller?: AbortController,
): Promise<Response> {
  const disable = init.signal === null && !controller;
  const signal = disable ? undefined : (controller?.signal ?? init.signal ?? AbortSignal.timeout(timeoutMs));
  try {
    return await fetch(path, { ...init, signal });
  } catch (err) {
    if (isAbortError(err)) {
      throw new ApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s (${path})`, API_TIMEOUT_STATUS);
    }
    throw err;
  }
}

function isAbortError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return name === "AbortError" || name === "TimeoutError";
}

export async function apiFetch<T = any>(
  path: string,
  options: RequestInit & { tokenOverride?: string } = {}
): Promise<T> {
  const { tokenOverride, headers, ...rest } = options;
  const token = tokenOverride ?? getStoredToken();
  const res = await fetchWithTimeout(path, {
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

/**
 * Sends a request whose response is newline-delimited JSON (one object per
 * line) and invokes `onItem` for every line as soon as it arrives. Used by the
 * streaming "Test Models" endpoint so rows update while the batch runs.
 */
export async function apiFetchNdjson<T = any>(
  path: string,
  options: RequestInit & { tokenOverride?: string } = {},
  onItem: (item: T) => void
): Promise<void> {
  const { tokenOverride, headers, ...rest } = options;
  const token = tokenOverride ?? getStoredToken();
  // A stream is not a short request: wait for the first line (headers can take
  // a while on a 40-model batch), then watch the gap between lines.
  const controller = new AbortController();
  // Two distinct deadlines: one for the response headers (a Worker that never
  // answers) and the per-line watchdog below (a stream that goes silent mid-way).
  const firstByte = setTimeout(() => controller.abort(), API_STREAM_IDLE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchWithTimeout(path, {
    ...rest,
    headers: {
      Accept: "application/x-ndjson",
      ...(rest.body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers || {}),
    },
    }, API_STREAM_IDLE_TIMEOUT_MS, controller);
  } catch (err) {
    // The abort above surfaces as the same ApiError the caller already handles.
    throw err instanceof ApiError
      ? err
      : new ApiError(`Test stream did not start within ${API_STREAM_IDLE_TIMEOUT_MS / 1000}s`, API_TIMEOUT_STATUS);
  } finally {
    clearTimeout(firstByte);
  }
  if (!res.ok) {
    if (res.status === 401 && !tokenOverride && onUnauthorizedHandler) {
      onUnauthorizedHandler();
    }
    const data: any = await res.json().catch(() => ({}));
    const msg = data?.error?.message || data?.error || `HTTP ${res.status}`;
    throw new ApiError(typeof msg === "string" ? msg : JSON.stringify(msg), res.status);
  }
  const contentType = res.headers.get("content-type") || "";
  if (!contentType.includes("ndjson") || !res.body) {
    // Older servers answer with a single JSON document.
    const data = (await res.json().catch(() => ({}))) as any;
    for (const result of data?.results || []) onItem({ type: "result", result } as unknown as T);
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    // Idle watchdog: no line for API_STREAM_IDLE_TIMEOUT_MS aborts the stream,
    // so a dead worker cannot pin the button for the whole batch.
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    const idle = new Promise<never>((_resolve, reject) => {
      idleTimer = setTimeout(() => {
        controller.abort();
        reject(new ApiError(`Test stream stalled for ${API_STREAM_IDLE_TIMEOUT_MS / 1000}s`, API_TIMEOUT_STATUS));
      }, API_STREAM_IDLE_TIMEOUT_MS);
    });
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await Promise.race([reader.read(), idle]);
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
    const { value, done } = chunk;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          onItem(JSON.parse(line) as T);
        } catch {
          // ignore malformed line
        }
      }
      newline = buffer.indexOf("\n");
    }
  }
  const tail = buffer.trim();
  if (tail) {
    try {
      onItem(JSON.parse(tail) as T);
    } catch {
      // ignore
    }
  }
}

export interface SearchEngineInfo {
  id: string;
  name: string;
  category: "search" | "fetch";
  description: string;
  requiresKey: boolean;
  website?: string;
  apiKeyUrl?: string;
  notice?: string;
  isActive: boolean;
}

export interface SearchConfigResponse {
  ok: boolean;
  activeProvider: string;
  order: string[];
  fetchOrder?: string[];
  disabledSearchProviders?: string[];
  disabledFetchProviders?: string[];
  engines: SearchEngineInfo[];
  example: {
    endpoint: string;
    method: string;
    request: Record<string, unknown>;
    curl: string;
    sampleResponse: Record<string, unknown>;
  };
  fetchExample?: {
    endpoint: string;
    method: string;
    request: Record<string, unknown>;
    curl: string;
  };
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
  /** Relay URL for this pool only (empty = provider, then the global relay). */
  relayUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProxyAssignment {
  poolId: string;
  strategy: "none" | "round-robin" | "random";
}

export interface ProviderEgressInfo {
  /** Stored setting (`null` = the historical default applies). */
  mode: "direct" | "do" | null;
  region: string | null;
  /** What a request to this provider actually does today. */
  effective: { mode: "direct" | "do"; region: string };
  regions: string[];
}

export interface ProviderItem {
  id: string;
  name: string;
  isBuiltIn: boolean;
  enabled: boolean;
  keyStrategy?: "priority" | "round-robin" | "random" | "least-used";
  egress?: ProviderEgressInfo;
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
  /** Every role the provider serves (source of truth for search/fetch). */
  roles?: ("search" | "fetch")[];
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

/** `[kind, caps, ctx, src, metaVersion]` per canonical model id. */
export type ModelMetaTuple = [number, number, number, number, number];

export interface AdminConfigResponse {
  /** Classification of every compiled model, keyed by canonical id. */
  modelMeta?: Record<string, ModelMetaTuple>;
  /** True once a built-in Sync ran (compiled `/v1/models` is authoritative). */
  modelSynced?: boolean;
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
  strategy:
    | "priority"
    | "round-robin"
    | "p2c"
    | "lowest-cost"
    | "random"
    /** Latency-aware: lowest measured TTFT first, priority order until data exists. */
    | "auto-combo";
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

export interface QuotaConnectionsResponse {
  ok: boolean;
  /** Connections whose provider exposes quota data (main list). */
  connections: QuotaConnectionSummary[];
  /** Connected providers that do not expose quota data (collapsed disclosure). */
  unsupported?: QuotaConnectionSummary[];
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

/** Connection summary returned by GET /api/admin/quotas (with last buckets). */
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
  quotas?: QuotaRow[];
  plan?: string;
  error?: string;
  message?: string;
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

/**
 * Persisted per-model test results (localStorage), so the Providers list badge
 * survives a reload. Keyed by `provider/model`; each entry carries when it was
 * taken so the UI can show its age and mark it stale after a resync.
 */
const MODEL_TEST_CACHE_KEY = "edgerouter.modelTests.v1";
export type StoredModelTest = ModelTestResult & { savedAt: number };

export function loadStoredModelTests(): Record<string, StoredModelTest> {
  if (typeof localStorage === "undefined") return {};
  try {
    const raw = localStorage.getItem(MODEL_TEST_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, StoredModelTest>) : {};
  } catch {
    return {};
  }
}

export function saveStoredModelTest(result: ModelTestResult): void {
  if (typeof localStorage === "undefined") return;
  try {
    const all = loadStoredModelTests();
    all[`${result.provider}/${result.model}`] = { ...result, savedAt: Date.now() };
    localStorage.setItem(MODEL_TEST_CACHE_KEY, JSON.stringify(all));
  } catch {
    // Storage full/blocked: the in-memory state still shows this session.
  }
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
  /** Whether retrying the same request could succeed. */
  retryable?: boolean;
  /** Raw upstream body of the failure. */
  upstream?: string;
  /** When the test ran (ms since epoch). */
  testedAt?: number;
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
  searchOrder?: string[];
  disabledSearchProviders?: string[];
  fetchOrder?: string[];
  disabledFetchProviders?: string[];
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
