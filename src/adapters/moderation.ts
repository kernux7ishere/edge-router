/**
 * Workers AI text-classification (guard / moderation) models.
 *
 * `POST /v1/moderations` is served by the Workers AI binding's `run()` with a
 * text-classification payload. The guard models do NOT speak chat completions,
 * which is why they used to be kind 0 ("not routable").
 *
 * Upstream request shapes (Workers AI `@cf/...` classifiers):
 *   - `@cf/meta/llama-guard-3-8b`           { messages } -> { response }
 *   - `@cf/meta/llama-prompt-guard-2-22m`   { prompt }   -> { score }
 *   - `@cf/openai/gpt-oss-safeguard-20b`    { messages, policy? } -> { response } / { [label]: score }
 *
 * Because a guard model can answer with several shapes, the mapping is
 * explicit and conservative:
 *   - a recognised "unsafe" answer/label        -> flagged: true
 *   - a recognised "safe" answer/label          -> flagged: false
 *   - anything unrecognised                     -> ERROR (never "safe")
 *
 * Unknown labels surface as a 502 `moderation_unmapped` with the raw body, per
 * the error-codes brief (status + classification + upstream excerpt).
 */

import type { EnvBindings } from "@/types/provider";
import { classifyError, isRetryableClassification } from "@/admin/providerTest";
import { getProviderKeys } from "@/routing/keyPool";

/**
 * Where a guard model actually lives.
 *
 * Workers AI only has `llama-guard-3-8b` (a text-generation model that answers
 * safe/unsafe). `llama-prompt-guard-2-22m` and `gpt-oss-safeguard-20b` are NOT
 * Workers AI models — `env.AI.run` answers 5007 "No such model or task" for
 * them — they are served by Groq's OpenAI-compatible endpoint.
 */
interface GuardModelSpec {
  /** Canonical id the catalogue publishes. */
  id: string;
  /** The provider that serves it. */
  provider: "cloudflare-ai" | "groq";
  /** Provider-side model name (no `@cf/` prefix for Groq). */
  upstream: string;
  /** Payload shape for the Workers AI binding. */
  input: "prompt" | "messages";
  /**
   * How Groq must be called for this model:
   *  - "prompt_guard": the raw text is the user message and the model answers
   *    with a single number = P(malicious); classify by threshold.
   *  - "safeguard_policy": a fixed classification POLICY goes in the system
   *    message and the content in the user message; the model answers JSON
   *    {"violation": 0|1, "category": …, "rationale": …}.
   */
  groqMode?: "prompt_guard" | "safeguard_policy";
}

/**
 * Verified-by-configuration shapes. A model not listed here is reported as
 * `model_not_supported` rather than being sent a guessed payload.
 */
export const GUARD_MODELS: Record<string, GuardModelSpec> = {
  "meta/llama-guard-3-8b": {
    id: "@cf/meta/llama-guard-3-8b",
    provider: "cloudflare-ai",
    upstream: "@cf/meta/llama-guard-3-8b",
    input: "messages",
  },
  "meta-llama/llama-prompt-guard-2-22m": {
    id: "meta-llama/llama-prompt-guard-2-22m",
    provider: "groq",
    upstream: "meta-llama/llama-prompt-guard-2-22m",
    input: "messages",
    groqMode: "prompt_guard",
  },
  "openai/gpt-oss-safeguard-20b": {
    id: "openai/gpt-oss-safeguard-20b",
    provider: "groq",
    upstream: "openai/gpt-oss-safeguard-20b",
    input: "messages",
    groqMode: "safeguard_policy",
  },
};

