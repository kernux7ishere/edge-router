// EdgeRouter provider descriptors, routing enums, and Cloudflare Worker bindings.

export type BuiltInProviderId =
  | "antigravity"
  | "github"
  | "glm"
  | "kimi"
  | "gemini"
  | "nvidia"
  | "openrouter"
  | "groq"
  | "cerebras"
  | "sambanova"
  | "cloudflare-ai"
  | "ollama"
  | "deepseek"
  | "alibaba"
  | "mistral"
  | "kilo-gateway"
  | "huggingface"
  | "pollinations"
  | "custom";

export type ProviderId = BuiltInProviderId | (string & {});

export type RoutingStrategy =
  | "priority"
  | "weighted"
  | "round-robin"
  | "p2c"
  | "fill-first"
  | "least-used"
  | "cost"
  | "reset-aware"
  | "lkgp"
  | "session-affinity"
  | "auto-combo"
  | "random"
  | "lowest-cost";

export type OutputStyle = "none" | "concise" | "yagni" | "ponytail" | "action-first";

export type ProviderProtocol =
  | "openai"
  | "anthropic"
  | "openai-responses"
  | "gemini"
  | "antigravity"
  | "ollama";

export type ProviderAuthType =
  | "bearer"
  | "apikey-header"
  | "query"
  | "oauth"
  | "native-binding"
  | "anthropic";

export type ProviderQuirks = {
  clineEnvelope?: boolean;
  dropClientMetadata?: boolean;
  preserveCacheControl?: boolean;
  stripReasoningContent?: boolean;
  mergeSystem?: boolean;
};

export type ProviderHealthState = {
  isBlocked: boolean;
  blockedUntil?: number;
  lastErrorStatus?: number;
  lastErrorMessage?: string;
  consecutiveFailures: number;
  successCount: number;
  totalCalls: number;
  totalTokensProcessed: number;
  avgLatencyMs: number;
};

export type ProviderConfig = {
  id: ProviderId;
  name: string;
  baseUrl?: string;
  authType: ProviderAuthType;
  authModes?: Array<"oauth" | "apikey">;
  hasOAuth?: boolean;
  category?: "oauth" | "freeTier" | "apikey";
  protocol?: ProviderProtocol;
  headerName?: string;
  headers?: Record<string, string>;
  urlSuffix?: string;
  validateUrl?: string;
  modelsUrl?: string;
  responsesUrl?: string;
  messagesUrl?: string;
  forceStream?: boolean;
  headerHooks?: string[];
  quirks?: ProviderQuirks;
  modelProtocols?: Record<string, "openai" | "anthropic" | "openai-responses">;
  models: string[];
  freeTier: boolean;
  costPerMillionInput: number;
  costPerMillionOutput: number;
  supportsStreaming: boolean;
  supportsTools: boolean;
  supportsVision: boolean;
  rpmLimit?: number;
  envKey?: string;
  alias?: string;
  aliases?: string[];
  website?: string;
  apiKeyUrl?: string;
  signupUrl?: string;
  notice?: string;
};

export type ComboProviderEntry = {
  provider: ProviderId;
  model: string;
  weight?: number;
};

export type ComboRule = {
  id: string;
  name: string;
  alias: string;
  strategy: RoutingStrategy;
  providers: ComboProviderEntry[];
};

export type DurableObjectNamespaceLike = {
  getByName(
    name: string,
    options?: { locationHint?: string },
  ): { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
};

export type WorkerExecutionContextLike = {
  exports?: { EgressDO?: DurableObjectNamespaceLike };
  waitUntil(promise: Promise<unknown>): void;
};

export type EnvBindings = {
  // Cloudflare platform bindings
  ASSETS?: Fetcher;
  EGRESS?: DurableObjectNamespaceLike;
  ctx?: WorkerExecutionContextLike;
  AI?: { run: (model: string, input: Record<string, unknown>) => Promise<any> };
  OMNI_CACHE?: KVNamespace;
  OMNI_KEYS?: KVNamespace;
  USAGE_DB?: D1Database;
  DB?: D1Database;

  // Auth & routing toggles
  AUTH_TOKEN?: string;
  DEFAULT_ROUTING_STRATEGY?: string;
  DEFAULT_OUTPUT_STYLE?: string;
  ENABLE_MODALITY_BRIDGE?: string;
  ENABLE_CONTEXT_COMPRESSION?: string;
  ENABLE_JINA_READER?: string;
  ENABLE_MCP_SERVER?: string;
  ENABLE_QUOTA_SHARING?: string;
  MAX_RETRIES?: string;
  RETRY_DELAY_MS?: string;
  CASCADE_TIMEOUT_MS?: string;
  CACHE_TTL_SECONDS?: string;

  // Egress & large-body fast path
  AGY_PROXY_URLS?: string;
  AGY_REQUIRE_PROXY?: string;
  LARGE_BODY_THRESHOLD_BYTES?: string;
  CF_AIG_COMPAT_URL?: string;
  CF_AIG_TOKEN?: string;
  HEAVY_FALLBACK_URL?: string;

  // Fallback env-var credential lists (comma-separated)
  ALIBABA_API_KEYS?: string;
  GEMINI_API_KEYS?: string;
  GROQ_API_KEYS?: string;
  CEREBRAS_API_KEYS?: string;
  SAMBANOVA_API_KEYS?: string;
  MISTRAL_API_KEYS?: string;
  OPENROUTER_API_KEYS?: string;
  DEEPSEEK_API_KEYS?: string;
  POLLINATIONS_API_KEYS?: string;
  TAVILY_API_KEYS?: string;
  SERPER_API_KEYS?: string;
  FIRECRAWL_API_KEY?: string;
  FIRECRAWL_API_KEYS?: string;
  EXA_API_KEY?: string;
  JINA_API_KEY?: string;
  JINA_READER_API_KEY?: string;

  // Antigravity OAuth overrides
  ANTIGRAVITY_CLIENT_ID?: string;
  ANTIGRAVITY_CLIENT_SECRET?: string;
  ANTIGRAVITY_REFRESH_TOKEN?: string;
  ANTIGRAVITY_PROJECT_ID?: string;
  ANTIGRAVITY_ACCESS_TOKEN?: string;

  // Quota sharing controls
  QUOTA_MAX_REQUESTS?: string;
  QUOTA_WINDOW_SECONDS?: string;
  QUOTA_POLICY?: string;
};
