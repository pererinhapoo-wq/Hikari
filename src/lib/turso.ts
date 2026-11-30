import { createHash } from "node:crypto";
import {
  createClient,
  type Client,
  type InArgs,
  type InStatement,
  type ResultSet,
} from "@libsql/client/web";

export const TURSO_DEFAULT_TIMEOUT_MS = 2500;
export const TURSO_MAX_TIMEOUT_MS = 2500;
export const TURSO_BATCH_DEFAULT_TIMEOUT_MS = 8000;
export const TURSO_BATCH_MAX_TIMEOUT_MS = 15000;

const ALLOWED_TURSO_PROTOCOLS = new Set([
  "libsql:",
  "https:",
  "http:",
  "wss:",
  "ws:",
]);

export type TursoConfigReason =
  | "ok"
  | "missing_url"
  | "missing_token"
  | "missing_both"
  | "invalid_url"
  | "unsupported_protocol";

export interface TursoEnvInput {
  TURSO_DATABASE_URL?: string;
  TURSO_AUTH_TOKEN?: string;
}

export interface TursoConfigResult {
  configured: boolean;
  reason: TursoConfigReason;
  url?: string;
  authToken?: string;
  protocol?: string;
  hostHash?: string;
}

export type TursoPingStatus =
  | "ok"
  | "unconfigured"
  | "invalid_config"
  | "unauthorized"
  | "timeout"
  | "connection_error";

export interface TursoPingResult {
  ok: boolean;
  status: TursoPingStatus;
  latencyMs: number;
  selectResult?: number;
  reason?: TursoConfigReason;
  errorCode?: string;
  errorMessage?: string;
}

export interface TursoQueryOptions {
  timeoutMs?: number;
  clientOverride?: Client | null;
  envOverride?: TursoEnvInput;
}

export class TursoError extends Error {
  readonly code: TursoPingStatus | "SERVER_ONLY" | "CONFIG_ERROR";
  readonly reason?: TursoConfigReason;

  constructor(
    message: string,
    code: TursoPingStatus | "SERVER_ONLY" | "CONFIG_ERROR",
    reason?: TursoConfigReason,
  ) {
    super(message);
    this.name = "TursoError";
    this.code = code;
    this.reason = reason;
  }
}

interface TursoSingletonEntry {
  fingerprint: string;
  client: Client;
}

const globalTursoRef = globalThis as typeof globalThis & {
  __hikariTursoClientEntry__?: TursoSingletonEntry;
};

function assertServerOnly(caller: string): void {
  if (typeof window !== "undefined") {
    throw new TursoError(
      `@/lib/turso is server-only — call ${caller}() only on the server, never from browser code.`,
      "SERVER_ONLY",
    );
  }
}

