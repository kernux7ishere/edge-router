import { useEffect, useMemo, useState } from "react";
import {
  apiFetch,
  type AdminConfigResponse,
  type AntigravityStatusResponse,
  type ProviderItem,
} from "@web/lib/api";
import { useI18n } from "@web/i18n";
import { useToast } from "@web/lib/toast";
import Card from "@web/components/ui/Card";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import Toggle from "@web/components/ui/Toggle";
import SegmentedControl from "@web/components/ui/SegmentedControl";
import ProviderIcon from "@web/components/ui/ProviderIcon";
import AddCompatibleModal from "@web/components/providers/AddCompatibleModal";

export default function ProvidersPage({
  onSelectProvider,
  onConfigLoaded,
}: {
  onSelectProvider: (providerId: string) => void;
  onConfigLoaded?: (cfg: AdminConfigResponse) => void;
}) {
  const { t } = useI18n();
  const { notify } = useToast();

  const [config, setConfig] = useState<AdminConfigResponse | null>(null);
  const [agyStatus, setAgyStatus] = useState<AntigravityStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<"all" | "configured" | "disabled">("all");
  const [compatibleVariant, setCompatibleVariant] = useState<"openai" | "anthropic" | null>(null);

  const loadAll = async () => {
    try {
      const [cfgRes, agyRes] = await Promise.all([
        apiFetch<AdminConfigResponse>("/api/admin/config"),
        apiFetch<AntigravityStatusResponse>("/api/admin/antigravity/status"),
      ]);
      setConfig(cfgRes);
      setAgyStatus(agyRes);
      onConfigLoaded?.(cfgRes);
    } catch (err: any) {
      notify("error", err.message || "Failed to load providers");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleToggleProvider = async (provider: ProviderItem, enabled: boolean) => {
    try {
      await apiFetch(`/api/admin/providers/${encodeURIComponent(provider.id)}/toggle`, {
        method: "POST",
        body: JSON.stringify({ enabled }),
      });
      setConfig((prev) =>
        prev
          ? {
              ...prev,
              providers: prev.providers.map((p) => (p.id === provider.id ? { ...p, enabled } : p)),
            }
          : prev
      );
    } catch (err: any) {
      notify("error", err.message || "Failed to toggle provider");
    }
  };

  const filteredProviders = useMemo(() => {
    const list = config?.providers || [];
    const q = search.trim().toLowerCase();
    return list.filter((p) => {
      if (q && !p.name.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) return false;
      if (filter === "configured") {
        const hasAgy = p.id === "antigravity" && (agyStatus?.accountCount || 0) > 0;
        return p.keyCount > 0 || hasAgy || p.id === "cloudflare-ai" || p.id === "pollinations";
      }
      if (filter === "disabled") return !p.enabled;
      return true;
    });
  }, [config, search, filter, agyStatus]);

  return (
    <div className="flex flex-col gap-6">
      {/* Toolbar */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 flex-1">
          <Input
            className="sm:w-64"
            icon="search"
            placeholder={t("common.search")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <SegmentedControl
            size="sm"
            value={filter}
            onChange={(v) => setFilter(v as "all" | "configured" | "disabled")}
            options={[
              { value: "all", label: t("providers.filterAll") },
              { value: "configured", label: t("providers.filterConfigured") },
              { value: "disabled", label: t("providers.filterDisabled") },
            ]}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon="add"
            onClick={() => setCompatibleVariant("openai")}
          >
            {t("providers.addOpenAI")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon="add"
            onClick={() => setCompatibleVariant("anthropic")}
          >
            {t("providers.addAnthropic")}
          </Button>
        </div>
      </div>

      {/* Provider Grid */}
      {loading ? (
        <div className="py-12 text-center text-sm text-text-muted">{t("common.loading")}</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredProviders.map((p) => {
            const effectiveKeys =
              p.id === "antigravity" ? Math.max(p.keyCount, agyStatus?.accountCount || 0) : p.keyCount;
            const isKeyless = p.id === "cloudflare-ai" || p.id === "pollinations";
            const isConnected = effectiveKeys > 0 || isKeyless;

            return (
              <Card
                key={p.id}
                hover
                padding="sm"
                onClick={() => onSelectProvider(p.id)}
                className={`flex flex-col justify-between gap-4 ${p.enabled ? "" : "opacity-65"}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <ProviderIcon providerId={p.id} size={36} />
                    <div className="min-w-0">
                      <h3 className="font-semibold text-sm text-text-main truncate">{p.name}</h3>
                      <p className="text-xs font-mono text-text-muted truncate">{p.id}</p>
                    </div>
                  </div>
                  <div onClick={(e) => e.stopPropagation()}>
                    <Toggle
                      size="sm"
                      checked={p.enabled}
                      onChange={(val) => handleToggleProvider(p, val)}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {!p.enabled ? (
                    <Badge variant="default" size="sm" dot>
                      {t("common.disabled")}
                    </Badge>
                  ) : isConnected ? (
                    <Badge variant="success" size="sm" dot>
                      {isKeyless && effectiveKeys === 0
                        ? t("common.active")
                        : t("providers.connectedCount", { count: effectiveKeys })}
                    </Badge>
                  ) : (
                    <Badge variant="default" size="sm">
                      {t("providers.noConnections")}
                    </Badge>
                  )}
                  <Badge variant="default" size="sm">
                    {t("providers.modelsCount", { count: p.models.length })}
                  </Badge>
                  {p.authType === "oauth" && (
                    <Badge variant="primary" size="sm">
                      OAuth
                    </Badge>
                  )}
                  {!p.isBuiltIn && (
                    <Badge variant="info" size="sm">
                      {p.protocol}
                    </Badge>
                  )}
                </div>

                <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
                  <span className="text-[11px] font-mono text-text-muted truncate max-w-[180px]">
                    {p.baseUrl || "native-binding"}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="tune"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectProvider(p.id);
                    }}
                  >
                    {t("providers.manage")}
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Add Compatible Modal */}
      {compatibleVariant && (
        <AddCompatibleModal
          variant={compatibleVariant}
          isOpen={Boolean(compatibleVariant)}
          onClose={() => setCompatibleVariant(null)}
          onCreated={loadAll}
        />
      )}
    </div>
  );
}
