/**
 * Provider and Cloudflare Workers environment definitions
 */

export type ProviderId =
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
  | "custom"
  | (string & {});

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

export type OutputStyle =
  | "none"
  | "concise"
  | "yagni"
  | "ponytail"
  | "action-first";

export interface ProviderHealthState {
  isBlocked: boolean;
  blockedUntil?: number;
  lastErrorStatus?: number;
  lastErrorMessage?: string;
  consecutiveFailures: number;
  successCount: number;
  totalCalls: number;
  totalTokensProcessed: number;
  avgLatencyMs: number;
}

export type ProviderProtocol =
  | "openai"
  | "anthropic"
  | "openai-responses"
  | "gemini"
  | "antigravity"
  | "ollama";

export interface ProviderConfig {
  id: ProviderId;
  name: string;
  baseUrl?: string;
  authType: "bearer" | "apikey-header" | "query" | "oauth" | "native-binding" | "anthropic";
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
  quirks?: {
    clineEnvelope?: boolean;
    dropClientMetadata?: boolean;
    preserveCacheControl?: boolean;
    stripReasoningContent?: boolean;
    mergeSystem?: boolean;
  };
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
}

export interface ComboRule {
  id: string;
  name: string;
  alias: string;
  strategy: RoutingStrategy;
  providers: Array<{
    provider: ProviderId;
    model: string;
    weight?: number;
  }>;
}

/** Durable Object namespace shape used by the pass-through egress DO. */
export interface DurableObjectNamespaceLike {
  getByName(
    name: string,
    options?: { locationHint?: string },
  ): { fetch(input: string | Request, init?: RequestInit): Promise<Response> };
}

export interface EnvBindings {
  // Cloudflare bindings
  ASSETS?: Fetcher;
  /**
   * Geo-aware pass-through egress Durable Object (class `EgressDO` in
   * src/index.ts). Only geo-restricted providers are sent through it.
   */
  EGRESS?: DurableObjectNamespaceLike;
  /** Cloudflare runtime context; `exports.EgressDO` is the same namespace in dev. */
  ctx?: { exports?: { EgressDO?: DurableObjectNamespaceLike }; waitUntil(p: Promise<unknown>): void };
  /** Sticky HTTP/SOCKS5 proxies for Antigravity, comma or newline separated. */
  AGY_PROXY_URLS?: string;
  /** Set to "true" to refuse direct Antigravity egress when no proxy is set. */
  AGY_REQUIRE_PROXY?: string;
  AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<any>;
  };
  OMNI_CACHE?: KVNamespace;
  OMNI_KEYS?: KVNamespace;
  /** Dedicated D1 database for usage accounting (falls back to `DB`, then KV). */
  USAGE_DB?: D1Database;
  DB?: D1Database;

  // Environment variables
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

  // Large-body streaming fast path
  /** Bodies above this many bytes bypass full JSON parsing. Default: 262144. */
  LARGE_BODY_THRESHOLD_BYTES?: string;
  /** Cloudflare AI Gateway compatibility endpoint for large Anthropic requests. */
  CF_AIG_COMPAT_URL?: string;
  /** Cloudflare AI Gateway token (sent as `cf-aig-authorization`). */
  CF_AIG_TOKEN?: string;
  /** Optional out-of-Worker endpoint for large bodies the fast path cannot handle. */
  HEAVY_FALLBACK_URL?: string;

  // Provider keys (comma-separated) read when the credential store is empty
  ALIBABA_API_KEYS?: string;

  // High-capacity free-tier & aggregator keys
  GEMINI_API_KEYS?: string;
  GROQ_API_KEYS?: string;
  CEREBRAS_API_KEYS?: string;
  SAMBANOVA_API_KEYS?: string;
  MISTRAL_API_KEYS?: string;
  OPENROUTER_API_KEYS?: string;
  DEEPSEEK_API_KEYS?: string;
  POLLINATIONS_API_KEYS?: string;
  TAVILY_API_KEYS?: string;
  FIRECRAWL_API_KEY?: string;
  EXA_API_KEY?: string;
  SERPER_API_KEYS?: string;
  FIRECRAWL_API_KEYS?: string;
  JINA_API_KEY?: string;
  JINA_READER_API_KEY?: string;

  // Antigravity / Google Cloud Code Assist credentials
  ANTIGRAVITY_CLIENT_ID?: string;
  ANTIGRAVITY_CLIENT_SECRET?: string;
  ANTIGRAVITY_REFRESH_TOKEN?: string;
  ANTIGRAVITY_PROJECT_ID?: string;
  ANTIGRAVITY_ACCESS_TOKEN?: string;

  // Quota sharing config
  QUOTA_MAX_REQUESTS?: string;
  QUOTA_WINDOW_SECONDS?: string;
  QUOTA_POLICY?: string;
}