function hashValue(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * Redact URLs, auth tokens, JWTs, Bearer headers and emails before logging or returning errors.
 */
export function sanitizeTursoErrorMessage(
  err: unknown,
  secrets?: { url?: string; authToken?: string },
): { errorName: string; errorCode?: string; errorMessage: string } {
  const errorName =
    err instanceof Error && err.name ? err.name : "UnknownTursoError";
  const rawCode =
    err && typeof err === "object" && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;
  const errorCode =
    typeof rawCode === "string" && rawCode.trim() ? rawCode.trim() : undefined;

  let message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown Turso error";

  const envUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_DATABASE_URL?.trim()
      : undefined;
  const envToken =
    typeof process !== "undefined"
      ? process.env.TURSO_AUTH_TOKEN?.trim()
      : undefined;

  for (const secret of [
    secrets?.url,
    secrets?.authToken,
    envUrl,
    envToken,
  ]) {
    if (secret && secret.trim()) {
      message = message.split(secret.trim()).join("[REDACTED]");
    }
  }

  const sanitized = message
    .replace(/(?:libsql|https?|wss?|file):\/\/[^\s"'`]+/gi, "[REDACTED_URL]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9._-]+\b/g, "[REDACTED_JWT]")
    .replace(
      /\b(token|auth|authToken|password|passwd|secret|key|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
      "[REDACTED_EMAIL]",
    )
    .slice(0, 240);

  return {
    errorName,
    ...(errorCode ? { errorCode } : {}),
    errorMessage: sanitized,
  };
}

/**
 * Read and validate Turso credentials from environment variables without mutating or leaking them.
 */
export function readTursoConfig(env?: TursoEnvInput): TursoConfigResult {
  const source: TursoEnvInput =
    env ??
    (typeof process !== "undefined"
      ? {
          TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
          TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN,
        }
      : {});

  const rawUrl = source.TURSO_DATABASE_URL?.trim() ?? "";
  const rawToken = source.TURSO_AUTH_TOKEN?.trim() ?? "";

  if (!rawUrl && !rawToken) {
    return { configured: false, reason: "missing_both" };
  }
  if (!rawUrl) {
    return { configured: false, reason: "missing_url" };
  }
  if (!rawToken) {
    return { configured: false, reason: "missing_token" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { configured: false, reason: "invalid_url" };
  }

  const protocol = parsed.protocol.toLowerCase();
  if (!ALLOWED_TURSO_PROTOCOLS.has(protocol) || !parsed.host) {
    return {
      configured: false,
      reason: "unsupported_protocol",
      protocol,
    };
  }

  return {
    configured: true,
    reason: "ok",
    url: rawUrl,
    authToken: rawToken,
    protocol,
    hostHash: hashValue(parsed.host),
  };
}

export function isTursoConfigured(env?: TursoEnvInput): boolean {
  if (typeof window !== "undefined") return false;
  return readTursoConfig(env).configured;
}

export function getTursoConfigStatus(env?: TursoEnvInput): {
  configured: boolean;
  reason: TursoConfigReason;
  protocol?: string;
  hostHash?: string;
} {
  assertServerOnly("getTursoConfigStatus");
  const cfg = readTursoConfig(env);
  return {
    configured: cfg.configured,
    reason: cfg.reason,
    ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
    ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
  };
}

function createTimeoutAwareFetch(timeoutMs: number): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error("Turso HTTP request timeout"));
    }, timeoutMs);

    const upstreamSignal = init?.signal;
    const onUpstreamAbort = () => {
      controller.abort(upstreamSignal?.reason);
    };

    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        clearTimeout(timer);
        controller.abort(upstreamSignal.reason);
      } else {
        upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
      }
    }

    try {
      return await fetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      if (upstreamSignal) {
        upstreamSignal.removeEventListener("abort", onUpstreamAbort);
      }
    }
  };
}

export function resolveTursoTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return TURSO_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.floor(timeoutMs), TURSO_MAX_TIMEOUT_MS);
}

export function resolveTursoBatchTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return TURSO_BATCH_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(Math.floor(timeoutMs), TURSO_BATCH_MAX_TIMEOUT_MS);
}

/**
 * Returns a memoized server-only Turso libSQL client (HTTPS/libSQL over @libsql/client/web),
 * or `null` when credentials are not configured. Never falls back to Neon.
 */
export function getTursoClient(options?: {
  envOverride?: TursoEnvInput;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowBatchTimeout?: boolean;
}): Client | null {
  assertServerOnly("getTursoClient");

  const cfg = readTursoConfig(options?.envOverride);
  if (!cfg.configured || !cfg.url || !cfg.authToken) {
    return null;
  }

  const timeoutMs = options?.allowBatchTimeout
    ? resolveTursoBatchTimeoutMs(options?.timeoutMs)
    : resolveTursoTimeoutMs(options?.timeoutMs);

  const fingerprint = hashValue(
    `${cfg.url}::${cfg.authToken}::${timeoutMs}::${options?.fetchImpl ? "customFetch" : "defaultFetch"}`,
  );

  if (
    !options?.envOverride &&
    !options?.fetchImpl &&
    !options?.allowBatchTimeout &&
    globalTursoRef.__hikariTursoClientEntry__?.fingerprint === fingerprint
  ) {
    return globalTursoRef.__hikariTursoClientEntry__.client;
  }

  const client = createClient({
    url: cfg.url,
    authToken: cfg.authToken,
    fetch: options?.fetchImpl ?? createTimeoutAwareFetch(timeoutMs),
  });

  if (!options?.envOverride && !options?.fetchImpl && !options?.allowBatchTimeout) {
    globalTursoRef.__hikariTursoClientEntry__ = { fingerprint, client };
  }

  return client;
}

/**
 * Strict variant of `getTursoClient()` that throws a structured `TursoError`
 * when credentials are missing or malformed.
 */
