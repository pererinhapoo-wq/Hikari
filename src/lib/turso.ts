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

export type TursoEnvInput = Record<string, string | undefined>;

export type TursoConfigReason =
  | "ok"
  | "missing_both"
  | "missing_url"
  | "missing_token"
  | "invalid_url"
  | "unsupported_protocol"
  | "browser_env";

export interface TursoConfigResult {
  configured: boolean;
  reason: TursoConfigReason;
  url?: string;
  authToken?: string;
  protocol?: string;
  hostHash?: string;
}

export interface TursoConfigStatus {
  configured: boolean;
  reason: TursoConfigReason;
  protocol?: string;
  hostHash?: string;
}

export interface TursoErrorOptions {
  code?: string;
  reason?: TursoConfigReason | string;
  statusCode?: number;
  detailCode?: string;
  cause?: unknown;
}

export class TursoError extends Error {
  public readonly code: string;
  public readonly reason?: string;
  public readonly detailCode?: string;
  public readonly statusCode?: number;

  constructor(
    message: string,
    codeOrOptions: string | TursoErrorOptions = "TURSO_ERROR",
    statusCode?: number,
    detailCode?: string,
  ) {
    const opts: TursoErrorOptions =
      typeof codeOrOptions === "string"
        ? { code: codeOrOptions, statusCode, detailCode }
        : codeOrOptions;
    super(
      message,
      opts.cause !== undefined ? { cause: opts.cause } : undefined,
    );
    this.name = "TursoError";
    this.code = opts.code ?? "TURSO_ERROR";
    this.reason = opts.reason;
    this.statusCode = opts.statusCode;
    this.detailCode = opts.detailCode;
  }
}

export function sanitizeTursoErrorMessage(
  err: unknown,
  secrets?: { url?: string; authToken?: string },
): {
  errorMessage: string;
  status?: number;
  code?: string;
} {
  let msg = err instanceof Error ? err.message : String(err ?? "Unknown error");

  if (secrets?.authToken && secrets.authToken.trim()) {
    msg = msg.split(secrets.authToken.trim()).join("[REDACTED]");
  }
  if (secrets?.url && secrets.url.trim()) {
    const rawUrl = secrets.url.trim();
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

export function readTursoConfig(envOverride?: TursoEnvInput): TursoConfigResult {
  if (typeof window !== "undefined" && !envOverride) {
    return { configured: false, reason: "browser_env" };
  }

  const env = envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const rawUrl =
    typeof env.TURSO_DATABASE_URL === "string"
      ? env.TURSO_DATABASE_URL.trim()
      : "";
  const rawToken =
    typeof env.TURSO_AUTH_TOKEN === "string" ? env.TURSO_AUTH_TOKEN.trim() : "";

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
  if (protocol !== "libsql:" && protocol !== "https:" && protocol !== "http:") {
    return {
      configured: false,
      reason: "unsupported_protocol",
      protocol,
    };
  }

  const hostHash = createHash("sha256")
    .update(parsed.host || rawUrl)
    .digest("hex")
    .slice(0, 12);

  return {
    configured: true,
    reason: "ok",
    url: rawUrl,
    authToken: rawToken,
    protocol,
    hostHash,
  };
}

export function isTursoConfigured(envOverride?: TursoEnvInput): boolean {
  return readTursoConfig(envOverride).configured;
}

export function getTursoConfigStatus(
  envOverride?: TursoEnvInput,
): TursoConfigStatus {
  const cfg = readTursoConfig(envOverride);
  return {
    configured: cfg.configured,
    reason: cfg.reason,
    ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
    ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
  };
}

export function resolveTursoTimeoutMs(timeoutMs?: number): number {
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return TURSO_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(TURSO_MAX_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs)));
}

type GlobalTursoClientEntry = {
  fingerprint: string;
  client: Client;
};

function getGlobalTursoStore(): {
  __hikariTursoClientEntry__?: GlobalTursoClientEntry;
} {
  return globalThis as unknown as {
    __hikariTursoClientEntry__?: GlobalTursoClientEntry;
  };
}

export function resetTursoClientForTests(): void {
  const store = getGlobalTursoStore();
  const entry = store.__hikariTursoClientEntry__;
  if (entry?.client && typeof entry.client.close === "function") {
    try {
      entry.client.close();
    } catch {
      // ignore close errors in tests
    }
  }
  delete store.__hikariTursoClientEntry__;
}

export function getTursoClient(options?: {
  envOverride?: TursoEnvInput;
  clientOverride?: Client | null;
}): Client | null {
  if (options?.clientOverride !== undefined) {
    return options.clientOverride;
  }
  const cfg = readTursoConfig(options?.envOverride);
  if (!cfg.configured || !cfg.url || !cfg.authToken) {
    return null;
  }

  const normalizedUrl = cfg.url.startsWith("libsql://")
    ? `https://${cfg.url.slice("libsql://".length)}`
    : cfg.url;

  const fingerprint = `${normalizedUrl}::${cfg.hostHash ?? ""}`;
  const store = getGlobalTursoStore();
  if (
    !options?.envOverride &&
    store.__hikariTursoClientEntry__ &&
    store.__hikariTursoClientEntry__.fingerprint === fingerprint
  ) {
    return store.__hikariTursoClientEntry__.client;
  }

  const client = createClient({
    url: normalizedUrl,
    authToken: cfg.authToken,
  });

  if (!options?.envOverride) {
    store.__hikariTursoClientEntry__ = { fingerprint, client };
  }

  return client;
}

