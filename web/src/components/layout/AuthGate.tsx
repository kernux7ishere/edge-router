import { useState, type FormEvent } from "react";
import { useI18n } from "@web/i18n";
import { useTheme } from "@web/lib/theme";
import Button from "@web/components/ui/Button";
import Card from "@web/components/ui/Card";
import Input from "@web/components/ui/Input";

export default function AuthGate({
  onAuthenticated,
  initialError = "",
}: {
  onAuthenticated: (token: string) => Promise<boolean>;
  initialError?: string;
}) {
  const { locale, setLocale, t } = useI18n();
  const { isDark, toggleTheme } = useTheme();
  const [token, setToken] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(initialError);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError(t("auth.invalid"));
      return;
    }
    setLoading(true);
    setError("");
    const ok = await onAuthenticated(trimmed);
    if (!ok) {
      setError(t("auth.invalid"));
    }
    setLoading(false);
  };

  return (
    <div className="min-h-screen w-full dot-grid-bg flex flex-col items-center justify-center p-4 relative">
      <div className="absolute top-4 right-4 flex items-center gap-2">
        <div className="inline-flex items-center p-0.5 rounded-lg bg-surface border border-border-subtle">
          <button
            type="button"
            onClick={() => setLocale("en")}
            className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
              locale === "en" ? "bg-brand-500 text-white" : "text-text-muted hover:text-text-main"
            }`}
          >
            EN
          </button>
          <button
            type="button"
            onClick={() => setLocale("vi")}
            className={`px-2.5 py-1 rounded-md text-xs font-semibold transition-all ${
              locale === "vi" ? "bg-brand-500 text-white" : "text-text-muted hover:text-text-main"
            }`}
          >
            VI
          </button>
        </div>
        <button
          type="button"
          onClick={toggleTheme}
          className="flex items-center justify-center size-9 rounded-full bg-surface border border-border-subtle text-text-muted hover:text-text-main transition-colors"
          aria-label={t("common.switchTheme")}
        >
          <span className="material-symbols-outlined text-[18px]">
            {isDark ? "light_mode" : "dark_mode"}
          </span>
        </button>
      </div>

      <Card elev className="w-full max-w-md">
        <div className="flex items-center gap-2 mb-5">
          <div className="w-3 h-3 rounded-full bg-[#FF5F56]" />
          <div className="w-3 h-3 rounded-full bg-[#FFBD2E]" />
          <div className="w-3 h-3 rounded-full bg-[#27C93F]" />
        </div>

        <div className="flex items-center gap-3 mb-4">
          <div className="flex items-center justify-center size-10 rounded-[10px] bg-gradient-to-br from-brand-500 to-brand-700 shadow-[var(--shadow-warm)]">
            <span className="material-symbols-outlined text-white text-[22px]">hub</span>
          </div>
          <div>
            <h1 className="text-xl font-semibold text-text-main">{t("auth.title")}</h1>
            <p className="text-xs text-text-muted">{t("app.subtitle")}</p>
          </div>
        </div>

        <p className="text-sm text-text-muted mb-5">{t("auth.subtitle")}</p>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Input
            id="auth-token-input"
            type="password"
            label={t("auth.tokenLabel")}
            placeholder={t("auth.tokenPlaceholder")}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            icon="vpn_key"
            error={error}
            autoFocus
          />
          <Button type="submit" fullWidth loading={loading} icon="lock_open">
            {loading ? t("auth.verifying") : t("auth.submit")}
          </Button>
        </form>

        <p className="text-[11px] text-text-muted mt-4 leading-relaxed">
          {t("auth.failClosedHint")}
        </p>
      </Card>
    </div>
  );
}