export function requireTursoClient(options?: {
  envOverride?: TursoEnvInput;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  allowBatchTimeout?: boolean;
}): Client {
  assertServerOnly("requireTursoClient");
  const cfg = readTursoConfig(options?.envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `Turso client is not configured (${cfg.reason}).`,
      "CONFIG_ERROR",
      cfg.reason,
    );
  }
  const client = getTursoClient(options);
  if (!client) {
    throw new TursoError(
      "Turso client failed to initialize.",
      "CONFIG_ERROR",
      cfg.reason,
    );
  }
  return client;
}

export function resetTursoClientForTests(): void {
  const existing = globalTursoRef.__hikariTursoClientEntry__;
  if (existing) {
    try {
      existing.client.close();
    } catch {
      // Ignore close errors during test cleanup
    }
    globalTursoRef.__hikariTursoClientEntry__ = undefined;
  }
}

function classifyTursoFailure(
  err: unknown,
  timedOut: boolean,
  secrets?: { url?: string; authToken?: string },
): {
  status: Exclude<TursoPingStatus, "ok" | "unconfigured" | "invalid_config">;
  errorCode?: string;
  errorMessage: string;
} {
  const { errorCode, errorMessage } = sanitizeTursoErrorMessage(err, secrets);
  const lowerMsg = errorMessage.toLowerCase();
  const lowerCode = (errorCode ?? "").toLowerCase();

  if (
    timedOut ||
    lowerMsg.includes("timeout") ||
    lowerMsg.includes("aborted") ||
    (err instanceof Error && err.name === "AbortError")
  ) {
    return {
      status: "timeout",
      errorCode: errorCode ?? "TURSO_TIMEOUT",
      errorMessage,
    };
  }

  const causeStatus =
    err &&
    typeof err === "object" &&
    "cause" in err &&
    (err as { cause?: unknown }).cause &&
    typeof (err as { cause?: unknown }).cause === "object" &&
    "status" in ((err as { cause?: { status?: unknown } }).cause as object)
      ? (err as { cause?: { status?: unknown } }).cause?.status
      : undefined;

  if (
    causeStatus === 401 ||
    causeStatus === 403 ||
    lowerCode.includes("401") ||
    lowerCode.includes("403") ||
    lowerCode.includes("auth") ||
    lowerCode.includes("unauthorized") ||
    lowerMsg.includes("401") ||
    lowerMsg.includes("403") ||
    lowerMsg.includes("unauthorized") ||
    lowerMsg.includes("forbidden") ||
    lowerMsg.includes("invalid token") ||
    lowerMsg.includes("jwt")
  ) {
    return {
      status: "unauthorized",
      errorCode: errorCode ?? "TURSO_UNAUTHORIZED",
      errorMessage,
    };
  }

  return {
    status: "connection_error",
    ...(errorCode ? { errorCode } : {}),
    errorMessage,
  };
}

