import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type ThemeMode = "light" | "dark" | "system";

interface ThemeContextValue {
  theme: ThemeMode;
  isDark: boolean;
  setTheme: (mode: ThemeMode) => void;
  toggleTheme: () => void;
}

const STORAGE_KEY = "edge_router_theme";
const ThemeContext = createContext<ThemeContextValue | null>(null);

function resolveIsDark(mode: ThemeMode): boolean {
  if (mode === "dark") return true;
  if (mode === "light") return false;
  if (typeof window !== "undefined") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

function applyTheme(mode: ThemeMode): void {
  const dark = resolveIsDark(mode);
  const root = document.documentElement;
  root.classList.toggle("dark", dark);
  // Keep <meta name="color-scheme"> in sync; CSS maps it back to the
  // `color-scheme` property so native UI follows the user's choice.
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) meta.content = mode === "dark" ? "dark" : mode === "light" ? "light" : "light dark";
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "light" || saved === "dark" || saved === "system") return saved;
    } catch {}
    return "system";
  });

  const [isDark, setIsDark] = useState<boolean>(() => resolveIsDark(theme));

  useEffect(() => {
    const apply = () => {
      setIsDark(resolveIsDark(theme));
      applyTheme(theme);
    };
    apply();

    // Stay in sync when the preference changes in another tab.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY && e.key !== null) return;
      setThemeState(
        e.key === null ? "system" : (e.newValue as ThemeMode | null) ?? "system"
      );
    };
    window.addEventListener("storage", onStorage);

    if (theme === "system") {
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      mq.addEventListener("change", apply);
      return () => {
        mq.removeEventListener("change", apply);
        window.removeEventListener("storage", onStorage);
      };
    }
    return () => window.removeEventListener("storage", onStorage);
  }, [theme]);

  const setTheme = useCallback((mode: ThemeMode) => {
    setThemeState(mode);
    try {
      // "system" is the absence of an override, not a stored value.
      if (mode === "system") localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, mode);
    } catch {}
  }, []);

  // Same semantics as setTheme(isDark ? "light" : "dark"), taken from the
  // current mode so it does not need isDark as a dependency.
  const toggleTheme = useCallback(() => {
    setThemeState((current) => {
      const next: ThemeMode = resolveIsDark(current) ? "light" : "dark";
      try {
        localStorage.setItem(STORAGE_KEY, next);
      } catch {}
      return next;
    });
  }, []);

  // Stable identity while theme / isDark are unchanged, so consumers that list
  // the context value in a useMemo dependency do not invalidate every render.
  const value = useMemo<ThemeContextValue>(
    () => ({ theme, isDark, setTheme, toggleTheme }),
    [theme, isDark, setTheme, toggleTheme]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error("useTheme must be used inside ThemeProvider");
  return ctx;
}
