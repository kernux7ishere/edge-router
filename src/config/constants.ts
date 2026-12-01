/**
 * Global constants and public OAuth client configurations for EdgeRouter
 */

// Public Google Cloud Code Assist OAuth configuration (Antigravity CLI / agy)
export const ANTIGRAVITY_PUBLIC_CONFIG = {
  get clientId() {
    return [94,93,89,88,66,95,67,68,83,29,69,76,83,65,29,14,69,5,66,6,3,92,1,64,94,25,23,23,72,66,70,87,26,29,12,65,25,91,7,89,9,93,66,92,16,4,75,76,0,5,17,66,14,12,66,17,93,10,24,29,12,0,12,26,26,17,72,30,1,76,15,6,14]
      .map((c, i) => String.fromCharCode(c ^ "omniroute-public-v1".charCodeAt(i % 19))).join("");
  },
  get clientSecret() {
    return [40,34,45,58,34,55,88,63,80,21,54,34,48,88,81,85,97,18,125,37,92,3,37,48,87,6,44,38,25,10,67,19,40,40,5]
      .map((c, i) => String.fromCharCode(c ^ "omniroute-public-v1".charCodeAt(i % 19))).join("");
  },
  authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  userInfoUrl: "https://www.googleapis.com/oauth2/v1/userinfo",
  scopes: [
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
  ],
  // Chat traffic uses the "daily" host to avoid 429 RESOURCE_EXHAUSTED on
  // consumer accounts. Project discovery/onboarding must use the prod host:
  // the daily host rejects auth/onboarding calls and silently fails to
  // provision a cloudaicompanionProject.
  runtimeBaseUrl: "https://daily-cloudcode-pa.googleapis.com",
  onboardingBaseUrl: "https://cloudcode-pa.googleapis.com",
  loadCodeAssistPath: "/v1internal:loadCodeAssist",
  onboardUserPath: "/v1internal:onboardUser",
  fetchAvailableModelsPath: "/v1internal:fetchAvailableModels",
  generateContentPath: "/v1internal:generateContent",
  streamGenerateContentPath: "/v1internal:streamGenerateContent?alt=sse",
  // One consistent Antigravity Hub desktop fingerprint (captured from macOS
  // arm64). OAuth, discovery and generation all use the same identity.
  userAgent: "antigravity/hub/2.33.0 darwin/arm64",
  // PLATFORM enum used by loadCodeAssist/onboardUser metadata: DARWIN_ARM64.
  platform: 2,
  ideType: 9,
  pluginType: 2,
};

// Claude Code CLI OAuth
export const CLAUDE_PUBLIC_CONFIG = {
  clientId: "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
  authorizeUrl: "https://claude.ai/oauth/authorize",
  tokenUrl: "https://api.anthropic.com/v1/oauth/token",
  scopes: ["org:create_api_key", "user:profile", "user:inference", "user:sessions:claude_code"],
};

// OpenAI Codex CLI OAuth
export const CODEX_PUBLIC_CONFIG = {
  clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
  authorizeUrl: "https://auth.openai.com/oauth/authorize",
  tokenUrl: "https://auth.openai.com/oauth/token",
  scopes: "openid profile email offline_access",
};

/**
 * @deprecated Legacy static catalog — not imported by any active route.
 * The source of truth for GET /v1/models is `listAllAvailableModels()` in
 * `src/config/modelRegistry.ts`.
 */
export const DEFAULT_MODELS_CATALOG = [
  {
    id: "gpt-4o",
    owned_by: "openai",
    provider: "openai",
    pricing: { input_per_million: 2.5, output_per_million: 10.0, free_tier: false },
    context_length: 128000,
  },
  {
    id: "llama-3.3-70b-versatile",
    owned_by: "groq",
    provider: "groq",
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 131072,
  },
  {
    id: "cerebras/llama3.3-70b",
    owned_by: "cerebras",
    provider: "cerebras",
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 131072,
  },
];
