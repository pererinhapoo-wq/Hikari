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
  type TursoErrorOptions,
} from "./turso-errors";

export { TursoError, type TursoConfigReason, type TursoErrorOptions };

export const TURSO_CATALOG_DEFAULT_TIMEOUT_MS = 10_000;
export const TURSO_CATALOG_MAX_TIMEOUT_MS = 30_000;

export type TursoCatalogEnvInput = Record<string, string | undefined>;

export interface TursoCatalogConfigResult {
  configured: boolean;
  reason: TursoConfigReason;
  url?: string;
  authToken?: string;
  protocol?: string;
  hostHash?: string;
}

export interface TursoCatalogConfigStatus {
  configured: boolean;
  reason: TursoConfigReason;
  protocol?: string;
  hostHash?: string;
}

type TursoCatalogTargetDescriptor = {
  id: "legacy" | "primary" | "episodes" | "public_read";
  label: string;
  urlEnvKey:
    | "TURSO_CATALOG_DATABASE_URL"
    | "TURSO_CATALOG_PRIMARY_DATABASE_URL"
    | "TURSO_EPISODES_DATABASE_URL"
    | "TURSO_PUBLIC_READ_DATABASE_URL";
  tokenEnvKey:
    | "TURSO_CATALOG_AUTH_TOKEN"
    | "TURSO_CATALOG_PRIMARY_AUTH_TOKEN"
    | "TURSO_EPISODES_AUTH_TOKEN"
    | "TURSO_PUBLIC_READ_AUTH_TOKEN";
  storeKey:
    | "__hikariTursoCatalogClientEntry__"
    | "__hikariTursoCatalogPrimaryClientEntry__"
    | "__hikariTursoEpisodesClientEntry__"
    | "__hikariTursoPublicReadClientEntry__";
};

const LEGACY_CATALOG_TARGET: TursoCatalogTargetDescriptor = {
  id: "legacy",
  label: "Turso catalog",
  urlEnvKey: "TURSO_CATALOG_DATABASE_URL",
  tokenEnvKey: "TURSO_CATALOG_AUTH_TOKEN",
  storeKey: "__hikariTursoCatalogClientEntry__",
};

const PRIMARY_CATALOG_TARGET: TursoCatalogTargetDescriptor = {
  id: "primary",
  label: "Turso hikari-catalog primary",
  urlEnvKey: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
  tokenEnvKey: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
  storeKey: "__hikariTursoCatalogPrimaryClientEntry__",
};

const EPISODES_TARGET: TursoCatalogTargetDescriptor = {
  id: "episodes",
  label: "Turso hikari-episodes",
  urlEnvKey: "TURSO_EPISODES_DATABASE_URL",
  tokenEnvKey: "TURSO_EPISODES_AUTH_TOKEN",
  storeKey: "__hikariTursoEpisodesClientEntry__",
};

const PUBLIC_READ_TARGET: TursoCatalogTargetDescriptor = {
  id: "public_read",
  label: "Turso hikari-public-read",
  urlEnvKey: "TURSO_PUBLIC_READ_DATABASE_URL",
  tokenEnvKey: "TURSO_PUBLIC_READ_AUTH_TOKEN",
  storeKey: "__hikariTursoPublicReadClientEntry__",
};