export function requireTursoClient(options?: {
  envOverride?: TursoEnvInput;
  clientOverride?: Client | null;
}): Client {
  if (options?.clientOverride) {
    return options.clientOverride;
  }
  const cfg = readTursoConfig(options?.envOverride);
  if (!cfg.configured) {
    throw new TursoError(`Turso client is not configured (${cfg.reason})`, {
      code: "CONFIG_ERROR",
      reason: cfg.reason,
      statusCode: 503,
    });
  }
  const client = getTursoClient(options);
  if (!client) {
    throw new TursoError("Failed to initialize Turso client", {
      code: "CONFIG_ERROR",
      reason: cfg.reason,
      statusCode: 503,
    });
  }
  return client;
}

function isUnauthorizedError(err: unknown): boolean {
  const sanitized = sanitizeTursoErrorMessage(err);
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
            new TursoError(`Turso operation timed out after ${timeoutMs}ms`, {
              code: "timeout",
              statusCode: 504,
            }),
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

export async function executeTursoQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  const client = requireTursoClient(options);
  const timeoutMs = resolveTursoTimeoutMs(options?.timeoutMs);
  const cfg = readTursoConfig(options?.envOverride);

  try {
    return await withTimeout(client.execute({ sql, args }), timeoutMs);
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoErrorMessage(err, {
      url: cfg.url,
      authToken: cfg.authToken,
    });
    if (isUnauthorizedError(err)) {
      throw new TursoError(sanitized.errorMessage, {
        code: "UNAUTHORIZED",
        statusCode: sanitized.status ?? 401,
        cause: err,
      });
    }
    throw new TursoError(sanitized.errorMessage, {
      code: sanitized.code ?? "QUERY_ERROR",
      statusCode: sanitized.status ?? 500,
      cause: err,
    });
  }
}

export async function executeTursoBatch(
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  const client = requireTursoClient(options);
  const timeoutMs = resolveTursoTimeoutMs(options?.timeoutMs);
  const cfg = readTursoConfig(options?.envOverride);
  const mode = options?.mode ?? "write";

  try {
    return await withTimeout(
      client.batch(
        statements.map((s) =>
          typeof s === "string" ? { sql: s, args: [] } : { sql: s.sql, args: s.args ?? [] },
        ),
        mode,
      ),
      timeoutMs,
    );
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoErrorMessage(err, {
      url: cfg.url,
      authToken: cfg.authToken,
    });
    if (isUnauthorizedError(err)) {
      throw new TursoError(sanitized.errorMessage, {
        code: "UNAUTHORIZED",
        statusCode: sanitized.status ?? 401,
        cause: err,
      });
    }
    throw new TursoError(sanitized.errorMessage, {
      code: sanitized.code ?? "BATCH_ERROR",
      statusCode: sanitized.status ?? 500,
      cause: err,
    });
  }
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
  reason?: TursoConfigReason;
  latencyMs: number;
  selectResult?: number;
  error?: string;
  errorMessage?: string;
}

export async function pingTurso(options?: {
  envOverride?: TursoEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
}): Promise<TursoPingResult> {
  const start = Date.now();

  if (!options?.clientOverride) {
    const cfg = readTursoConfig(options?.envOverride);
    if (!cfg.configured) {
      const status: TursoPingStatus =
        cfg.reason === "invalid_url" || cfg.reason === "unsupported_protocol"
          ? "invalid_config"
          : "unconfigured";
      return {
        ok: false,
        status,
        reason: cfg.reason,
        latencyMs: 0,
      };
    }
  }

  try {
    const res = await executeTursoQuery("SELECT 1 AS ok", [], options);
    const firstRow = res.rows?.[0] as Record<string, unknown> | undefined;
    const rawVal =
      firstRow?.ok ?? (Array.isArray(firstRow) ? firstRow[0] : undefined);
    const numericVal = Number(rawVal);
    if (numericVal !== 1) {
      return {
        ok: false,
        status: "connection_error",
        latencyMs: Date.now() - start,
        selectResult: Number.isFinite(numericVal) ? numericVal : undefined,
        error: "Unexpected SELECT 1 response",
        errorMessage: "Unexpected SELECT 1 response",
      };
    }
    return {
      ok: true,
      status: "ok",
      latencyMs: Date.now() - start,
      selectResult: 1,
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof TursoError) {
      if (err.code === "timeout") {
        return {
          ok: false,
          status: "timeout",
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
      if (err.code === "UNAUTHORIZED") {
        return {
          ok: false,
          status: "unauthorized",
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
      if (err.code === "CONFIG_ERROR") {
        return {
          ok: false,
          status: "unconfigured",
          reason: err.reason as TursoConfigReason | undefined,
          latencyMs,
          error: message,
          errorMessage: message,
        };
      }
    }
    console.warn("[Turso ping error]", message);
    return {
      ok: false,
      status: "connection_error",
      latencyMs,
      error: message,
      errorMessage: message,
    };
  }
}
