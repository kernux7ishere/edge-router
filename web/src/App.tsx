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
import CombosPage from "@web/pages/CombosPage";
import UsagePage from "@web/pages/UsagePage";
import CliToolsPage from "@web/pages/CliToolsPage";
import SettingsPage from "@web/pages/SettingsPage";

const VALID_PAGES: PageId[] = ["endpoint", "providers", "combos", "usage", "cli-tools", "settings"];

function pageFromPath(pathname: string): PageId {
  const clean = pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!clean || clean === "dashboard") return "endpoint";
  const stripped = clean.replace(/^dashboard\//, "");
  if ((VALID_PAGES as string[]).includes(stripped)) return stripped as PageId;
  return "endpoint";
}

function AppShell() {
  const [activePage, setActivePage] = useState<PageId>(() =>
    typeof window !== "undefined" ? pageFromPath(window.location.pathname) : "endpoint"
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
      setActivePage(pageFromPath(window.location.pathname));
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
    const targetPath = page === "endpoint" ? "/" : `/${page}`;
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, "", targetPath);
    }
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
      {activePage === "providers" && (
        <ProvidersPage
          onConfigLoaded={(cfg) => {
            setHasKV(Boolean(cfg.hasKV));
            setHasAI(Boolean(cfg.hasAI));
          }}
        />
      )}
      {activePage === "combos" && <CombosPage />}
      {activePage === "usage" && <UsagePage />}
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
