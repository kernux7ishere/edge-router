import type { ComboTarget, ProviderItem } from "./api";
import { deadProviderIds, hasUsableCredential } from "./credentialHealth";

/**
 * Providers a combo target can be added for. The model field is free text, so
 * a keyed provider with no catalogued models is still usable (P1-14) — unlike
 * `isProviderConfigured`, which requires at least one enabled model.
 */
export function comboProviderChoices(providers: ProviderItem[]): ProviderItem[] {
  return providers.filter((provider) => provider.enabled && hasUsableCredential(provider));
}

export interface ComboTargetIssue {
  /** Provider missing or has no usable credential: the step will fail. */
  dead: boolean;
  /** Provider has models and the target's model is not among them. */
  unknownModel: boolean;
  /**
   * Provider has no known models at all, so the model id cannot be checked
   * either way (P1-15): reported as unverified instead of silently passing.
   */
  unverifiable: boolean;
}

export function comboIssuesFor(
  providers: ProviderItem[],
  targets: ComboTarget[],
  dead: Set<string> = deadProviderIds(providers),
): ComboTargetIssue[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]));
  return targets.map((target) => {
    const provider = byId.get(target.provider);
    const isDead = !provider || dead.has(target.provider);
    const models = [...(provider?.models || []), ...(provider?.allModels || [])];
    const modelKnown = models.includes(target.model);
    const unverifiable = Boolean(provider) && models.length === 0;
    const unknownModel = Boolean(provider) && !modelKnown && !unverifiable;
    return { dead: isDead, unknownModel, unverifiable };
  });
}

/** True when the step is worth flagging before save (warning, not a block). */
export function hasComboIssue(issue: ComboTargetIssue | undefined): boolean {
  return Boolean(issue && (issue.dead || issue.unknownModel || issue.unverifiable));
}
