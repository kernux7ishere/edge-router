import { useCallback, useEffect, useState } from "react";
import {
  apiFetch,
  getStoredToken,
  setStoredToken,
  setUnauthorizedHandler,
  type AdminConfigResponse,
} from "@web/lib/api";
import { ThemeProvider } from "@web/lib/theme";
import { I18nProvider, useI18n, type TranslationKey } from "@web/i18n";
import { ToastProvider } from "@web/lib/toast";
import { SESSION_LOCK_EVENT } from "@web/lib/sessionLock";
import { ApiError } from "@web/lib/api";
import { classifyBootError, type BootErrorKind } from "@web/lib/bootError";
import { ErrorBoundary } from "@web/components/ErrorBoundary";
import DashboardLayout from "@web/components/layout/DashboardLayout";
import AuthGate from "@web/components/layout/AuthGate";
import type { PageId } from "@web/components/layout/Sidebar";
import { pathForPage, pathForProvider, routeFromPath } from "@web/lib/appRoutes";
import EndpointPage from "@web/pages/EndpointPage";
import ProvidersPage from "@web/pages/ProvidersPage";
import ProviderDetailPage from "@web/pages/ProviderDetailPage";
import CombosPage from "@web/pages/CombosPage";
import UsagePage from "@web/pages/UsagePage";
import QuotaPage from "@web/pages/QuotaPage";
import CliToolsPage from "@web/pages/CliToolsPage";
import SettingsPage from "@web/pages/SettingsPage";
import ProxyPoolsPage from "@web/pages/ProxyPoolsPage";

const BOOT_ERROR_COPY: Record<
  BootErrorKind,
  { titleKey: TranslationKey; bodyKey: TranslationKey; icon: string }
> = {
  timeout: { titleKey: "boot.timeoutTitle", bodyKey: "boot.timeoutBody", icon: "hourglass_disabled" },
  network: { titleKey: "boot.networkTitle", bodyKey: "boot.networkBody", icon: "wifi_off" },
  server: { titleKey: "boot.serverTitle", bodyKey: "boot.serverBody", icon: "cloud_off" },
  default: { titleKey: "boot.errorTitle", bodyKey: "boot.errorBody", icon: "cloud_off" },
};

/** The boot-error screen for `authState === "checking-error"` (P2-22). */
function BootErrorScreen({
  kind,
  message,
  onRetry,
  onSignInAgain,
}: {
  kind: BootErrorKind;
  message: string;
  onRetry: () => void;
  onSignInAgain: () => void;
}) {
  const { t } = useI18n();
  const copy = BOOT_ERROR_COPY[kind];
  return (
    <div className="min-h-screen w-full bg-bg flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-xl border border-border-subtle bg-surface p-5 space-y-3 text-center">
        <div className="flex items-center justify-center gap-2 text-amber-500">
          <span className="material-symbols-outlined">{copy.icon}</span>
          <h1 className="text-base font-semibold">{t(copy.titleKey)}</h1>
        </div>
        <p className="text-sm text-text-muted">{t(copy.bodyKey)}</p>
        <pre className="max-h-32 overflow-auto rounded-lg bg-bg p-2 text-[11px] font-mono text-text-main whitespace-pre-wrap break-words text-left">
          {message}
        </pre>
        <div className="flex justify-center gap-2">
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg bg-primary px-3 py-1.5 text-sm font-medium text-white cursor-pointer"
          >
            {t("common.retry")}
          </button>
          <button
            type="button"
            onClick={onSignInAgain}
            className="rounded-lg border border-border-subtle px-3 py-1.5 text-sm cursor-pointer"
          >
            {t("auth.signInAgain")}
          </button>
        </div>
      </div>
    </div>
  );
}

