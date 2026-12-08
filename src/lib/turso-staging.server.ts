import { createHash } from "node:crypto";
import {
  createClient,
  type Client,
  type InArgs,
  type InStatement,
  type ResultSet,
} from "@libsql/client/web";
import {
  TursoError,
  type TursoConfigReason,
  type TursoConnectionProfile,
} from "./turso-errors";

export const TURSO_STAGING_DEFAULT_TIMEOUT_MS = 10_000;
export const TURSO_STAGING_MAX_TIMEOUT_MS = 30_000;

export interface TursoStagingEnvInput {
  TURSO_DATABASE_URL_STAGING?: string;
  TURSO_AUTH_TOKEN_STAGING?: string;
  TURSO_CATALOG_TIMEOUT_MS?: string;
  VERCEL_ENV?: string;
  NODE_ENV?: string;
  [key: string]: string | undefined;
}

export interface TursoStagingConfigResult {
  configured: boolean;
  connectionProfile: "staging";
  reason: TursoConfigReason;
  url?: string;
  authToken?: string;
  protocol?: string;
  hostHash?: string;
  maskedHostname?: string | null;
}

export interface TursoStagingConfigStatus {
  configured: boolean;
  connectionProfile: "staging";
  reason: TursoConfigReason;
  protocol?: string;
  hostHash?: string;
  maskedHostname: string | null;
  runtimeEnv: string;
  vercelEnv: string | null;
}

export type TursoStagingCreateClientFn = (config: {
  url: string;
  authToken: string;
}) => Client;

export interface TursoStagingClientOptions {
  envOverride?: TursoStagingEnvInput;
  clientOverride?: Client | null;
  createClientOverride?: TursoStagingCreateClientFn;
  connectionProfile?: TursoConnectionProfile;
  timeoutMs?: number;
}

export function maskTursoHostname(rawUrl?: string | null): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const hostname = parsed.hostname.trim();
    if (!hostname) return null;
    if (hostname.length <= 10) {
      return `${hostname.slice(0, 2)}***`;
    }
    return `${hostname.slice(0, 4)}***${hostname.slice(-6)}`;
  } catch {
    return null;
  }
}

export function sanitizeTursoStagingErrorMessage(
  err: unknown,
  secrets?: { url?: string; authToken?: string },
): {
  errorMessage: string;
  status?: number;
  code?: string;
} {
  let msg = err instanceof Error ? err.message : String(err ?? "Unknown error");

  const envUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_DATABASE_URL_STAGING?.trim()
      : undefined;
  const envToken =
    typeof process !== "undefined"
      ? process.env.TURSO_AUTH_TOKEN_STAGING?.trim()
      : undefined;

  for (const token of [secrets?.authToken?.trim(), envToken]) {
    if (token) {
      msg = msg.split(token).join("[REDACTED]");
    }
  }

  for (const rawUrl of [secrets?.url?.trim(), envUrl]) {
    if (!rawUrl) continue;
    msg = msg.split(rawUrl).join("[REDACTED]");
    try {
      const parsed = new URL(rawUrl);
      if (parsed.host) {
        msg = msg.split(parsed.host).join("[REDACTED]");
      }
    } catch {
      // ignore invalid URL
    }
  }

  msg = msg.replace(/\b(?:libsql|https?|wss?):\/\/[^\s"'`]+/gi, "[REDACTED]");
  msg = msg.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  msg = msg.replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    "[REDACTED]",
  );
  msg = msg.replace(
    /(token|authToken|auth|password|secret)=([^\s&"'`]+)/gi,
    "$1=[REDACTED]",
  );
  msg = msg.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    "[REDACTED]",
  );

  const obj =
    err && typeof err === "object"
      ? (err as {
          code?: unknown;
          status?: unknown;
          statusCode?: unknown;
          cause?: { status?: unknown };
        })
      : null;
  const code = typeof obj?.code === "string" ? obj.code : undefined;
  const status =
    typeof obj?.status === "number"
      ? obj.status
      : typeof obj?.statusCode === "number"
        ? obj.statusCode
        : typeof obj?.cause?.status === "number"
          ? obj.cause.status
          : undefined;

  return {
    errorMessage: msg,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

function assertStagingProfileRequested(
  connectionProfile?: TursoConnectionProfile,
): void {
  if (connectionProfile !== undefined && connectionProfile !== "staging") {
    throw new TursoError(
      `Invalid connection profile "${connectionProfile}" for staging module: expected "staging"`,
      {
        code: "CONFIG_ERROR",
        detailCode: "PROFILE_MISMATCH",
        statusCode: 400,
      },
    );
  }
}

/**
 * Lê exclusivamente as credenciais do banco Turso dedicado a STAGING ("hikari-staging"):
 * - TURSO_DATABASE_URL_STAGING
 * - TURSO_AUTH_TOKEN_STAGING
 *
 * Nunca realiza fallback silencioso nem automático para variáveis de produção.
 */
export function readTursoStagingConfig(
  envOverride?: TursoStagingEnvInput,
): TursoStagingConfigResult {
  if (typeof window !== "undefined" && !envOverride) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "browser_env",
      maskedHostname: null,
    };
  }

  const env = envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const rawUrl =
    typeof env.TURSO_DATABASE_URL_STAGING === "string"
      ? env.TURSO_DATABASE_URL_STAGING.trim()
      : "";
  const rawToken =
    typeof env.TURSO_AUTH_TOKEN_STAGING === "string"
      ? env.TURSO_AUTH_TOKEN_STAGING.trim()
      : "";

  if (!rawUrl && !rawToken) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "missing_both",
      maskedHostname: null,
    };
  }
  if (!rawUrl) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "missing_url",
      maskedHostname: null,
    };
  }
  if (!rawToken) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "missing_token",
      maskedHostname: maskTursoHostname(rawUrl),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "invalid_url",
      maskedHostname: null,
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "libsql:" && protocol !== "https:" && protocol !== "http:") {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "unsupported_protocol",
      protocol,
      maskedHostname: maskTursoHostname(rawUrl),
    };
  }

  const hostHash = createHash("sha256")
    .update(parsed.host || rawUrl)
    .digest("hex")
    .slice(0, 12);

  return {
    configured: true,
    connectionProfile: "staging",
    reason: "ok",
    url: rawUrl,
    authToken: rawToken,
    protocol,
    hostHash,
    maskedHostname: maskTursoHostname(rawUrl),
  };
}

