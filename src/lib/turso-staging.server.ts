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
export const TURSO_STAGING_EXPECTED_HOST_ENV = "TURSO_STAGING_EXPECTED_HOST";

export interface TursoStagingEnvInput {
  TURSO_DATABASE_URL_STAGING?: string;
  TURSO_AUTH_TOKEN_STAGING?: string;
  TURSO_STAGING_EXPECTED_HOST?: string;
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

export type TursoStagingHostValidationReason =
  | "ok"
  | "missing_url"
  | "invalid_url"
  | "unsupported_protocol"
  | "credentials_in_url_forbidden"
  | "custom_port_forbidden"
  | "query_parameters_forbidden"
  | "missing_expected_host"
  | "invalid_expected_host"
  | "production_host_forbidden"
  | "matches_production_env"
  | "host_mismatch";

export interface TursoStagingHostValidationResult {
  ok: boolean;
  reason: TursoStagingHostValidationReason;
  actualHostnameMasked: string | null;
  expectedHostnameMasked: string | null;
  errorMessage?: string;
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

function maskHostnameValue(rawHostname?: string | null): string | null {
  if (typeof rawHostname !== "string") return null;
  const hostname = rawHostname.trim();
  if (!hostname) return null;
  if (hostname.length <= 10) {
    return `${hostname.slice(0, 2)}***`;
  }
  return `${hostname.slice(0, 4)}***${hostname.slice(-6)}`;
}

export function maskTursoHostname(rawUrl?: string | null): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return maskHostnameValue(parsed.hostname);
  } catch {
    return null;
  }
}

const VALID_CONCRETE_HOSTNAME_REGEX =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const PRODUCTION_HOST_MARKER_REGEX = /(^|[.-])prod(?:uction)?([.-]|$)/i;

/**
 * Valida que a URL de STAGING usa protocolo seguro (`libsql:` ou `https:`) e corresponde
 * exatamente ao hostname explícito configurado em `TURSO_STAGING_EXPECTED_HOST`.
 * Rejeita qualquer fallback permissivo (includes/startsWith/wildcards), hostnames genéricos
 * ou indícios/coincidências com bancos de produção.
 */
export function validateTursoStagingExpectedHost(
  rawUrl?: string | null,
  expectedHostInput?: string | null,
  options?: {
    forbiddenUrls?: ReadonlyArray<string | null | undefined>;
  },
): TursoStagingHostValidationResult {
  const cleanUrl = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!cleanUrl) {
    return {
      ok: false,
      reason: "missing_url",
      actualHostnameMasked: null,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: "TURSO_DATABASE_URL_STAGING is missing.",
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(cleanUrl);
  } catch {
    return {
      ok: false,
      reason: "invalid_url",
      actualHostnameMasked: null,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: "TURSO_DATABASE_URL_STAGING is not a valid URL.",
    };
  }

  const protocol = parsedUrl.protocol.toLowerCase();
  if (protocol !== "libsql:" && protocol !== "https:") {
    return {
      ok: false,
      reason: "unsupported_protocol",
      actualHostnameMasked: maskTursoHostname(cleanUrl),
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: `Unsupported protocol "${protocol}" for staging URL; expected "libsql:" or "https:".`,
    };
  }

  const actualHost = parsedUrl.hostname.trim().toLowerCase();
  const actualMasked = maskHostnameValue(actualHost);

  if (parsedUrl.username || parsedUrl.password) {
    return {
      ok: false,
      reason: "credentials_in_url_forbidden",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: "TURSO_DATABASE_URL_STAGING must not contain embedded user credentials.",
    };
  }

  if (parsedUrl.port) {
    return {
      ok: false,
      reason: "custom_port_forbidden",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: `TURSO_DATABASE_URL_STAGING must not specify a custom port (${parsedUrl.port}).`,
    };
  }

  if (parsedUrl.search) {
    return {
      ok: false,
      reason: "query_parameters_forbidden",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: "TURSO_DATABASE_URL_STAGING must not contain query parameters.",
    };
  }

  if (!actualHost || !VALID_CONCRETE_HOSTNAME_REGEX.test(actualHost)) {
    return {
      ok: false,
      reason: "invalid_url",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: maskHostnameValue(expectedHostInput),
      errorMessage: "TURSO_DATABASE_URL_STAGING hostname is invalid or incomplete.",
    };
  }

  const rawExpected =
    typeof expectedHostInput === "string" ? expectedHostInput.trim().toLowerCase() : "";
  const expectedMasked = maskHostnameValue(rawExpected);
  if (!rawExpected) {
    return {
      ok: false,
      reason: "missing_expected_host",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: null,
      errorMessage: `${TURSO_STAGING_EXPECTED_HOST_ENV} is required for exact staging host verification.`,
    };
  }

  if (
    rawExpected.includes("://") ||
    rawExpected.includes("/") ||
    rawExpected.includes("?") ||
    rawExpected.includes("#") ||
    rawExpected.includes("@") ||
    rawExpected.includes(":") ||
    rawExpected.includes("*") ||
    /\s/.test(rawExpected) ||
    !VALID_CONCRETE_HOSTNAME_REGEX.test(rawExpected)
  ) {
    return {
      ok: false,
      reason: "invalid_expected_host",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: expectedMasked,
      errorMessage: `${TURSO_STAGING_EXPECTED_HOST_ENV} must be a concrete hostname (without scheme, path, port, or wildcards).`,
    };
  }

  if (
    PRODUCTION_HOST_MARKER_REGEX.test(actualHost) ||
    PRODUCTION_HOST_MARKER_REGEX.test(rawExpected)
  ) {
    return {
      ok: false,
      reason: "production_host_forbidden",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: expectedMasked,
      errorMessage: `Staging host validation rejected production-like hostname (${actualMasked ?? "unknown"}).`,
    };
  }

  for (const forbiddenUrl of options?.forbiddenUrls ?? []) {
    const cleanForbidden =
      typeof forbiddenUrl === "string" ? forbiddenUrl.trim() : "";
    if (!cleanForbidden) continue;
    try {
      const forbiddenHost = new URL(cleanForbidden).hostname.trim().toLowerCase();
      if (forbiddenHost && (forbiddenHost === actualHost || forbiddenHost === rawExpected)) {
        return {
          ok: false,
          reason: "matches_production_env",
          actualHostnameMasked: actualMasked,
          expectedHostnameMasked: expectedMasked,
          errorMessage: `Staging host (${actualMasked ?? "unknown"}) matches a configured non-staging database host; aborted.`,
        };
      }
    } catch {
      // ignore invalid unrelated env URL
    }
  }

  if (actualHost !== rawExpected) {
    return {
      ok: false,
      reason: "host_mismatch",
      actualHostnameMasked: actualMasked,
      expectedHostnameMasked: expectedMasked,
      errorMessage: `Staging hostname (${actualMasked ?? "unknown"}) does not exactly match ${TURSO_STAGING_EXPECTED_HOST_ENV} (${expectedMasked ?? "unknown"}).`,
    };
  }

  return {
    ok: true,
    reason: "ok",
    actualHostnameMasked: actualMasked,
    expectedHostnameMasked: expectedMasked,
  };
}

