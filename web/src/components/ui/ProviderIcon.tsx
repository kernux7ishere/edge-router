import { useState } from "react";

const ICON_ALIASES: Record<string, string> = {
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  kr: "kiro",
  "kiro-ai": "kiro",
  "amazon-q": "kiro",
  "brave-search": "brave",
  kilocode: "kilo",
  alicode: "alibaba",
};

const failedIds = new Set<string>();

function resolveIconSrc(providerId?: string): string | null {
  if (!providerId) return null;
  const norm = providerId.trim().toLowerCase();
  const aliased = ICON_ALIASES[norm] || norm;
  if (failedIds.has(norm) || failedIds.has(aliased)) return null;
  return `/providers/${aliased}.png`;
}

export default function ProviderIcon({
  providerId,
  alt,
  size = 32,
  className = "",
  fallbackText,
}: {
  providerId?: string;
  alt?: string;
  size?: number;
  className?: string;
  fallbackText?: string;
}) {
  const src = resolveIconSrc(providerId);
  const [errored, setErrored] = useState(false);
  const label = fallbackText || (providerId ? providerId.slice(0, 2).toUpperCase() : "?");

  if (!src || errored) {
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
      onError={() => {
        if (providerId) failedIds.add(providerId.trim().toLowerCase());
        setErrored(true);
      }}
    />
  );
}
