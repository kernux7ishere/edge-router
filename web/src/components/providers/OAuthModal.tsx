import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@web/lib/api";
import { useToast } from "@web/lib/toast";
import Modal from "@web/components/ui/Modal";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";

export default function OAuthModal({
  isOpen,
  onClose,
  onSuccess,
  providerName = "Antigravity",
}: {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void | Promise<void>;
  providerName?: string;
}) {
  const { notify } = useToast();
  const [step, setStep] = useState<"waiting" | "success" | "error">("waiting");
  const [authUrl, setAuthUrl] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const popupRef = useRef<Window | null>(null);

  const startFlow = useCallback(async () => {
    setStep("waiting");
    setError(null);
    setCallbackUrl("");
    setSuccessMsg("");
    try {
      const res = await apiFetch<{ ok: boolean; authUrl: string; state: string }>(
        "/api/oauth/antigravity/authorize-url"
      );
      setAuthUrl(res.authUrl || "");
      if (res.authUrl && typeof window !== "undefined") {
        try {
          popupRef.current = window.open(
            res.authUrl,
            "antigravity_oauth",
            "width=600,height=700"
          );
        } catch {
          // Popup blocked — user can copy Step 1 URL manually
        }
      }
    } catch (err: any) {
      setError(err.message || "Failed to initialize OAuth flow");
      setStep("error");
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    startFlow();
  }, [isOpen, startFlow]);

  useEffect(() => {
    if (!isOpen) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "antigravity_oauth_success") {
        setSuccessMsg("Google account connected successfully.");
        setStep("success");
        onSuccess();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isOpen, onSuccess]);

  const handleCopyUrl = async () => {
    if (!authUrl) return;
    try {
      await navigator.clipboard.writeText(authUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      notify("warning", "Clipboard access blocked");
    }
  };

  const handleConnect = async () => {
    const token = callbackUrl.trim();
    if (!token) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await apiFetch<{ ok: boolean; message?: string; error?: string }>(
        "/api/oauth/antigravity/import",
        {
          method: "POST",
          body: JSON.stringify({ token }),
        }
      );
      if (!res.ok) {
        throw new Error(res.error || "Failed to connect account");
      }
      setSuccessMsg(res.message || "Google account connected successfully.");
      setStep("success");
      await onSuccess();
    } catch (err: any) {
      setError(err.message || "Failed to exchange OAuth callback");
      setStep("error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={`Connect ${providerName}`} size="lg">
      <div className="flex flex-col gap-4">
        {step === "waiting" && (
          <>
            <div className="flex items-center gap-2.5 px-3 py-2.5 border border-border-subtle rounded-[10px] bg-surface-2/60">
              <span className="material-symbols-outlined text-[18px] text-primary animate-spin">
                progress_activity
              </span>
              <span className="text-sm text-text-main">Waiting for popup authorization...</span>
            </div>

            <div className="flex items-center gap-3 my-0.5">
              <div className="flex-1 h-px bg-border-subtle" />
              <span className="text-[11px] font-medium text-text-muted uppercase tracking-wider">
                Or paste callback URL manually
              </span>
              <div className="flex-1 h-px bg-border-subtle" />
            </div>

            <div className="space-y-4">
              <div>
                <p className="text-sm font-medium text-text-main mb-2">
                  Step 1: Open this URL in your browser
                </p>
                <div className="flex items-center gap-2">
                  <Input
                    value={authUrl}
                    readOnly
                    className="flex-1 font-mono text-xs"
                    placeholder="Generating authorization URL..."
                  />
                  <Button
                    variant="secondary"
                    size="md"
                    icon={copied ? "check" : "content_copy"}
                    onClick={handleCopyUrl}
                    disabled={!authUrl}
                  >
                    {copied ? "Copied" : "Copy"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="md"
                    icon="open_in_new"
                    onClick={() => authUrl && window.open(authUrl, "_blank", "noopener,noreferrer")}
                    disabled={!authUrl}
                    title="Open in new tab"
                  />
                </div>
              </div>

              <div>
                <p className="text-sm font-medium text-text-main mb-1">
                  Step 2: Paste the callback URL here
                </p>
                <p className="text-xs text-text-muted mb-2">
                  After authorization, copy the full callback URL from your browser (or paste a{" "}
                  <code>refresh_token</code> / JSON credential).
                </p>
                <Input
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder="http://127.0.0.1:443/callback?code=..."
                  className="font-mono text-xs"
                />
              </div>
            </div>

            <div className="flex gap-2 pt-1">
              <Button
                onClick={handleConnect}
                loading={submitting}
                disabled={!callbackUrl.trim()}
                fullWidth
              >
                Connect
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </>
        )}

        {step === "success" && (
          <div className="text-center py-4 space-y-4">
            <div className="inline-flex items-center justify-center w-14 h-14 rounded-full bg-green-500/10 text-green-500">
              <span className="material-symbols-outlined text-[32px]">check_circle</span>
            </div>
            <div>
              <h3 className="text-base font-semibold text-text-main">Connected!</h3>
              <p className="text-sm text-text-muted mt-1">{successMsg}</p>
            </div>
            <Button onClick={onClose} fullWidth>
              Done
            </Button>
          </div>
        )}

        {step === "error" && (
          <div className="space-y-4">
            <div className="flex items-start gap-2.5 p-3 rounded-[10px] bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-sm">
              <span className="material-symbols-outlined text-[18px] shrink-0 mt-0.5">error</span>
              <span className="break-words">{error || "OAuth connection failed."}</span>
            </div>
            <div className="flex gap-2">
              <Button onClick={() => setStep("waiting")} fullWidth>
                Try Again
              </Button>
              <Button onClick={onClose} variant="ghost" fullWidth>
                Cancel
              </Button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
