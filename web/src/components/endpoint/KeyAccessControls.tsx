import { useState } from "react";
import type { ComboConfig, ProviderItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import Toggle from "@web/components/ui/Toggle";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import ModelSelectModal, { type SelectableModelItem } from "./ModelSelectModal";

function splitModelValue(value: string): { label: string; path: string } {
  const trimmed = (value || "").trim();
  if (trimmed.endsWith("/*")) {
    return { label: "*", path: trimmed.slice(0, -2) };
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0) return { label: trimmed, path: trimmed };
  return { label: trimmed.slice(slash + 1) || trimmed, path: trimmed.slice(0, slash) };
}

export default function KeyAccessControls({
  keyName,
  restricted,
  allowedModels,
  providers,
  combos,
  onChange,
}: {
  keyName: string;
  restricted: boolean;
  allowedModels: string[];
  providers: ProviderItem[];
  combos: ComboConfig[];
  onChange: (next: { restricted: boolean; allowedModels: string[] }) => void;
}) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);

  const allow = restricted
    ? (allowedModels || []).filter((entry) => entry && entry !== "*")
    : [];

  const setAllow = (nextAllow: string[]) => {
    onChange({ restricted: true, allowedModels: nextAllow });
  };

  const addItem = (item: SelectableModelItem) => {
    const val = item.value?.trim();
    if (!val) return;
    if (allow.some((e) => e.toLowerCase() === val.toLowerCase())) return;
    setAllow([...allow, val]);
  };

  const removeValue = (val: string) => {
    setAllow(allow.filter((e) => e.toLowerCase() !== val.toLowerCase()));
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
              onChange({ restricted: true, allowedModels: allow });
            } else {
              onChange({ restricted: false, allowedModels: ["*"] });
            }
          }}
        />
      </div>

      {!restricted ? (
        <p className="text-xs text-text-muted">{t("endpoint.unrestrictedHint")}</p>
      ) : (
        <div className="p-3 rounded-xl bg-surface-2/60 border border-border-subtle flex flex-wrap items-center gap-1.5">
          {allow.length === 0 && (
            <span className="text-xs text-amber-600 dark:text-amber-400 w-full mb-1">
              {t("endpoint.noAllowedModels")}
            </span>
          )}
          {allow.map((entry) => {
          const { label, path } = splitModelValue(entry);
          const combo = combos.find((c) => c.id === entry);
          return (
            <span
              key={entry}
              className="inline-flex min-w-0 items-center gap-1 rounded-full border border-border-subtle bg-surface px-2 py-0.5 text-xs text-text-main"
              title={entry}
            >
              <ProviderIcon providerId={combo ? "combo" : path} size={14} className="shrink-0" />
              <span className="min-w-0 truncate font-mono">{label}</span>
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
      )}

      {pickerOpen && (
        <ModelSelectModal
          isOpen={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={addItem}
          onDeselect={(item) => removeValue(item.value)}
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
