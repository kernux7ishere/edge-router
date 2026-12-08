import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@web/lib/api";
import { useToast } from "@web/lib/toast";
import Modal from "@web/components/ui/Modal";
import Button from "@web/components/ui/Button";
import Input from "@web/components/ui/Input";
import Badge from "@web/components/ui/Badge";
import { isTransientPollError, pollBackoffMs, shouldRetryPoll } from "@web/lib/oauthPoll";

type StartResponse =
  | {
      ok: true;
      flowType: "pkce" | "callback";
      authUrl: string;
      state: string;
      redirectUri: string;
      instructions?: string;
    }
  | {
      ok: true;
      flowType: "device_code";
      deviceCode: string;
      userCode: string;
      verificationUri: string;
      verificationUriComplete?: string;
      expiresIn: number;
      interval: number;
    };

export default function OAuthModal({
  isOpen,
  onClose,
  onSuccess,
  providerId = "antigravity",
  providerName = "Antigravity",
}: {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void | Promise<void>;
  providerId?: string;
  providerName?: string;
}) {
  const { notify } = useToast();
  const [step, setStep] = useState<"waiting" | "success" | "error">("waiting");
  const [flowType, setFlowType] = useState<"pkce" | "callback" | "device_code">("callback");
  const [authUrl, setAuthUrl] = useState("");
  const [oauthState, setOauthState] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  const [instructions, setInstructions] = useState("");

  // Device code state
  const [deviceCode, setDeviceCode] = useState("");
  const [userCode, setUserCode] = useState("");
  const [verificationUri, setVerificationUri] = useState("");
  const [pollIntervalSec, setPollIntervalSec] = useState(5);

  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The poll / message effects must not restart when the parent re-creates its
  // callback, so they call the latest onSuccess through a ref.
  const onSuccessRef = useRef(onSuccess);
  onSuccessRef.current = onSuccess;

  const clearPollTimer = () => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const startFlow = useCallback(async () => {
    clearPollTimer();
    setStep("waiting");
    setError(null);
    setCallbackUrl("");
    setSuccessMsg("");
    setAuthUrl("");
    setDeviceCode("");
    setUserCode("");
    setVerificationUri("");
    setInstructions("");

    try {
      const res = await apiFetch<StartResponse>(
        `/api/oauth/${encodeURIComponent(providerId)}/start`,
        { method: "POST", body: JSON.stringify({}) }
      );
      setFlowType(res.flowType);

      if (res.flowType === "device_code") {
        // No code = nothing can poll: show the error instead of a "waiting"
        // spinner that never advances (the poll effect bails on empty code).
        if (!res.deviceCode) {
          setStep("error");
          setError("The server did not return a device code. Try again.");
          return;
        }
        setDeviceCode(res.deviceCode);
        setUserCode(res.userCode || "");
        setVerificationUri(res.verificationUriComplete || res.verificationUri || "");
        setPollIntervalSec(Math.max(2, res.interval || 5));
      } else {
        setAuthUrl(res.authUrl || "");
        setOauthState(res.state || "");
        setInstructions(res.instructions || "");
        if (res.authUrl && typeof window !== "undefined") {
          try {
            popupRef.current = window.open(
              res.authUrl,
              `${providerId}_oauth`,
              "width=600,height=700"
            );
          } catch {}
        }
      }
    } catch (err: any) {
      setError(err.message || "Failed to initialize OAuth flow");
      setStep("error");
    }
  }, [providerId]);

  useEffect(() => {
    if (!isOpen) {
      clearPollTimer();
      return;
    }
    startFlow();
    return () => clearPollTimer();
  }, [isOpen, startFlow]);

  // Device code polling loop
  useEffect(() => {
    if (!isOpen || step !== "waiting" || flowType !== "device_code" || !deviceCode) return;
    let cancelled = false;
    // Consecutive transient failures (network/timeout) for the current wait;
    // a successful poll resets it.
    let failures = 0;

    const pollOnce = async () => {
      if (cancelled) return;
      let delayMs = pollIntervalSec * 1000;
      try {
        const res = await apiFetch<{
          ok: boolean;
          status: "pending" | "connected" | "error";
          message?: string;
          error?: string;
        }>(`/api/oauth/${encodeURIComponent(providerId)}/poll`, {
          method: "POST",
          body: JSON.stringify({ deviceCode }),
        });
        if (cancelled) return;
        failures = 0;
        if (res.status === "connected") {
          setSuccessMsg(res.message || `${providerName} connected successfully.`);
          setStep("success");
          await onSuccessRef.current();
          return;
        }
        // Only an explicit server verdict is terminal.
        if (res.status === "error") {
          setError(res.error || "Authorization failed");
          setStep("error");
          return;
        }
      } catch (err: any) {
        if (cancelled) return;
        // A fetch/timeout failure is not an authorization failure: retry with
        // backoff a few times, only give up after N consecutive errors.
        if (isTransientPollError(err) && shouldRetryPoll(failures + 1)) {
          failures += 1;
          delayMs = pollBackoffMs(pollIntervalSec * 1000, failures);
        } else {
          setError(err?.message || "Polling failed");
          setStep("error");
          return;
        }
      }
      if (!cancelled) {
        pollTimerRef.current = setTimeout(pollOnce, delayMs);
      }
    };

    pollTimerRef.current = setTimeout(pollOnce, pollIntervalSec * 1000);
    return () => {
      cancelled = true;
      clearPollTimer();
    };
  }, [isOpen, step, flowType, deviceCode, pollIntervalSec, providerId, providerName]);

  useEffect(() => {
    if (!isOpen) return;
    const onMessage = (event: MessageEvent) => {
      // P2-6: `message` events are delivered from any origin. Only the gateway's
      // own OAuth callback page may report success; anything else is ignored.
      const ownOrigin = typeof window !== "undefined" ? window.location.origin : "";
      if (!ownOrigin || event.origin !== ownOrigin) return;
      if (event.data?.type === "antigravity_oauth_success" && providerId === "antigravity") {
        setSuccessMsg("Google account connected successfully.");
        setStep("success");
        onSuccessRef.current();
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isOpen, providerId]);

  const handleCopy = async (text: string, isCode = false) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      if (isCode) {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 1800);
      } else {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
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
        `/api/oauth/${encodeURIComponent(providerId)}/exchange`,
        {
          method: "POST",
          body: JSON.stringify({ callbackUrl: token, state: oauthState }),
        }
      );
      if (!res.ok) {
        throw new Error(res.error || "Failed to connect account");
      }
      setSuccessMsg(res.message || `${providerName} connected successfully.`);
      setStep("success");
      await onSuccessRef.current();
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
        {step === "waiting" && flowType === "device_code" && (
          <>
            <div className="flex items-center gap-2.5 px-3 py-2.5 border border-border-subtle rounded-[10px] bg-surface-2/60">
              <span className="material-symbols-outlined text-[18px] text-primary animate-spin">
                progress_activity
              </span>
              <span className="text-sm text-text-main">
                Waiting for authorization in browser...
              </span>
            </div>

            {userCode && (
              <div className="p-4 rounded-xl border border-border-subtle bg-surface-2/40 flex flex-col items-center gap-2">
                <span className="text-xs text-text-muted uppercase tracking-wider">
                  Verification Code
                </span>
                <div className="flex items-center gap-2">
                  <Badge variant="primary" size="md">
                    <span className="font-mono text-base tracking-widest px-1">{userCode}</span>
                  </Badge>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={copiedCode ? "check" : "content_copy"}
                    onClick={() => handleCopy(userCode, true)}
                  >
                    {copiedCode ? "Copied" : "Copy"}
                  </Button>
                </div>
              </div>
            )}

            <div>
              <p className="text-sm font-medium text-text-main mb-2">
                Open this verification URL in your browser:
              </p>
              <div className="flex items-center gap-2">
                <Input
                  value={verificationUri}
                  readOnly
                  className="flex-1 font-mono text-xs"
                  placeholder="Generating verification URL..."
                />
                <Button
                  variant="secondary"
                  size="md"
                  icon={copied ? "check" : "content_copy"}
                  onClick={() => handleCopy(verificationUri)}
                  disabled={!verificationUri}
                >
                  {copied ? "Copied" : "Copy"}
                </Button>
                <Button
                  variant="primary"
                  size="md"
                  icon="open_in_new"
                  onClick={() =>
                    verificationUri && window.open(verificationUri, "_blank", "noopener,noreferrer")
                  }
                  disabled={!verificationUri}
                >
                  Open
                </Button>
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <Button onClick={onClose} variant="ghost">
                Cancel
              </Button>
            </div>
          </>
        )}

        {step === "waiting" && flowType !== "device_code" && (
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
                    onClick={() => handleCopy(authUrl)}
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
                  {instructions ||
                    "After authorization, copy the full callback URL from your browser (or paste a token / JSON credential)."}
                </p>
                <Input
                  value={callbackUrl}
                  onChange={(e) => setCallbackUrl(e.target.value)}
                  placeholder="http://127.0.0.1:.../callback?code=..."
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
              <Button onClick={startFlow} fullWidth>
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
