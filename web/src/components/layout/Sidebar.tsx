import { cn } from "@web/components/ui/cn";
import { useI18n, type TranslationKey } from "@web/i18n";

export type PageId = "endpoint" | "providers" | "proxy-pools" | "combos" | "usage" | "quota" | "cli-tools" | "settings";

interface NavItem {
  id: PageId;
  labelKey: TranslationKey;
  icon: string;
}

const CORE_ITEMS: NavItem[] = [
  { id: "endpoint", labelKey: "nav.endpoint", icon: "api" },
  { id: "providers", labelKey: "nav.providers", icon: "dns" },
  { id: "proxy-pools", labelKey: "nav.proxyPools", icon: "router" },
  { id: "combos", labelKey: "nav.combos", icon: "layers" },
  { id: "usage", labelKey: "nav.usage", icon: "bar_chart" },
  { id: "quota", labelKey: "nav.quota", icon: "data_usage" },
];

const INTEGRATION_ITEMS: NavItem[] = [
  { id: "cli-tools", labelKey: "nav.cliTools", icon: "terminal" },
];

const SYSTEM_ITEMS: NavItem[] = [
  { id: "settings", labelKey: "nav.settings", icon: "settings" },
];

export default function Sidebar({
  activePage,
  onNavigate,
  onClose,
  hasKV,
  hasAI,
  onLock,
}: {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  onClose?: () => void;
  hasKV: boolean;
  hasAI: boolean;
  onLock: () => void;
}) {
  const { t } = useI18n();

  const handleSelect = (id: PageId) => {
    onNavigate(id);
    onClose?.();
  };

  const renderItem = (item: NavItem) => {
    const active = activePage === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => handleSelect(item.id)}
        className={cn(
          "w-full flex items-center gap-3 px-3 py-2 rounded-lg transition-all group text-left",
          active
            ? "bg-primary/10 text-primary"
            : "text-text-muted hover:bg-surface-2 hover:text-text-main"
        )}
      >
        <span
          className={cn(
            "material-symbols-outlined text-[18px]",
            active ? "fill-1" : "group-hover:text-primary transition-colors"
          )}
        >
          {item.icon}
        </span>
        <span className="text-[13px] font-medium">{t(item.labelKey)}</span>
      </button>
    );
  };

  return (
    <aside className="flex w-72 flex-col border-r border-border-subtle bg-vibrancy backdrop-blur-xl transition-colors duration-300 min-h-full">
      {/* macOS Traffic Lights */}
      <div className="flex items-center gap-2 px-6 pt-5 pb-2">
        <div className="w-3 h-3 rounded-full bg-[#FF5F56]" />
        <div className="w-3 h-3 rounded-full bg-[#FFBD2E]" />
        <div className="w-3 h-3 rounded-full bg-[#27C93F]" />
      </div>

      {/* Brand Header */}
      <div className="px-6 py-4 flex flex-col gap-2">
        <button
          type="button"
          onClick={() => handleSelect("endpoint")}
          className="flex items-center gap-3 text-left"
        >
          <div className="flex items-center justify-center size-9 rounded-[10px] bg-gradient-to-br from-brand-500 to-brand-700 shadow-[var(--shadow-warm)] shrink-0">
            <span className="material-symbols-outlined text-white text-[20px]">hub</span>
          </div>
          <div className="flex flex-col min-w-0">
            <h1 className="text-lg font-semibold tracking-tight text-text-main leading-tight">
              {t("app.name")}
            </h1>
            <span className="text-xs text-text-muted">v1.0.0 · Cloudflare Workers</span>
          </div>
        </button>
      </div>

      {/* Navigation */}
      <nav className="flex-1 px-4 py-2 space-y-0.5 overflow-y-auto custom-scrollbar">
        {CORE_ITEMS.map(renderItem)}

        <div className="pt-4 mt-2 space-y-0.5">
          <p className="px-3 text-[11px] font-semibold text-text-muted/60 uppercase tracking-wider mb-1.5">
            {t("nav.integrations")}
          </p>
          {INTEGRATION_ITEMS.map(renderItem)}
        </div>

        <div className="pt-4 mt-2 space-y-0.5">
          <p className="px-3 text-[11px] font-semibold text-text-muted/60 uppercase tracking-wider mb-1.5">
            {t("nav.system")}
          </p>
          {SYSTEM_ITEMS.map(renderItem)}
        </div>
      </nav>

      {/* Runtime Status Footer */}
      <div className="p-4 border-t border-border-subtle space-y-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium",
              hasKV
                ? "bg-green-500/10 text-green-600 dark:text-green-400"
                : "bg-yellow-500/10 text-yellow-600 dark:text-yellow-400"
            )}
          >
            <span className={cn("size-1.5 rounded-full", hasKV ? "bg-green-500" : "bg-yellow-500")} />
            {hasKV ? t("common.kvConnected") : t("common.kvMemory")}
          </span>
          {hasAI && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium bg-brand-500/10 text-brand-600 dark:text-brand-300">
              <span className="size-1.5 rounded-full bg-brand-500" />
              {t("common.workersAiReady")}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onLock}
          className="w-full flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
        >
          <span className="material-symbols-outlined text-[16px]">lock</span>
          <span>{t("auth.lock")}</span>
        </button>
      </div>
    </aside>
  );
}