function collectExtraSecretStrings(
  err: unknown,
  secrets?: { url?: string; authToken?: string; expectedHost?: string },
): string[] {
  const values: string[] = [];
  const envUrl =
    typeof process !== "undefined"
      ? process.env.TURSO_DATABASE_URL_STAGING?.trim()
      : undefined;
  const envToken =
    typeof process !== "undefined"
      ? process.env.TURSO_AUTH_TOKEN_STAGING?.trim()
      : undefined;
  const envExpectedHost =
    typeof process !== "undefined"
      ? process.env.TURSO_STAGING_EXPECTED_HOST?.trim()
      : undefined;

  for (const token of [secrets?.authToken?.trim(), envToken]) {
    if (token) values.push(token);
  }
  for (const host of [secrets?.expectedHost?.trim(), envExpectedHost]) {
    if (host) values.push(host);
  }
  for (const rawUrl of [secrets?.url?.trim(), envUrl]) {
    if (!rawUrl) continue;
    values.push(rawUrl);
    try {
      const parsed = new URL(rawUrl);
      if (parsed.host) values.push(parsed.host);
      if (parsed.hostname) values.push(parsed.hostname);
    } catch {
      // ignore invalid URL
    }
  }
  // Remove duplicates and redact longer strings first to avoid partial leftovers
  return Array.from(new Set(values)).sort((a, b) => b.length - a.length);
}

