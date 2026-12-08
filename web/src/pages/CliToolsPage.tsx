import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, type AdminConfigResponse, type ComboConfig, type ApiKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import {
  filterCliModels,
  hasConcreteModel,
  isKeyRestricted,
  keyOptionLabel,
  listCliModelOptions,
  pickValidModel,
  restrictedModelOptions,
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
  buildSnippet: (opts: { baseUrl: string; rootUrl: string; apiKey: string; model: string }) => string;
}

/** Sentinel for the "type any token yourself" choice in the key picker. */
const CUSTOM_KEY = "__custom__";
const CUSTOM_KEY_VALUE = "<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>";

const CLI_TOOLS: CliToolDef[] = [
  {
    id: "opencode",
    iconId: "opencode",
    name: "OpenCode",
    description: "OpenCode AI terminal coding agent",
    protocol: "openai",
    configPath: "~/.config/opencode/opencode.json",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      JSON.stringify(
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
              models: {
                [model]: { name: model },
              },
            },
          },
          model: `edgerouter/${model}`,
        },
        null,
        2
      ),
  },
  {
    id: "claude",
    iconId: "claude",
    name: "Claude Code",
    description: "Anthropic Claude Code CLI via native /v1/messages",
    protocol: "anthropic",
    configPath: "~/.claude/settings.json",
    buildSnippet: ({ rootUrl, apiKey, model }) =>
      JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: rootUrl,
            ANTHROPIC_AUTH_TOKEN: apiKey,
            ANTHROPIC_MODEL: model,
            ANTHROPIC_DEFAULT_OPUS_MODEL: model,
            ANTHROPIC_DEFAULT_SONNET_MODEL: model,
            ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
          },
        },
        null,
        2
      ),
  },
  {
    id: "deepseek-tui",
    iconId: "deepseek",
    name: "DeepSeek TUI",
    description: "DeepSeek terminal coding agent (OpenAI-compatible)",
    protocol: "openai",
    configPath: "~/.deepseek/config.toml",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `provider = "openai"
base_url = "${baseUrl}"
api_key = "${apiKey}"
model = "${model}"`,
  },
  {
    id: "codex",
    iconId: "codex",
    name: "OpenAI Codex CLI",
    description: "OpenAI Codex CLI / App via the OpenAI-compatible provider",
    protocol: "openai",
    configPath: "~/.codex/config.toml",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `model = "${model}"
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
 * Searchable model picker: a text box that filters the full catalogue (hundreds
 * of models) instead of a silently truncated <select>.
 */
function ModelCombobox({
  label,
  options,
  value,
  onChange,
  emptyHint,
  wildcardBadge,
  wildcardHint,
}: {
  label: string;
  options: CliModelOption[];
  value: string;
  onChange: (value: string) => void;
  emptyHint?: string;
  wildcardBadge: string;
  wildcardHint: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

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

  return (
    <div className="relative flex flex-col gap-1.5" ref={rootRef}>
      <label className="text-sm font-medium text-text-main">{label}</label>
      <div className="flex items-center gap-1.5">
        <input
          value={open ? query : value}
          placeholder={value || "Search models…"}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => {
            setQuery("");
            setOpen(true);
          }}
          className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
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
          className="absolute left-0 right-0 top-full z-30 mt-1 max-h-64 overflow-y-auto rounded-xl border border-border-subtle bg-surface shadow-xl py-1"
        >
          {options.length === 0 ? (
            <p className="px-3 py-2 text-xs text-text-muted">{emptyHint || "No models available."}</p>
          ) : filtered.length === 0 ? (
            <p className="px-3 py-2 text-xs text-text-muted">No match for “{query}”.</p>
          ) : (
            filtered.map((option) => (
              <button
                key={option.value}
                type="button"
                role="option"
                aria-selected={option.value === value}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                  setQuery("");
                }}
                className={`flex w-full items-center justify-between gap-2 truncate px-3 py-1.5 text-left text-xs font-mono ${
                  option.value === value
                    ? "bg-primary/10 text-primary"
                    : "text-text-main hover:bg-surface-2"
                }`}
              >
                <span className="truncate">{option.label}</span>
                {option.wildcard && (
                  <span
                    className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-sans font-medium text-amber-600 dark:text-amber-400"
                    title={wildcardHint}
                  >
                    {wildcardBadge}
                  </span>
                )}
              </button>
            ))
          )}
        </div>
      )}
      {options.length > 0 && (
        <p className="text-[11px] text-text-muted">{options.length} available</p>
      )}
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
  const [customKey, setCustomKey] = useState(CUSTOM_KEY_VALUE);
  const [selectedModel, setSelectedModel] = useState("omni-free");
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
  const modelOptions = useMemo(
    () => (keyRestricted ? restrictedModelOptions(selectedKey) : allModelOptions),
    [keyRestricted, selectedKey, allModelOptions]
  );

  // When the key (or the catalogue behind it) changes, keep the current model
  // if the key still allows it, otherwise fall back to the first concrete one.
  // The effect is keyed on stable primitives, not on the options array: a
  // restricted key's options can be a fresh array on every render, which would
  // make `[modelOptions]` re-fire forever. `catalogueKey` changes when the
  // loaded data first arrives (P2-8), so a model that no longer exists after
  // the catalogue loads is re-validated; a wildcard is never auto-picked.
  const catalogueKey = `${keyItems.length}:${combos.length}:${providers.length}`;
  const modelOptionsRef = useRef(modelOptions);
  modelOptionsRef.current = modelOptions;
  useEffect(() => {
    setSelectedModel((current) => pickValidModel(modelOptionsRef.current, current));
  }, [selectedKeyId, keyRestricted, catalogueKey]);

  const keyValue = selectedKey ? selectedKey.id : customKey.trim() || CUSTOM_KEY_VALUE;

  /** P2-7: with no concrete model there is nothing a snippet could call. */
  const noUsableModel = modelOptions.length === 0 || !hasConcreteModel(modelOptions);

  const snippet = useMemo(() => {
    if (!selectedTool || noUsableModel) return "";
    return selectedTool.buildSnippet({
      baseUrl: `${origin}/v1`,
      rootUrl: origin,
      apiKey: keyValue,
      model: selectedModel.trim(),
    });
  }, [selectedTool, origin, keyValue, selectedModel, noUsableModel]);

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
                value={selectedModel}
                onChange={setSelectedModel}
                emptyHint={t("cli.noModelsForKey")}
                wildcardBadge={t("cli.wildcardBadge")}
                wildcardHint={t("cli.wildcardHint")}
              />
            </div>

            <Input label={t("cli.selectEndpoint")} value={selectedTool.protocol === "anthropic" ? origin : `${origin}/v1`} readOnly />

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label className="text-sm font-medium text-text-main">{t("cli.snippet")}</label>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={copied ? "check" : "content_copy"}
                  onClick={handleCopy}
                  disabled={noUsableModel}
                >
                  {copied ? t("common.copied") : t("common.copy")}
                </Button>
              </div>
              {noUsableModel ? (
                // P2-7/P1-11: never render (or copy) a snippet whose model the
                // key cannot call.
                <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
                  <span className="material-symbols-outlined text-[16px] shrink-0">warning</span>
                  <span>
                    {modelOptions.length === 0
                      ? t("cli.snippetNoModels")
                      : t("cli.snippetOnlyWildcards")}
                  </span>
                </div>
              ) : (
                <pre className="max-h-72 overflow-auto rounded-xl border border-border-subtle bg-bg p-3 text-[11px] leading-relaxed font-mono text-text-main whitespace-pre-wrap break-all">
                  {snippet}
                </pre>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
