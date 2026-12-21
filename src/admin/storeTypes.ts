// Schema definitions for EdgeRouter's persisted admin configuration (KV OMNI_KEYS).

export interface ProviderCredential {
  id?: string;
  apiKey: string;
  name?: string;
  priority?: number;
  enabled?: boolean;
  createdAt?: string;
  disabledReason?: string;
  disabledAt?: string;
  /** undefined = inherit provider assignment, "none" = direct, "<poolId>" = specific pool */
  proxyPoolId?: string;
}

export type ProxyStrategy = "none" | "round-robin" | "random";

export interface ProxyEntry {
  id: string;
  url: string;
  label?: string;
  enabled: boolean;
}

export interface ProxyPool {
  id: string;
  name: string;
  entries: ProxyEntry[];
  enabled: boolean;
  relayUrl?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface ProxyAssignment {
  poolId: string;
  strategy: ProxyStrategy;
}

export interface CustomProvider {
  id: string;
  name: string;
  baseUrl: string;
  apiKeys: string[];
  protocol: "openai" | "anthropic";
  models: string[];
  freeTier: boolean;
  costPerMillionInput: number;
  costPerMillionOutput: number;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  iconUrl?: string;
  iconUpdatedAt?: number;
}

export interface AdminSearchConfig {
  activeProvider:
    | "auto"
    | "searxng"
    | "duckduckgo"
    | "tavily"
    | "serper"
    | "brave"
    | "firecrawl"
    | "exa"
    | "context7"
    | "linkup"
    | "searchapi"
    | "ydc";
  searchOrder?: string[];
  disabledSearchProviders?: string[];
  fetchOrder?: string[];
  disabledFetchProviders?: string[];
  searxngUrl?: string;
  tavilyApiKey?: string;
  serperApiKey?: string;
  braveApiKey?: string;
  firecrawlApiKey?: string;
  exaApiKey?: string;
  context7ApiKey?: string;
  linkupApiKey?: string;
  searchapiApiKey?: string;
  ydcApiKey?: string;
}

export interface VirtualApiKey {
  id: string;
  name: string;
  createdAt: string;
  restricted?: boolean;
  /** When true on a restricted key, non-chat utility endpoints (/v1/search, /v1/web/fetch, /v1/embeddings, /v1/rerank, /v1/decisions, /v1/moderations) bypass allowedModels. */
  allowUtilityEndpoints?: boolean;
  allowedModels: string[];
  rpmLimit?: number;
  dailyBudgetUsd?: number;
  monthlyBudgetUsd?: number;
  totalRequests: number;
  lastUsedAt?: string;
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
    | "auto-combo";
  targets: ComboTarget[];
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AntigravityOAuthConfig {
  clientId: string;
  clientSecret: string;
  updatedAt?: string;
}

export interface GatewaySettings {
  defaultRoutingStrategy?: string;
  defaultOutputStyle?: string;
  enableModalityBridge?: boolean;
  enableContextCompression?: boolean;
  enableJinaReader?: boolean;
  enableMcpServer?: boolean;
  enableQuotaSharing?: boolean;
  enableCircuitBreaker?: boolean;
  disabledCircuitProviders?: string[];
  proxyRelayUrl?: string;
}

export type KeyStrategy = "priority" | "round-robin" | "random" | "least-used";

export interface ProviderSettings {
  keyStrategy?: KeyStrategy;
  stickySessionMinutes?: number;
  egressMode?: "direct" | "do";
  egressRegion?: string;
}

export type AdminConfigView = Pick<
  AdminConfig,
  | "providerStates"
  | "modelStates"
  | "customModels"
  | "removedModels"
  | "customProviders"
  | "combos"
>;

export interface AdminConfig {
  version: number;
  _seq: number;
  providerStates: Record<string, { enabled: boolean }>;
  providerSettings?: Record<string, ProviderSettings>;
  customProviders: Record<string, CustomProvider>;
  modelStates: Record<string, { enabled: boolean }>;
  customModels: Record<string, string[]>;
  removedModels: Record<string, string[]>;
  searchConfig: AdminSearchConfig;
  virtualKeys: Record<string, VirtualApiKey>;
  combos: Record<string, ComboConfig>;
  antigravityConfig?: AntigravityOAuthConfig;
  providerBaseUrls?: Record<string, string>;
  providerProxyUrls?: Record<string, string>;
  proxyPools?: Record<string, ProxyPool>;
  proxyAssignments?: Record<string, ProxyAssignment>;
  gatewaySettings?: GatewaySettings;
  authToken?: string;
}
