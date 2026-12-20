// Shared Hono router types and strict JSON request-body readers for admin endpoints.

import type { Hono } from "hono";
import type { EnvBindings } from "@/types/provider";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AdminRouter = Hono<{ Bindings: EnvBindings; Variables: any }>;

export type BodyParseResult =
  | { ok: true; body: Record<string, any> }
  | { ok: false; response: Response };

function buildInvalidBodyResponse(kind: "empty" | "not_object" | "invalid_json"): Response {
  const message =
    kind === "empty"
      ? "A JSON request body is required."
      : kind === "not_object"
        ? "The request body must be a JSON object."
        : "The request body is not valid JSON.";
  return Response.json(
    { error: { message, type: "validation", code: "invalid_body" } },
    { status: 400 },
  );
}

export async function readBodyStrict(
  c: any,
  opts: { allowEmpty?: boolean } = {},
): Promise<BodyParseResult> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    if (opts.allowEmpty) {
      const text = await c.req.text().catch(() => "");
      if (!String(text || "").trim()) return { ok: true, body: {} };
    }
    return { ok: false, response: buildInvalidBodyResponse("invalid_json") };
  }

  if (raw === null || raw === undefined || raw === "") {
    return opts.allowEmpty
      ? { ok: true, body: {} }
      : { ok: false, response: buildInvalidBodyResponse("empty") };
  }

  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: buildInvalidBodyResponse("not_object") };
  }

  return { ok: true, body: raw as Record<string, any> };
}

export async function readBody(c: any): Promise<Record<string, any>> {
  const res = await readBodyStrict(c, { allowEmpty: true });
  return res.ok ? res.body : {};
}
