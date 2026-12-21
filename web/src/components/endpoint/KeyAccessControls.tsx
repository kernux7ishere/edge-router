import { useId, useState } from "react";
import type { ComboConfig, ProviderItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { splitModelValue } from "@web/lib/modelValue";
import Toggle from "@web/components/ui/Toggle";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import ModelSelectModal, { type SelectableModelItem } from "./ModelSelectModal";

export default function KeyAccessControls({
  keyName,
  restricted,
  allowUtilityEndpoints = false,
  allowedModels,
  providers,
  combos,
  unknownModels = [],
  onChange,
}: {
  keyName: string;
  restricted: boolean;
  allowUtilityEndpoints?: boolean;
  allowedModels: string[];
  providers: ProviderItem[];
  combos: ComboConfig[];
  /** Allowlist entries that match no known model (flagged, never dropped). */
  unknownModels?: string[];
  onChange: (next: {
    restricted: boolean;
    allowUtilityEndpoints: boolean;
    allowedModels: string[];
  }) => void;
}) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  const utilitySwitchId = useId();

  const allow = restricted
    ? (allowedModels || []).filter((entry) => entry && entry !== "*")
    : [];

  const setAllow = (nextAllow: string[]) => {
    onChange({ restricted: true, allowUtilityEndpoints, allowedModels: nextAllow });
  };

  const addItem = (item: SelectableModelItem) => {
    const val = item.value?.trim();
    if (!val) return;
    if (allow.some((e) => e.toLowerCase() === val.toLowerCase())) return;
    setAllow([...allow, val]);
  };

  // Entries that match no known model/combo are flagged, never dropped: the
  // admin may be allow-listing a model that is not registered yet. The parent
  // computes the list so every place that shows a key agrees on it.
  const unknownSet = new Set((unknownModels || []).map((e) => e.toLowerCase()));

  const removeValue = (val: string) => {
    setAllow(allow.filter((e) => e.toLowerCase() !== val.toLowerCase()));
  };

  /**
   * Picker deselect for a model row: remove the canonical `provider/model`
   * entry, plus a legacy bare-id entry when exactly one provider serves it
   * (older allowlists stored the bare model id).
   */
  const removePickedItem = (item: SelectableModelItem) => {
    const providerId = item.providerId;
    if (!providerId) {
      removeValue(item.value);
      return;
    }
    const canonical = `${providerId}/${item.id}`.toLowerCase();
    const bare = item.id.toLowerCase();
    // A legacy bare-id entry can only be dropped unambiguously when no other
    // provider serves the same bare model id (it would be a different model).
    const bareEntryIsAmbiguous = providers.some(
      (p) =>
        p.id.toLowerCase() !== providerId.toLowerCase() &&
        (p.models || []).some(
          (m) => (m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m).toLowerCase() === bare
        )
    );
    const drop = new Set([canonical]);
    if (!bareEntryIsAmbiguous) drop.add(bare);
    setAllow(allow.filter((e) => !drop.has(e.toLowerCase())));
  };

  const addBatch = (items: SelectableModelItem[]) => {
    const existing = new Set(allow.map((e) => e.toLowerCase()));
    const next = [...allow];
    for (const item of items) {
      const val = item.value?.trim();
      if (val && !existing.has(val.toLowerCase())) {
        existing.add(val.toLowerCase());
        next.push(val);
      }
    }
    setAllow(next);
  };

  const removeBatch = (items: SelectableModelItem[]) => {
    const toRemove = new Set(items.map((i) => i.value.toLowerCase()));
    setAllow(allow.filter((e) => !toRemove.has(e.toLowerCase())));
  };

  return (
    <div className="pt-3 border-t border-border-subtle flex flex-col gap-2.5">
      <div className="flex items-center justify-between gap-3">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">
          {t("endpoint.modelAccess")}
        </span>
        <Toggle
          size="sm"
          checked={restricted}
          label={t("endpoint.restrictAccess")}
          onChange={(checked) => {
            if (checked) {
              onChange({ restricted: true, allowUtilityEndpoints, allowedModels: allow });
            } else {
              onChange({ restricted: false, allowUtilityEndpoints: false, allowedModels: ["*"] });
            }
          }}
        />
      </div>

      {!restricted ? (
        <p className="text-xs text-text-muted">{t("endpoint.unrestrictedHint")}</p>
      ) : (
        <>
        <div className="flex items-start justify-between gap-3 rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5">
          <label
            htmlFor={utilitySwitchId}
            className="flex flex-col gap-0.5 cursor-pointer select-none min-w-0"
          >
            <span className="text-xs font-medium text-text-main">
              Allow non-chat utility endpoints
            </span>
            <span className="text-[11px] leading-snug text-text-muted">
              Permit /v1/search, /v1/web/fetch, /v1/embeddings, /v1/rerank, /v1/decisions, and
              /v1/moderations. Chat remains restricted to the models below.
            </span>
          </label>
          <input
            id={utilitySwitchId}
            type="checkbox"
            role="switch"
            aria-checked={allowUtilityEndpoints}
            checked={allowUtilityEndpoints}
            onChange={(e) =>
              onChange({
                restricted: true,
                allowUtilityEndpoints: e.target.checked,
                allowedModels: allow,
              })
            }
            {...({ switch: "" } as Record<string, string>)}
            className="mt-0.5 h-5 w-9 shrink-0 cursor-pointer rounded-full accent-[var(--color-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
          />
        </div>
        <div className="p-3 rounded-xl bg-surface-2/60 border border-border-subtle flex flex-wrap items-center gap-1.5">
          {unknownModels && unknownModels.length > 0 && (
            <span className="text-xs text-amber-600 dark:text-amber-400 w-full mb-1">
              {unknownModels.length} {t("endpoint.unknownAllowedModel")}: {unknownModels.join(", ")}
            </span>
          )}
          {allow.length === 0 && (
            <span className="text-xs text-amber-600 dark:text-amber-400 w-full mb-1">
              {t("endpoint.noAllowedModels")}
            </span>
          )}
          {allow.map((entry) => {
          const { providerId, model, isWildcard, isCombo } = splitModelValue(entry, providers, combos);
          // Chips show the full canonical id (`provider/model`), the id the
          // client must send, not the prefix-stripped model name.
          const label = isWildcard
            ? `${providerId || model}/*`
            : providerId
              ? `${providerId}/${model}`
              : model;
          const isUnknown = unknownSet.has(entry.toLowerCase());
          return (
            <span
              key={entry}
              className={`inline-flex min-w-0 items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${
                isUnknown
                  ? "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : "border-border-subtle bg-surface text-text-main"
              }`}
              title={isUnknown ? `${entry} — ${t("endpoint.unknownAllowedModel")}` : entry}
            >
              <ProviderIcon
                providerId={isCombo ? "combo" : providerId || model}
                size={14}
                className="shrink-0"
              />
              <span className="min-w-0 truncate font-mono">{label}</span>
              {isUnknown && (
                <span className="material-symbols-outlined text-[12px] shrink-0">help</span>
              )}
              <button
                type="button"
                onClick={() => removeValue(entry)}
                className="rounded text-text-muted hover:text-red-500 cursor-pointer"
                title={`Remove ${entry}`}
                aria-label={`Remove ${entry}`}
              >
                <span className="material-symbols-outlined leading-none text-[13px]">close</span>
              </button>
            </span>
          );
        })}
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="inline-flex items-center gap-0.5 rounded-xl border border-dashed border-border px-2.5 py-0.5 text-xs font-medium text-primary hover:border-primary/50 hover:bg-primary/5 transition-colors cursor-pointer"
          >
            <span className="material-symbols-outlined leading-none text-[14px]">add</span>
            <span>{t("endpoint.addComboOrModel")}</span>
          </button>
        </div>
        </>
      )}

      {pickerOpen && (
        <ModelSelectModal
          isOpen={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={addItem}
          onDeselect={(item) => removePickedItem(item)}
          onSelectBatch={addBatch}
          onDeselectBatch={removeBatch}
          providers={providers}
          combos={combos}
          title={`Allowed for "${keyName || "API Key"}"`}
          addedModelValues={allow}
          closeOnSelect={false}
          allowProviderWildcard
        />
      )}
    </div>
  );
}
