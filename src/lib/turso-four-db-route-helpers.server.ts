import type { z } from "zod";
import { assertAdminResponse } from "@/lib/auth/admin.server";

export const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
} as const;

export function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export async function guardAdminTursoRoute(request: Request): Promise<Response | null> {
  const denied = await assertAdminResponse(request);
  if (!denied) return null;
  const status = denied.status;
  const body = await denied.json().catch(() => ({ error: "Acesso administrativo negado." }));
  return jsonNoStore(body, status);
}

export async function readAndValidateJson<T>(
  request: Request,
  schema: z.ZodType<T>,
  maxBytes: number,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return {
        ok: false,
        response: jsonNoStore(
          { ok: false, error: `Corpo da requisição excede o limite de ${maxBytes} bytes.` },
          413,
        ),
      };
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "Falha ao ler corpo da requisição." }, 400),
    };
  }

  if (new TextEncoder().encode(rawText).byteLength > maxBytes) {
    return {
      ok: false,
      response: jsonNoStore(
        { ok: false, error: `Corpo da requisição excede o limite de ${maxBytes} bytes.` },
        413,
      ),
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      response: jsonNoStore({ ok: false, error: "JSON inválido na requisição." }, 400),
    };
  }

  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const path = firstIssue?.path?.join(".") || "payload";
    return {
      ok: false,
      response: jsonNoStore(
        {
          ok: false,
          error: `Dados inválidos em "${path}": ${firstIssue?.message ?? "formato inesperado"}.`,
        },
        400,
      ),
    };
  }

  return { ok: true, data: result.data };
}