function AppShell() {
  const initialRoute =
    typeof window !== "undefined"
      ? routeFromPath(window.location.pathname)
      : { page: "endpoint" as PageId, providerId: null };
  const [activePage, setActivePage] = useState<PageId>(initialRoute.page);
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(
    initialRoute.providerId
  );
  const [authState, setAuthState] = useState<
    "checking" | "checking-error" | "authenticated" | "locked"
  >("checking");
  /**
   * Set when the boot check failed for a reason other than "wrong token"
   * (timeout, network, server error). The app must never wait on `checking`
   * forever: a stalled `/config` on a slow link used to leave the dashboard on
   * a spinner with no message and no way to retry.
   */
  const [bootError, setBootError] = useState("");
  /** P2-22: what failed, so the headline can match (timeout / network / server). */
  const [bootErrorKind, setBootErrorKind] = useState<BootErrorKind>("default");
  const [hasKV, setHasKV] = useState(false);
  const [hasAI, setHasAI] = useState(false);

  /**
   * Stable across renders: `ProviderDetailPage` fetches `/api/admin/config` in
   * a `useCallback` that lists `onConfigLoaded` as a dependency, so an inline
   * arrow re-triggers the fetch on every render (setState -> render -> fetch).
   */
  const handleConfigLoaded = useCallback((cfg: AdminConfigResponse) => {
    setHasKV(Boolean(cfg.hasKV));
    setHasAI(Boolean(cfg.hasAI));
  }, []);

  const handleLock = useCallback(() => {
    setStoredToken("");
    setAuthState("locked");
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleLock);
    return () => setUnauthorizedHandler(null);
  }, [handleLock]);

  // P1-18: a page that deliberately dropped this browser's token (e.g.
  // "Revert to Env Token") asks the app to show the login gate immediately,
  // instead of leaving a dead token behind for the next request to 401 on.
  useEffect(() => {
    const onLocked = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) setBootError(detail.message);
      handleLock();
    };
    window.addEventListener(SESSION_LOCK_EVENT, onLocked);
    return () => window.removeEventListener(SESSION_LOCK_EVENT, onLocked);
  }, [handleLock]);

  useEffect(() => {
    const onPopState = () => {
      const next = routeFromPath(window.location.pathname);
      setActivePage(next.page);
      setSelectedProviderId(next.providerId);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const verifyToken = useCallback(async (token: string): Promise<boolean> => {
    try {
      const cfg = await apiFetch<AdminConfigResponse>("/api/admin/config", {
        tokenOverride: token,
      });
      setStoredToken(token);
      setHasKV(Boolean(cfg.hasKV));
      setHasAI(Boolean(cfg.hasAI));
      setBootError("");
      setAuthState("authenticated");
      return true;
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      // 401 = the token is wrong (retry by typing it). Anything else (timeout
      // status 0, 5xx, network) is a transient problem worth retrying the same
      // token; keep the token and show the error on the login screen.
      const transient = status !== 401;
      if (!transient) {
        // A rejected master token is useless to keep: clear it and ask again.
        setStoredToken("");
        setBootError("");
        setAuthState("locked");
      } else {
        setBootError(err instanceof Error ? err.message : String(err));
        setBootErrorKind(classifyBootError(err));
        setAuthState("checking-error");
      }
      return false;
    }
  }, []);

  useEffect(() => {
    const existing = getStoredToken();
    if (!existing) {
      setAuthState("locked");
      return;
    }
    setAuthState("checking");
    setBootError("");
    // On 401 `verifyToken` already moved to "locked" and cleared the token; on
    // a timeout/5xx it keeps the token so "Retry" can re-use it.
    void verifyToken(existing);
  }, [verifyToken]);

  const retryBoot = useCallback(() => {
    const token = getStoredToken();
    if (!token) {
      setAuthState("locked");
      return;
    }
    setAuthState("checking");
    setBootError("");
    void verifyToken(token);
  }, [verifyToken]);

  const navigate = (page: PageId) => {
    setActivePage(page);
    setSelectedProviderId(null);
    const targetPath = pathForPage(page);
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
  };

  const navigateToProvider = (providerId: string) => {
    setActivePage("providers");
    setSelectedProviderId(providerId);
    const targetPath = pathForProvider(providerId);
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ fromProvidersList: true }, "", targetPath);
    }
  };

  const backToProviders = () => {
    // The detail page is only reachable from the providers list, so rewind the
    // history instead of pushing an extra /providers entry. Pushing makes the
    // browser Back button re-open the detail page right after leaving it.
    if (window.history.state?.fromProvidersList) {
      window.history.back();
      return;
    }
    navigate("providers");
  };

  if (authState === "checking") {
    return (
      <div className="min-h-screen w-full bg-bg flex flex-col items-center justify-center gap-3 text-text-muted">
        <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
        <p className="text-sm">Loading…</p>
      </div>
    );
  }

  if (authState === "checking-error") {
    // The boot request timed out / failed: never leave a spinner forever.
    // P2-22: the headline names the actual failure instead of always blaming
    // the 8s timeout.
    return <BootErrorScreen kind={bootErrorKind} message={bootError} onRetry={retryBoot} onSignInAgain={handleLock} />;
  }

  if (authState === "locked") {
    return <AuthGate onAuthenticated={verifyToken} initialError={bootError} />;
  }

  return (
    <DashboardLayout
      activePage={activePage}
      onNavigate={navigate}
      hasKV={hasKV}
      hasAI={hasAI}
      onLock={handleLock}
    >
      {activePage === "endpoint" && <EndpointPage />}
      {activePage === "providers" &&
        (selectedProviderId ? (
          <ProviderDetailPage
            providerId={selectedProviderId}
            onBack={backToProviders}
            onConfigLoaded={handleConfigLoaded}
          />
        ) : (
          <ProvidersPage
            onSelectProvider={navigateToProvider}
            onConfigLoaded={handleConfigLoaded}
          />
        ))}
      {activePage === "proxy-pools" && <ProxyPoolsPage />}
  {activePage === "combos" && <CombosPage />}
      {activePage === "usage" && <UsagePage />}
      {activePage === "quota" && <QuotaPage />}
      {activePage === "cli-tools" && <CliToolsPage />}
      {activePage === "settings" && <SettingsPage />}
    </DashboardLayout>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <I18nProvider>
          <ToastProvider>
            <AppShell />
          </ToastProvider>
        </I18nProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
