import { createFileRoute } from "@tanstack/react-router";
import { getSignedOutSetCookieHeader } from "@/lib/auth/auth-markers";
import { GATE_SESSION_MARKER_COOKIE } from "@/lib/auth/gate-session-marker";
import { auth, createAuth } from "@/lib/auth/server";
import { createRequestAuthDatabase } from "@/lib/auth/database.server";
import { withRequestAuthScope } from "@/lib/auth/request-auth-scope.server";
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

/**
 * Dispatches Better Auth with a database whose lifetime matches this request.
 * PGLite preview keeps the existing shared auth instance; deployed PostgreSQL
 * gets a fresh pool that is closed after Better Auth finishes the response.
 */
async function dispatchAuthRequest(request: Request): Promise<Response> {
  return withRequestAuthScope({
    createDatabase: createRequestAuthDatabase,
    createAuth,
    fallbackAuth: auth,
    run: (requestAuth) => requestAuth.handler(request),
  });
}

function isHttpsRequest(request: Request): boolean {
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  if (proto) return proto.toLowerCase() === "https";
  return request.url.startsWith("https://");
}

function appendExtraAuthCookieClears(
  request: Request,
  headers: Headers,
): void {
  const cookieHeader = request.headers.get("cookie") ?? "";
  if (!cookieHeader) return;
  const candidateNames = new Set<string>([GATE_SESSION_MARKER_COOKIE]);
  for (const pair of cookieHeader.split(";")) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) continue;
    const rawName = pair.slice(0, eqIdx).trim();
    const lower = rawName.toLowerCase();
    if (
      lower === "__host-grok_gate_session" ||
      lower.startsWith("__host-grok-auth.session_data.") ||
      lower.startsWith("better-auth.session_data.") ||
      lower === "__host-grok-auth.account_data"
    ) {
      candidateNames.add(rawName);
    }
  }
  const existingSetCookies = headers.getSetCookie?.().join("\n") ?? "";
  for (const name of candidateNames) {
    if (existingSetCookies.includes(`${name}=`)) continue;
    const isHttpOnly = name !== GATE_SESSION_MARKER_COOKIE;
    headers.append(
      "Set-Cookie",
      `${name}=; Path=/; ${isHttpOnly ? "HttpOnly; " : ""}Secure; SameSite=Lax; Max-Age=0`,
    );
  }
}

function decorateSignOutResponse(request: Request, response: Response): Response {
  const nextHeaders = new Headers(response.headers);
  nextHeaders.set("Cache-Control", "private, no-cache, no-store, must-revalidate");
  nextHeaders.set("CDN-Cache-Control", "private, no-store");
  nextHeaders.set("Pragma", "no-cache");
  appendExtraAuthCookieClears(request, nextHeaders);
  nextHeaders.append(
    "Set-Cookie",
    getSignedOutSetCookieHeader(true, isHttpsRequest(request)),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: nextHeaders,
  });
}

function clearSignedOutCookieOnResponse(
  request: Request,
  response: Response,
): Response {
  const nextHeaders = new Headers(response.headers);
  nextHeaders.append(
    "Set-Cookie",
    getSignedOutSetCookieHeader(false, isHttpsRequest(request)),
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: nextHeaders,
  });
}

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
  const authHandler = deps?.handler ?? dispatchAuthRequest;

  if (!PROTECTED_EMAIL_AUTH_PATHS.has(pathname)) {
    const response = await authHandler(request);
    if (pathname === "/api/auth/sign-out" && response.ok) {
      return decorateSignOutResponse(request, response);
    }
    if (
      response.status < 400 &&
      (pathname.startsWith("/api/auth/sign-in/") ||
        pathname.startsWith("/api/auth/sign-up/"))
    ) {
      return clearSignedOutCookieOnResponse(request, response);
    }
    return response;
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
    const nextHeaders = new Headers(response.headers);
    if (issued) {
      nextHeaders.append(
        "Set-Cookie",
        buildTrustSetCookieHeader(issued.token, issued.maxAgeSec),
      );
    }
    nextHeaders.append(
      "Set-Cookie",
      getSignedOutSetCookieHeader(false, isHttpsRequest(request)),
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: nextHeaders,
    });
  }

  return response;
}

export async function handleAuthGetRequest(
  request: Request,
  deps?: { handler?: (req: Request) => Promise<Response> },
): Promise<Response> {
  const response = await (deps?.handler ?? dispatchAuthRequest)(request);
  const pathname = new URL(request.url).pathname;
  if (
    response.status < 400 &&
    (pathname.startsWith("/api/auth/callback/") ||
      pathname.startsWith("/api/auth/oauth2/callback/"))
  ) {
    return clearSignedOutCookieOnResponse(request, response);
  }
  return response;
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthGetRequest(request),
      POST: ({ request }) => handleAuthPostRequest(request),
    },
  },
});
