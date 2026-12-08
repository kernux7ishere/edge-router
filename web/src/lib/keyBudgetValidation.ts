/**
 * Pure validation for the Endpoint & Key create/edit form. The server must
 * validate too, but the UI should never offer to save a budget of `-5` that
 * would brick every request with a permanent 402.
 */

export interface KeyFormInput {
  rpm: string;
  dailyBudget: string;
  monthlyBudget: string;
}

// Copy lives here (not in i18n) so the rules stay pure; the page maps the
// returned `error` code to a translated message.
export const KEY_FORM_ERRORS = {
  rpm: "RPM limit must be a positive whole number.",
  budget: "Daily/monthly budget must be a positive number.",
  monthlyBelowDaily: "The monthly budget cannot be lower than the daily budget.",
} as const;

export type KeyFormError = keyof typeof KEY_FORM_ERRORS;

export type KeyFormResult =
  | {
      ok: true;
      rpmLimit?: number;
      dailyBudgetUsd?: number;
      monthlyBudgetUsd?: number;
    }
  | { ok: false; error: string; field: "rpm" | "budget"; code: KeyFormError };

const NUMERIC = /^\d+(?:\.\d+)?$/;

export function validateKeyForm(form: KeyFormInput): KeyFormResult {
  const rpmRaw = form.rpm.trim();
  const dailyRaw = form.dailyBudget.trim();
  const monthlyRaw = form.monthlyBudget.trim();

  let rpmLimit: number | undefined;
  if (rpmRaw) {
    const n = Number(rpmRaw);
    if (!NUMERIC.test(rpmRaw) || !Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      return { ok: false, error: KEY_FORM_ERRORS.rpm, field: "rpm", code: "rpm" };
    }
    rpmLimit = n;
  }

  const parseBudget = (raw: string): number | undefined | null => {
    if (!raw) return undefined;
    const n = Number(raw);
    if (!NUMERIC.test(raw) || !Number.isFinite(n) || n <= 0) return null;
    return n;
  };
  const dailyBudgetUsd = parseBudget(dailyRaw);
  if (dailyBudgetUsd === null) return { ok: false, error: KEY_FORM_ERRORS.budget, field: "budget", code: "budget" };
  const monthlyBudgetUsd = parseBudget(monthlyRaw);
  if (monthlyBudgetUsd === null) return { ok: false, error: KEY_FORM_ERRORS.budget, field: "budget", code: "budget" };

  if (dailyBudgetUsd !== undefined && monthlyBudgetUsd !== undefined && monthlyBudgetUsd < dailyBudgetUsd) {
    // Not fatal server-side, but a monthly cap below the daily cap is almost
    // always a typo, so refuse it with an explicit message.
    return { ok: false, error: KEY_FORM_ERRORS.monthlyBelowDaily, field: "budget", code: "monthlyBelowDaily" };
  }

  return { ok: true, rpmLimit, dailyBudgetUsd, monthlyBudgetUsd };
}
