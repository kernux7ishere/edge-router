import { useState } from "react";
import Badge from "@web/components/ui/Badge";
import Button from "@web/components/ui/Button";

/**
 * The one error block every surface uses (brief: one taxonomy, one display).
 *
 * Order: HTTP status badge, classification badge, retryable hint, the human
 * message (upstream message when there is one), then an expandable raw body
 * with a copy button. `upstream` is the raw upstream text/JSON, shown verbatim.
 */
export interface ErrorDetailValue {
  status?: number;
  classification?: string;
  retryable?: boolean;
  message?: string;
  /** Raw upstream body (or a safe excerpt) — the "full details". */
  upstream?: string;
  /** Extra structured context (attempts, provider/model, …). */
  context?: unknown;
  /** Set when an operator overrode the automatic classification. */
  override?: { classification: string; original?: string };
  /** When the error was captured (ms since epoch), for the age hint. */
  at?: number;
}

const CLASSIFICATION_LABEL: Record<string, string> = {
  ok: "OK",
  model_not_supported: "Model not supported",
  model_not_found: "Model not found",
  no_access: "No access",
  quota_exceeded: "Quota / rate limit",
  payment_required: "Payment required",
  timeout: "Timeout",
  unavailable: "Upstream unavailable",
  invalid_request: "Invalid request",
  other_error: "Other error",
};

/** Severity colour per classification (badge variant). */
function variantFor(classification?: string): "success" | "warning" | "error" | "default" {
  switch (classification) {
    case "ok":
      return "success";
    case "unavailable":
    case "timeout":
    case "quota_exceeded":
      return "warning";
    case "other_error":
      return "default";
    case undefined:
      return "default";
    default:
      return "error";
  }
}

function ageLabel(at?: number): string {
  if (!at) return "";
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86400)}d ago`;
}

/** The text copied by the copy button: the raw body, else the message. */
function copyText(value: ErrorDetailValue, raw: string): string {
  return value.upstream || raw || value.message || "";
}

export default function ErrorDetail({
  value,
  raw,
  compact = false,
}: {
  value: ErrorDetailValue;
  /** Original raw response/body as received (pretty-printed if JSON). */
  raw?: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const classification = value.override?.classification || value.classification;
  const rawText = (() => {
    if (raw) return raw;
    if (value.upstream) return value.upstream;
    if (value.context) return JSON.stringify(value.context, null, 2);
    return "";
  })();

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(copyText(value, rawText));
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard blocked: the text is visible anyway.
    }
  };

  return (
    <div className="flex flex-col gap-1.5 rounded-xl border border-red-500/30 bg-red-500/5 px-3 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-1.5">
        {typeof value.status === "number" && value.status > 0 && (
          <Badge variant={variantFor(classification)} size="sm" className="font-mono">
            {value.status}
          </Badge>
        )}
        {classification && (
          <Badge variant={variantFor(classification)} size="sm">
            {CLASSIFICATION_LABEL[classification] || classification}
          </Badge>
        )}
        {value.override && (
          <Badge variant="info" size="sm">
            override ({value.override.original || "unknown"})
          </Badge>
        )}
        {typeof value.retryable === "boolean" && (
          <span className={value.retryable ? "text-amber-600 dark:text-amber-400" : "text-text-muted"}>
            {value.retryable ? "retryable" : "not retryable"}
          </span>
        )}
        {value.at ? <span className="text-text-muted">· {ageLabel(value.at)}</span> : null}
      </div>

      {value.message && (
        <p className="break-words text-red-600 dark:text-red-400">{value.message}</p>
      )}

      {rawText && (
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="inline-flex items-center gap-1 text-[11px] text-text-muted hover:text-text-main"
            >
              <span className="material-symbols-outlined text-[14px] leading-none">
                {open ? "expand_less" : "expand_more"}
              </span>
              {open ? "Hide full error details" : "Show full error details"}
            </button>
            <Button size="xs" variant="secondary" icon={copied ? "check" : "content_copy"} onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          {open && (
            <pre
              className={`max-h-${compact ? "40" : "64"} overflow-auto rounded-lg border border-border-subtle bg-bg p-2 font-mono text-[11px] leading-relaxed text-text-main whitespace-pre-wrap break-all`}
              data-error-raw
            >
              {rawText}
            </pre>
          )}
          {value.override?.original && open && (
            <p className="text-[11px] text-text-muted">
              Automatic classification was <span className="font-mono">{value.override.original}</span>; the
              operator overrode it.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
