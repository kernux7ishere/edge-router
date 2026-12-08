import { useEffect, useRef, useState } from "react";

const ICON_ALIASES: Record<string, string> = {
  ag: "antigravity",
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  gh: "github",
  kgw: "kilo-gateway",
  ds: "deepseek",
  "ollama-cloud": "ollama",
  hf: "huggingface",
  cf: "cloudflare-ai",
  "kimi-coding": "kimi",
  kmc: "kimi",
  samba: "sambanova",
  "sambanova-ai": "sambanova",
};

function resolveIconSrc(providerId?: string): string | null {
  if (!providerId) return null;
  const norm = providerId.trim().toLowerCase();
  const aliased = ICON_ALIASES[norm] || norm;
  return `/providers/${aliased}.png`;
}

function resolveDynamicIconSrc(providerId?: string, version?: number | string): string | null {
  if (!providerId) return null;
  const norm = providerId.trim().toLowerCase();
  if (!norm) return null;
  const query = version !== undefined && version !== "" ? `?v=${encodeURIComponent(String(version))}` : "";
  return `/api/provider-icons/${encodeURIComponent(norm)}${query}`;
}

export default function ProviderIcon({
  providerId,
  alt,
  size = 32,
  className = "",
  fallbackText,
  version,
}: {
  providerId?: string;
  alt?: string;
  size?: number;
  className?: string;
  fallbackText?: string;
  /** Cache-busting value for auto-discovered custom provider icons. */
  version?: number | string;
}) {
  const norm = providerId?.trim().toLowerCase() || "";
  const staticSrc = resolveIconSrc(providerId);
  const dynamicSrc = resolveDynamicIconSrc(providerId, version);
  const candidates = [staticSrc, dynamicSrc].filter(Boolean) as string[];
  const [attempt, setAttempt] = useState(0);
  const label = fallbackText || (providerId ? providerId.slice(0, 2).toUpperCase() : "?");

  // Reset when the provider or its icon changes (after an icon refresh). The
  // mount run is skipped: attempt already starts at 0, so setting it again
  // would only cost an extra render for every icon on the page.
  const lastIconRef = useRef<{ norm: string; version?: number | string } | null>(null);
  useEffect(() => {
    const last = lastIconRef.current;
    lastIconRef.current = { norm, version };
    if (last && (last.norm !== norm || last.version !== version)) setAttempt(0);
  }, [norm, version]);

  const src = candidates[attempt] || null;

  if (!src) {
    return (
      <span
        className={`inline-flex items-center justify-center font-bold rounded-lg bg-brand-500/15 text-brand-600 dark:text-brand-300 shrink-0 ${className}`.trim()}
        style={{
          width: size,
          height: size,
          fontSize: Math.max(10, Math.floor(size * 0.36)),
        }}
      >
        {label}
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt || providerId || "provider"}
      width={size}
      height={size}
      className={`rounded-lg object-contain shrink-0 ${className}`.trim()}
      loading="lazy"
      decoding="async"
      onError={() => setAttempt((current) => current + 1)}
    />
  );
}
