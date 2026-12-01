import { useEffect, useState } from "react";

const ICON_ALIASES: Record<string, string> = {
  ag: "antigravity",
  agy: "antigravity",
  "antigravity-cli": "antigravity",
  cc: "claude",
  cx: "codex",
  gh: "github",
  gc: "gemini-cli",
  kr: "kiro",
  "kiro-ai": "kiro",
  "amazon-q": "kiro",
  cl: "cline",
  kc: "kilocode",
  kilocode: "kilocode",
  kgw: "kilo-gateway",
  cbcn: "codebuddy-cn",
  cbai: "codebuddy-intl",
  mm: "minimax",
  mmg: "minimax",
  "minimax-code": "minimax",
  "minimax-code-global": "minimax",
  br: "bedrock",
  "aws-bedrock": "bedrock",
  brx: "bedrock-xai",
  "bedrock-grok": "bedrock-xai",
  vx: "vertex",
  vxp: "vertex-partner",
  cmc: "commandcode",
  tr: "trae",
  zd: "zed",
  gcli: "grok-cli",
  "grok-build": "grok-cli",
  gb: "grok-cli",
  ocg: "opencode-go",
  ocz: "opencode",
  "opencode-zen": "opencode",
  odg: "opendesign-go",
  opendesign: "opendesign-go",
  dr: "deeprelay",
  relay: "deeprelay",
  af: "api-airforce",
  airforce: "api-airforce",
  bzl: "bazaarlink",
  "bazaar-link": "bazaarlink",
  fl: "featherless",
  hyp: "hyperbolic",
  syn: "synthetic",
  "synthetic-new": "synthetic",
  vn: "venice",
  vercel: "vercel-ai-gateway",
  ark: "volcengine-ark",
  xmtp: "xiaomi-tokenplan",
  mimo: "xiaomi-mimo",
  "mimo-desktop": "xiaomi-mimo",
  xmd: "xiaomi-mimo",
  qc: "qwencloud",
  qctp: "qwencloud",
  "qwen-cloud": "qwencloud",
  rc: "runcrate",
  th: "tokenharbor",
  thh: "tokenharbor",
  ds: "deepseek",
  pplx: "perplexity",
  pa: "perplexity-agent",
  "pplx-agent": "perplexity-agent",
  "pplx-responses": "perplexity-agent",
  hf: "huggingface",
  cf: "cloudflare-ai",
  "kimi-coding": "kimi",
  kmc: "kimi",
  qianfan: "baidu",
  ernie: "baidu",
  "baidu-qianfan": "baidu",
  hunyuan: "tencent",
  "tencent-hunyuan": "tencent",
  samba: "sambanova",
  "sambanova-ai": "sambanova",
  ps: "poolside",
  ns: "nous",
  "nous-portal": "nous",
  "nous-research": "nous",
  "muse-ai": "muse",
  "meta-model-api": "muse",
  "muse-code": "muse",
  "muse-subscription": "muse",
  "agnes-ai": "agnes",
  "atria-asi": "atria",
  "b-ai": "bai",
  bb: "blackbox",
  bpm: "byteplus",
  ch: "chutes",
  "dahl-inference": "dahl",
  "llm-7": "llm7",
  morphllm: "morph",
  "brave-search": "brave",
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

  // Reset when the provider or its icon changes (after an icon refresh).
  useEffect(() => {
    setAttempt(0);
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
