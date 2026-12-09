import { cn } from "@web/components/ui/cn";
import { useI18n, type TranslationKey } from "@web/i18n";
// P2-23: single source of truth shared with /health (src/config/version.ts).
import { APP_VERSION } from "@/config/version";

export type { PageId } from "@web/lib/appRoutes";
import type { PageId } from "@web/lib/appRoutes";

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
}: {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  onClose?: () => void;
  hasKV: boolean;
  hasAI: boolean;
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

  // The mobile drawer (`onClose` is only passed there) sits over dimmed page
  // content: a translucent panel let that content bleed through and read as
  // murky gray. It is opaque; the desktop sidebar keeps its material look,
  // where nothing scrolls underneath it.
  return (
    <aside
      className={cn(
        "flex w-72 flex-col border-r border-border-subtle transition-colors duration-300 min-h-full",
        onClose ? "bg-surface shadow-2xl" : "bg-vibrancy backdrop-blur-xl"
      )}
    >
      {/* Brand Header */}
      <div className="px-6 py-4 flex items-start gap-2">
        <button
          type="button"
          onClick={() => handleSelect("endpoint")}
          className="flex items-center gap-3 text-left min-w-0 flex-1"
        >
          <div className="flex items-center justify-center size-9 rounded-[10px] bg-gradient-to-br from-brand-500 to-brand-700 shadow-[var(--shadow-warm)] shrink-0">
            <span className="material-symbols-outlined text-white text-[20px]">hub</span>
          </div>
          <div className="flex flex-col min-w-0">
            <h1 className="text-lg font-semibold tracking-tight text-text-main leading-tight">
              {t("app.name")}
            </h1>
            <span className="text-xs text-text-muted">v{APP_VERSION} · Cloudflare Workers</span>
          </div>
        </button>
        {/* P2-24: the drawer is the only place `onClose` is passed; on desktop
            there is nothing to close, so no button is rendered. */}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 flex items-center justify-center size-8 -mr-2 rounded-lg text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
            aria-label={t("nav.closeDrawer")}
            title={t("nav.closeDrawer")}
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        )}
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
        {/* Lock lives in the header (one control); the sidebar only shows status. */}
      </div>
    </aside>
  );
}
