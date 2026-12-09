import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, type AdminConfigResponse, type ComboConfig, type ApiKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import {
  filterCliModels,
  hasConcreteModel,
  isKeyRestricted,
  keyOptionLabel,
  keepValidModels,
  listCliModelOptions,
  pickValidModel,
  restrictedModelOptionsWithKnown,
  type CliModelOption,
} from "@web/lib/cliModels";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Select from "@web/components/ui/Select";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Modal from "@web/components/ui/Modal";
import ProviderIcon from "@web/components/ui/ProviderIcon";

interface CliToolDef {
  id: string;
  iconId: string;
  name: string;
  description: string;
  protocol: "openai" | "anthropic";
  configPath: string;
  /**
   * Builds the config for the selected models (selection order). Every tool gets
   * the whole list; a tool whose config has a single model slot uses the first
   * and the page tells the user when more were selected.
   */
  buildSnippet: (opts: { baseUrl: string; rootUrl: string; apiKey: string; models: string[] }) => string;
}

/** Sentinel for the "type any token yourself" choice in the key picker. */
const CUSTOM_KEY = "__custom__";
/** Tools whose config holds exactly one model (`model = "…"`). */
const SINGLE_MODEL_TOOLS = new Set(["codex", "deepseek-tui"]);
const CUSTOM_KEY_VALUE = "<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>";

/** clef-omni is called through POST /v1/decisions, not the chat endpoint. */
const DECIDE_MODEL = "@cf/cloudflare/clef-omni";
const DECIDE_BODY_SAMPLE = `{
  "model": "@cf/cloudflare/clef-omni",
  "state": "...",
  "questions": {
    "q1": { "type": "noul", "instructions": "..." }
  }
}`;

/** runnable curl for the decision endpoint (key + gateway root URL). */
function buildDecideCurl(apiKey: string, rootUrl: string): string {
  return `curl -sS ${rootUrl}/v1/decisions \\
  -H "Authorization: Bearer ${apiKey}" \\
  -H "Content-Type: application/json" \\
  -d '${DECIDE_BODY_SAMPLE.replace(/\n\s*/g, " ")}'`;
}

const CLI_TOOLS: CliToolDef[] = [
  {
    id: "opencode",
    iconId: "opencode",
    name: "OpenCode",
    description: "OpenCode AI terminal coding agent",
    protocol: "openai",
    configPath: "~/.config/opencode/opencode.json",
    buildSnippet: ({ baseUrl, apiKey, models }) => {
      // Every selected model becomes an entry in the provider's model dict; the
      // default `model` is the first one in selection order.
      const modelsDict = Object.fromEntries(models.map((m) => [m, { name: m }]));
      return JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          provider: {
            edgerouter: {
              npm: "@ai-sdk/openai-compatible",
              name: "EdgeRouter",
              options: {
                baseURL: baseUrl,
                apiKey,
              },
              models: modelsDict,
            },
          },
          model: `edgerouter/${models[0]}`,
        },
        null,
        2
      );
    },
  },
  {
    id: "claude",
    iconId: "claude",
    name: "Claude Code",
    description: "Anthropic Claude Code CLI via native /v1/messages",
    protocol: "anthropic",
    configPath: "~/.claude/settings.json",
    buildSnippet: ({ rootUrl, apiKey, models }) => {
      // Four singular model slots, filled in selection order. Missing slots
      // repeat the first model so the CLI never sees an empty tier; extras
      // beyond four cannot be expressed here (the page warns about them).
      const pick = (index: number) => models[index] ?? models[0];
      return JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: rootUrl,
            ANTHROPIC_AUTH_TOKEN: apiKey,
            ANTHROPIC_MODEL: pick(0),
            ANTHROPIC_DEFAULT_OPUS_MODEL: pick(0),
            ANTHROPIC_DEFAULT_SONNET_MODEL: pick(1),
            ANTHROPIC_DEFAULT_HAIKU_MODEL: pick(2),
          },
        },
        null,
        2
      );
    },
  },
  {
    id: "deepseek-tui",
    iconId: "deepseek",
    name: "DeepSeek TUI",
    description: "DeepSeek terminal coding agent (OpenAI-compatible)",
    protocol: "openai",
    configPath: "~/.deepseek/config.toml",
    buildSnippet: ({ baseUrl, apiKey, models }) =>
      `provider = "openai"
base_url = "${baseUrl}"
api_key = "${apiKey}"
model = "${models[0]}"`,
  },
  {
    id: "codex",
    iconId: "codex",
    name: "OpenAI Codex CLI",
    description: "OpenAI Codex CLI / App via the OpenAI-compatible provider",
    protocol: "openai",
    configPath: "~/.codex/config.toml",
    buildSnippet: ({ baseUrl, apiKey, models }) =>
      `model = "${models[0]}"
model_provider = "edgerouter"

[model_providers.edgerouter]
name = "EdgeRouter"
base_url = "${baseUrl}"
env_key = "EDGEROUTER_API_KEY"
wire_api = "responses"

# Export in your shell:
# export EDGEROUTER_API_KEY="${apiKey}"`,
  },
];

