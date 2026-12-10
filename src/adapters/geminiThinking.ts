// Reasoning/thinking budget translation for Google Gemini models.

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export const DEFAULT_GEMINI_REASONING_EFFORT: ReasoningEffort = "low";

const VALID_EFFORTS = new Set<string>(["none", "minimal", "low", "medium", "high"]);

const GEMINI_25_TOKEN_BUDGETS: Readonly<Record<ReasoningEffort, number>> = {
  none: 0,
  minimal: 512,
  low: 1024,
  medium: 8192,
  high: 24576,
};

const MODEL_PREFIX_RE = /^(?:models\/|gemini\/)/;
const GEMINI_V3_PLUS_RE = /^gemini-(?:[3-9]|(?:flash|flash-lite|pro)-latest$)/;
const GEMINI_25_PRO_RE = /^gemini-2\.5-.*pro/;

type ThinkingFamily = "gemini3" | "gemini25-flash" | "gemini25-pro" | "none";

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (typeof value !== "string") return DEFAULT_GEMINI_REASONING_EFFORT;
  const normalized = value.trim().toLowerCase();
  return VALID_EFFORTS.has(normalized) ? (normalized as ReasoningEffort) : DEFAULT_GEMINI_REASONING_EFFORT;
}

export function geminiThinkingFamily(model: string): ThinkingFamily {
  if (!model) return "none";
  const slug = model.toLowerCase().replace(MODEL_PREFIX_RE, "");
  if (GEMINI_V3_PLUS_RE.test(slug)) return "gemini3";
  if (GEMINI_25_PRO_RE.test(slug)) return "gemini25-pro";
  if (slug.startsWith("gemini-2.5-")) return "gemini25-flash";
  return "none";
}

export function buildGeminiThinkingConfig(
  model: string,
  effortRaw: unknown,
): Record<string, unknown> | undefined {
  const family = geminiThinkingFamily(model);
  if (family === "none") return undefined;

  const effort = normalizeReasoningEffort(effortRaw);
  if (family === "gemini3") {
    return effort === "none" || effort === "minimal"
      ? { thinkingBudget: 0 }
      : { thinkingLevel: effort };
  }

  let budget = GEMINI_25_TOKEN_BUDGETS[effort];
  if (family === "gemini25-pro" && budget < 128) budget = 128;
  return { thinkingBudget: budget };
}

export function geminiCompatReasoningEffort(model: string, effortRaw: unknown): string | undefined {
  if (geminiThinkingFamily(model) === "none") return undefined;
  const effort = normalizeReasoningEffort(effortRaw);
  return effort === "minimal" ? "none" : effort;
}