function redactSensitiveText(text: string, secretStrings: readonly string[]): string {
  let msg = text;
  for (const s of secretStrings) {
    if (s) {
      msg = msg.split(s).join("[REDACTED]");
    }
  }
  msg = msg.replace(/\b(?:libsql|https?|wss?):\/\/[^\s"'`<>)]+/gi, "[REDACTED]");
  msg = msg.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");
  msg = msg.replace(
    /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
    "[REDACTED]",
  );
  msg = msg.replace(
    /(token|authToken|auth|password|secret|apiKey)=([^\s&"'`]+)/gi,
    "$1=[REDACTED]",
  );
  msg = msg.replace(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    "[REDACTED]",
  );
  return msg;
}

export function sanitizeTursoStagingErrorMessage(
  err: unknown,
  secrets?: { url?: string; authToken?: string; expectedHost?: string },
): {
  errorMessage: string;
  status?: number;
  code?: string;
} {
  const secretStrings = collectExtraSecretStrings(err, secrets);
  const baseMessage = err instanceof Error ? err.message : String(err ?? "Unknown error");
  let msg = redactSensitiveText(baseMessage, secretStrings);

  // Extract metadata walking through error/.cause and AggregateError.errors safely
  let code: string | undefined;
  let status: number | undefined;
  const seen = new Set<unknown>();
  const queue: Array<{
    item: unknown;
    depth: number;
    label: "root" | "cause" | "error";
  }> = [{ item: err, depth: 0, label: "root" }];

  while (queue.length > 0 && seen.size < 16) {
    const current = queue.shift()!;
    const cur = current.item;
    if (!cur || typeof cur !== "object" || seen.has(cur)) continue;
    seen.add(cur);

    const obj = cur as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (code === undefined && typeof obj.code === "string" && obj.code.trim()) {
      code = obj.code;
    }
    if (status === undefined) {
      if (typeof obj.status === "number") status = obj.status;
      else if (typeof obj.statusCode === "number") status = obj.statusCode;
    }
    if (current.depth > 0 && typeof obj.message === "string" && obj.message.trim()) {
      const sanitizedNested = redactSensitiveText(obj.message, secretStrings);
      if (sanitizedNested && !msg.includes(sanitizedNested)) {
        msg = `${msg} (${current.label}: ${sanitizedNested})`;
      }
    }
    if (current.depth < 5) {
      if (obj.cause && typeof obj.cause === "object") {
        queue.push({ item: obj.cause, depth: current.depth + 1, label: "cause" });
      }
      if (Array.isArray(obj.errors)) {
        for (const innerErr of obj.errors.slice(0, 6)) {
          if (innerErr && typeof innerErr === "object") {
            queue.push({
              item: innerErr,
              depth: current.depth + 1,
              label: "error",
            });
          } else if (typeof innerErr === "string" && innerErr.trim()) {
            const sanitizedStr = redactSensitiveText(innerErr, secretStrings);
            if (sanitizedStr && !msg.includes(sanitizedStr)) {
              msg = `${msg} (error: ${sanitizedStr})`;
            }
          }
        }
      }
    }
  }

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
 * Exige transporte seguro (`libsql:` ou `https:`) e nunca realiza fallback para produção.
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
  if (protocol !== "libsql:" && protocol !== "https:") {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "unsupported_protocol",
      protocol,
      maskedHostname: maskTursoHostname(rawUrl),
    };
  }

  const hostname = parsed.hostname.trim();
  if (!hostname) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "invalid_url",
      protocol,
      maskedHostname: null,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "credentials_in_url_forbidden",
      protocol,
      maskedHostname: maskTursoHostname(rawUrl),
    };
  }

  if (parsed.port) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "custom_port_forbidden",
      protocol,
      maskedHostname: maskTursoHostname(rawUrl),
    };
  }

  if (parsed.search) {
    return {
      configured: false,
      connectionProfile: "staging",
      reason: "query_parameters_forbidden",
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

function safeCloseClient(client: Client | undefined | null): void {
  if (!client || typeof client.close !== "function") return;
  try {
    client.close();
  } catch {
    // ignore close errors during rotation/reset
  }
}

export function resetTursoStagingClientForTests(): void {
  const store = getGlobalTursoStagingStore();
  const entry = store.__hikariTursoStagingClientEntry__;
  safeCloseClient(entry?.client);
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

  const tokenHash = createHash("sha256")
    .update(cfg.authToken)
    .digest("hex")
    .slice(0, 16);
  const fingerprint = `staging::${normalizedUrl}::${cfg.hostHash ?? ""}::${tokenHash}`;
  const store = getGlobalTursoStagingStore();
  const existing = store.__hikariTursoStagingClientEntry__;
  if (
    !options?.envOverride &&
    !options?.createClientOverride &&
    existing &&
    existing.fingerprint === fingerprint &&
    existing.client.closed !== true
  ) {
    return existing.client;
  }

  const createFn = options?.createClientOverride ?? createClient;
  const client = createFn({
    url: normalizedUrl,
    authToken: cfg.authToken,
  });

  if (!options?.envOverride && !options?.createClientOverride) {
    if (existing && existing.client !== client) {
      safeCloseClient(existing.client);
    }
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

/**
 * Impõe limite de espera no cliente via `Promise.race`.
 * Limitação do transporte `@libsql/client/web` (Hrana sobre HTTP): não há `AbortSignal` por
 * requisição nem cancelamento remoto no servidor; após timeout, escritas em voo podem ter sido
 * aplicadas remotamente e o chamador deve tratar falhas de escrita como potencialmente parciais.
 */
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(
            new TursoError(
              `[turso:staging] Operation timed out after ${timeoutMs}ms (remote HTTP execution may still complete)`,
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
    if (timedOut) {
      void promise.catch(() => {});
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
