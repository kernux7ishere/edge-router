/**
 * Thinking control for the Gemini (Google AI Studio) provider.
 *
 * Without thinkingConfig, Gemini 3.x and "-latest" aliases reason by default,
 * consuming low max_tokens budgets and returning empty text.
 */
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export const DEFAULT_GEMINI_REASONING_EFFORT: ReasoningEffort = "low";

const EFFORTS: ReasoningEffort[] = ["none", "minimal", "low", "medium", "high"];

export function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return (EFFORTS as string[]).includes(v) ? (v as ReasoningEffort) : DEFAULT_GEMINI_REASONING_EFFORT;
}

type ThinkingFamily = "gemini3" | "gemini25-flash" | "gemini25-pro" | "none";

export function geminiThinkingFamily(model: string): ThinkingFamily {
  const m = (model || "").toLowerCase().replace(/^models\//, "").replace(/^gemini\//, "");
  if (/^gemini-[3-9]/.test(m) || /^gemini-(flash|flash-lite|pro)-latest$/.test(m)) return "gemini3";
  if (/^gemini-2\.5-.*pro/.test(m)) return "gemini25-pro";
  if (/^gemini-2\.5-/.test(m)) return "gemini25-flash";
  return "none";
}

export function buildGeminiThinkingConfig(model: string, effortRaw: unknown): Record<string, unknown> | undefined {
  const family = geminiThinkingFamily(model);
  if (family === "none") return undefined;
  const effort = normalizeReasoningEffort(effortRaw);

  if (family === "gemini3") {
    if (effort === "none" || effort === "minimal") return { thinkingBudget: 0 };
    return { thinkingLevel: effort };
  }

  const budgets: Record<ReasoningEffort, number> = { none: 0, minimal: 512, low: 1024, medium: 8192, high: 24576 };
  let budget = budgets[effort];
  if (family === "gemini25-pro" && budget < 128) budget = 128;
  return { thinkingBudget: budget };
}

export function geminiCompatReasoningEffort(model: string, effortRaw: unknown): string | undefined {
  if (geminiThinkingFamily(model) === "none") return undefined;
  const effort = normalizeReasoningEffort(effortRaw);
  return effort === "minimal" ? "none" : effort;
}