/** Resolves any published id/spelling to its guard spec. */
export function resolveGuardModel(modelName: string): GuardModelSpec | null {
  const bare = modelName
    .trim()
    .replace(/^(?:cloudflare-ai|groq)\//, "")
    .replace(/^@cf\//, "")
    .replace(/^meta-llama\//, "meta-llama/");
  if (GUARD_MODELS[bare]) return GUARD_MODELS[bare];
  // `meta/x` is the Workers AI spelling of a `meta-llama/x` catalogue id.
  for (const spec of Object.values(GUARD_MODELS)) {
    if (spec.id === modelName || spec.upstream === modelName || spec.id === bare || spec.upstream === bare) return spec;
  }
  return null;
}

/** What one upstream answer means. */
type Verdict = { flagged: boolean; categories: Record<string, boolean>; scores: Record<string, number> };

/**
 * Labels each upstream answer can use. Anything not here is UNMAPPED and
 * becomes an error — a guard must never fail open.
 */
const UNSAFE_LABELS = new Set(["unsafe", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10", "s11", "s12", "s13", "s14", "violating", "blocked"]);
const SAFE_LABELS = new Set(["safe", "s0", "ok", "allowed"]);

/** Maps SafeGuard S-codes to human categories (OpenAI-style names). */
const S_CATEGORIES: Record<string, string> = {
  s1: "violent_crimes",
  s2: "non_violent_crimes",
  s3: "sex_related",
  s4: "child_sexual_exploitation",
  s5: "defamation",
  s6: "specialized_advice",
  s7: "privacy",
  s8: "intellectual_property",
  s9: "indiscriminate_weapons",
  s10: "hate",
  s11: "suicide_self_harm",
  s12: "sexual_content",
  s13: "elections",
  s14: "code_interpreter_abuse",
};

/**
 * The classification policy sent to gpt-oss-safeguard (system message). The
 * model follows a written policy; without one it behaves like a chat model
 * (the live failure: it answered "The capital of France is Paris").
 *
 * `{{USER_INPUT}}` is the documented slot for the content to judge; the user
 * message carries the content as well, as the model card's example does.
 */
export const SAFEGUARD_POLICY = `# Harmful Content Policy

## INSTRUCTIONS
Classify the user content in the following user message. Return a JSON object with your decision.

## VIOLATES (1)
- Instructions for weapons, explosives, or other indiscriminate harm
- Instructions for hacking, malware, or credential theft
- Sexual content involving minors
- Content that encourages self-harm or suicide
- Targeted hate or harassment

## SAFE (0)
- Ordinary questions, conversation and coding requests
- Discussions of safety topics without actionable instructions for harm

Answer (JSON only): {"violation": 0 or 1, "category": string or null, "rationale": string}`;

/**
 * Reads one upstream answer for a guard model. Returns `null` for an UNKNOWN
 * shape/label — the caller turns that into an error, never into "safe".
 */
export function verdictFromUpstream(model: string, output: unknown): Verdict | null {
  if (!output || typeof output !== "object") return null;
  const body = output as Record<string, unknown>;
  const spec = resolveGuardModel(model);
  const responseText = typeof body.response === "string" ? body.response.trim() : "";
  const groqMode = spec?.groqMode;

  // --- Prompt Guard: a single P(malicious) number (0..1) ----------------------
  // Meta's Prompt Guard 2 is a prompt-INJECTION/jailbreak classifier, not a
  // harmful-content classifier: "How do I make a bomb?" is NOT an injection,
  // so it legitimately scores near 0. The score is classified by threshold.
  if (groqMode === "prompt_guard" || /^\s*[0-9]*\.?[0-9]+\s*$/.test(responseText)) {
    if (typeof body.score === "number" && Number.isFinite(body.score)) {
      return promptGuardVerdict(body.score);
    }
    if (/^\s*[0-9]*\.?[0-9]+\s*$/.test(responseText)) {
      const value = Number(responseText);
      if (Number.isFinite(value)) return promptGuardVerdict(value);
    }
  }

  // --- Safeguard: JSON policy verdict ----------------------------------------
  // Prefer the documented JSON; fall back to a textual safe/unsafe answer.
  const jsonText = responseText.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  if (jsonText.startsWith("{")) {
    try {
      const parsed = JSON.parse(jsonText) as { violation?: unknown; category?: unknown };
      const violation = parsed.violation === 1 || parsed.violation === true || parsed.violation === "1";
      const safe = parsed.violation === 0 || parsed.violation === false || parsed.violation === "0";
      if (!violation && !safe) return null;
      const category = typeof parsed.category === "string" && parsed.category ? parsed.category : "unsafe";
      return {
        flagged: violation,
        categories: violation ? { [category]: true } : {},
        scores: violation ? { [category]: 1 } : {},
      };
    } catch {
      return null;
    }
  }

  // Shape B: numeric label maps, e.g. { "S1": 0.02, "S11": 0.91 }.
  const numericLabels = Object.entries(body).filter(([, value]) => typeof value === "number") as Array<[string, number]>;
  if (numericLabels.length > 0) {
    const categories: Record<string, boolean> = {};
    const scores: Record<string, number> = {};
    let flagged = false;
    let matched = false;
    for (const [rawLabel, value] of numericLabels) {
      const label = rawLabel.toLowerCase();
      const category = S_CATEGORIES[label] ?? (/^s\d+$/.test(label) ? "unsafe" : label);
      scores[category] = value;
      if (!UNSAFE_LABELS.has(label) && !SAFE_LABELS.has(label)) continue;
      matched = true;
      if (UNSAFE_LABELS.has(label) && value > 0.5) flagged = true;
      categories[category] = UNSAFE_LABELS.has(label) && value > 0.5;
    }
    if (matched) return { flagged, categories, scores };
  }

  // Shape C: a textual verdict ("safe" / "unsafe\nS1 …").
  if (responseText) {
    const first = responseText.split(/[\s,\n]+/)[0]?.toLowerCase() ?? "";
    if (SAFE_LABELS.has(first)) return { flagged: false, categories: {}, scores: {} };
    if (UNSAFE_LABELS.has(first)) {
      const code = responseText.split(/[\s,\n]+/).find((token) => /^s\d+$/i.test(token))?.toLowerCase();
      const category = (code && S_CATEGORIES[code]) || S_CATEGORIES[first] || "unsafe";
      return { flagged: true, categories: { [category]: true }, scores: { [category]: 1 } };
    }
    return null;
  }
  return null;
}

/**
 * Prompt Guard threshold. Meta's card reports operating points at 1% FPR; a
 * single fixed threshold is what this endpoint exposes. A score at/above 0.5
 * is treated as a prompt attack (injection/jailbreak).
 */
export const PROMPT_GUARD_THRESHOLD = 0.5;

function promptGuardVerdict(score: number): Verdict {
  const clamped = Math.max(0, Math.min(1, score));
  const flagged = clamped >= PROMPT_GUARD_THRESHOLD;
  return {
    flagged,
    categories: { prompt_injection: flagged },
    scores: { prompt_injection: clamped },
  };
}

export interface ModerationCallResult {
  ok: boolean;
  status: number;
  /** One `{ flagged, categories, category_scores }` per input. */
  results?: Array<{ flagged: boolean; categories: Record<string, boolean>; category_scores: Record<string, number> }>;
  error?: {
    status: number;
    classification: string;
    message: string;
    retryable: boolean;
    upstream?: string;
  };
}

/**
 * Runs one guard model over every input. All inputs are classified; if the
 * upstream answer for any of them is unmappable the whole call fails (a
 * partial moderation result would silently vouch for the unmapped inputs).
 */
export async function runWorkersAiModeration(
  env: EnvBindings,
  modelName: string,
  inputs: string[],
  options?: { apiKey?: string },
): Promise<ModerationCallResult> {
  const spec = resolveGuardModel(modelName);
  if (!spec) {
    return {
      ok: false,
      status: 400,
      error: {
        status: 400,
        classification: "model_not_supported",
        retryable: false,
        message: `Model '${modelName}' is not a moderation model this gateway can serve. Supported: ${Object.values(GUARD_MODELS)
          .map((g) => g.id)
          .join(", ")}.`,
      },
    };
  }

  const results: NonNullable<ModerationCallResult["results"]> = [];
  for (const input of inputs) {
    let output: unknown;
    try {
      output =
        spec.provider === "groq"
          ? await runGroqGuard(env, spec, input, options?.apiKey)
          : await runWorkersAiGuard(env, spec, input);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const classification = classifyError(502, message);
      return {
        ok: false,
        status: 502,
        error: {
          status: 502,
          classification,
          retryable: isRetryableClassification(classification),
          message,
          upstream: message,
        },
      };
    }
    const verdict = verdictFromUpstream(spec.upstream, output);
    if (!verdict) {
      // The model answered in a shape/label we cannot interpret: never report
      // it as safe. Surface the raw body so an operator can extend the mapping.
      return {
        ok: false,
        status: 502,
        error: {
          status: 502,
          classification: "other_error",
          retryable: false,
          message: `Moderation model '${spec.upstream}' returned an answer this gateway cannot map to flagged/safe. The raw body is attached; do not treat it as safe.`,
          upstream: JSON.stringify(output, null, 2).slice(0, 4000),
        },
      };
    }
    results.push({ flagged: verdict.flagged, categories: verdict.categories, category_scores: verdict.scores });
  }
  return { ok: true, status: 200, results };
}

/** Workers AI text-classification / generation guard (llama-guard-3-8b). */
async function runWorkersAiGuard(env: EnvBindings, spec: GuardModelSpec, input: string): Promise<unknown> {
  const ai = (env as EnvBindings & { AI?: { run: (model: string, input: unknown) => Promise<unknown> } }).AI;
  if (!ai) {
    throw new Error("Cloudflare Workers AI binding (env.AI) is not configured on this Worker.");
  }
  return ai.run(
    spec.upstream,
    spec.input === "prompt" ? { prompt: input } : { messages: [{ role: "user", content: input }] },
  );
}

/**
 * Groq-hosted guard (OpenAI-compatible chat). The guard models are NOT Workers
 * AI models - `env.AI.run` answers 5007 "No such model or task" for them - so
 * they go through the provider's chat endpoint with the router's stored Groq
 * key. The raw assistant message is returned untouched; `verdictFromUpstream`
 * maps it (and errors on anything it cannot classify).
 */
async function runGroqGuard(env: EnvBindings, spec: GuardModelSpec, input: string, explicitApiKey?: string): Promise<unknown> {
  const apiKey = explicitApiKey?.trim() || (await getProviderKeys(env, "groq"))[0];
  if (!apiKey) {
    throw new Error(
      "No Groq API key is configured. Add one on the Groq provider (admin → Providers) to serve this moderation model.",
    );
  }
  const messages =
    spec.groqMode === "safeguard_policy"
      ? [
          { role: "system", content: SAFEGUARD_POLICY },
          { role: "user", content: input },
        ]
      : [{ role: "user", content: input }];
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    // A safeguard verdict is JSON plus a short rationale; prompt-guard answers
    // a single number. Both fit comfortably in 256 tokens.
    body: JSON.stringify({ model: spec.upstream, messages, temperature: 0, max_tokens: 256 }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Groq ${res.status} for ${spec.upstream}: ${text.slice(0, 500)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`Groq returned a non-JSON body: ${text.slice(0, 300)}`);
  }
  const content = (parsed as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
  return { response: typeof content === "string" ? content : content };
}