export function isTursoStagingConfigured(
  envOverride?: TursoStagingEnvInput,
): boolean {
  return readTursoStagingConfig(envOverride).configured;
}

export function getTursoStagingConfigStatus(
  envOverride?: TursoStagingEnvInput,
): TursoStagingConfigStatus {
  const env = envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const cfg = readTursoStagingConfig(envOverride);
  return {
    configured: cfg.configured,
    connectionProfile: "staging",
    reason: cfg.reason,
    ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
    ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
    maskedHostname: cfg.maskedHostname ?? null,
    runtimeEnv:
      typeof env.NODE_ENV === "string" && env.NODE_ENV.trim()
        ? env.NODE_ENV.trim()
        : "unknown",
    vercelEnv:
      typeof env.VERCEL_ENV === "string" && env.VERCEL_ENV.trim()
        ? env.VERCEL_ENV.trim()
        : null,
  };
}

export function resolveTursoStagingTimeoutMs(
  timeoutMs?: number,
  envOverride?: TursoStagingEnvInput,
): number {
  let resolved: number | undefined = timeoutMs;
  if (
    resolved === undefined ||
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved <= 0
  ) {
    const env =
      envOverride ?? (typeof process !== "undefined" ? process.env : {});
    const rawEnvTimeout = env.TURSO_CATALOG_TIMEOUT_MS;
    if (rawEnvTimeout !== undefined && rawEnvTimeout !== null) {
      const parsedEnv = Number(rawEnvTimeout);
      if (Number.isInteger(parsedEnv) && parsedEnv > 0) {
        resolved = parsedEnv;
      }
    }
  }

  if (
    resolved === undefined ||
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved <= 0
  ) {
    return TURSO_STAGING_DEFAULT_TIMEOUT_MS;
  }

  return Math.min(
    TURSO_STAGING_MAX_TIMEOUT_MS,
    Math.max(1, Math.floor(resolved)),
  );
}

type GlobalTursoStagingClientEntry = {
  fingerprint: string;
  client: Client;
};

function getGlobalTursoStagingStore(): {
  __hikariTursoStagingClientEntry__?: GlobalTursoStagingClientEntry;
} {
  return globalThis as unknown as {
    __hikariTursoStagingClientEntry__?: GlobalTursoStagingClientEntry;
  };
}

export function resetTursoStagingClientForTests(): void {
  const store = getGlobalTursoStagingStore();
  const entry = store.__hikariTursoStagingClientEntry__;
  if (entry?.client && typeof entry.client.close === "function") {
    try {
      entry.client.close();
    } catch {
      // ignore close errors in tests
    }
  }
  delete store.__hikariTursoStagingClientEntry__;
}

