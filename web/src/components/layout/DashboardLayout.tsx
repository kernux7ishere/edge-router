import { useState, type ReactNode } from "react";
import { useToast, type ToastType } from "@web/lib/toast";
import Sidebar, { type PageId } from "./Sidebar";
import Header from "./Header";

function getToastStyle(type: ToastType) {
  if (type === "success") {
    return {
      wrapper: "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400",
      icon: "check_circle",
    };
  }
  if (type === "error") {
    return {
      wrapper: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
      icon: "error",
    };
  }
  if (type === "warning") {
    return {
      wrapper: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      icon: "warning",
    };
  }
  return {
    wrapper: "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400",
    icon: "info",
  };
}

export default function DashboardLayout({
  activePage,
  onNavigate,
  hasKV,
  hasAI,
  onLock,
  children,
}: {
  activePage: PageId;
  onNavigate: (page: PageId) => void;
  hasKV: boolean;
  hasAI: boolean;
  onLock: () => void;
  children: ReactNode;
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { toasts, dismiss } = useToast();

  return (
    <div className="flex h-screen w-full overflow-hidden bg-bg">
      {/* Toast Stack */}
      <div className="fixed top-4 right-4 z-[80] flex w-[min(92vw,380px)] flex-col gap-2 pointer-events-none">
        {toasts.map((n) => {
          const style = getToastStyle(n.type);
          return (
            <div
              key={n.id}
              className={`pointer-events-auto rounded-lg border px-3 py-2 shadow-lg backdrop-blur-md bg-surface/90 ${style.wrapper}`}
            >
              <div className="flex items-start gap-2">
                <span className="material-symbols-outlined text-[18px] leading-5">{style.icon}</span>
                <div className="min-w-0 flex-1">
                  {n.title ? <p className="text-xs font-semibold mb-0.5">{n.title}</p> : null}
                  <p className="text-xs whitespace-pre-wrap break-words">{n.message}</p>
                </div>
                <button
                  type="button"
                  onClick={() => dismiss(n.id)}
                  className="text-current/70 hover:text-current"
                  aria-label="Dismiss notification"
                >
                  <span className="material-symbols-outlined text-[16px]">close</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Mobile Sidebar Overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/25 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Desktop Sidebar */}
      <div className="hidden lg:flex">
        <Sidebar
          activePage={activePage}
          onNavigate={onNavigate}
          hasKV={hasKV}
          hasAI={hasAI}
          onLock={onLock}
        />
      </div>

      {/* Mobile Sidebar */}
      <div
        className={`fixed inset-y-0 left-0 z-50 transform lg:hidden transition-transform duration-300 ease-in-out ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <Sidebar
          activePage={activePage}
          onNavigate={onNavigate}
          onClose={() => setSidebarOpen(false)}
          hasKV={hasKV}
          hasAI={hasAI}
          onLock={onLock}
        />
      </div>

      {/* Main Content */}
      <main className="flex flex-col flex-1 h-full min-w-0 relative transition-colors duration-300 isolate">
        <div className="landing-grid absolute inset-0 pointer-events-none -z-10" aria-hidden="true" />
        <Header
          activePage={activePage}
          onMenuClick={() => setSidebarOpen(true)}
          onLock={onLock}
        />
        <div
          data-scroll-root
          className="flex-1 overflow-y-auto custom-scrollbar p-5 sm:p-6 lg:p-10"
        >
          <div className="max-w-7xl mx-auto">{children}</div>
        </div>
      </main>
    </div>
  );
}
