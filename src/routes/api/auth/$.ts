import { createFileRoute } from "@tanstack/react-router";
import { auth } from "@/lib/auth/server";
import {
  clearAuthFailureSignal,
  evaluateAdaptiveGate,
  isAuthEmailRateLimited,
  recordAuthFailureSignal,
} from "@/lib/security/adaptive-gate.server";
import {
  buildTrustSetCookieHeader,
  issueTrustToken,
} from "@/lib/security/trust-cookie.server";
import type { RedisEvalClient } from "@/lib/redis";

const PROTECTED_EMAIL_AUTH_PATHS = new Set([
  "/api/auth/sign-in/email",
  "/api/auth/sign-up/email",
  "/api/auth/request-password-reset",
]);

async function extractEmailFromRequestClone(
  request: Request,
): Promise<string | null> {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!ct.includes("application/json")) return null;
  try {
    const text = await request.clone().text();
    if (!text || text.length > 8192) return null;
    const parsed = JSON.parse(text) as { email?: unknown };
    return typeof parsed?.email === "string" ? parsed.email.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function handleAuthPostRequest(
  request: Request,
  deps?: {
    handler?: (req: Request) => Promise<Response>;
    secretOverride?: string;
    redisOverride?: RedisEvalClient | null;
  },
): Promise<Response> {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const authHandler = deps?.handler ?? ((req: Request) => auth.handler(req));

  if (!PROTECTED_EMAIL_AUTH_PATHS.has(pathname)) {
    return authHandler(request);
  }

  const gate = await evaluateAdaptiveGate({
    request,
    scope: "auth_attempt",
    secretOverride: deps?.secretOverride,
    redisOverride: deps?.redisOverride,
  });

  if (gate.status !== "allow") {
    const retryAfter = gate.retryAfterSec ?? 60;
    return Response.json(
      {
        code: "TOO_MANY_REQUESTS",
        message: "Muitas tentativas em sequência. Aguarde alguns instantes e tente novamente.",
      },
      {
        status: 429,
        headers: {
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
          "Retry-After": String(retryAfter),
        },
      },
    );
  }

  const email = await extractEmailFromRequestClone(request);
  if (
    email &&
    (pathname === "/api/auth/sign-in/email" ||
      pathname === "/api/auth/request-password-reset")
  ) {
    const emailLimit = await isAuthEmailRateLimited(email, {
      redisOverride: deps?.redisOverride,
    });
    if (emailLimit.limited) {
      return Response.json(
        {
          code: "TOO_MANY_REQUESTS",
          message:
            "Muitas tentativas falhas para esta conta. Aguarde alguns minutos e tente novamente.",
        },
        {
          status: 429,
          headers: {
            "Cache-Control": "private, no-cache, no-store, must-revalidate",
            "Retry-After": String(emailLimit.retryAfterSec),
          },
        },
      );
    }
  }

  const response = await authHandler(request);

  if (pathname === "/api/auth/sign-in/email" && response.status >= 400 && response.status < 500) {
    let errorCode = "";
    try {
      const cloned = await response.clone().json() as { code?: unknown };
      errorCode = typeof cloned?.code === "string" ? cloned.code.toUpperCase() : "";
    } catch {
      // ignore non-json
    }
    if (
      response.status === 401 ||
      errorCode.includes("INVALID_EMAIL_OR_PASSWORD") ||
      errorCode.includes("INVALID_PASSWORD") ||
      errorCode.includes("VERIFICATION_FAILED")
    ) {
      await recordAuthFailureSignal({
        request,
        email,
        secretOverride: deps?.secretOverride,
        redisOverride: deps?.redisOverride,
      }).catch(() => {});
    }
    return response;
  }

  if (
    response.ok &&
    (pathname === "/api/auth/sign-in/email" || pathname === "/api/auth/sign-up/email")
  ) {
    if (email) {
      void clearAuthFailureSignal(email, {
        redisOverride: deps?.redisOverride,
      }).catch(() => {});
    }
    // Emite/atualiza cookie de confiança após confirmação efetiva do Better Auth,
    // sem reutilizar nem validar novamente o token Turnstile consumido pelo Better Auth.
    const issued = issueTrustToken({
      userAgent: request.headers.get("user-agent"),
      secretOverride: deps?.secretOverride,
    });
    if (issued) {
      const nextHeaders = new Headers(response.headers);
      nextHeaders.append(
        "Set-Cookie",
        buildTrustSetCookieHeader(issued.token, issued.maxAgeSec),
      );
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: nextHeaders,
      });
    }
  }

  return response;
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => auth.handler(request),
      POST: ({ request }) => handleAuthPostRequest(request),
    },
  },
});