export function getTursoStagingClient(
  options?: TursoStagingClientOptions,
): Client | null {
  if (typeof window !== "undefined" && !options?.envOverride && !options?.clientOverride) {
    throw new TursoError("Turso staging client is server-only", {
      code: "SERVER_ONLY",
      statusCode: 403,
    });
  }
  assertStagingProfileRequested(options?.connectionProfile);

  if (options?.clientOverride !== undefined) {
    return options.clientOverride;
  }

  const cfg = readTursoStagingConfig(options?.envOverride);
  if (!cfg.configured || !cfg.url || !cfg.authToken) {
    return null;
  }

  const normalizedUrl = cfg.url.startsWith("libsql://")
    ? `https://${cfg.url.slice("libsql://".length)}`
    : cfg.url;

  const fingerprint = `staging::${normalizedUrl}::${cfg.hostHash ?? ""}`;
  const store = getGlobalTursoStagingStore();
  if (
    !options?.envOverride &&
    !options?.createClientOverride &&
    store.__hikariTursoStagingClientEntry__ &&
    store.__hikariTursoStagingClientEntry__.fingerprint === fingerprint
  ) {
    return store.__hikariTursoStagingClientEntry__.client;
  }

  const createFn = options?.createClientOverride ?? createClient;
  const client = createFn({
    url: normalizedUrl,
    authToken: cfg.authToken,
  });

  if (!options?.envOverride && !options?.createClientOverride) {
    store.__hikariTursoStagingClientEntry__ = { fingerprint, client };
  }

  return client;
}

export function requireTursoStagingClient(
  options?: TursoStagingClientOptions,
): Client {
  if (typeof window !== "undefined" && !options?.envOverride && !options?.clientOverride) {
    throw new TursoError("Turso staging client is server-only", {
      code: "SERVER_ONLY",
      statusCode: 403,
    });
  }
  assertStagingProfileRequested(options?.connectionProfile);

  if (options?.clientOverride) {
    return options.clientOverride;
  }

  const cfg = readTursoStagingConfig(options?.envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `[turso:staging] Turso STAGING client is not configured (${cfg.reason}); fallback to production is disabled`,
      {
        code: "STAGING_NOT_CONFIGURED",
        reason: cfg.reason,
        detailCode: "STAGING_CONFIG_ERROR",
        statusCode: 503,
      },
    );
  }

  const client = getTursoStagingClient(options);
  if (!client) {
    throw new TursoError(
      `[turso:staging] Failed to initialize Turso STAGING client (${cfg.reason})`,
      {
        code: "STAGING_NOT_CONFIGURED",
        reason: cfg.reason,
        detailCode: "STAGING_CONFIG_ERROR",
        statusCode: 503,
      },
    );
  }
  return client;
}

