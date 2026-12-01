import { useCallback, useEffect, useState } from "react";
import {
  apiFetch,
  getStoredToken,
  setStoredToken,
  setUnauthorizedHandler,
  type AdminConfigResponse,
} from "@web/lib/api";
import { ThemeProvider } from "@web/lib/theme";
import { I18nProvider } from "@web/i18n";
import { ToastProvider } from "@web/lib/toast";
import DashboardLayout from "@web/components/layout/DashboardLayout";
import AuthGate from "@web/components/layout/AuthGate";
import type { PageId } from "@web/components/layout/Sidebar";
import EndpointPage from "@web/pages/EndpointPage";
import ProvidersPage from "@web/pages/ProvidersPage";
import ProviderDetailPage from "@web/pages/ProviderDetailPage";
import CombosPage from "@web/pages/CombosPage";
import UsagePage from "@web/pages/UsagePage";
import QuotaPage from "@web/pages/QuotaPage";
import CliToolsPage from "@web/pages/CliToolsPage";
import SettingsPage from "@web/pages/SettingsPage";
import ProxyPoolsPage from "@web/pages/ProxyPoolsPage";

const VALID_PAGES: PageId[] = ["endpoint", "providers", "proxy-pools", "combos", "usage", "quota", "cli-tools", "settings"];

function routeFromPath(pathname: string): { page: PageId; providerId: string | null } {
  const clean = pathname.replace(/^\/+|\/+$/g, "");
  if (!clean || clean.toLowerCase() === "dashboard") {
    return { page: "endpoint", providerId: null };
  }
  const stripped = clean.replace(/^dashboard\//i, "");
  const providerMatch = stripped.match(/^providers\/([^/]+)$/i);
  if (providerMatch) {
    return { page: "providers", providerId: decodeURIComponent(providerMatch[1]) };
  }
  const lower = stripped.toLowerCase();
  if ((VALID_PAGES as string[]).includes(lower)) {
    return { page: lower as PageId, providerId: null };
  }
  return { page: "endpoint", providerId: null };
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
  const [authState, setAuthState] = useState<"checking" | "authenticated" | "locked">("checking");
  const [hasKV, setHasKV] = useState(false);
  const [hasAI, setHasAI] = useState(false);

  const handleLock = useCallback(() => {
    setStoredToken("");
    setAuthState("locked");
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(handleLock);
    return () => setUnauthorizedHandler(null);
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
      setAuthState("authenticated");
      return true;
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    const existing = getStoredToken();
    if (!existing) {
      setAuthState("locked");
      return;
    }
    verifyToken(existing).then((ok) => {
      if (!ok) {
        setStoredToken("");
        setAuthState("locked");
      }
    });
  }, [verifyToken]);

  const navigate = (page: PageId) => {
    setActivePage(page);
    setSelectedProviderId(null);
    const targetPath = page === "endpoint" ? "/" : `/${page}`;
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
  };

  const navigateToProvider = (providerId: string) => {
    setActivePage("providers");
    setSelectedProviderId(providerId);
    const targetPath = `/providers/${encodeURIComponent(providerId)}`;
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
      <div className="min-h-screen w-full bg-bg flex items-center justify-center text-text-muted">
        <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
      </div>
    );
  }

  if (authState === "locked") {
    return <AuthGate onAuthenticated={verifyToken} />;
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
            onConfigLoaded={(cfg) => {
              setHasKV(Boolean(cfg.hasKV));
              setHasAI(Boolean(cfg.hasAI));
            }}
          />
        ) : (
          <ProvidersPage
            onSelectProvider={navigateToProvider}
            onConfigLoaded={(cfg) => {
              setHasKV(Boolean(cfg.hasKV));
              setHasAI(Boolean(cfg.hasAI));
            }}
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
    <ThemeProvider>
      <I18nProvider>
        <ToastProvider>
          <AppShell />
        </ToastProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}
