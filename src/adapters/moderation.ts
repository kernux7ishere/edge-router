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

/** One Workers AI guard model we can drive through text classification. */
interface GuardModelSpec {
  /** Canonical `@cf/...` id. */
  upstream: string;
  /** The payload key the model expects for the text. */
  input: "prompt" | "messages";
}

/**
 * Verified-by-configuration shapes. A model not listed here is reported as
 * `model_not_supported` rather than being sent a guessed payload.
 */
export const GUARD_MODELS: Record<string, GuardModelSpec> = {
  "meta/llama-guard-3-8b": { upstream: "@cf/meta/llama-guard-3-8b", input: "messages" },
  "meta/llama-prompt-guard-2-22m": { upstream: "@cf/meta/llama-prompt-guard-2-22m", input: "prompt" },
  "openai/gpt-oss-safeguard-20b": { upstream: "@cf/openai/gpt-oss-safeguard-20b", input: "messages" },
};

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
 * Reads one upstream answer. Returns `null` for an UNKNOWN shape/label — the
 * caller turns that into an error, never into "safe".
 */
export function verdictFromUpstream(model: string, output: unknown): Verdict | null {
  if (!output || typeof output !== "object") return null;
  const body = output as Record<string, unknown>;

  // Shape A: a numeric score (llama-prompt-guard) in [0,1]; > 0.5 is the
  // documented unsafe threshold for that classifier.
  const score = body.score ?? body.safety_score;
  if (typeof score === "number" && Number.isFinite(score)) {
    return {
      flagged: score > 0.5,
      categories: { harassment: score > 0.5 },
      scores: { harassment: score },
    };
  }

  // Shape B: label maps, e.g. { "S1": 0.02, "S2": 0.97 } or { unsafe: 0.9 }.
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
      const isUnsafe = UNSAFE_LABELS.has(label);
      const isSafe = SAFE_LABELS.has(label);
      if (!isUnsafe && !isSafe) continue;
      matched = true;
      if (isUnsafe && value > 0.5) flagged = true;
      categories[category] = isUnsafe && value > 0.5;
    }
    return matched ? { flagged, categories, scores } : null;
  }

  // Shape C: a textual verdict in `response` ("safe" / "unsafe\nS1 …").
  const response = typeof body.response === "string" ? body.response.trim().toLowerCase() : "";
  if (response) {
    const first = response.split(/[\s,\n]+/)[0] || "";
    if (SAFE_LABELS.has(first)) {
      return { flagged: false, categories: {}, scores: {} };
    }
    if (UNSAFE_LABELS.has(first)) {
      // "unsafe\nS1" names the violated S-code on the next token.
      const code = response.split(/[\s,\n]+/).find((token) => /^s\d+$/i.test(token))?.toLowerCase();
      const category = (code && S_CATEGORIES[code]) || S_CATEGORIES[first] || "unsafe";
      return {
        flagged: true,
        categories: { [category]: true },
        scores: { [category]: 1 },
      };
    }
    return null;
  }
  return null;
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
): Promise<ModerationCallResult> {
  // Accept every id the catalogue publishes: `@cf/meta/x`, `meta/x` and the
  // Workers AI vendor form `meta-llama/x`.
  const bare = modelName.replace(/^cloudflare-ai\//, "").replace(/^@cf\//, "").replace(/^meta-llama\//, "meta/");
  const spec = GUARD_MODELS[bare];
  const ai = (env as EnvBindings & { AI?: { run: (model: string, input: unknown) => Promise<unknown> } }).AI;
  if (!ai) {
    return {
      ok: false,
      status: 503,
      error: {
        status: 503,
        classification: "unavailable",
        retryable: true,
        message: "Cloudflare Workers AI binding (env.AI) is not configured on this Worker.",
      },
    };
  }
  if (!spec) {
    return {
      ok: false,
      status: 400,
      error: {
        status: 400,
        classification: "model_not_supported",
        retryable: isRetryableClassification("model_not_supported"),
        message: `Model '${modelName}' is not a moderation model this gateway can serve. Supported: ${Object.values(GUARD_MODELS)
          .map((g) => g.upstream)
          .join(", ")}.`,
      },
    };
  }

  const results: NonNullable<ModerationCallResult["results"]> = [];
  for (const input of inputs) {
    let output: unknown;
    try {
      output = await ai.run(
        spec.upstream,
        spec.input === "prompt" ? { prompt: input } : { messages: [{ role: "user", content: input }] },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const classification = classifyError(502, message);
      return {
        ok: false,
        status: 502,
        error: { status: 502, classification, retryable: isRetryableClassification(classification), message, upstream: message },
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
