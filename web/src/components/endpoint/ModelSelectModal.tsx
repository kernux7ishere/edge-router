import { useCallback, useMemo, useState } from "react";
import type { ComboConfig, ProviderItem } from "@web/lib/api";
import { isProviderConfigured } from "@web/lib/availableModels";
import { matchesSearch, parseSearchQuery } from "@web/lib/modelSearchFilter";
import { modelValueProviderIds, splitModelValue } from "@web/lib/modelValue";
import { addedValueSet, isValueSelected, partitionPickerItems, wildcardValueFor } from "@web/lib/modelPicker";
import Modal from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";

export interface SelectableModelItem {
  id: string;
  /** What the picker shows, e.g. `river-ai/deepseek-ai/DeepSeek-V4.1-Flash`. */
  name: string;
  /** Canonical stored value (provider/model), matched against allowlists. */
  value: string;
  providerId?: string;
}

export default function ModelSelectModal({
  isOpen,
  onClose,
  onSelect,
  onDeselect,
  onSelectBatch,
  onDeselectBatch,
  providers,
  combos,
  title = "Select Model",
  addedModelValues = [],
  closeOnSelect = false,
  allowProviderWildcard = true,
  expandProviderModels = false,
}: {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (item: SelectableModelItem) => void;
  onDeselect?: (item: SelectableModelItem) => void;
  onSelectBatch?: (items: SelectableModelItem[]) => void;
  onDeselectBatch?: (items: SelectableModelItem[]) => void;
  providers: ProviderItem[];
  combos: ComboConfig[];
  title?: string;
  addedModelValues?: string[];
  closeOnSelect?: boolean;
  allowProviderWildcard?: boolean;
  expandProviderModels?: boolean;
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);

  // Allowlists store the canonical `provider/model` value, so the added-set
  // holds full values (not the bare `.model`). Comparing the bare model id made
  // `river/*` impossible to toggle and the same bare id under two providers
  // collide. Also accept a bare model id that matches exactly one provider item
  // (legacy/hand-typed entries), which is normalized to its canonical value.
  const addedSet = useMemo(() => addedValueSet(addedModelValues), [addedModelValues]);

  const isAddedValue = (val: string) => isValueSelected(addedSet, val);

  /**
   * Canonical `provider/model` values an allowlist entry stands for. `river/*`
   * and `<bare id>` are both mapped to the canonical provider/model form when
   * exactly one provider serves that id; anything else is compared verbatim.
   */
  const canonicalAdded = useMemo(() => {
    const bareToCanonical = new Map<string, string[]>();
    for (const p of providers) {
      for (const m of p.models || []) {
        const bare = m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m;
        const canonical = `${p.id}/${bare}`;
        bareToCanonical.set(canonical.toLowerCase(), [canonical]);
        const list = bareToCanonical.get(bare.toLowerCase()) || [];
        list.push(canonical);
        bareToCanonical.set(bare.toLowerCase(), list);
      }
    }
    for (const c of combos) bareToCanonical.set(c.id.toLowerCase(), [c.id]);
    const out = new Set<string>();
    for (const raw of addedModelValues) {
      const value = (raw || "").trim();
      if (!value) continue;
      const lower = value.toLowerCase();
      if (lower.endsWith("/*")) {
        const provider = value.slice(0, -2).trim();
        // Wildcard: select every model under that provider.
        for (const p of providers) {
          if (p.id.toLowerCase() !== provider.toLowerCase()) continue;
          for (const m of p.models || []) {
            const bare = m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m;
            out.add(`${p.id}/${bare}`.toLowerCase());
          }
        }
        continue;
      }
      const exact = bareToCanonical.get(lower);
      if (exact && exact.length === 1) {
        out.add(exact[0].toLowerCase());
        continue;
      }
      out.add(lower);
    }
    return out;
  }, [addedModelValues, providers, combos]);

  const isItemAdded = useCallback(
    (providerId: string, bare: string) =>
      isValueSelected(addedSet, `${providerId}/${bare}`) ||
      canonicalAdded.has(`${providerId}/${bare}`.toLowerCase()),
    [addedSet, canonicalAdded]
  );

  const enabledCombos = useMemo(
    () => combos.filter((c) => c.enabled !== false),
    [combos]
  );

  /**
   * Every value an allowlist entry stands for, canonical form: combos by id,
   * models as `provider/model`, wildcards as `provider/*`.
   */
  const combinedAddedSet = useMemo(() => {
    const set = new Set<string>(canonicalAdded);
    for (const v of addedValueSet(addedModelValues)) set.add(v);
    return set;
  }, [canonicalAdded, addedModelValues]);

  const filteredCombos = useMemo(() => {
    if (parsedQuery.isEmpty) return enabledCombos;
    return enabledCombos.filter((c) =>
      matchesSearch({ id: c.id, name: c.name, value: c.id }, parsedQuery)
    );
  }, [enabledCombos, parsedQuery]);

  const providerIds = useMemo(
    () => modelValueProviderIds(providers, combos),
    [providers, combos]
  );

  /**
   * Display label for a model button. The stored value is the bare model id,
   * so show the namespaced id (`provider/model`) whenever the client needs it
   * to tell two providers apart, i.e. when the same bare id is also served by
   * another provider or is ambiguous by itself.
   */
  const displayLabel = (providerId: string, model: string, bareCount: number) => {
    if (bareCount > 1) return `${providerId}/${model}`;
    const parts = splitModelValue(model, providers, combos);
    if (parts.providerId) return `${providerId}/${model}`;
    if (providerIds.includes(model.trim().toLowerCase())) return `${providerId}/${model}`;
    return model;
  };

  const groupedProviders = useMemo(() => {
    const active = providers.filter(isProviderConfigured);
    const sorted = active.toSorted((a, b) => a.name.localeCompare(b.name));

    const bareCounts = new Map<string, number>();
    for (const p of sorted) {
      for (const m of p.models || []) {
        const key = m.toLowerCase();
        bareCounts.set(key, (bareCounts.get(key) || 0) + 1);
      }
    }

    return sorted
      .map((p) => {
        const items: SelectableModelItem[] = (p.models || []).map((m) => {
          const bare = m.startsWith(`${p.id}/`) ? m.slice(p.id.length + 1) : m;
          return {
            id: bare,
            name: displayLabel(p.id, bare, bareCounts.get(m.toLowerCase()) || 0),
            // Canonical stored value: `provider/model`. Two providers serving
            // the same bare id must stay distinct rows.
            value: `${p.id}/${bare}`,
            providerId: p.id,
          };
        });

        let filteredItems = items;
        if (!parsedQuery.isEmpty) {
          const providerMatches =
            matchesSearch(p.name, parsedQuery) ||
            matchesSearch(p.id, parsedQuery) ||
            (allowProviderWildcard && matchesSearch(`${p.id}/*`, parsedQuery));

          filteredItems = items.filter((item) => {
            if (matchesSearch(item, parsedQuery)) return true;
            if (providerMatches) {
              if (parsedQuery.negativeTerms.length > 0) {
                return matchesSearch(item, { ...parsedQuery, positiveTerms: [] });
              }
              return true;
            }
            return false;
          });
        }

        const { added, rest } = partitionPickerItems(
          filteredItems,
          new Set(
            filteredItems
              .filter((item) => isItemAdded(p.id, item.id))
              .map((item) => item.value.toLowerCase()),
          ),
        );

        return {
          provider: p,
          models: [
            ...added.sort((a, b) => a.name.localeCompare(b.name)),
            ...rest.sort((a, b) => a.name.localeCompare(b.name)),
          ],
        };
      })
      .filter((g) => g.models.length > 0);
  }, [providers, parsedQuery, allowProviderWildcard, addedSet, canonicalAdded, combos, providerIds]);

  const isModelAdded = useCallback(
    (m: SelectableModelItem) => isItemAdded(m.providerId || "", m.id),
    [addedSet, canonicalAdded]
  );

  const visibleModels = useMemo(
    () => groupedProviders.flatMap((g) => g.models),
    [groupedProviders]
  );

  const visibleUnadded = useMemo(
    () => visibleModels.filter((m) => !isModelAdded(m)),
    [visibleModels, isModelAdded]
  );

  const visibleAdded = useMemo(
    () => visibleModels.filter((m) => isModelAdded(m)),
    [visibleModels, isModelAdded]
  );

  const handleToggleItem = (item: SelectableModelItem) => {
    // `item.value` is the canonical value for models (`provider/model`), the
    // combo id for combos and `provider/*` for a provider wildcard.
    if (isAddedValue(item.value) || (item.providerId && isModelAdded(item))) {
      // The item's canonical form may not equal the stored entry (legacy
      // casing / bare id); hand the parent the provider so it can drop it too.
      onDeselect?.(item);
    } else {
      onSelect(item);
    }
    if (closeOnSelect) {
      setSearchQuery("");
      onClose();
    }
  };

  const handleSelectAllVisible = () => {
    if (visibleUnadded.length === 0) return;
    if (onSelectBatch) onSelectBatch(visibleUnadded);
    else visibleUnadded.forEach((m) => onSelect(m));
  };

  const handleDeselectAllVisible = () => {
    if (visibleAdded.length === 0) return;
    if (onDeselectBatch) onDeselectBatch(visibleAdded);
    else if (onDeselect) visibleAdded.forEach((m) => onDeselect(m));
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => {
        setSearchQuery("");
        onClose();
      }}
      title={title}
      size="lg"
    >
      {/* Info bar */}
      <div className="flex items-center gap-2 mb-3 px-2.5 py-2 bg-primary/8 border border-primary/20 rounded-lg text-xs text-text-muted">
        <span className="material-symbols-outlined text-primary shrink-0 text-[15px]">info</span>
        <span>
          {allowProviderWildcard
            ? "Click to add/remove a model, or click a provider name for wildcard (e.g. gemini/*). Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."
            : expandProviderModels
              ? "Click to add/remove a model, or click a provider name to select all models of that provider. Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."
              : "Click to add, click again to remove. Search supports exclusions (e.g. claude -haiku) and RegEx (/pattern/)."}
        </span>
      </div>

      {/* Search & batch actions */}
      <div className="mb-3 space-y-2">
        <div className="relative">
          <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px]">
            search
          </span>
          <input
            type="text"
            placeholder="Search models (e.g. gemini -pro, groq/*, /regex/)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-8 pr-20 py-2 bg-surface-2 border border-border-subtle rounded-[10px] text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {parsedQuery.isRegex && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary font-mono font-medium">
                regex
              </span>
            )}
            {parsedQuery.negativeTerms.length > 0 && !parsedQuery.isRegex && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-500 font-mono font-medium">
                !exclude
              </span>
            )}
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="text-text-muted hover:text-text-main cursor-pointer p-0.5 rounded"
                title="Clear search"
              >
                <span className="material-symbols-outlined text-[14px] leading-none">close</span>
              </button>
            )}
          </div>
        </div>

        {!closeOnSelect && visibleModels.length > 0 && (
          <div className="flex items-center justify-between px-1 text-[11px] text-text-muted">
            <span className="flex items-center gap-1.5">
              <span>{visibleModels.length} models</span>
              {addedModelValues.length > 0 && (
                <span className="text-primary font-medium">({addedModelValues.length} selected)</span>
              )}
            </span>
            <div className="flex items-center gap-1.5">
              {visibleUnadded.length > 0 && (
                <button
                  type="button"
                  onClick={handleSelectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-primary/10 text-primary hover:bg-primary/20 transition-colors cursor-pointer"
                >
                  Select All ({visibleUnadded.length})
                </button>
              )}
              {visibleAdded.length > 0 && (
                <button
                  type="button"
                  onClick={handleDeselectAllVisible}
                  className="px-2 py-0.5 rounded text-[11px] font-medium bg-surface-2 text-text-muted hover:text-text-main hover:bg-surface-3 transition-colors cursor-pointer"
                >
                  Deselect All ({visibleAdded.length})
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Combos & Provider Models */}
      <div className="max-h-[380px] overflow-y-auto custom-scrollbar space-y-4 pr-1">
        {filteredCombos.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5 z-10">
              <span className="material-symbols-outlined text-primary text-[15px]">layers</span>
              <span className="text-xs font-semibold text-primary">Combos</span>
              <span className="text-[10px] text-text-muted">({filteredCombos.length})</span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {filteredCombos.map((combo) => {
                const selected = isValueSelected(combinedAddedSet, combo.id);
                return (
                  <button
                    key={combo.id}
                    type="button"
                    onClick={() =>
                      handleToggleItem({ id: combo.id, name: combo.id, value: combo.id })
                    }
                    className={`px-2.5 py-1 rounded-xl text-xs font-medium transition-all border cursor-pointer flex items-center gap-1 ${
                      selected
                        ? "bg-primary border-primary text-white hover:bg-primary-hover"
                        : "bg-surface border-border text-text-main hover:border-primary/50 hover:bg-primary/5"
                    }`}
                  >
                    {selected && (
                      <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                    )}
                    <span>{combo.id}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {groupedProviders.map(({ provider, models }) => {
          const wildcardValue = wildcardValueFor(provider.id);
          // The wildcard is stored verbatim (`river/*`), so compare the full
          // value, not the bare `.model` part — that could never match.
          const isWildcardAdded =
            allowProviderWildcard && (isAddedValue(wildcardValue) || isValueSelected(combinedAddedSet, wildcardValue));

          return (
            <div key={provider.id}>
              <div className="flex items-center gap-1.5 mb-1.5 sticky top-0 bg-surface py-0.5 z-10">
                <ProviderIcon providerId={provider.id} size={16} />
                {allowProviderWildcard ? (
                  <button
                    type="button"
                    onClick={() =>
                      handleToggleItem({
                        id: wildcardValue,
                        name: wildcardValue,
                        value: wildcardValue,
                        providerId: provider.id,
                      })
                    }
                    title={
                      isWildcardAdded
                        ? `Remove wildcard ${wildcardValue}`
                        : `Allow all models from ${provider.name} (${wildcardValue})`
                    }
                    className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium transition-all cursor-pointer border ${
                      isWildcardAdded
                        ? "bg-primary text-white border-primary hover:bg-primary-hover"
                        : "text-primary border-transparent hover:bg-primary/10 hover:border-primary/20"
                    }`}
                  >
                    {isWildcardAdded && (
                      <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                    )}
                    <span>{provider.name}</span>
                    <span
                      className={`text-[10px] font-mono px-1 py-0.2 rounded ${
                        isWildcardAdded
                          ? "bg-white/20 text-white"
                          : "text-text-muted bg-surface-2 border border-border-subtle"
                      }`}
                    >
                      {wildcardValue}
                    </span>
                  </button>
                ) : expandProviderModels ? (
                  (() => {
                    const allSelected = models.length > 0 && models.every((m) => isAddedValue(m.value));
                    const handleToggleProviderAll = () => {
                      if (allSelected) {
                        if (onDeselectBatch) onDeselectBatch(models);
                        else if (onDeselect) models.forEach((m) => onDeselect(m));
                      } else {
                        const toAdd = models.filter((m) => !isAddedValue(m.value));
                        if (onSelectBatch) onSelectBatch(toAdd);
                        else toAdd.forEach((m) => onSelect(m));
                      }
                    };
                    return (
                      <button
                        type="button"
                        onClick={handleToggleProviderAll}
                        title={
                          allSelected
                            ? `Remove all ${models.length} models from ${provider.name}`
                            : `Add all ${models.length} models from ${provider.name}`
                        }
                        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium transition-all cursor-pointer border ${
                          allSelected
                            ? "bg-primary text-white border-primary hover:bg-primary-hover"
                            : "text-primary border-transparent hover:bg-primary/10 hover:border-primary/20"
                        }`}
                      >
                        {allSelected && (
                          <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                        )}
                        <span>{provider.name}</span>
                        <span
                          className={`text-[10px] px-1 py-0.2 rounded ${
                            allSelected
                              ? "bg-white/20 text-white"
                              : "text-text-muted bg-surface-2 border border-border-subtle"
                          }`}
                        >
                          {allSelected ? "all selected" : "select all"}
                        </span>
                      </button>
                    );
                  })()
                ) : (
                  <span className="text-xs font-semibold text-primary">{provider.name}</span>
                )}
                <span className="text-[10px] text-text-muted">({models.length})</span>
              </div>

              <div className="flex flex-wrap gap-1.5">
                {models.map((model) => {
                  const selected = isAddedValue(model.value);
                  return (
                    <button
                      key={model.value}
                      type="button"
                      onClick={() => handleToggleItem(model)}
                      className={`px-2.5 py-1 rounded-xl text-xs font-medium transition-all border cursor-pointer flex items-center gap-1 ${
                        selected
                          ? "bg-primary border-primary text-white hover:bg-primary-hover"
                          : "bg-surface border-border text-text-main hover:border-primary/50 hover:bg-primary/5"
                      }`}
                    >
                      {selected && (
                        <span className="material-symbols-outlined leading-none text-[12px]">check</span>
                      )}
                      <span className="font-mono">{model.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}

        {groupedProviders.length === 0 && filteredCombos.length === 0 && (
          <div className="text-center py-6 text-text-muted">
            <span className="material-symbols-outlined text-2xl mb-1 block">search_off</span>
            <p className="text-xs">No models found</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