export function sanitizeTursoCatalogErrorMessage(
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
      ? process.env.TURSO_CATALOG_DATABASE_URL?.trim()
      : undefined;
  const envToken =
    typeof process !== "undefined"
      ? process.env.TURSO_CATALOG_AUTH_TOKEN?.trim()
      : undefined;
  const primaryEnvUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_CATALOG_PRIMARY_DATABASE_URL?.trim()
      : undefined;
  const primaryEnvToken =
    typeof process !== "undefined"
      ? process.env.TURSO_CATALOG_PRIMARY_AUTH_TOKEN?.trim()
      : undefined;
  const episodesEnvUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_EPISODES_DATABASE_URL?.trim()
      : undefined;
  const episodesEnvToken =
    typeof process !== "undefined"
      ? process.env.TURSO_EPISODES_AUTH_TOKEN?.trim()
      : undefined;
  const publicReadEnvUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_PUBLIC_READ_DATABASE_URL?.trim()
      : undefined;
  const publicReadEnvToken =
    typeof process !== "undefined"
      ? process.env.TURSO_PUBLIC_READ_AUTH_TOKEN?.trim()
      : undefined;

  for (const token of [
    secrets?.authToken?.trim(),
    envToken,
    primaryEnvToken,
    episodesEnvToken,
    publicReadEnvToken,
  ]) {
    if (token) {
      msg = msg.split(token).join("[REDACTED]");
    }
  }

  for (const rawUrl of [
    secrets?.url?.trim(),
    envUrl,
    primaryEnvUrl,
    episodesEnvUrl,
    publicReadEnvUrl,
  ]) {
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

function readTursoConfigForTarget(
  target: TursoCatalogTargetDescriptor,
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigResult {
  // The shared legacy Turso catalog reached its usage limit and is retired.
  // Keep the four dedicated split databases available; never read the old
  // TURSO_CATALOG_DATABASE_URL / TURSO_CATALOG_AUTH_TOKEN pair at runtime.
  if (target.id === "legacy") {
    return { configured: false, reason: "missing_both" };
  }

  if (typeof window !== "undefined" && !envOverride) {
    return { configured: false, reason: "browser_env" };
  }

  const env = envOverride ?? (typeof process !== "undefined" ? process.env : {});
  const rawUrl =
    typeof env[target.urlEnvKey] === "string"
      ? env[target.urlEnvKey]!.trim()
      : "";
  const rawToken =
    typeof env[target.tokenEnvKey] === "string"
      ? env[target.tokenEnvKey]!.trim()
      : "";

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

/**
 * Lê exclusivamente as credenciais do banco Turso legado compartilhado:
 * - TURSO_CATALOG_DATABASE_URL
 * - TURSO_CATALOG_AUTH_TOKEN
 *
 * Mantido apenas para operações ainda não migradas (ex.: episódios/temporadas/fontes).
 * Nunca realiza fallback silencioso para credenciais de outro banco Turso.
 */
export function readTursoCatalogConfig(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigResult {
  return readTursoConfigForTarget(LEGACY_CATALOG_TARGET, envOverride);
}

/**
 * Lê exclusivamente as credenciais do novo banco Turso split "hikari-catalog":
 * - TURSO_CATALOG_PRIMARY_DATABASE_URL
 * - TURSO_CATALOG_PRIMARY_AUTH_TOKEN
 *
 * Nunca realiza fallback para o Turso antigo ou para o banco legado de autenticação/usuários.
 */
export function readTursoCatalogPrimaryConfig(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigResult {
  return readTursoConfigForTarget(PRIMARY_CATALOG_TARGET, envOverride);
}

/**
 * Lê exclusivamente as credenciais do novo banco Turso split "hikari-episodes":
 * - TURSO_EPISODES_DATABASE_URL
 * - TURSO_EPISODES_AUTH_TOKEN
 *
 * Nunca realiza fallback para o Turso antigo ou para "hikari-catalog".
 */
export function readTursoEpisodesConfig(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigResult {
  return readTursoConfigForTarget(EPISODES_TARGET, envOverride);
}

/**
 * Lê exclusivamente as credenciais do novo banco Turso split "hikari-public-read":
 * - TURSO_PUBLIC_READ_DATABASE_URL
 * - TURSO_PUBLIC_READ_AUTH_TOKEN
 *
 * Nunca realiza fallback para o Turso antigo, "hikari-catalog" ou "hikari-episodes".
 */
export function readTursoPublicReadConfig(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigResult {
  return readTursoConfigForTarget(PUBLIC_READ_TARGET, envOverride);
}

export function isTursoCatalogConfigured(
  envOverride?: TursoCatalogEnvInput,
): boolean {
  return readTursoCatalogConfig(envOverride).configured;
}

export function isTursoCatalogPrimaryConfigured(
  envOverride?: TursoCatalogEnvInput,
): boolean {
  return readTursoCatalogPrimaryConfig(envOverride).configured;
}

export function isTursoEpisodesConfigured(
  envOverride?: TursoCatalogEnvInput,
): boolean {
  return readTursoEpisodesConfig(envOverride).configured;
}

export function isTursoPublicReadConfigured(
  envOverride?: TursoCatalogEnvInput,
): boolean {
  return readTursoPublicReadConfig(envOverride).configured;
}

function getConfigStatusForTarget(
  target: TursoCatalogTargetDescriptor,
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigStatus {
  const cfg = readTursoConfigForTarget(target, envOverride);
  return {
    configured: cfg.configured,
    reason: cfg.reason,
    ...(cfg.protocol ? { protocol: cfg.protocol } : {}),
    ...(cfg.hostHash ? { hostHash: cfg.hostHash } : {}),
  };
}

export function getTursoCatalogConfigStatus(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigStatus {
  return getConfigStatusForTarget(LEGACY_CATALOG_TARGET, envOverride);
}

export function getTursoCatalogPrimaryConfigStatus(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigStatus {
  return getConfigStatusForTarget(PRIMARY_CATALOG_TARGET, envOverride);
}

export function getTursoEpisodesConfigStatus(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigStatus {
  return getConfigStatusForTarget(EPISODES_TARGET, envOverride);
}

export function getTursoPublicReadConfigStatus(
  envOverride?: TursoCatalogEnvInput,
): TursoCatalogConfigStatus {
  return getConfigStatusForTarget(PUBLIC_READ_TARGET, envOverride);
}

export function resolveTursoCatalogTimeoutMs(
  timeoutMs?: number,
  envOverride?: TursoCatalogEnvInput,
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
    return TURSO_CATALOG_DEFAULT_TIMEOUT_MS;
  }

  return Math.min(
    TURSO_CATALOG_MAX_TIMEOUT_MS,
    Math.max(1, Math.floor(resolved)),
  );
}

type GlobalTursoCatalogClientEntry = {
  fingerprint: string;
  client: Client;
};

type GlobalTursoCatalogStore = {
  __hikariTursoCatalogClientEntry__?: GlobalTursoCatalogClientEntry;
  __hikariTursoCatalogPrimaryClientEntry__?: GlobalTursoCatalogClientEntry;
  __hikariTursoEpisodesClientEntry__?: GlobalTursoCatalogClientEntry;
  __hikariTursoPublicReadClientEntry__?: GlobalTursoCatalogClientEntry;
};

function getGlobalTursoCatalogStore(): GlobalTursoCatalogStore {
  return globalThis as unknown as GlobalTursoCatalogStore;
}

function resetClientForTarget(target: TursoCatalogTargetDescriptor): void {
  const store = getGlobalTursoCatalogStore();
  const entry = store[target.storeKey];
  if (entry?.client && typeof entry.client.close === "function") {
    try {
      entry.client.close();
    } catch {
      // ignore close errors in tests
    }
  }
  delete store[target.storeKey];
}

export function resetTursoCatalogClientForTests(): void {
  resetClientForTarget(LEGACY_CATALOG_TARGET);
}

export function resetTursoCatalogPrimaryClientForTests(): void {
  resetClientForTarget(PRIMARY_CATALOG_TARGET);
}

export function resetTursoEpisodesClientForTests(): void {
  resetClientForTarget(EPISODES_TARGET);
}

export function resetTursoPublicReadClientForTests(): void {
  resetClientForTarget(PUBLIC_READ_TARGET);
}

function getClientForTarget(
  target: TursoCatalogTargetDescriptor,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
  },
): Client | null {
  if (options?.clientOverride !== undefined) {
    return options.clientOverride;
  }

  // Temporary production shutdown: the exhausted hikari-catalog-principal
  // must not receive any site-runtime requests while a replacement is prepared.
  // Explicit env overrides remain available to isolated scripts/tests.
  if (target.id === "primary" && !options?.envOverride) {
    return null;
  }

  const cfg = readTursoConfigForTarget(target, options?.envOverride);
  if (!cfg.configured || !cfg.url || !cfg.authToken) {
    return null;
  }

  const normalizedUrl = cfg.url.startsWith("libsql://")
    ? `https://${cfg.url.slice("libsql://".length)}`
    : cfg.url;

  const fingerprint = `${normalizedUrl}::${cfg.hostHash ?? ""}`;
  const store = getGlobalTursoCatalogStore();
  const existing = store[target.storeKey];
  if (!options?.envOverride && existing && existing.fingerprint === fingerprint) {
    return existing.client;
  }

  const client = createClient({
    url: normalizedUrl,
    authToken: cfg.authToken,
  });

  if (!options?.envOverride) {
    store[target.storeKey] = { fingerprint, client };
  }

  return client;
}

export function getTursoCatalogClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client | null {
  return getClientForTarget(LEGACY_CATALOG_TARGET, options);
}

export function getTursoCatalogPrimaryClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client | null {
  return getClientForTarget(PRIMARY_CATALOG_TARGET, options);
}

export function getTursoEpisodesClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client | null {
  return getClientForTarget(EPISODES_TARGET, options);
}

export function getTursoPublicReadClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client | null {
  return getClientForTarget(PUBLIC_READ_TARGET, options);
}

function requireClientForTarget(
  target: TursoCatalogTargetDescriptor,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
  },
): Client {
  if (options?.clientOverride) {
    return options.clientOverride;
  }
  const cfg = readTursoConfigForTarget(target, options?.envOverride);
  if (!cfg.configured) {
    throw new TursoError(
      `${target.label} client is not configured (${cfg.reason})`,
      {
        code: "CONFIG_ERROR",
        reason: cfg.reason,
        statusCode: 503,
      },
    );
  }
  const client = getClientForTarget(target, options);
  if (!client) {
    throw new TursoError(`Failed to initialize ${target.label} client`, {
      code: "CONFIG_ERROR",
      reason: cfg.reason,
      statusCode: 503,
    });
  }
  return client;
}

export function requireTursoCatalogClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client {
  return requireClientForTarget(LEGACY_CATALOG_TARGET, options);
}

export function requireTursoCatalogPrimaryClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client {
  return requireClientForTarget(PRIMARY_CATALOG_TARGET, options);
}

export function requireTursoEpisodesClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client {
  return requireClientForTarget(EPISODES_TARGET, options);
}

export function requireTursoPublicReadClient(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
}): Client {
  return requireClientForTarget(PUBLIC_READ_TARGET, options);
}

function isUnauthorizedError(
  err: unknown,
  secrets?: { url?: string; authToken?: string },
): boolean {
  const sanitized = sanitizeTursoCatalogErrorMessage(err, secrets);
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
  label = "Turso catalog",
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new TursoError(
              `${label} operation timed out after ${timeoutMs}ms`,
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

async function executeQueryForTarget(
  target: TursoCatalogTargetDescriptor,
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  const client = requireClientForTarget(target, options);
  const timeoutMs = resolveTursoCatalogTimeoutMs(
    options?.timeoutMs,
    options?.envOverride,
  );
  const cfg = readTursoConfigForTarget(target, options?.envOverride);
  const secrets = { url: cfg.url, authToken: cfg.authToken };

  try {
    return await withTimeout(
      client.execute({ sql, args }),
      timeoutMs,
      target.label,
    );
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoCatalogErrorMessage(err, secrets);
    if (isUnauthorizedError(err, secrets)) {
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

export async function executeTursoCatalogQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  return executeQueryForTarget(LEGACY_CATALOG_TARGET, sql, args, options);
}

export async function executeTursoCatalogPrimaryQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  return executeQueryForTarget(PRIMARY_CATALOG_TARGET, sql, args, options);
}

export async function executeTursoEpisodesQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  return executeQueryForTarget(EPISODES_TARGET, sql, args, options);
}

export async function executeTursoPublicReadQuery(
  sql: string,
  args: InArgs = [],
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<ResultSet> {
  return executeQueryForTarget(PUBLIC_READ_TARGET, sql, args, options);
}

async function executeBatchForTarget(
  target: TursoCatalogTargetDescriptor,
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  const client = requireClientForTarget(target, options);
  const timeoutMs = resolveTursoCatalogTimeoutMs(
    options?.timeoutMs,
    options?.envOverride,
  );
  const cfg = readTursoConfigForTarget(target, options?.envOverride);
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
      target.label,
    );
  } catch (err) {
    if (err instanceof TursoError) {
      throw err;
    }
    const sanitized = sanitizeTursoCatalogErrorMessage(err, secrets);
    if (isUnauthorizedError(err, secrets)) {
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

export async function executeTursoCatalogBatch(
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  return executeBatchForTarget(LEGACY_CATALOG_TARGET, statements, options);
}

export async function executeTursoCatalogPrimaryBatch(
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  return executeBatchForTarget(PRIMARY_CATALOG_TARGET, statements, options);
}

export async function executeTursoEpisodesBatch(
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  return executeBatchForTarget(EPISODES_TARGET, statements, options);
}

export async function executeTursoPublicReadBatch(
  statements: ReadonlyArray<InStatement>,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
    mode?: "write" | "read" | "deferred";
  },
): Promise<ResultSet[]> {
  return executeBatchForTarget(PUBLIC_READ_TARGET, statements, options);
}

export type TursoCatalogPingStatus =
  | "ok"
  | "unconfigured"
  | "invalid_config"
  | "unauthorized"
  | "timeout"
  | "connection_error";

export interface TursoCatalogPingResult {
  ok: boolean;
  status: TursoCatalogPingStatus;
  reason?: TursoConfigReason;
  latencyMs: number;
  selectResult?: number;
  error?: string;
  errorMessage?: string;
}

async function pingTursoTarget(
  target: TursoCatalogTargetDescriptor,
  options?: {
    envOverride?: TursoCatalogEnvInput;
    clientOverride?: Client | null;
    timeoutMs?: number;
  },
): Promise<TursoCatalogPingResult> {
  const start = Date.now();

  if (!options?.clientOverride) {
    const cfg = readTursoConfigForTarget(target, options?.envOverride);
    if (!cfg.configured) {
      const status: TursoCatalogPingStatus =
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
    const res = await executeQueryForTarget(target, "SELECT 1 AS ok", [], options);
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
    const rawMsg = err instanceof Error ? err.message : String(err);
    const sanitized = sanitizeTursoCatalogErrorMessage(rawMsg);
    const message = sanitized.errorMessage;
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
    console.warn(`[${target.label} ping error]`, message);
    return {
      ok: false,
      status: "connection_error",
      latencyMs,
      error: message,
      errorMessage: message,
    };
  }
}

export async function pingTursoCatalog(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
}): Promise<TursoCatalogPingResult> {
  return pingTursoTarget(LEGACY_CATALOG_TARGET, options);
}

export async function pingTursoCatalogPrimary(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
}): Promise<TursoCatalogPingResult> {
  return pingTursoTarget(PRIMARY_CATALOG_TARGET, options);
}

export async function pingTursoEpisodes(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
}): Promise<TursoCatalogPingResult> {
  return pingTursoTarget(EPISODES_TARGET, options);
}

export async function pingTursoPublicRead(options?: {
  envOverride?: TursoCatalogEnvInput;
  clientOverride?: Client | null;
  timeoutMs?: number;
}): Promise<TursoCatalogPingResult> {
  return pingTursoTarget(PUBLIC_READ_TARGET, options);
}
