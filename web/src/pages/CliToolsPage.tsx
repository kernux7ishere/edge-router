import { useEffect, useMemo, useState } from "react";
import { apiFetch, type AdminConfigResponse, type ComboConfig, type VirtualKeyItem } from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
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

const CLI_TOOLS: CliToolDef[] = [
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
    id: "codex",
    iconId: "codex",
    name: "OpenAI Codex CLI",
    description: "OpenAI Codex CLI / App via OpenAI-compatible provider",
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
  {
    id: "cline",
    iconId: "cline",
    name: "Cline",
    description: "VS Code autonomous coding agent",
    protocol: "openai",
    configPath: "VS Code → Cline Settings → OpenAI Compatible",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${apiKey}
Model ID: ${model}`,
  },
  {
    id: "kilo",
    iconId: "kilocode",
    name: "Kilo Code",
    description: "Kilo Code VS Code extension",
    protocol: "openai",
    configPath: "VS Code → Kilo Code → OpenAI Compatible",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${apiKey}
Model ID: ${model}`,
  },
  {
    id: "roo",
    iconId: "roo",
    name: "Roo Code",
    description: "Roo Code AI assistant",
    protocol: "openai",
    configPath: "VS Code → Roo Code → OpenAI Compatible",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${apiKey}
Model ID: ${model}`,
  },
  {
    id: "continue",
    iconId: "continue",
    name: "Continue",
    description: "Continue IDE extension",
    protocol: "openai",
    configPath: "~/.continue/config.json",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      JSON.stringify(
        {
          models: [
            {
              title: `EdgeRouter (${model})`,
              provider: "openai",
              model,
              apiBase: baseUrl,
              apiKey,
            },
          ],
        },
        null,
        2
      ),
  },
  {
    id: "cursor",
    iconId: "cursor",
    name: "Cursor",
    description: "Cursor AI Code Editor (Override OpenAI Base URL)",
    protocol: "openai",
    configPath: "Cursor Settings → Models → OpenAI API Key",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `Override OpenAI Base URL: ${baseUrl}
OpenAI API Key: ${apiKey}
Custom Model Name: ${model}`,
  },
  {
    id: "amp",
    iconId: "amp",
    name: "Amp CLI",
    description: "Sourcegraph Amp coding assistant CLI",
    protocol: "openai",
    configPath: "Shell environment",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `export OPENAI_API_KEY="${apiKey}"
export OPENAI_BASE_URL="${baseUrl}"
amp --model "${model}"`,
  },
  {
    id: "qwen",
    iconId: "qwen",
    name: "Qwen Code",
    description: "Alibaba Qwen Code CLI",
    protocol: "openai",
    configPath: "~/.qwen/settings.json",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      JSON.stringify(
        {
          security: {
            auth: {
              selectedType: "openai",
              apiKey,
              baseUrl,
            },
          },
          model: {
            name: model,
          },
        },
        null,
        2
      ),
  },
  {
    id: "deepseek-tui",
    iconId: "deepseek-tui",
    name: "DeepSeek TUI",
    description: "DeepSeek Terminal Coding Agent",
    protocol: "openai",
    configPath: "~/.deepseek/config.toml",
    buildSnippet: ({ baseUrl, apiKey, model }) =>
      `provider = "openai"
base_url = "${baseUrl}"
api_key = "${apiKey}"
model = "${model}"`,
  },
  {
    id: "copilot",
    iconId: "copilot",
    name: "VS Code Token Alias",
    description: "Token-in-path endpoint for clients without custom headers",
    protocol: "openai",
    configPath: "OpenAI-compatible Base URL",
    buildSnippet: ({ rootUrl, apiKey, model }) =>
      `Base URL: ${rootUrl}/api/v1/vscode/${apiKey}/v1
Model: ${model}`,
  },
];

export default function CliToolsPage() {
  const { t } = useI18n();
  const { notify } = useToast();
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const [virtualKeys, setVirtualKeys] = useState<VirtualKeyItem[]>([]);
  const [combos, setCombos] = useState<ComboConfig[]>([]);
  const [providers, setProviders] = useState<AdminConfigResponse["providers"]>([]);

  const [selectedTool, setSelectedTool] = useState<CliToolDef | null>(null);
  const [selectedKey, setSelectedKey] = useState("<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>");
  const [selectedModel, setSelectedModel] = useState("omni-free");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    Promise.all([
      apiFetch<{ keys: VirtualKeyItem[] }>("/api/admin/virtual-keys"),
      apiFetch<{ combos: ComboConfig[] }>("/api/admin/combos"),
      apiFetch<AdminConfigResponse>("/api/admin/config"),
    ])
      .then(([vkRes, comboRes, cfgRes]) => {
        setVirtualKeys(vkRes.keys || []);
        setCombos(comboRes.combos || []);
        setProviders(cfgRes.providers || []);
      })
      .catch(() => {});
  }, []);

  const modelOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [];
    for (const c of combos) {
      if (c.enabled) opts.push({ value: c.id, label: `Combo: ${c.id}` });
    }
    for (const p of providers) {
      const connected =
        p.keyCount > 0 ||
        Boolean(p.hasEnvKey) ||
        p.id === "cloudflare-ai" ||
        p.id === "pollinations";
      if (!p.enabled || !connected) continue;
      for (const m of p.models.slice(0, 8)) {
        const val = m.startsWith(`${p.id}/`) || m.startsWith("@cf/") ? m : `${p.id}/${m}`;
        opts.push({ value: val, label: val });
      }
    }
    return opts;
  }, [combos, providers]);

  const snippet = useMemo(() => {
    if (!selectedTool) return "";
    return selectedTool.buildSnippet({
      baseUrl: `${origin}/v1`,
      rootUrl: origin,
      apiKey: selectedKey.trim() || "<YOUR_TOKEN>",
      model: selectedModel.trim() || "omni-free",
    });
  }, [selectedTool, origin, selectedKey, selectedModel]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  return (
    <div className="flex flex-col gap-6">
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
                <label className="text-sm font-medium text-text-main">{t("cli.selectKey")}</label>
                <input
                  list="cli-key-suggestions"
                  value={selectedKey}
                  onChange={(e) => setSelectedKey(e.target.value)}
                  className="w-full py-2.5 px-3 text-xs font-mono text-text-main bg-surface-2 rounded-[10px] border border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500/30"
                />
                <datalist id="cli-key-suggestions">
                  <option value="<YOUR_AUTH_TOKEN_OR_VIRTUAL_KEY>" />
                  {virtualKeys.map((vk) => (
                    <option key={vk.id} value={vk.id}>
                      {vk.name} ({vk.keyPreview})
                    </option>
                  ))}
                </datalist>
              </div>

              <Select
                label={t("cli.selectModel")}
                options={modelOptions}
                value={selectedModel}
                onChange={(e) => setSelectedModel(e.target.value)}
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
                >
                  {copied ? t("common.copied") : t("common.copy")}
                </Button>
              </div>
              <pre className="p-4 rounded-xl bg-bg border border-border-subtle text-xs font-mono text-text-main overflow-x-auto custom-scrollbar">
                {snippet}
              </pre>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
