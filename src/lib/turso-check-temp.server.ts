import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  AdminAuthError,
  verifyAdminRequest,
  type AdminUserSession,
} from "@/lib/auth/admin.server";
import { getRedisInternalClient } from "@/lib/redis";
import {
  pingTurso,
  TURSO_MAX_TIMEOUT_MS,
  type TursoPingResult,
  type TursoPingStatus,
} from "@/lib/turso";

export const TURSO_TEMP_CHECK_PATH = "/api/admin/turso-check";
export const TURSO_TEMP_CHECK_COOLDOWN_MS = 3_000;
export const TURSO_TEMP_CHECK_WINDOW_MS = 60_000;
export const TURSO_TEMP_CHECK_MAX_REQUESTS = 5;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

export type TursoCheckSafeReason =
  | "missing_url"
  | "missing_token"
  | "missing_both"
  | "invalid_url"
  | "unsupported_protocol"
  | "authentication_rejected"
  | "timeout_exceeded"
  | "connection_failed"
  | "invalid_config";

export interface TursoCheckSafeResponse {
  ok: boolean;
  status: TursoPingStatus;
  latencyMs: number;
  selectResult?: number;
  reason?: TursoCheckSafeReason;
  checkedAt: string;
}

interface InMemoryRateLimitState {
  timestamps: number[];
  lastAttemptAt: number;
}

const globalRlRef = globalThis as typeof globalThis & {
  __hikariTempTursoCheckRl__?: Map<string, InMemoryRateLimitState>;
};

function getInMemoryRateLimitStore(): Map<string, InMemoryRateLimitState> {
  if (!globalRlRef.__hikariTempTursoCheckRl__) {
    globalRlRef.__hikariTempTursoCheckRl__ = new Map();
  }
  return globalRlRef.__hikariTempTursoCheckRl__;
}

export function resetTursoCheckRateLimitForTests(): void {
  globalRlRef.__hikariTempTursoCheckRl__?.clear();
}

export function jsonNoStore(
  body: Record<string, unknown>,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      ...(extraHeaders ?? {}),
    },
  });
}

function getExpectedRequestHost(request: Request): string {
  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedHost) return forwardedHost;

  const hostHeader = request.headers.get("host")?.trim().toLowerCase();
  if (hostHeader) return hostHeader;

  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return "";
  }
}

export function assertTursoCheckOrigin(request: Request): void {
  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();

  if (
    secFetchSite &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    throw new CrossSiteRequestError();
  }

  const expectedHost = getExpectedRequestHost(request);
  const originHeader = request.headers.get("origin")?.trim();

  if (originHeader) {
    if (originHeader.toLowerCase() === "null") {
      throw new CrossSiteRequestError();
    }
    let parsedOrigin: URL;
    try {
      parsedOrigin = new URL(originHeader);
    } catch {
      throw new CrossSiteRequestError();
    }
    if (!expectedHost || parsedOrigin.host.toLowerCase() !== expectedHost) {
      throw new CrossSiteRequestError();
    }
    return;
  }

  const refererHeader = request.headers.get("referer")?.trim();
  if (refererHeader) {
    let parsedReferer: URL;
    try {
      parsedReferer = new URL(refererHeader);
    } catch {
      throw new CrossSiteRequestError();
    }
    if (!expectedHost || parsedReferer.host.toLowerCase() !== expectedHost) {
      throw new CrossSiteRequestError();
    }
  }
}

async function rejectClientSuppliedInputs(request: Request): Promise<Response | null> {
  try {
    const parsedUrl = new URL(request.url);
    if (parsedUrl.search && parsedUrl.search !== "?") {
      return jsonNoStore(
        {
          ok: false,
          error: "Parâmetros de query não são permitidos nesta operação.",
        },
        400,
      );
    }
  } catch {
    return jsonNoStore({ ok: false, error: "Requisição inválida." }, 400);
  }

  const rawBody = await request.text().catch(() => "");
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return null;
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(trimmed);
  } catch {
    return jsonNoStore(
      {
        ok: false,
        error: "Corpo inválido. Esta operação não aceita credenciais ou SQL do cliente.",
      },
      400,
    );
  }

  if (
    typeof parsedBody !== "object" ||
    parsedBody === null ||
    Array.isArray(parsedBody) ||
    Object.keys(parsedBody).length > 0
  ) {
    return jsonNoStore(
      {
        ok: false,
        error: "Esta operação não aceita credenciais, parâmetros ou comandos SQL do cliente.",
      },
      400,
    );
  }

  return null;
}

