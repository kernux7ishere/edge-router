// Static runtime configuration and Antigravity OAuth desktop client profile.

const MASK_SEED = "omniroute-public-v1";

const decodeXorPayload = (encoded: readonly number[]): string =>
  String.fromCharCode(
    ...encoded.map((byte, idx) => byte ^ MASK_SEED.charCodeAt(idx % MASK_SEED.length)),
  );

const ENCODED_AGY_ID = [
  94, 93, 89, 88, 66, 95, 67, 68, 83, 29, 69, 76, 83, 65, 29, 14, 69, 5, 66, 6, 3, 92, 1, 64, 94,
  25, 23, 23, 72, 66, 70, 87, 26, 29, 12, 65, 25, 91, 7, 89, 9, 93, 66, 92, 16, 4, 75, 76, 0, 5,
  17, 66, 14, 12, 66, 17, 93, 10, 24, 29, 12, 0, 12, 26, 26, 17, 72, 30, 1, 76, 15, 6, 14,
] as const;

const ENCODED_AGY_SECRET = [
  40, 34, 45, 58, 34, 55, 88, 63, 80, 21, 54, 34, 48, 88, 81, 85, 97, 18, 125, 37, 92, 3, 37, 48,
  87, 6, 44, 38, 25, 10, 67, 19, 40, 40, 5,
] as const;

const memo = { id: "", secret: "" };

export const ANTIGRAVITY_PUBLIC_CONFIG = {
  get clientId(): string {
    if (!memo.id) memo.id = decodeXorPayload(ENCODED_AGY_ID);
    return memo.id;
  },
  get clientSecret(): string {
    if (!memo.secret) memo.secret = decodeXorPayload(ENCODED_AGY_SECRET);
    return memo.secret;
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
  ] as readonly string[],
  runtimeBaseUrl: "https://daily-cloudcode-pa.googleapis.com",
  onboardingBaseUrl: "https://cloudcode-pa.googleapis.com",
  loadCodeAssistPath: "/v1internal:loadCodeAssist",
  onboardUserPath: "/v1internal:onboardUser",
  fetchAvailableModelsPath: "/v1internal:fetchAvailableModels",
  generateContentPath: "/v1internal:generateContent",
  streamGenerateContentPath: "/v1internal:streamGenerateContent?alt=sse",
  userAgent: "antigravity/hub/2.33.0 darwin/arm64",
  platform: 2,
  ideType: 9,
  pluginType: 2,
} as const;

/** @deprecated Legacy fixture kept for regression tests; runtime uses `listAllAvailableModels()`. */
export const DEFAULT_MODELS_CATALOG = [
  {
    id: "gpt-4o",
    owned_by: "openai",
    provider: "openai",
    pricing: { input_per_million: 2.5, output_per_million: 10, free_tier: false },
    context_length: 128_000,
  },
  {
    id: "llama-3.3-70b-versatile",
    owned_by: "groq",
    provider: "groq",
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 131_072,
  },
  {
    id: "cerebras/llama3.3-70b",
    owned_by: "cerebras",
    provider: "cerebras",
    pricing: { input_per_million: 0, output_per_million: 0, free_tier: true },
    context_length: 131_072,
  },
] as const;
