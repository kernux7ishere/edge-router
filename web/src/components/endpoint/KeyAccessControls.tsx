import { useState } from "react";
import type { ComboConfig, ProviderItem, VirtualKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import Toggle from "@web/components/ui/Toggle";
import ModelSelectModal, { type SelectableModelItem } from "./ModelSelectModal";

export default function KeyAccessControls({
  apiKey,
  providers,
  combos,
  onChange,
  onRequestRestrict,
}: {
  apiKey: VirtualKeyItem;
  providers: ProviderItem[];
  combos: ComboConfig[];
  onChange: (next: { restricted: boolean; allowedModels: string[] }) => void;
  onRequestRestrict: () => void;
}) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);

  const restricted =
    typeof apiKey.restricted === "boolean"
      ? apiKey.restricted
      : Boolean(apiKey.allowedModels?.length && !apiKey.allowedModels.includes("*"));

  const allow = restricted
    ? (apiKey.allowedModels || []).filter((entry) => entry && entry !== "*")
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
    <div className="mt-2.5">
      <Toggle
        size="sm"
        checked={restricted}
        label={t("endpoint.restrictAccess")}
        onChange={(checked) => {
          if (checked) {
            onRequestRestrict();
          } else {
            onChange({ restricted: false, allowedModels: ["*"] });
          }
        }}
      />

      {restricted && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {allow.length === 0 && (
            <span className="text-xs text-amber-600 dark:text-amber-400">
              {t("endpoint.noAllowedModels")}
            </span>
          )}
          {allow.map((entry) => (
            <span
              key={entry}
              className="inline-flex items-center gap-1 rounded-xl border border-primary/30 bg-primary/10 px-2 py-0.5 font-mono text-xs text-text-main"
            >
              {entry}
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
          ))}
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
          title={`Allowed for "${apiKey.name}"`}
          addedModelValues={allow}
          closeOnSelect={false}
          allowProviderWildcard
        />
      )}
    </div>
  );
}
