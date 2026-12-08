import { useEffect, useRef, useState, type ReactNode } from "react";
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
  onNavigate: onNavigateProp,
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
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const mobileDrawerRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const prevSidebarOpenRef = useRef(false);

  // Navigating from the drawer always closes it; this is the single close
  // path so a nav tap can never leave the drawer covering the content.
  const onNavigate = (page: PageId) => {
    setSidebarOpen(false);
    onNavigateProp(page);
  };

  const closeDrawer = () => setSidebarOpen(false);

  // Drawer as a modal dialog (per the Modern Web Guidance navigation-drawer
  // guide): while open, move focus into the drawer, make the content behind it
  // inert, and close on Escape. When it closes, restore the content and return
  // focus to the menu button that opened it.
  useEffect(() => {
    const main = mainRef.current;
    if (sidebarOpen) {
      main?.setAttribute("inert", "");
      document.body.style.overflow = "hidden";
      const first = mobileDrawerRef.current?.querySelector<HTMLElement>(
        "button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"
      );
      first?.focus({ preventScroll: true });
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === "Escape") closeDrawer();
      };
      document.addEventListener("keydown", onKeyDown);
      prevSidebarOpenRef.current = true;
      return () => {
        document.removeEventListener("keydown", onKeyDown);
        main?.removeAttribute("inert");
        document.body.style.overflow = "";
      };
    }
    if (prevSidebarOpenRef.current) {
      prevSidebarOpenRef.current = false;
      // Restore focus once the closing transition painted the drawer out of the
      // way; refocusing synchronously would target a still-sliding panel.
      const frame = requestAnimationFrame(() => {
        menuButtonRef.current?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [sidebarOpen]);

  // h-dvh: 100vh includes the mobile URL bar, so the layout jittered as the
  // browser chrome appeared/disappeared. dvh tracks the real viewport.
  return (
    <div className="flex h-dvh w-full overflow-hidden bg-bg">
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

      {/* Mobile Sidebar Backdrop — clearly dims the content so the drawer
          reads as a separate layer (never a half-readable page underneath). */}
      <div
        className={`fixed inset-0 z-40 bg-black/60 backdrop-blur-[2px] transition-opacity duration-300 lg:hidden ${
          sidebarOpen ? "opacity-100" : "opacity-0 pointer-events-none"
        }`}
        onClick={closeDrawer}
        aria-hidden="true"
      />

      {/* Desktop Sidebar */}
      <div className="hidden lg:flex">
        <Sidebar
          activePage={activePage}
          onNavigate={onNavigate}
          hasKV={hasKV}
          hasAI={hasAI}
        />
      </div>

      {/* Mobile Sidebar (drawer) */}
      <div
        ref={mobileDrawerRef}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
        aria-hidden={!sidebarOpen}
        // P2-24: while closed the drawer is only translated off-screen, so its
        // nav buttons stayed in the Tab order next to aria-hidden. `inert`
        // removes the whole subtree from focus and the a11y tree.
        inert={!sidebarOpen}
        className={`fixed inset-y-0 left-0 z-50 transform lg:hidden transition-transform duration-300 ease-in-out shadow-[var(--shadow-elev)] ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full pointer-events-none"
        }`}
      >
        <Sidebar
          activePage={activePage}
          onNavigate={onNavigate}
          onClose={closeDrawer}
          hasKV={hasKV}
          hasAI={hasAI}
        />
      </div>

      {/* Main Content */}
      <main
        ref={mainRef}
        className="flex flex-col flex-1 h-full min-w-0 relative transition-colors duration-300 isolate"
      >
        <div className="landing-grid absolute inset-0 pointer-events-none -z-10" aria-hidden="true" />
        <Header
          activePage={activePage}
          onMenuClick={() => setSidebarOpen(true)}
          onLock={onLock}
          menuOpen={sidebarOpen}
          menuButtonRef={menuButtonRef}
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
