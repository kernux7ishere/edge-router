// EdgeRouter static runtime constants and Antigravity OAuth client defaults.

const XOR_MASK = "omniroute-public-v1";

function decodeMaskedBytes(bytes: readonly number[]): string {
  const maskLen = XOR_MASK.length;
  const chars = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    chars[i] = String.fromCharCode(bytes[i] ^ XOR_MASK.charCodeAt(i % maskLen));
  }
  return chars.join("");
}

const AGY_CLIENT_ID_BYTES: readonly number[] = [
  94, 93, 89, 88, 66, 95, 67, 68, 83, 29, 69, 76, 83, 65, 29, 14, 69, 5, 66, 6, 3, 92, 1, 64, 94,
  25, 23, 23, 72, 66, 70, 87, 26, 29, 12, 65, 25, 91, 7, 89, 9, 93, 66, 92, 16, 4, 75, 76, 0, 5,
  17, 66, 14, 12, 66, 17, 93, 10, 24, 29, 12, 0, 12, 26, 26, 17, 72, 30, 1, 76, 15, 6, 14,
];

const AGY_CLIENT_SECRET_BYTES: readonly number[] = [
  40, 34, 45, 58, 34, 55, 88, 63, 80, 21, 54, 34, 48, 88, 81, 85, 97, 18, 125, 37, 92, 3, 37, 48,
  87, 6, 44, 38, 25, 10, 67, 19, 40, 40, 5,
];

let cachedClientId: string | undefined;
let cachedClientSecret: string | undefined;

// Google Cloud Code Assist public OAuth client configuration (Antigravity desktop fingerprint).
// Generation traffic targets the daily host; onboarding/project provisioning requires the prod host.
export const ANTIGRAVITY_PUBLIC_CONFIG = {
  get clientId(): string {
    return (cachedClientId ??= decodeMaskedBytes(AGY_CLIENT_ID_BYTES));
  },
  get clientSecret(): string {
    return (cachedClientSecret ??= decodeMaskedBytes(AGY_CLIENT_SECRET_BYTES));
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
  platform: 2, // DARWIN_ARM64
  ideType: 9,
  pluginType: 2,
} as const;

/**
 * @deprecated Retained only for backwards compatibility in regression tests.
 * Active model listings use `listAllAvailableModels()` in `src/config/modelRegistry.ts`.
 */
export const DEFAULT_MODELS_CATALOG = [
  {
    id: "gpt-4o",
    owned_by: "openai",
    provider: "openai",
    pricing: { input_per_million: 2.5, output_per_million: 10.0, free_tier: false },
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