function isUnauthorizedError(
  err: unknown,
  secrets?: { url?: string; authToken?: string },
): boolean {
  const sanitized = sanitizeTursoStagingErrorMessage(err, secrets);
  if (sanitized.status === 401 || sanitized.status === 403) {
    return true;
  }
  const msg = sanitized.errorMessage.toLowerCase();
  return (
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("unauthorized") ||
    msg.includes("forbidden") ||
    msg.includes("invalid token") ||
    msg.includes("invalid auth")
  );
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new TursoError(
              `[turso:staging] Operation timed out after ${timeoutMs}ms`,
              {
                code: "timeout",
                statusCode: 504,
              },
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function executeTursoStagingQuery(
  sql: string,
  args: InArgs = [],
  options?: TursoStagingClientOptions,
): Promise<ResultSet> {
  const client = requireTursoStagingClient(options);
  const timeoutMs = resolveTursoStagingTimeoutMs(
    options?.timeoutMs,
    options?.envOverride,
  );
  const cfg = readTursoStagingConfig(options?.envOverride);
  const secrets = { url: cfg.url, authToken: cfg.authToken };

  try {
    return await withTimeout(client.execute({ sql, args }), timeoutMs);
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoStagingErrorMessage(err, secrets);
    if (isUnauthorizedError(err, secrets)) {
      throw new TursoError(`[turso:staging] ${sanitized.errorMessage}`, {
        code: "UNAUTHORIZED",
        statusCode: sanitized.status ?? 401,
        cause: err,
      });
    }
    throw new TursoError(`[turso:staging] ${sanitized.errorMessage}`, {
      code: sanitized.code ?? "QUERY_ERROR",
      statusCode: sanitized.status ?? 500,
      cause: err,
    });
  }
}

export async function executeTursoStagingBatch(
  statements: ReadonlyArray<InStatement>,
  options?: TursoStagingClientOptions & {
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  const client = requireTursoStagingClient(options);
  const timeoutMs = resolveTursoStagingTimeoutMs(
    options?.timeoutMs,
    options?.envOverride,
  );
  const cfg = readTursoStagingConfig(options?.envOverride);
  const secrets = { url: cfg.url, authToken: cfg.authToken };
  const mode = options?.mode ?? "write";

  try {
    return await withTimeout(
      client.batch(
        statements.map((s) =>
          typeof s === "string"
            ? { sql: s, args: [] }
            : { sql: s.sql, args: s.args ?? [] },
        ),
        mode,
      ),
      timeoutMs,
    );
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoStagingErrorMessage(err, secrets);
    if (isUnauthorizedError(err, secrets)) {
      throw new TursoError(`[turso:staging] ${sanitized.errorMessage}`, {
        code: "UNAUTHORIZED",
        statusCode: sanitized.status ?? 401,
        cause: err,
      });
    }
    throw new TursoError(`[turso:staging] ${sanitized.errorMessage}`, {
      code: sanitized.code ?? "BATCH_ERROR",
      statusCode: sanitized.status ?? 500,
      cause: err,
    });
  }
}

export type TursoStagingPingStatus =
  | "ok"
  | "unconfigured"
  | "invalid_config"
  | "unauthorized"
  | "timeout"
  | "connection_error";

export interface TursoStagingPingResult {
  ok: boolean;
  connectionProfile: "staging";
  status: TursoStagingPingStatus;
  reason?: TursoConfigReason;
  maskedHostname: string | null;
  hostHash?: string;
  latencyMs: number;
  selectResult?: number;
  error?: string;
  errorMessage?: string;
}

export async function pingTursoStaging(
  options?: TursoStagingClientOptions,
): Promise<TursoStagingPingResult> {
  const start = Date.now();
  const cfg = readTursoStagingConfig(options?.envOverride);

  if (!options?.clientOverride && !cfg.configured) {
    const status: TursoStagingPingStatus =
      cfg.reason === "invalid_url" || cfg.reason === "unsupported_protocol"
        ? "invalid_config"
        : "unconfigured";
    return {
      ok: false,
      connectionProfile: "staging",
      status,
      reason: cfg.reason,
      maskedHostname: cfg.maskedHostname ?? null,
      ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
      latencyMs: 0,
      error: `[turso:staging] Turso STAGING is not configured (${cfg.reason})`,
      errorMessage: `[turso:staging] Turso STAGING is not configured (${cfg.reason})`,
    };
  }

  try {
    const res = await executeTursoStagingQuery("SELECT 1 AS ok", [], options);
    const firstRow = res.rows?.[0] as Record<string, unknown> | undefined;
    const rawVal =
      firstRow?.ok ?? (Array.isArray(firstRow) ? firstRow[0] : undefined);
    const numericVal = Number(rawVal);
    if (numericVal !== 1) {
      return {
        ok: false,
        connectionProfile: "staging",
        status: "connection_error",
        maskedHostname: cfg.maskedHostname ?? null,
        ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
        latencyMs: Date.now() - start,
        selectResult: Number.isFinite(numericVal) ? numericVal : undefined,
        error: "[turso:staging] Unexpected SELECT 1 response",
        errorMessage: "[turso:staging] Unexpected SELECT 1 response",
      };
    }
    return {
      ok: true,
      connectionProfile: "staging",
      status: "ok",
      maskedHostname: cfg.maskedHostname ?? null,
      ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
      latencyMs: Date.now() - start,
      selectResult: 1,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitized = sanitizeTursoStagingErrorMessage(rawMsg, {
      url: cfg.url,
      authToken: cfg.authToken,
    });
    const message = sanitized.errorMessage;
    if (err instanceof TursoError) {
      if (err.code === "timeout") {
        return {
          ok: false,
          connectionProfile: "staging",
          status: "timeout",
          maskedHostname: cfg.maskedHostname ?? null,
          ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
      if (err.code === "UNAUTHORIZED") {
        return {
          ok: false,
          connectionProfile: "staging",
          status: "unauthorized",
          maskedHostname: cfg.maskedHostname ?? null,
          ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
      if (
        err.code === "STAGING_NOT_CONFIGURED" ||
        err.code === "CONFIG_ERROR"
      ) {
        return {
          ok: false,
          connectionProfile: "staging",
          status: "unconfigured",
          reason: err.reason as TursoConfigReason | undefined,
          maskedHostname: cfg.maskedHostname ?? null,
          ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
    }
    console.warn("[turso:staging] ping error:", message);
    return {
      ok: false,
      connectionProfile: "staging",
      status: "connection_error",
      maskedHostname: cfg.maskedHostname ?? null,
      ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
      latencyMs,
      error: message,
      errorMessage: message,
    };
  }
}