export async function checkTursoCheckRateLimit(
  adminId: string,
  nowMs = Date.now(),
  redisClientOverride?: ReturnType<typeof getRedisInternalClient>,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const store = getInMemoryRateLimitStore();
  const prev = store.get(adminId);
  const windowStart = nowMs - TURSO_TEMP_CHECK_WINDOW_MS;
  const activeTimestamps = (prev?.timestamps ?? []).filter(
    (ts) => ts > windowStart,
  );

  if (prev && nowMs - prev.lastAttemptAt < TURSO_TEMP_CHECK_COOLDOWN_MS) {
    const remainingMs = TURSO_TEMP_CHECK_COOLDOWN_MS - (nowMs - prev.lastAttemptAt);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }

  if (activeTimestamps.length >= TURSO_TEMP_CHECK_MAX_REQUESTS) {
    const oldest = activeTimestamps[0] ?? nowMs;
    const remainingMs = TURSO_TEMP_CHECK_WINDOW_MS - (nowMs - oldest);
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
    };
  }

  const redis =
    redisClientOverride !== undefined
      ? redisClientOverride
      : getRedisInternalClient();

  if (redis) {
    try {
      const cooldownKey = `hikari:tmp:turso-check:cd:${adminId}`;
      const windowKey = `hikari:tmp:turso-check:win:${adminId}`;
      const cooldownSeconds = Math.ceil(TURSO_TEMP_CHECK_COOLDOWN_MS / 1000);
      const windowSeconds = Math.ceil(TURSO_TEMP_CHECK_WINDOW_MS / 1000);

      const redisCheck = (async () => {
        const setCooldown = await redis.set(cooldownKey, "1", {
          nx: true,
          ex: cooldownSeconds,
        });
        if (!setCooldown) {
          return { allowed: false, retryAfterSeconds: cooldownSeconds };
        }
        const count = await redis.incr(windowKey);
        if (count === 1) {
          await redis.expire(windowKey, windowSeconds);
        }
        if (count > TURSO_TEMP_CHECK_MAX_REQUESTS) {
          const ttl = await redis.ttl(windowKey);
          return {
            allowed: false,
            retryAfterSeconds: Math.max(1, typeof ttl === "number" && ttl > 0 ? ttl : windowSeconds),
          };
        }
        return { allowed: true, retryAfterSeconds: 0 };
      })();

      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const redisRes = await Promise.race([
          redisCheck,
          new Promise<null>((resolve) => {
            timeoutId = setTimeout(() => resolve(null), 800);
          }),
        ]);
        if (redisRes && !redisRes.allowed) {
          return redisRes;
        }
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      }
    } catch {
      // Falha de Redis não impede o limite em memória local
    }
  }

  activeTimestamps.push(nowMs);
  store.set(adminId, {
    timestamps: activeTimestamps,
    lastAttemptAt: nowMs,
  });

  return { allowed: true, retryAfterSeconds: 0 };
}

export function toSafeTursoCheckPayload(
  ping: TursoPingResult,
): TursoCheckSafeResponse {
  const checkedAt = new Date().toISOString();

  if (ping.ok && ping.status === "ok") {
    return {
      ok: true,
      status: "ok",
      latencyMs: ping.latencyMs,
      selectResult: ping.selectResult ?? 1,
      checkedAt,
    };
  }

  let safeReason: TursoCheckSafeReason;
  switch (ping.status) {
    case "unconfigured":
      safeReason =
        ping.reason === "missing_url" ||
        ping.reason === "missing_token" ||
        ping.reason === "missing_both"
          ? ping.reason
          : "missing_both";
      break;
    case "invalid_config":
      safeReason =
        ping.reason === "invalid_url" || ping.reason === "unsupported_protocol"
          ? ping.reason
          : "invalid_config";
      break;
    case "unauthorized":
      safeReason = "authentication_rejected";
      break;
    case "timeout":
      safeReason = "timeout_exceeded";
      break;
    default:
      safeReason = "connection_failed";
      break;
  }

  return {
    ok: false,
    status: ping.status,
    latencyMs: ping.latencyMs,
    reason: safeReason,
    checkedAt,
  };
}

export interface TursoCheckHandlerDeps {
  checkSameSite?: () => void;
  verifyAdmin?: (request: Request) => Promise<AdminUserSession>;
  runPing?: () => Promise<TursoPingResult>;
  now?: () => number;
  redisClientOverride?: ReturnType<typeof getRedisInternalClient>;
}

export function createTursoCheckPostHandler(deps?: TursoCheckHandlerDeps) {
  const checkSameSite = deps?.checkSameSite ?? assertSameSiteRequest;
  const verifyAdmin = deps?.verifyAdmin ?? ((req) => verifyAdminRequest(req));
  const runPing =
    deps?.runPing ?? (() => pingTurso({ timeoutMs: TURSO_MAX_TIMEOUT_MS }));
  const now = deps?.now ?? (() => Date.now());

  return async function handlePost(request: Request): Promise<Response> {
    try {
      checkSameSite();
      assertTursoCheckOrigin(request);
    } catch (err) {
      if (err instanceof CrossSiteRequestError) {
        return jsonNoStore(
          { ok: false, error: "Origem cruzada não permitida." },
          403,
        );
      }
      return jsonNoStore(
        { ok: false, error: "Validação de origem falhou." },
        403,
      );
    }

    let adminSession: AdminUserSession;
    try {
      adminSession = await verifyAdmin(request);
    } catch (err) {
      if (err instanceof AdminAuthError) {
        return jsonNoStore({ ok: false, error: err.message }, err.status);
      }
      return jsonNoStore(
        { ok: false, error: "Acesso administrativo não autorizado." },
        403,
      );
    }

    const inputError = await rejectClientSuppliedInputs(request);
    if (inputError) {
      return inputError;
    }

    const rate = await checkTursoCheckRateLimit(
      adminSession.id,
      now(),
      deps?.redisClientOverride,
    );
    if (!rate.allowed) {
      return jsonNoStore(
        {
          ok: false,
          error: `Limite de frequência atingido. Aguarde ${rate.retryAfterSeconds}s antes de testar novamente.`,
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        429,
        { "Retry-After": String(rate.retryAfterSeconds) },
      );
    }

    try {
      const pingResult = await runPing();
      const safePayload = toSafeTursoCheckPayload(pingResult);
      return jsonNoStore(
        safePayload as unknown as Record<string, unknown>,
        200,
      );
    } catch {
      return jsonNoStore(
        {
          ok: false,
          status: "connection_error",
          latencyMs: 0,
          reason: "connection_failed",
          checkedAt: new Date().toISOString(),
        },
        200,
      );
    }
  };
}

export const handleTursoCheckPost = createTursoCheckPostHandler();

export function handleTursoCheckMethodNotAllowed(): Response {
  return jsonNoStore(
    {
      ok: false,
      error: "Método não permitido. Utilize POST para executar o teste.",
    },
    405,
    { Allow: "POST" },
  );
}