/**
 * Searchable multi-select picker.
 *
 * Models are toggled like the API-key allowlist (checkbox + "(N selected)");
 * the selection is shown as removable chips and keeps its ORDER, because the
 * Claude/Codex snippets map it positionally. Combos are expanded into their
 * target models when ticked, so a combo contributes all of the models it can
 * serve.
 */
function ModelCombobox({
  label,
  options,
  value,
  onChange,
  onToggleCombo,
  emptyHint,
  wildcardBadge,
  wildcardHint,
  unknownBadge,
  unknownHint,
  searchHint,
}: {
  label: string;
  options: CliModelOption[];
  /** Selected model values, in selection order. */
  value: string[];
  onChange: (value: string[]) => void;
  /** Expands (and ticks) a combo's target models. */
  onToggleCombo: (comboId: string, selected: boolean) => void;
  emptyHint?: string;
  wildcardBadge: string;
  wildcardHint: string;
  unknownBadge?: string;
  unknownHint?: string;
  searchHint?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const selected = useMemo(() => new Set(value), [value]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const filtered = useMemo(() => filterCliModels(options, query).slice(0, 200), [options, query]);

  /** Toggles one option, keeping selection order (append / remove). */
  const toggle = (option: CliModelOption) => {
    if (option.kind === "combo") {
      onToggleCombo(option.value, !selected.has(option.value));
      return;
    }
    if (selected.has(option.value)) {
      onChange(value.filter((v) => v !== option.value));
    } else {
      onChange([...value, option.value]);
    }
  };

  return (
    <div className="relative flex flex-col gap-1.5" ref={rootRef}>
      <div className="flex items-baseline justify-between gap-2">
        <label className="text-sm font-medium text-text-main">{label}</label>
        {value.length > 0 && (
          <span className="text-[11px] font-medium text-primary">({value.length} selected)</span>
        )}
      </div>

      {/* Chips: the selection, in order, each removable. */}
      {value.length > 0 && (
        <div className="flex flex-wrap gap-1.5" data-cli-selected-chips>
          {value.map((v) => (
            <span
              key={v}
              className="inline-flex items-center gap-1 rounded-lg bg-primary/10 px-2 py-1 text-[11px] font-mono text-primary"
            >
              {v}
              <button
                type="button"
                aria-label={`Remove ${v}`}
                onClick={() => onChange(value.filter((x) => x !== v))}
                className="material-symbols-outlined text-[13px] leading-none hover:text-red-500"
              >
                close
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="flex items-center gap-1.5">
        <input
          value={query}
          placeholder={value.length ? "Add more models…" : "Search models…"}
          title={searchHint}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
          data-cli-model-search
        />
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-label="Toggle model list"
          aria-expanded={open}
          className="shrink-0 p-2 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2"
        >
          <span className="material-symbols-outlined text-[18px]">expand_more</span>
        </button>
      </div>
      {open && (
        <div
          role="listbox"
          aria-multiselectable="true"
          className="absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-xl border border-border-subtle bg-surface shadow-xl py-1"
        >
          {options.length === 0 ? (
            <p className="px-3 py-2 text-xs text-text-muted">{emptyHint || "No models available."}</p>
          ) : filtered.length === 0 ? (
            <p className="px-3 py-2 text-xs text-text-muted">No match for “{query}”.</p>
          ) : (
            filtered.map((option) => {
              const isSelected = selected.has(option.value);
              return (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => toggle(option)}
                  className={`flex w-full items-center justify-between gap-2 truncate px-3 py-1.5 text-left text-xs font-mono ${
                    isSelected ? "bg-primary/10 text-primary" : "text-text-main hover:bg-surface-2"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className={`material-symbols-outlined text-[14px] leading-none ${
                        isSelected ? "text-primary" : "text-text-muted"
                      }`}
                    >
                      {isSelected ? "check_box" : "check_box_outline_blank"}
                    </span>
                    <span className="truncate">{option.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {option.kind === "combo" && (
                      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-sans font-medium text-primary">
                        combo
                      </span>
                    )}
                    {option.wildcard && (
                      <span
                        className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-sans font-medium text-amber-600 dark:text-amber-400"
                        title={wildcardHint}
                      >
                        {wildcardBadge}
                      </span>
                    )}
                    {option.unknown && (
                      <span
                        className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-sans font-medium text-red-600 dark:text-red-400"
                        title={unknownHint}
                      >
                        {unknownBadge || "unknown"}
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
      {options.length > 0 && <p className="text-[11px] text-text-muted">{options.length} available</p>}
      {searchHint && <p className="text-[11px] text-text-muted">{searchHint}</p>}
    </div>
  );
}

export default function CliToolsPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const [keyItems, setKeyItems] = useState<ApiKeyItem[]>([]);
  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [providers, setProviders] = useState<AdminConfigResponse["providers"]>([]);

  const [selectedTool, setSelectedTool] = useState<CliToolDef | null>(null);
  /** Selected virtual key id, or CUSTOM_KEY for manual entry. */
  const [selectedKeyId, setSelectedKeyId] = useState<string>(CUSTOM_KEY);
  // Empty, not the placeholder text: the input must show a grey placeholder
  // and the snippet falls back to the stand-in only when this is empty.
  const [customKey, setCustomKey] = useState("");
  // Selection ORDER matters (Claude/Codex map it positionally). No built-in
  // default model: start empty and let the catalogue pick the first concrete
  // one once it loads (`pickValidModel`).
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  /** The key/model pickers are empty until this succeeds: show why. */
  const [dataError, setDataError] = useState<string | null>(null);
  const [dataLoading, setDataLoading] = useState(true);

  const loadData = useCallback(async () => {
    setDataError(null);
    try {
      const [vkRes, comboRes, cfgRes] = await Promise.all([
        apiFetch<{ keys: ApiKeyItem[] }>("/api/admin/virtual-keys"),
        apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos"),
        apiFetch<AdminConfigResponse>("/api/admin/config"),
      ]);
      setKeyItems(vkRes.keys || []);
      setCombos(comboRes.combos || []);
      setProviders(cfgRes.providers || []);
    } catch (err) {
      // Swallowing this used to leave the dropdowns silently empty.
      setDataError(err instanceof Error ? err.message : String(err));
    } finally {
      setDataLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const selectedKey = useMemo(
    () => keyItems.find((k) => k.id === selectedKeyId) || null,
    [keyItems, selectedKeyId]
  );
  const keyRestricted = isKeyRestricted(selectedKey);

  // Full catalogue (canonical ids, no truncation) for unrestricted keys; the
  // key's allowlist as-is for restricted keys.
  const allModelOptions = useMemo(
    () => listCliModelOptions(providers, combos),
    [providers, combos]
  );
  // P2-12: a restricted key's allowlist may contain entries that no longer
  // exist. They are flagged (same `unknownModelValues` rule as the Endpoint
  // page) and never become a snippet model.
  const restrictedOptions = useMemo(
    () => (keyRestricted ? restrictedModelOptionsWithKnown(selectedKey, providers, combos) : []),
    [keyRestricted, selectedKey, providers, combos]
  );
  const unknownOptions = useMemo(
    () => restrictedOptions.filter((o) => o.unknown),
    [restrictedOptions]
  );
  const [hideUnknown, setHideUnknown] = useState(false);
  const modelOptions = useMemo(() => {
    if (!keyRestricted) return allModelOptions;
    return hideUnknown
      ? restrictedOptions.filter((o) => !o.unknown)
      : restrictedOptions.map((o) => (o.unknown ? { ...o, wildcard: true } : o));
  }, [keyRestricted, allModelOptions, restrictedOptions, hideUnknown]);

  // When the key (or the catalogue behind it) changes, keep the current
  // selection entries the key still allows, otherwise fall back to the first
  // concrete one (never a wildcard, never an unknown).
  // The effect is keyed on stable primitives, not on the options array: a
  // restricted key's options can be a fresh array on every render, which would
  // make `[modelOptions]` re-fire forever. `catalogueKey` changes when the
  // loaded data first arrives (P2-8), so a model that no longer exists after
  // the catalogue loads is re-validated; a wildcard is never auto-picked.
  const catalogueKey = `${keyItems.length}:${combos.length}:${providers.length}`;
  const modelOptionsRef = useRef(modelOptions);
  modelOptionsRef.current = modelOptions;
  useEffect(() => {
    setSelectedModels((current) => keepValidModels(modelOptionsRef.current, current));
  }, [selectedKeyId, keyRestricted, catalogueKey]);

  const keyValue = selectedKey ? selectedKey.id : customKey.trim() || CUSTOM_KEY_VALUE;

  /** P2-7: with no concrete model there is nothing a snippet could call. */
  const noUsableModel = modelOptions.length === 0 || !hasConcreteModel(modelOptions);

  // Guards are per selection: an unknown entry (or one a restricted key cannot
  // use) must never silently become a snippet model.
  const selectedUnknown = selectedModels.some(
    (v) => modelOptions.find((o) => o.value === v)?.unknown === true
  );
  const usableModels = useMemo(
    () =>
      selectedModels
        .map((v) => modelOptions.find((o) => o.value === v))
        .filter((o): o is CliModelOption => Boolean(o) && !o!.unknown)
        .map((o) => o.value),
    [selectedModels, modelOptions]
  );

  const snippet = useMemo(() => {
    if (!selectedTool || noUsableModel || selectedUnknown || usableModels.length === 0) return "";
    return selectedTool.buildSnippet({
      baseUrl: `${origin}/v1`,
      rootUrl: origin,
      apiKey: keyValue,
      models: usableModels,
    });
  }, [selectedTool, origin, keyValue, usableModels, noUsableModel, selectedUnknown]);

  /** Models the current tool's config cannot hold (beyond its model slots). */
  const droppedNote = useMemo(() => {
    if (!selectedTool || usableModels.length === 0) return "";
    const slots = SINGLE_MODEL_TOOLS.has(selectedTool.id) ? 1 : selectedTool.id === "claude" ? 4 : Infinity;
    if (usableModels.length <= slots) return "";
    const dropped = usableModels.slice(slots);
    return `This tool's config has ${slots === 1 ? "a single model slot" : `${slots} model slots`}: only ${usableModels
      .slice(0, slots)
      .join(", ")} ${slots === 1 ? "is" : "are"} written. Not included: ${dropped.join(", ")}.`;
  }, [selectedTool, usableModels]);

  /** A combo tick adds all of its target models (and vice versa). */
  const handleToggleCombo = (comboId: string, nextSelected: boolean) => {
    const combo = combos.find((c) => c.id === comboId);
    const targets = (combo?.targets || [])
      .map((target) => `${target.provider}/${target.model}`)
      .filter((value) => modelOptions.some((o) => o.value === value && !o.unknown));
    setSelectedModels((current) => {
      if (!nextSelected) {
        return current.filter((v) => v !== comboId && !targets.includes(v));
      }
      const next = [...current];
      if (!next.includes(comboId)) next.push(comboId);
      for (const target of targets) if (!next.includes(target)) next.push(target);
      return next;
    });
  };

  // Decision endpoint (POST /v1/decisions): not a chat model, so it has its own
  // snippet rather than an entry in the model picker.
  const decideAllowed = useMemo(() => {
    if (!keyRestricted) return true;
    const allowed = selectedKey?.allowedModels || [];
    // Same forms `validateDecisionRequest` accepts server-side.
    return allowed.some((entry) => {
      const value = (entry || "").trim().toLowerCase();
      return value === DECIDE_MODEL || value === "clef-omni";
    });
  }, [keyRestricted, selectedKey]);
  const decideCurl = useMemo(
    () => buildDecideCurl(keyValue, origin),
    [keyValue, origin]
  );

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  const keyOptions = [
    // P2-9: a disabled key stays selectable (its snippet is still useful for
    // rotation) but is marked, as on the Endpoint page.
    ...keyItems.map((k) => ({ value: k.id, label: keyOptionLabel(k) })),
    { value: CUSTOM_KEY, label: t("cli.customKeyOption") },
  ];

  return (
    <div className="flex flex-col gap-6">
      {dataError && (
        <div className="flex flex-col items-start gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs">
          <p className="text-red-600 dark:text-red-400">
            Could not load keys/models: {dataError}
          </p>
          <button
            type="button"
            onClick={() => {
              setDataLoading(true);
              void loadData();
            }}
            className="rounded-lg border border-border-subtle px-2 py-1 text-text-main cursor-pointer"
          >
            {t("common.retry")}
          </button>
        </div>
      )}
      {dataLoading && !dataError && (
        <p className="text-xs text-text-muted">{t("common.loading")}</p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {CLI_TOOLS.map((tool) => (
          <Card
            key={tool.id}
            hover
            padding="sm"
            onClick={() => setSelectedTool(tool)}
            className="flex flex-col justify-between gap-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <ProviderIcon providerId={tool.iconId} size={36} />
                <div className="min-w-0">
                  <h3 className="font-semibold text-sm text-text-main truncate">{tool.name}</h3>
                  <p className="text-xs text-text-muted line-clamp-2 mt-0.5">{tool.description}</p>
                </div>
              </div>
              <Badge variant={tool.protocol === "anthropic" ? "primary" : "info"} size="sm">
                {tool.protocol}
              </Badge>
            </div>

            <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
              <span className="text-[11px] font-mono text-text-muted truncate max-w-[190px]">
                {tool.configPath}
              </span>
              <Button size="xs" variant="outline" icon="tune">
                {t("cli.configure")}
              </Button>
            </div>
          </Card>
        ))}
      </div>

      <Modal
        isOpen={Boolean(selectedTool)}
        onClose={() => setSelectedTool(null)}
        title={selectedTool ? `${selectedTool.name} — ${t("cli.configure")}` : ""}
        size="lg"
      >
        {selectedTool && (
          <div className="flex flex-col gap-4">
            <div className="flex items-center gap-2 text-xs text-text-muted">
              <span className="material-symbols-outlined text-[16px]">description</span>
              <code className="font-mono">{selectedTool.configPath}</code>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Select
                  label={t("cli.selectKey")}
                  options={keyOptions}
                  value={selectedKeyId}
                  onChange={(e) => setSelectedKeyId(e.target.value)}
                  hint={
                    keyRestricted
                      ? t("cli.restrictedKeyHint", {
                          count: (selectedKey?.allowedModels || []).length,
                        })
                      : t("cli.unrestrictedKeyHint")
                  }
                />
                {selectedKeyId === CUSTOM_KEY && (
                  <input
                    value={customKey}
                    onChange={(e) => setCustomKey(e.target.value)}
                    placeholder={CUSTOM_KEY_VALUE}
                    className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                  />
                )}
              </div>

              <ModelCombobox
                label={t("cli.selectModel")}
                options={modelOptions}
                value={selectedModels}
                onChange={setSelectedModels}
                onToggleCombo={handleToggleCombo}
                emptyHint={t("cli.noModelsForKey")}
                wildcardBadge={t("cli.wildcardBadge")}
                wildcardHint={t("cli.wildcardHint")}
                unknownBadge={t("cli.unknownBadge")}
                unknownHint={t("cli.unknownHint")}
                searchHint={t("cli.searchHint")}
              />
            </div>

            {unknownOptions.length > 0 && (
              <div className="rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400 flex items-start gap-2">
                <span className="material-symbols-outlined text-[16px] shrink-0">link_off</span>
                <div className="min-w-0 flex flex-col gap-1">
                  <span>{t("cli.unknownFiltered", { count: unknownOptions.length })}</span>
                  <code className="font-mono break-all">
                    {unknownOptions.map((o) => o.value).join(", ")}
                  </code>
                  <button
                    type="button"
                    onClick={() => setHideUnknown((v) => !v)}
                    className="self-start rounded px-2 py-0.5 font-medium text-primary hover:bg-primary/10 cursor-pointer"
                  >
                    {hideUnknown ? t("cli.showUnknown") : t("cli.hideUnknown")}
                  </button>
                </div>
              </div>
            )}

            <Input label={t("cli.selectEndpoint")} value={selectedTool.protocol === "anthropic" ? origin : `${origin}/v1`} readOnly />

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-text-main">{t("cli.snippet")}</label>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={copied ? "check" : "content_copy"}
                  onClick={handleCopy}
                  disabled={noUsableModel || selectedUnknown || usableModels.length === 0}
                >
                  {copied ? t("common.copied") : t("common.copy")}
                </Button>
              </div>
              {noUsableModel || selectedUnknown ? (
                // P2-7/P1-11/P2-12: never render (or copy) a snippet whose model
                // the key cannot call, or one that no longer exists.
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                  <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                  <span>
                    {selectedUnknown
                      ? t("cli.unknownHint")
                      : modelOptions.length === 0
                        ? t("cli.snippetNoModels")
                        : t("cli.snippetOnlyWildcards")}
                  </span>
                </div>
              ) : (
                <>
                  <pre className="max-h-72 overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                    {snippet}
                  </pre>
                  {/* A tool with fewer model slots than the selection: say
                      which models are left out instead of dropping them
                      silently. */}
                  {droppedNote && (
                    <div
                      className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2"
                      data-cli-dropped-note
                    >
                      <span className="material-symbols-outlined text-[16px] shrink-0">info</span>
                      <span>{droppedNote}</span>
                    </div>
                  )}
                </>
              )}
            </div>

            {decideAllowed ? (
              <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface-2/40 p-3">
                <div>
                  <p className="text-sm font-semibold text-text-main">{t("cli.decideSection")}</p>
                  <p className="text-xs text-text-muted mt-0.5">{t("cli.decideDesc")}</p>
                </div>
                <pre className="max-h-56 overflow-auto rounded-lg border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {decideCurl}
                </pre>
              </div>
            ) : (
              <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                <span>{t("cli.decideKeyNote")}</span>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
