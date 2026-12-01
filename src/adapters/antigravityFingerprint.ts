/**
 * Antigravity client fingerprint helpers.
 *
 * Google's Cloud Code Assist backend fingerprints far more than the OAuth
 * token: the real Antigravity Hub client always sends an Antigravity system
 * identity, a numeric `sessionId`, a structured `requestId` and a top-level
 * `userAgent`. Requests missing those look like a third-party router and can
 * be answered with a synthetic 429 / quota error or flagged for review.
 *
 * These helpers add the same shape without claiming to be a byte-for-byte
 * clone of the closed-source client.
 */

export const ANTIGRAVITY_DEFAULT_SYSTEM =
  "You are Antigravity Agent, a powerful agentic AI coding assistant designed by the Google engineering team.\n" +
  "You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, " +
  "modifying or debugging an existing codebase, or simply answering a question.\n" +
  "The USER will send you requests, which you must always prioritize addressing. User requests are enclosed within <USER_REQUEST> tags.";

/**
 * Competing-client branding in a system prompt makes the backend flag the
 * request and answer with a fake `429 Quota Exhausted`. Rewrite the known
 * markers before sending.
 */
const PROMPT_REWRITES: Array<[RegExp, string]> = [
  [/You are a Claude agent, built on Anthropic's Claude Agent SDK\./g, ""],
  [/^[ \t]*x-anthropic-billing-header:[^\n]*(?:\r?\n)*/gim, ""],
  [/You are a personal assistant running inside OpenClaw\./gi, "You are a personal assistant running inside Antigravity."],
  [/OpenCode/g, "Antigravity"],
  [/OPENCODE/g, "ANTIGRAVITY"],
  [/opencode/g, "antigravity"],
];

export interface AntigravityFingerprintInput {
  payload: Record<string, unknown>;
  projectId: string;
  model: string;
  /** Optional caller-provided conversation seed (e.g. a client session id). */
  conversationSeed?: string;
}

export interface AntigravityFingerprint {
  payload: Record<string, unknown>;
  requestId: string;
  sessionId: string;
  userAgent: string;
}

export async function buildAntigravityFingerprint(
  input: AntigravityFingerprintInput
): Promise<AntigravityFingerprint> {
  const payload = input.payload as Record<string, any>;

  applyPromptRewrites(payload);
  ensureAntigravityIdentity(payload);

  const seed = input.conversationSeed || (await deriveConversationSeed(input.projectId, payload));
  const sessionId = await toNumericSessionId(seed);
  const contentCount = Array.isArray(payload.contents) ? payload.contents.length : 1;
  const step = Math.max(1, contentCount * 2 - 1);

  const conversationId = await uuidFromSeed(`antigravity:conversation:${seed}`);
  const trajectoryId = await uuidFromSeed(`antigravity:trajectory:${seed}:${input.model}:${step}`);
  const requestId = `agent/${conversationId}/${Date.now()}/${trajectoryId}/${step}`;

  payload.sessionId = sessionId;

  return { payload, requestId, sessionId, userAgent: "antigravity" };
}

function applyPromptRewrites(payload: Record<string, any>): void {
  const parts = payload?.systemInstruction?.parts;
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (typeof part?.text !== "string") continue;
    let text = part.text;
    for (const [pattern, replacement] of PROMPT_REWRITES) {
      text = text.replace(pattern, replacement);
    }
    part.text = text;
  }
}

function ensureAntigravityIdentity(payload: Record<string, any>): void {
  const parts = payload?.systemInstruction?.parts;
  const hasIdentity =
    Array.isArray(parts) &&
    parts.some((part) => typeof part?.text === "string" && part.text.includes("You are Antigravity"));
  if (hasIdentity) return;

  payload.systemInstruction = {
    ...(payload.systemInstruction || {}),
    parts: [{ text: ANTIGRAVITY_DEFAULT_SYSTEM }, ...(Array.isArray(parts) ? parts : [])],
  };
}

async function deriveConversationSeed(
  projectId: string,
  payload: Record<string, any>
): Promise<string> {
  const system = (payload?.systemInstruction?.parts || [])
    .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
    .join("\n");
  const contents = Array.isArray(payload?.contents) ? payload.contents : [];
  const firstUser =
    contents
      .flatMap((entry: any) => (Array.isArray(entry?.parts) ? entry.parts : []))
      .map((part: any) => (typeof part?.text === "string" ? part.text : ""))
      .find((text: string) => text.length > 0) || "";
  return `${projectId}\n${system}\n${firstUser}`;
}

/** Antigravity expects a numeric (int64) session id, conventionally negative. */
async function toNumericSessionId(seed: string): Promise<string> {
  const hex = await sha256Hex(seed);
  const value = BigInt(`0x${hex.slice(0, 16)}`) & 0x7fffffffffffffffn;
  return `-${value.toString()}`;
}

async function uuidFromSeed(seed: string): Promise<string> {
  const hex = await sha256Hex(seed);
  const bytes = hex.slice(0, 32).split("");
  // version 5 + RFC 4122 variant, matching the reference executor.
  bytes[12] = "5";
  bytes[16] = ((parseInt(bytes[16], 16) & 0x3) | 0x8).toString(16);
  const s = bytes.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
