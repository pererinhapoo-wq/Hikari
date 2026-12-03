import { createFileRoute } from "@tanstack/react-router";
import { verifyTurnstileToken } from "@/lib/auth/turnstile.server";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
  extractTrustedClientIp,
} from "@/lib/security/adaptive-gate.server";
import {
  buildTrustSetCookieHeader,
  issueTrustToken,
} from "@/lib/security/trust-cookie.server";

const PRIVATE_NO_STORE_HEADERS: Record<string, string> = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "CDN-Cache-Control": "private, no-store",
  Pragma: "no-cache",
};

const MAX_VERIFY_BODY_BYTES = 4096;

function isSameOriginTrustRequest(request: Request): boolean {
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return false;
  }

  const originHeader = request.headers.get("origin");
  if (originHeader) {
    try {
      const originHost = new URL(originHeader).host.toLowerCase();
      const requestHost = (
        request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
        request.headers.get("host") ||
        new URL(request.url).host
      ).toLowerCase();
      if (requestHost && originHost !== requestHost) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}

export async function handleTrustVerifyPost(
  request: Request,
  deps?: {
    verifyTurnstileFn?: typeof verifyTurnstileToken;
    evaluateGateFn?: typeof evaluateAdaptiveGate;
    secretOverride?: string;
  },
): Promise<Response> {
  if (!isSameOriginTrustRequest(request)) {
    return Response.json(
      {
        ok: false,
        code: "FORBIDDEN_ORIGIN",
        error: "Origem não autorizada para verificação de confiança.",
      },
      { status: 403, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const gate = await (deps?.evaluateGateFn ?? evaluateAdaptiveGate)({
    request,
    scope: "trust_verify",
    secretOverride: deps?.secretOverride,
  });
  if (gate.status !== "allow") {
    return buildAdaptiveGateErrorResponse(gate);
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const len = Number(contentLengthHeader);
    if (Number.isFinite(len) && len > MAX_VERIFY_BODY_BYTES) {
      return Response.json(
        { ok: false, code: "PAYLOAD_TOO_LARGE", error: "Payload muito grande." },
        { status: 413, headers: PRIVATE_NO_STORE_HEADERS },
      );
    }
  }

  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return Response.json(
      { ok: false, code: "INVALID_JSON", error: "Corpo da requisição inválido." },
      { status: 400, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_VERIFY_BODY_BYTES) {
    return Response.json(
      { ok: false, code: "PAYLOAD_TOO_LARGE", error: "Payload muito grande." },
      { status: 413, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  let body: { token?: unknown; action?: unknown };
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json(
        { ok: false, code: "INVALID_JSON", error: "JSON inválido." },
        { status: 400, headers: PRIVATE_NO_STORE_HEADERS },
      );
    }
    body = parsed as { token?: unknown; action?: unknown };
  } catch {
    return Response.json(
      { ok: false, code: "INVALID_JSON", error: "JSON inválido." },
      { status: 400, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const token = typeof body.token === "string" ? body.token.trim() : "";
  if (!token) {
    return Response.json(
      {
        ok: false,
        code: "MISSING_RESPONSE",
        error: "Conclua a verificação de segurança antes de continuar.",
      },
      { status: 400, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const expectedAction =
    typeof body.action === "string" && body.action.trim()
      ? body.action.trim()
      : "trust_challenge";

  const remoteIp = extractTrustedClientIp(request.headers) ?? undefined;
  const verifyFn = deps?.verifyTurnstileFn ?? verifyTurnstileToken;
  const verifyRes = await verifyFn({
    token,
    remoteIp,
    expectedAction,
  });

  if (!verifyRes.ok) {
    const message =
      verifyRes.code === "CLOUDFLARE_UNAVAILABLE"
        ? "Não foi possível validar a verificação no Cloudflare. Tente novamente em instantes."
        : verifyRes.code === "TURNSTILE_MISCONFIGURED" ||
            verifyRes.code === "TURNSTILE_UNCONFIGURED"
          ? "Serviço de verificação indisponível no momento."
          : "A verificação de segurança falhou ou expirou. Tente novamente.";

    return Response.json(
      {
        ok: false,
        code: verifyRes.code,
        error: message,
      },
      {
        status: verifyRes.status,
        headers: PRIVATE_NO_STORE_HEADERS,
      },
    );
  }

  const issued = issueTrustToken({
    userAgent: request.headers.get("user-agent"),
    secretOverride: deps?.secretOverride,
  });

  const headers = new Headers(PRIVATE_NO_STORE_HEADERS);
  if (issued) {
    headers.append(
      "Set-Cookie",
      buildTrustSetCookieHeader(issued.token, issued.maxAgeSec),
    );
  }

  return Response.json(
    {
      ok: true,
      trustIssued: Boolean(issued),
      ...(issued ? { expiresInSec: issued.maxAgeSec } : {}),
    },
    { status: 200, headers },
  );
}

export const Route = createFileRoute("/api/trust/verify")({
  server: {
    handlers: {
      POST: ({ request }) => handleTrustVerifyPost(request),
    },
  },
});
