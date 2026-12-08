import type { RefObject } from "react";
import { useI18n, type TranslationKey } from "@web/i18n";
import { useTheme, type ThemeMode } from "@web/lib/theme";
import type { PageId } from "./Sidebar";

const PAGE_META: Record<PageId, { titleKey: TranslationKey; descKey: TranslationKey; icon: string }> = {
  endpoint: { titleKey: "page.endpoint.title", descKey: "page.endpoint.desc", icon: "api" },
  providers: { titleKey: "page.providers.title", descKey: "page.providers.desc", icon: "dns" },
  "proxy-pools": { titleKey: "page.proxyPools.title", descKey: "page.proxyPools.desc", icon: "router" },
  combos: { titleKey: "page.combos.title", descKey: "page.combos.desc", icon: "layers" },
  usage: { titleKey: "page.usage.title", descKey: "page.usage.desc", icon: "bar_chart" },
  quota: { titleKey: "page.quota.title", descKey: "page.quota.desc", icon: "data_usage" },
  "cli-tools": { titleKey: "page.cliTools.title", descKey: "page.cliTools.desc", icon: "terminal" },
  settings: { titleKey: "page.settings.title", descKey: "page.settings.desc", icon: "settings" },
};

export default function Header({
  activePage,
  onMenuClick,
  onLock,
  menuOpen = false,
  menuButtonRef,
}: {
  activePage: PageId;
  onMenuClick: () => void;
  onLock: () => void;
  /** Whether the mobile navigation drawer is open (for aria-expanded). */
  menuOpen?: boolean;
  /** Trigger ref so the drawer can return focus here when it closes. */
  menuButtonRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { locale, setLocale, t } = useI18n();
  const { theme, setTheme } = useTheme();
  const meta = PAGE_META[activePage];
  const menuLabel = menuOpen ? t("nav.closeMenu") : t("nav.openMenu");

  // P2-26: an explicit 3-state control so a user who once picked light/dark can
  // get back to following the OS instead of clearing localStorage by hand.
  const themeOptions: { value: ThemeMode; icon: string; label: string }[] = [
    { value: "light", icon: "light_mode", label: t("common.theme.light") },
    { value: "dark", icon: "dark_mode", label: t("common.theme.dark") },
    { value: "system", icon: "brightness_auto", label: t("common.theme.system") },
  ];

  return (
    <header className="shrink-0 flex items-center justify-between gap-3 px-4 lg:px-8 pt-3 pb-2.5 border-b border-border-subtle bg-surface/60 backdrop-blur-xl lg:bg-transparent lg:backdrop-blur-none z-20">
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <button
          ref={menuButtonRef}
          type="button"
          onClick={onMenuClick}
          className="lg:hidden text-text-main hover:text-primary transition-colors shrink-0"
          aria-label={menuLabel}
          title={menuLabel}
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
        >
          <span className="material-symbols-outlined">menu</span>
        </button>

        <div className="flex items-center gap-2.5 min-w-0">
          <span className="material-symbols-outlined text-[20px] text-primary shrink-0">
            {meta.icon}
          </span>
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-semibold text-text-main truncate leading-tight">
              {t(meta.titleKey)}
            </h1>
            <p className="text-xs text-text-muted truncate hidden sm:block">{t(meta.descKey)}</p>
          </div>
        </div>
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        {/* Language Switcher (en primary / vi secondary) */}
        <div
          className="inline-flex items-center p-0.5 rounded-lg bg-surface-2 border border-border-subtle"
          title={t("common.language")}
        >
          <button
            type="button"
            onClick={() => setLocale("en")}
            className={`px-2 py-1 rounded-md text-xs font-semibold transition-all ${
              locale === "en"
                ? "bg-surface text-text-main shadow-sm"
                : "text-text-muted hover:text-text-main"
            }`}
          >
            EN
          </button>
          <button
            type="button"
            onClick={() => setLocale("vi")}
            className={`px-2 py-1 rounded-md text-xs font-semibold transition-all ${
              locale === "vi"
                ? "bg-surface text-text-main shadow-sm"
                : "text-text-muted hover:text-text-main"
            }`}
          >
            VI
          </button>
        </div>

        {/* Theme: light / dark / system (P2-26) */}
        <div
          role="group"
          aria-label={t("common.switchTheme")}
          title={t("common.switchTheme")}
          className="inline-flex items-center p-0.5 rounded-lg bg-surface-2 border border-border-subtle"
        >
          {themeOptions.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setTheme(opt.value)}
              aria-pressed={theme === opt.value}
              aria-label={opt.label}
              title={opt.label}
              className={`flex items-center justify-center size-7 rounded-md transition-all ${
                theme === opt.value
                  ? "bg-surface text-text-main shadow-sm"
                  : "text-text-muted hover:text-text-main"
              }`}
            >
              <span className="material-symbols-outlined text-[16px]">{opt.icon}</span>
            </button>
          ))}
        </div>

        {/* Lock Session */}
        <button
          type="button"
          onClick={onLock}
          className="flex items-center justify-center size-9 rounded-full text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
          aria-label={t("auth.lock")}
          title={t("auth.lock")}
        >
          <span className="material-symbols-outlined text-[20px]">logout</span>
        </button>
      </div>
    </header>
  );
}