async function withTursoTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const taskPromise = Promise.resolve().then(operation);
  void taskPromise.catch(() => {});

  try {
    return await Promise.race([
      taskPromise,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          timedOut = true;
          reject(new TursoError(`Turso operation timed out after ${timeoutMs}ms`, "timeout"));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (timedOut) {
      throw err;
    }
    throw err;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

/**
 * Executes a SQL statement against Turso with strict server-only guard,
 * bounded timeout, and sanitized error reporting. Never falls back to Neon.
 */
export async function executeTursoQuery(
  stmtOrSql: InStatement | string,
  args?: InArgs,
  options?: TursoQueryOptions,
): Promise<ResultSet> {
  assertServerOnly("executeTursoQuery");

  const timeoutMs = resolveTursoTimeoutMs(options?.timeoutMs);

  const cfg = options?.clientOverride
    ? undefined
    : readTursoConfig(options?.envOverride);

  const client =
    options?.clientOverride ??
    requireTursoClient({
      envOverride: options?.envOverride,
      timeoutMs,
    });

  let timedOut = false;
  try {
    return await withTursoTimeout(async () => {
      if (typeof stmtOrSql === "string") {
        return client.execute({ sql: stmtOrSql, args: args ?? [] });
      }
      return client.execute(stmtOrSql);
    }, timeoutMs);
  } catch (err) {
    if (err instanceof TursoError && err.code === "timeout") {
      timedOut = true;
    }
    const classified = classifyTursoFailure(err, timedOut, {
      url: cfg?.url,
      authToken: cfg?.authToken,
    });
    console.warn(
      `[turso] Falha ao executar consulta (${classified.status}):`,
      classified.errorMessage,
    );
    throw new TursoError(classified.errorMessage, classified.status);
  }
}

/**
 * Executes an atomic write batch of SQL statements against Turso with strict server-only guard,
 * bounded batch timeout, and sanitized error reporting. Never falls back to Neon.
 */
export async function executeTursoBatch(
  statements: InStatement[],
  options?: TursoQueryOptions,
): Promise<ResultSet[]> {
  assertServerOnly("executeTursoBatch");

  if (!Array.isArray(statements) || statements.length === 0) {
    return [];
  }

  const timeoutMs = resolveTursoBatchTimeoutMs(options?.timeoutMs);

  const cfg = options?.clientOverride
    ? undefined
    : readTursoConfig(options?.envOverride);

  const client =
    options?.clientOverride ??
    requireTursoClient({
      envOverride: options?.envOverride,
      timeoutMs,
      allowBatchTimeout: true,
    });

  let timedOut = false;
  try {
    return await withTursoTimeout(async () => {
      return client.batch(statements, "write");
    }, timeoutMs);
  } catch (err) {
    if (err instanceof TursoError && err.code === "timeout") {
      timedOut = true;
    }
    const classified = classifyTursoFailure(err, timedOut, {
      url: cfg?.url,
      authToken: cfg?.authToken,
    });
    console.warn(
      `[turso] Falha ao executar lote (${classified.status}):`,
      classified.errorMessage,
    );
    throw new TursoError(classified.errorMessage, classified.status);
  }
}

/**
 * Safe read-only connectivity check (`SELECT 1`).
 * Does not create tables, write data, or fall back to Neon.
 */
export async function pingTurso(
  options?: TursoQueryOptions,
): Promise<TursoPingResult> {
  assertServerOnly("pingTurso");
  const start = performance.now();

  const timeoutMs = resolveTursoTimeoutMs(options?.timeoutMs);

  const cfg = options?.clientOverride
    ? ({ configured: true, reason: "ok" } as TursoConfigResult)
    : readTursoConfig(options?.envOverride);

  if (!cfg.configured) {
    const isMissing =
      cfg.reason === "missing_both" ||
      cfg.reason === "missing_url" ||
      cfg.reason === "missing_token";
    return {
      ok: false,
      status: isMissing ? "unconfigured" : "invalid_config",
      latencyMs: Math.round(performance.now() - start),
      reason: cfg.reason,
      errorMessage: `Turso configuration incomplete or invalid (${cfg.reason}).`,
    };
  }

  try {
    const rs = await executeTursoQuery("SELECT 1 AS ok", [], {
      timeoutMs,
      clientOverride: options?.clientOverride,
      envOverride: options?.envOverride,
    });
    const latencyMs = Math.round(performance.now() - start);
    if (Array.isArray(rs.rows) && rs.rows.length > 0) {
      const firstRow = rs.rows[0] as unknown as Record<string, unknown> &
        ArrayLike<unknown>;
      const rawVal = firstRow?.ok ?? firstRow?.[0];
      const numericVal = Number(rawVal);
      if (numericVal === 1) {
        return {
          ok: true,
          status: "ok",
          latencyMs,
          selectResult: 1,
        };
      }
      return {
        ok: false,
        status: "connection_error",
        latencyMs,
        errorMessage: "Turso ping returned unexpected SELECT 1 result.",
      };
    }
    return {
      ok: false,
      status: "connection_error",
      latencyMs,
      errorMessage: "Turso ping returned empty result set.",
    };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - start);
    if (err instanceof TursoError) {
      return {
        ok: false,
        status:
          err.code === "SERVER_ONLY" || err.code === "CONFIG_ERROR"
            ? "invalid_config"
            : err.code,
        latencyMs,
        errorCode: err.code,
        errorMessage: err.message,
      };
    }
    const classified = classifyTursoFailure(err, false, {
      url: cfg.url,
      authToken: cfg.authToken,
    });
    return {
      ok: false,
      status: classified.status,
      latencyMs,
      ...(classified.errorCode ? { errorCode: classified.errorCode } : {}),
      errorMessage: classified.errorMessage,
    };
  }
}
