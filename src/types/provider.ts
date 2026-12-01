/**
 * Provider and Cloudflare Workers environment definitions
 */

export type ProviderId =
  | "openai"
  | "anthropic"
  | "azure"
  | "bedrock"
  | "bedrock-xai"
  | "vertex"
  | "vertex-partner"
  | "alibaba"
  | "alicode"
  | "alicode-intl"
  | "alims-intl"
  | "alitp-intl"
  | "gemini"
  | "gemini-cli"
  | "groq"
  | "kiro"
  | "cerebras"
  | "cloudflare-ai"
  | "antigravity"
  | "claude"
  | "codex"
  | "github"
  | "cline"
  | "clinepass"
  | "kilocode"
  | "kilo-gateway"
  | "glm"
  | "glm-cn"
  | "kimi"
  | "grok-cli"
  | "xai"
  | "codebuddy-cn"
  | "codebuddy-intl"
  | "muse"
  | "nous"
  | "minimax"
  | "minimax-cn"
  | "minimax-code"
  | "minimax-code-global"
  | "kimchi"
  | "xiaomi-mimo"
  | "xiaomi-tokenplan"
  | "trae"
  | "zed"
  | "ollama"
  | "commandcode"
  | "perplexity"
  | "perplexity-agent"
  | "opencode-go"
  | "opencode-zen"
  | "opendesign-go"
  | "deeprelay"
  | "freeapikey"
  | "openrouter"
  | "sambanova"
  | "mistral"
  | "deepseek"
  | "pollinations"
  | "cheaperinference"
  | "agentrouter"
  | "bazaarlink"
  | "huggingface"
  | "nvidia"
  | "agnes"
  | "api-airforce"
  | "atria"
  | "bai"
  | "baidu"
  | "blackbox"
  | "byteplus"
  | "chutes"
  | "cohere"
  | "dahl"
  | "featherless"
  | "fireworks"
  | "hyperbolic"
  | "llm7"
  | "morph"
  | "nebius"
  | "poolside"
  | "qwencloud"
  | "runcrate"
  | "sensenova"
  | "sensenova-intl"
  | "siliconflow"
  | "synthetic"
  | "tencent"
  | "together"
  | "tokenharbor"
  | "tokenrouter"
  | "venice"
  | "vercel-ai-gateway"
  | "volcengine-ark"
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
  | "gemini-cli"
  | "antigravity"
  | "ollama"
  | "kiro"
  | "bedrock"
  | "bedrock-xai"
  | "vertex"
  | "vertex-partner"
  | "commandcode"
  | "trae"
  | "zed";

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
  regions?: Array<{ id: string; label: string }>;
  defaultRegion?: string;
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

export interface EnvBindings {
  // Cloudflare bindings
  ASSETS?: Fetcher;
  /** Optional dedicated Worker that egresses Gemini traffic from a US region. */
  GEMINI_EGRESS?: Fetcher;
  /** Optional serverless egress Worker that tunnels Antigravity through a proxy. */
  AGY_EGRESS?: Fetcher;
  /** Sticky HTTP/SOCKS5 proxies for Antigravity, comma or newline separated. */
  AGY_PROXY_URLS?: string;
  /** Set to "true" to refuse direct Antigravity egress when no proxy is set. */
  AGY_REQUIRE_PROXY?: string;
  AI?: {
    run: (model: string, input: Record<string, unknown>) => Promise<any>;
  };
  OMNI_CACHE?: KVNamespace;
  OMNI_KEYS?: KVNamespace;
  DB?: D1Database;

  // Environment variables
  AUTH_TOKEN?: string;
  DEFAULT_ROUTING_STRATEGY?: string;
  DEFAULT_OUTPUT_STYLE?: string;
  SEARXNG_URL?: string;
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

  // Enterprise & popular provider keys
  OPENAI_API_KEYS?: string;
  AZURE_OPENAI_API_KEYS?: string;
  AZURE_OPENAI_ENDPOINT?: string;
  BEDROCK_API_KEYS?: string;
  ALIBABA_API_KEYS?: string;
  FREEAPIKEY_KEYS?: string;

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
  CONTEXT7_API_KEY?: string;
  LINKUP_API_KEY?: string;
  SEARCHAPI_API_KEY?: string;
  YDC_API_KEY?: string;
  BRAVE_SEARCH_API_KEY?: string;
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
