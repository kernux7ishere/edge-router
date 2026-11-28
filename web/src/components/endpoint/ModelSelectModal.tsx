import { useMemo, useState } from "react";
import type { ComboConfig, ProviderItem } from "@web/lib/api";
import { matchesSearch, parseSearchQuery } from "@web/lib/modelSearchFilter";
import Modal from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";

export interface SelectableModelItem {
  id: string;
  name: string;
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
}) {
  const [searchQuery, setSearchQuery] = useState("");
  const parsedQuery = useMemo(() => parseSearchQuery(searchQuery), [searchQuery]);

  const addedSet = useMemo(
    () => new Set(addedModelValues.map((v) => v.toLowerCase())),
    [addedModelValues]
  );

  const isAddedValue = (val: string) => addedSet.has(val.toLowerCase());

  const enabledCombos = useMemo(
    () => combos.filter((c) => c.enabled !== false),
    [combos]
  );

  const filteredCombos = useMemo(() => {
    if (parsedQuery.isEmpty) return enabledCombos;
    return enabledCombos.filter((c) =>
      matchesSearch({ id: c.id, name: c.name, value: c.id }, parsedQuery)
    );
  }, [enabledCombos, parsedQuery]);

  const groupedProviders = useMemo(() => {
    const active = providers.filter((p) => p.enabled && (p.models?.length || 0) > 0);
    const sorted = [...active].sort((a, b) => {
      const aConfigured =
        a.keyCount > 0 || a.id === "cloudflare-ai" || a.id === "pollinations" ? 0 : 1;
      const bConfigured =
        b.keyCount > 0 || b.id === "cloudflare-ai" || b.id === "pollinations" ? 0 : 1;
      if (aConfigured !== bConfigured) return aConfigured - bConfigured;
      return a.name.localeCompare(b.name);
    });

    return sorted
      .map((p) => {
        const items: SelectableModelItem[] = (p.models || []).map((m) => {
          const value = m.startsWith(`${p.id}/`) ? m : `${p.id}/${m}`;
          return { id: m, name: m, value, providerId: p.id };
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

        const added = filteredItems
          .filter((m) => isAddedValue(m.value))
          .sort((a, b) => a.name.localeCompare(b.name));
        const rest = filteredItems
          .filter((m) => !isAddedValue(m.value))
          .sort((a, b) => a.name.localeCompare(b.name));

        return {
          provider: p,
          models: [...added, ...rest],
        };
      })
      .filter((g) => g.models.length > 0);
  }, [providers, parsedQuery, allowProviderWildcard, addedSet]);

  const visibleModels = useMemo(
    () => groupedProviders.flatMap((g) => g.models),
    [groupedProviders]
  );

  const visibleUnadded = useMemo(
    () => visibleModels.filter((m) => !isAddedValue(m.value)),
    [visibleModels, addedSet]
  );

  const visibleAdded = useMemo(
    () => visibleModels.filter((m) => isAddedValue(m.value)),
    [visibleModels, addedSet]
  );

  const handleToggleItem = (item: SelectableModelItem) => {
    if (isAddedValue(item.value) && onDeselect) {
      onDeselect(item);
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
                const selected = isAddedValue(combo.id);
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
          const wildcardValue = `${provider.id}/*`;
          const isWildcardAdded = allowProviderWildcard && isAddedValue(wildcardValue);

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
