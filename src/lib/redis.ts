import { Redis } from "@upstash/redis";
import { ingestCacheDiagnosticEvent } from "@/lib/cache-metrics";
import type { AnimeCreditsResult } from "@/lib/api";
import type { DbCatalogAnimeRow } from "@/lib/catalog-server-overlay.server";
import type {
  CatalogEpisodesResult,
  PaginatedPublicEpisodesResult,
  PublicCatalogAnimeOption,
  PublicEpisodesResult,
} from "@/lib/catalog-episodes";
import type { HomeEpisodesResult } from "@/lib/home-episodes";
import type { HikariPublicSettings } from "@/lib/settings/settings-types";
import type { Anime, Episode, HomeCatalog, SearchResult, Season, SlimAnime } from "@/lib/types";

export type RedisClientRole = "public" | "public_2" | "public_3" | "internal";

export interface RedisRoleConfigStatus {
  role: RedisClientRole;
  configured: boolean;
  partial: boolean;
  hasUrl: boolean;
  hasToken: boolean;
  urlEnvVar:
    | "UPSTASH_REDIS_REST_URL_PUBLIC_NEW"
    | "UPSTASH_REDIS_REST_URL"
    | "UPSTASH_REDIS_REST_URL_PUBLIC_2"
    | "UPSTASH_REDIS_REST_URL_PUBLIC_3"
    | "UPSTASH_REDIS_REST_URL_INTERNAL";
  tokenEnvVar:
    | "UPSTASH_REDIS_REST_TOKEN_PUBLIC_NEW"
    | "UPSTASH_REDIS_REST_TOKEN"
    | "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2"
    | "UPSTASH_REDIS_REST_TOKEN_PUBLIC_3"
    | "UPSTASH_REDIS_REST_TOKEN_INTERNAL";
  missingVars: string[];
  errorMessage?: string;
}

export class InternalRedisUnavailableError extends Error {
  readonly status: RedisRoleConfigStatus;

  constructor(
    message: string,
    status: RedisRoleConfigStatus,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "InternalRedisUnavailableError";
    this.status = status;
  }
}

interface CachedRoleRedisClient {
  url: string;
  token: string;
  client: Redis;
}

const REDIS_ROLE_ENV_VARS = {
  public: {
    url: "UPSTASH_REDIS_REST_URL_PUBLIC_NEW",
    token: "UPSTASH_REDIS_REST_TOKEN_PUBLIC_NEW",
  },
  public_2: {
    url: "UPSTASH_REDIS_REST_URL_PUBLIC_2",
    token: "UPSTASH_REDIS_REST_TOKEN_PUBLIC_2",
  },
  public_3: {
    url: "UPSTASH_REDIS_REST_URL_PUBLIC_3",
    token: "UPSTASH_REDIS_REST_TOKEN_PUBLIC_3",
  },
  internal: {
    url: "UPSTASH_REDIS_REST_URL_INTERNAL",
    token: "UPSTASH_REDIS_REST_TOKEN_INTERNAL",
  },
} as const;

function readRoleEnvString(
  key: string,
  envOverride?: Record<string, string | undefined>,
): string | undefined {
  if (envOverride) {
    const raw = envOverride[key]?.trim();
    return raw || undefined;
  }
  if (typeof process === "undefined") return undefined;
  const raw = process.env[key]?.trim();
  return raw || undefined;
}

function resolveRedisCredentialsForRole(
  role: RedisClientRole,
  envOverride?: Record<string, string | undefined>,
): {
  status: RedisRoleConfigStatus;
  url?: string;
  token?: string;
} {
  const vars = REDIS_ROLE_ENV_VARS[role];
  const url = readRoleEnvString(vars.url, envOverride);
  const token = readRoleEnvString(vars.token, envOverride);
  const hasUrl = Boolean(url);
  const hasToken = Boolean(token);
  const configured = hasUrl && hasToken;
  const partial = hasUrl !== hasToken;
  const missingVars: string[] = [];
  if (!hasUrl) missingVars.push(vars.url);
  if (!hasToken) missingVars.push(vars.token);

  let errorMessage: string | undefined;
  if (!configured) {
    const roleLabel =
      role === "internal"
        ? "INTERNAL"
        : role === "public_2"
          ? "PUBLIC 2"
          : role === "public_3"
            ? "PUBLIC 3"
            : "PUBLIC";
    const noFallbackNote =
      role === "internal"
        ? " Fallback para o Redis PUBLIC não é permitido."
        : role === "public_2"
          ? " Fallback para o Redis PUBLIC 1, PUBLIC 3 ou INTERNAL não é permitido."
          : role === "public_3"
            ? " Fallback para o Redis PUBLIC 1, PUBLIC 2 ou INTERNAL não é permitido."
            : "";
    errorMessage = partial
      ? `Configuração parcial do Redis ${roleLabel}: variável ausente (${missingVars.join(", ")}).${noFallbackNote}`
      : `Credenciais do Redis ${roleLabel} ausentes: configure ${missingVars.join(" e ")}.${noFallbackNote}`;
  }

  return {
    status: {
      role,
      configured,
      partial,
      hasUrl,
      hasToken,
      urlEnvVar: vars.url,
      tokenEnvVar: vars.token,
      missingVars,
      errorMessage,
    },
    url: configured ? url : undefined,
    token: configured ? token : undefined,
  };
}

const restUrl = readRoleEnvString(REDIS_ROLE_ENV_VARS.public.url);
const restToken = readRoleEnvString(REDIS_ROLE_ENV_VARS.public.token);
const public2RestUrl = readRoleEnvString(REDIS_ROLE_ENV_VARS.public_2.url);
const public2RestToken = readRoleEnvString(REDIS_ROLE_ENV_VARS.public_2.token);
const public3RestUrl = readRoleEnvString(REDIS_ROLE_ENV_VARS.public_3.url);
const public3RestToken = readRoleEnvString(REDIS_ROLE_ENV_VARS.public_3.token);
const internalRestUrl = readRoleEnvString(REDIS_ROLE_ENV_VARS.internal.url);
const internalRestToken = readRoleEnvString(REDIS_ROLE_ENV_VARS.internal.token);

let publicRoleClientEntry: CachedRoleRedisClient | null = null;
let public2RoleClientEntry: CachedRoleRedisClient | null = null;
let public3RoleClientEntry: CachedRoleRedisClient | null = null;
let internalRoleClientEntry: CachedRoleRedisClient | null = null;
let lastLoggedPublic2ConfigIssue: string | null = null;
let lastLoggedPublic3ConfigIssue: string | null = null;
let lastLoggedInternalConfigIssue: string | null = null;

function createRoleRedisClientInstance(
  role: RedisClientRole,
  url: string,
  token: string,
): Redis | null {
  try {
    return new Redis({
      url,
      token,
    });
  } catch (err) {
    const sanitized = sanitizeRedisErrorMessage(err);
    console.warn(
      `[redis:${role}] Falha ao inicializar cliente Upstash Redis:`,
      sanitized.errorMessage,
    );
    return null;
  }
}

function getOrCreateRoleRedisClient(
  role: RedisClientRole,
  options?: {
    envOverride?: Record<string, string | undefined>;
    silent?: boolean;
  },
): Redis | null {
  if (typeof window !== "undefined") return null;
  if (!options?.envOverride && typeof process === "undefined") return null;

  const { status, url, token } = resolveRedisCredentialsForRole(
    role,
    options?.envOverride,
  );

  if (!status.configured || !url || !token) {
    if (!options?.envOverride) {
      if (role === "public") {
        publicRoleClientEntry = null;
      } else if (role === "public_2") {
        public2RoleClientEntry = null;
      } else if (role === "public_3") {
        public3RoleClientEntry = null;
      } else {
        internalRoleClientEntry = null;
      }
    }

    if (
      role === "public_2" &&
      !options?.silent &&
      status.errorMessage &&
      lastLoggedPublic2ConfigIssue !== status.missingVars.join(",")
    ) {
      lastLoggedPublic2ConfigIssue = status.missingVars.join(",");
      console.warn(`[redis:public_2] ${status.errorMessage}`);
    }

    if (
      role === "public_3" &&
      !options?.silent &&
      status.errorMessage &&
      lastLoggedPublic3ConfigIssue !== status.missingVars.join(",")
    ) {
      lastLoggedPublic3ConfigIssue = status.missingVars.join(",");
      console.warn(`[redis:public_3] ${status.errorMessage}`);
    }

    if (
      role === "internal" &&
      !options?.silent &&
      status.errorMessage &&
      lastLoggedInternalConfigIssue !== status.missingVars.join(",")
    ) {
      lastLoggedInternalConfigIssue = status.missingVars.join(",");
      console.warn(`[redis:internal] ${status.errorMessage}`);
    }
    return null;
  }

  if (options?.envOverride) {
    return createRoleRedisClientInstance(role, url, token);
  }

  if (role === "public") {
    if (
      publicRoleClientEntry &&
      publicRoleClientEntry.url === url &&
      publicRoleClientEntry.token === token
    ) {
      return publicRoleClientEntry.client;
    }
    const created = createRoleRedisClientInstance("public", url, token);
    publicRoleClientEntry = created ? { url, token, client: created } : null;
    return created;
  }

  if (role === "public_2") {
    lastLoggedPublic2ConfigIssue = null;
    if (
      public2RoleClientEntry &&
      public2RoleClientEntry.url === url &&
      public2RoleClientEntry.token === token
    ) {
      return public2RoleClientEntry.client;
    }
    const created = createRoleRedisClientInstance("public_2", url, token);
    public2RoleClientEntry = created ? { url, token, client: created } : null;
    return created;
  }

  if (role === "public_3") {
    lastLoggedPublic3ConfigIssue = null;
    if (
      public3RoleClientEntry &&
      public3RoleClientEntry.url === url &&
      public3RoleClientEntry.token === token
    ) {
      return public3RoleClientEntry.client;
    }
    const created = createRoleRedisClientInstance("public_3", url, token);
    public3RoleClientEntry = created ? { url, token, client: created } : null;
    return created;
  }

  lastLoggedInternalConfigIssue = null;
  if (
    internalRoleClientEntry &&
    internalRoleClientEntry.url === url &&
    internalRoleClientEntry.token === token
  ) {
    return internalRoleClientEntry.client;
  }
  const created = createRoleRedisClientInstance("internal", url, token);
  internalRoleClientEntry = created ? { url, token, client: created } : null;
  return created;
}


export function getRedisPublicConfigStatus(
  envOverride?: Record<string, string | undefined>,
): RedisRoleConfigStatus {
  return resolveRedisCredentialsForRole("public", envOverride).status;
}

export function getRedisPublic2ConfigStatus(
  envOverride?: Record<string, string | undefined>,
): RedisRoleConfigStatus {
  return resolveRedisCredentialsForRole("public_2", envOverride).status;
}

export function getRedisPublic3ConfigStatus(
  envOverride?: Record<string, string | undefined>,
): RedisRoleConfigStatus {
  return resolveRedisCredentialsForRole("public_3", envOverride).status;
}

export function getRedisInternalConfigStatus(
  envOverride?: Record<string, string | undefined>,
): RedisRoleConfigStatus {
  return resolveRedisCredentialsForRole("internal", envOverride).status;
}

export function getRedisRoleConfigStatus(
  role: RedisClientRole,
  envOverride?: Record<string, string | undefined>,
): RedisRoleConfigStatus {
  return resolveRedisCredentialsForRole(role, envOverride).status;
}

export function getRedisPublicClient(options?: {
  envOverride?: Record<string, string | undefined>;
  silent?: boolean;
}): Redis | null {
  return getOrCreateRoleRedisClient("public", options);
}

export function getRedisPublic2Client(options?: {
  envOverride?: Record<string, string | undefined>;
  silent?: boolean;
}): Redis | null {
  return getOrCreateRoleRedisClient("public_2", options);
}

export function getRedisPublic3Client(options?: {
  envOverride?: Record<string, string | undefined>;
  silent?: boolean;
}): Redis | null {
  return getOrCreateRoleRedisClient("public_3", options);
}

export function getRedisInternalClient(options?: {
  envOverride?: Record<string, string | undefined>;
  silent?: boolean;
}): Redis | null {
  return getOrCreateRoleRedisClient("internal", options);
}

export function getRedisClientByRole(
  role: RedisClientRole,
  options?: {
    envOverride?: Record<string, string | undefined>;
    silent?: boolean;
  },
): Redis | null {
  return getOrCreateRoleRedisClient(role, options);
}

export function requireRedisInternalClient(options?: {
  envOverride?: Record<string, string | undefined>;
}): Redis {
  const { status } = resolveRedisCredentialsForRole(
    "internal",
    options?.envOverride,
  );
  if (!status.configured) {
    throw new InternalRedisUnavailableError(
      status.errorMessage ||
        "Credenciais do Redis INTERNAL ausentes. Fallback para o Redis PUBLIC não é permitido.",
      status,
    );
  }
  const client = getRedisInternalClient({
    envOverride: options?.envOverride,
    silent: true,
  });
  if (!client) {
    throw new InternalRedisUnavailableError(
      "Falha ao inicializar o cliente Redis INTERNAL. Fallback para o Redis PUBLIC não é permitido.",
      status,
    );
  }
  return client;
}

export function resetRedisClientInstancesForTests(): void {
  publicRoleClientEntry = null;
  public2RoleClientEntry = null;
  public3RoleClientEntry = null;
  internalRoleClientEntry = null;
  lastLoggedPublic2ConfigIssue = null;
  lastLoggedPublic3ConfigIssue = null;
  lastLoggedInternalConfigIssue = null;
}

export function getRedisClient(): Redis | null {
  return getRedisPublicClient();
}

export type RedisCatalogReadSource = "neon" | "turso";
export type RedisCatalogSearchMode = "legacy" | "fts5_hybrid";

export function getActiveRedisCatalogSource(
  sourceOverride?: RedisCatalogReadSource,
): RedisCatalogReadSource {
  if (sourceOverride === "turso" || sourceOverride === "neon") {
    return sourceOverride;
  }
  const raw =
    typeof process !== "undefined"
      ? process.env.HIKARI_CATALOG_READ_SOURCE
      : undefined;
  return raw?.trim().toLowerCase() === "turso" ? "turso" : "neon";
}

export function getActiveRedisCatalogSearchMode(
  modeOverride?: RedisCatalogSearchMode,
): RedisCatalogSearchMode {
  if (modeOverride === "legacy" || modeOverride === "fts5_hybrid") {
    return modeOverride;
  }
  const raw =
    typeof process !== "undefined"
      ? process.env.HIKARI_TURSO_SEARCH_MODE
      : undefined;
  return raw?.trim().toLowerCase() === "fts5_hybrid"
    ? "fts5_hybrid"
    : "legacy";
}

export function resolveCatalogScopedRedisKey(
  baseKey: string,
  sourceOverride?: RedisCatalogReadSource,
): string {
  return getActiveRedisCatalogSource(sourceOverride) === "turso"
    ? `${baseKey}:src:turso`
    : baseKey;
}

const REDIS_TIMEOUT_MS = 2500;
const REDIS_SUCCESS_SAMPLE_RATE = 0.1;

type RedisTelemetryStatus = "success" | "error" | "timeout";

function sanitizeRedisErrorMessage(err: unknown): {
  errorName: string;
  errorMessage: string;
} {
  const errorName =
    err instanceof Error && err.name ? err.name : "UnknownError";
  let message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "Unknown Redis error";

  const liveUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL?.trim()
      : undefined;
  const liveToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
      : undefined;
  const livePublic2Url =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_PUBLIC_2?.trim()
      : undefined;
  const livePublic2Token =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_2?.trim()
      : undefined;
  const livePublic3Url =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_PUBLIC_3?.trim()
      : undefined;
  const livePublic3Token =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_3?.trim()
      : undefined;
  const liveInternalUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_INTERNAL?.trim()
      : undefined;
  const liveInternalToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_INTERNAL?.trim()
      : undefined;

  for (const urlSecret of [
    restUrl,
    liveUrl,
    public2RestUrl,
    livePublic2Url,
    public3RestUrl,
    livePublic3Url,
    internalRestUrl,
    liveInternalUrl,
  ]) {
    if (urlSecret) {
      message = message.split(urlSecret).join("[REDACTED_URL]");
    }
  }
  for (const tokenSecret of [
    restToken,
    liveToken,
    public2RestToken,
    livePublic2Token,
    public3RestToken,
    livePublic3Token,
    internalRestToken,
    liveInternalToken,
  ]) {
    if (tokenSecret) {
      message = message.split(tokenSecret).join("[REDACTED]");
    }
  }

  const sanitized = message
    .replace(/https?:\/\/[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(
      /\b(token|auth|password|passwd|secret|key|apikey|api_key)\s*[:=]\s*[^\s,;]+/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
      "[REDACTED_EMAIL]",
    )
    .slice(0, 240);

  return {
    errorName,
    errorMessage: sanitized,
  };
}

function emitRedisTelemetry(
  operation: string,
  durationMs: number,
  status: RedisTelemetryStatus,
  err?: unknown,
): void {
  if (status === "success" && Math.random() >= REDIS_SUCCESS_SAMPLE_RATE) {
    return;
  }

  try {
    const payload: Record<string, unknown> = {
      telemetry: true,
      op: "redis",
      operation,
      durationMs,
      status,
      timestamp: new Date().toISOString(),
    };

    if (status === "error" || status === "timeout") {
      const { errorName, errorMessage } = sanitizeRedisErrorMessage(err);
      payload.errorName = errorName;
      payload.errorMessage = errorMessage;
    }

    console.warn(JSON.stringify(payload));
  } catch {
    // Ignora falhas de logging para preservar fail-open
  }
}

export { sanitizeRedisErrorMessage };

export function isRedisTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  const msg = err.message || "";
  return (
    msg === "Redis timeout" ||
    /\b(timeout|timed\s*out|etimedout|aborted)\b/i.test(msg)
  );
}

async function withRedisTimeout<T>(
  promiseOrFactory: Promise<T> | ((signal: AbortSignal) => Promise<T>),
  operation: string,
  timeoutMs = REDIS_TIMEOUT_MS,
): Promise<T> {
  const effectiveTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : REDIS_TIMEOUT_MS;
  const start = performance.now();
  let timerId: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const controller = new AbortController();

  const promise =
    typeof promiseOrFactory === "function"
      ? promiseOrFactory(controller.signal)
      : promiseOrFactory;

  void promise.catch(() => {});

  try {
    const result = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          timedOut = true;
          const timeoutError = new Error("Redis timeout");
          controller.abort(timeoutError);
          reject(timeoutError);
        }, effectiveTimeoutMs);
      }),
    ]);
    const durationMs = Math.round(performance.now() - start);
    emitRedisTelemetry(operation, durationMs, "success");
    return result;
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const isTimeout = timedOut || isRedisTimeoutError(err);
    emitRedisTelemetry(
      operation,
      durationMs,
      isTimeout ? "timeout" : "error",
      err,
    );
    if (timedOut && !isRedisTimeoutError(err)) {
      throw new Error("Redis timeout", { cause: err });
    }
    throw err;
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

const TANSTACK_EVENT_STORAGE_KEY = Symbol.for("tanstack-start:event-storage");

type RedisWaitUntilFn = (promise: Promise<unknown>) => void;

interface VercelRuntimeContextLike {
  waitUntil?: RedisWaitUntilFn;
}

interface RuntimeRequestWithWaitUntil {
  waitUntil?: RedisWaitUntilFn;
  runtime?: {
    vercel?: {
      context?: VercelRuntimeContextLike;
    };
  };
}

interface TanStackEventStorageLike {
  getStore?: () => { request?: RuntimeRequestWithWaitUntil } | undefined;
}

export function scheduleRedisBackgroundWrite(
  promise: Promise<unknown>,
  operation?: string,
): void {
  const safePromise = Promise.resolve(promise).catch(() => {});

  if (typeof window !== "undefined") {
    void safePromise;
    return;
  }

  let registered = false;

  try {
    const storage = (
      globalThis as Record<symbol, TanStackEventStorageLike | undefined>
    )[TANSTACK_EVENT_STORAGE_KEY];
    const request = storage?.getStore?.()?.request;
    const vercelContext = request?.runtime?.vercel?.context;

    if (vercelContext && typeof vercelContext.waitUntil === "function") {
      vercelContext.waitUntil(safePromise);
      registered = true;
    } else if (request && typeof request.waitUntil === "function") {
      request.waitUntil(safePromise);
      registered = true;
    }
  } catch {
    // Fail-open: mantém execução em background sem quebrar a requisição
  }

  if (!registered) {
    void safePromise;
  }

  try {
    console.warn(
      JSON.stringify({
        telemetry: true,
        op: "redis",
        event: "background_write",
        operation: operation ?? "unknown",
        waitUntil: registered,
        timestamp: new Date().toISOString(),
      }),
    );
  } catch {
    // Ignora falhas de logging para preservar fail-open
  }
}

export interface RedisInvalidationResult {
  ok: boolean;
  skipped?: boolean;
  error?: string;
}

const CATALOG_REDIS_KEY = "hikari:catalog:index:v2";
export const CATALOG_INDEX_GEN_KEY = "hikari:catalog:index:gen:v1";
const CATALOG_REDIS_TTL_SEC = 900; // 15 minutos

function isValidCatalogIndexRows(value: unknown): value is DbCatalogAnimeRow[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (r) =>
        Boolean(r) &&
        typeof r === "object" &&
        typeof (r as DbCatalogAnimeRow).id === "string" &&
        typeof (r as DbCatalogAnimeRow).hasEpisode === "boolean" &&
        "countryOfOrigin" in (r as Record<string, unknown>),
    )
  );
}

export async function getRedisCatalogIndexWithFence(
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<DbCatalogAnimeRow[]>> {
  const scope = options?.sourceScope;
  return getRedisConventionalEnvelopeWithFence<DbCatalogAnimeRow[]>(
    resolveCatalogScopedRedisKey(CATALOG_REDIS_KEY, scope),
    [
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidCatalogIndexRows,
    {
      cooldownState: catalogIndexRedisCooldownState,
      ...options,
    },
  );
}

export async function setRedisCatalogIndexWithFence(
  rows: DbCatalogAnimeRow[],
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  return setRedisConventionalEnvelopeWithFence<DbCatalogAnimeRow[]>(
    resolveCatalogScopedRedisKey(CATALOG_REDIS_KEY, scope),
    [
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    rows,
    CATALOG_REDIS_TTL_SEC,
    expectedGens,
    isValidCatalogIndexRows,
    {
      cooldownState: catalogIndexRedisCooldownState,
      ...options,
    },
  );
}

export async function getRedisCatalogIndex(): Promise<DbCatalogAnimeRow[] | null> {
  const res = await getRedisCatalogIndexWithFence();
  return res.status === "hit" ? res.data : null;
}

export async function setRedisCatalogIndex(rows: DbCatalogAnimeRow[]): Promise<void> {
  if (!isValidCatalogIndexRows(rows)) return;
  const read = await getRedisCatalogIndexWithFence();
  if (read.status === "miss" || read.status === "hit") {
    await setRedisCatalogIndexWithFence(rows, read.gens);
  }
}

export async function invalidateRedisCatalogIndex(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [
          resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, sourceScope),
          resolveCatalogScopedRedisKey(CATALOG_REDIS_KEY, sourceScope),
        ],
        ["1"],
      ),
      "invalidateRedisCatalogIndex",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Aviso ao invalidar índice do catálogo no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

const BADGES_REDIS_KEY = "hikari:catalog:badges:v1";
const BADGES_REDIS_TTL_SEC = 180; // 3 minutos (180 segundos)

export async function getRedisCatalogBadges(): Promise<Array<{ key: string; value: string }> | null> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  try {
    const data = await withRedisTimeout(
      client.get<Array<{ key: string; value: string }>>(BADGES_REDIS_KEY),
      "getRedisCatalogBadges",
    );
    if (Array.isArray(data)) {
      return data;
    }
    return null;
  } catch (err) {
    console.warn("[redis] Aviso ao buscar badges no Redis (fallback para DB):", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisCatalogBadges(rows: Array<{ key: string; value: string }>): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined" || !Array.isArray(rows)) return;
  try {
    await withRedisTimeout(
      client.set(BADGES_REDIS_KEY, rows, { ex: BADGES_REDIS_TTL_SEC }),
      "setRedisCatalogBadges",
    );
  } catch (err) {
    console.warn("[redis] Aviso ao salvar badges no Redis:", err instanceof Error ? err.message : err);
  }
}

export async function invalidateRedisCatalogBadges(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.del(BADGES_REDIS_KEY),
      "invalidateRedisCatalogBadges",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "catalog_badges",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: BADGES_REDIS_KEY,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar badges no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

const EPISODES_REDIS_KEY_PREFIX = "hikari:catalog:episodes:";
export const CATALOG_EPISODES_GLOBAL_GEN_KEY = "hikari:catalog:episodes:gen:global:v1";
export const CATALOG_EPISODES_ID_GEN_PREFIX = "hikari:catalog:episodes:gen:id:v1:";
const EPISODES_REDIS_TTL_SEC = 180; // 180 segundos (3 minutos)

function isValidCatalogEpisodesData(value: unknown): value is CatalogEpisodesResult {
  if (!value || typeof value !== "object") return false;
  const res = value as Partial<CatalogEpisodesResult>;
  return (
    typeof res.animeId === "string" &&
    Array.isArray(res.seasons) &&
    Array.isArray(res.episodes)
  );
}

function buildCatalogEpisodesGenKeys(
  animeId: string,
  aliasIds?: string[],
  sourceScope?: RedisCatalogReadSource,
): string[] {
  const cleanIds = Array.from(
    new Set(
      [animeId, ...(aliasIds ?? [])]
        .map((id) => id?.trim())
        .filter((id): id is string => Boolean(id)),
    ),
  );
  return [
    resolveCatalogScopedRedisKey(CATALOG_EPISODES_GLOBAL_GEN_KEY, sourceScope),
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, sourceScope),
    ...cleanIds.map((cid) =>
      resolveCatalogScopedRedisKey(`${CATALOG_EPISODES_ID_GEN_PREFIX}${cid}`, sourceScope),
    ),
  ];
}

export async function getRedisCatalogEpisodesWithFence(
  animeId: string,
  aliasIds?: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<CatalogEpisodesResult>> {
  const cleanId = animeId?.trim();
  if (!cleanId) {
    return { status: "unavailable", data: null, gens: null };
  }
  const scope = options?.sourceScope;
  const key = resolveCatalogScopedRedisKey(`${EPISODES_REDIS_KEY_PREFIX}${cleanId}:v3`, scope);
  const genKeys = buildCatalogEpisodesGenKeys(cleanId, aliasIds, scope);
  return getRedisConventionalEnvelopeWithFence<CatalogEpisodesResult>(
    key,
    genKeys,
    isValidCatalogEpisodesData,
    {
      cooldownState: catalogEpisodesRedisCooldownState,
      ...options,
    },
  );
}

export async function setRedisCatalogEpisodesWithFence(
  animeId: string,
  data: CatalogEpisodesResult,
  aliasIds: string[],
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const cleanId = animeId?.trim();
  if (!cleanId) return "skipped";
  const scope = options?.sourceScope;
  const key = resolveCatalogScopedRedisKey(`${EPISODES_REDIS_KEY_PREFIX}${cleanId}:v3`, scope);
  const genKeys = buildCatalogEpisodesGenKeys(cleanId, aliasIds, scope);
  return setRedisConventionalEnvelopeWithFence<CatalogEpisodesResult>(
    key,
    genKeys,
    data,
    EPISODES_REDIS_TTL_SEC,
    expectedGens,
    isValidCatalogEpisodesData,
    {
      cooldownState: catalogEpisodesRedisCooldownState,
      ...options,
    },
  );
}

export async function getRedisCatalogEpisodes(animeId: string): Promise<CatalogEpisodesResult | null> {
  const read = await getRedisCatalogEpisodesWithFence(animeId);
  return read.status === "hit" ? read.data : null;
}

export async function setRedisCatalogEpisodes(animeId: string, data: CatalogEpisodesResult): Promise<void> {
  if (!animeId || !isValidCatalogEpisodesData(data)) return;
  const read = await getRedisCatalogEpisodesWithFence(animeId);
  if (read.status === "miss" || read.status === "hit") {
    await setRedisCatalogEpisodesWithFence(animeId, data, [animeId], read.gens);
  }
}

export async function invalidateRedisCatalogEpisodes(
  animeId?: string,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    const cleanId = animeId?.trim();
    if (cleanId) {
      const valueKey = resolveCatalogScopedRedisKey(
        `${EPISODES_REDIS_KEY_PREFIX}${cleanId}:v3`,
        sourceScope,
      );
      const idGenKey = resolveCatalogScopedRedisKey(
        `${CATALOG_EPISODES_ID_GEN_PREFIX}${cleanId}`,
        sourceScope,
      );
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [idGenKey, valueKey],
          ["1"],
        ),
        "invalidateRedisCatalogEpisodes",
      );
    } else {
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [resolveCatalogScopedRedisKey(CATALOG_EPISODES_GLOBAL_GEN_KEY, sourceScope)],
          ["1"],
        ),
        "invalidateRedisCatalogEpisodes.global",
      );
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Aviso ao invalidar episódios no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export function normalizeCatalogSearchQuery(query?: string): string {
  if (!query) return "";
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

const SEARCH_REDIS_KEY_PREFIX = "hikari:catalog:search:v1:";
const SEARCH_REDIS_GEN_KEY = "hikari:catalog:search:gen:v1";
const SEARCH_REDIS_TTL_SEC = 60; // 60 segundos

const CAPTURE_SEARCH_GEN_SCRIPT = `
return tostring(redis.call("GET", KEYS[1]) or "0")
`;

const SET_SEARCH_WITH_GEN_SCRIPT = `
local currentGen = tostring(redis.call("GET", KEYS[2]) or "0")
if currentGen ~= tostring(ARGV[2]) then
  return {"fenced"}
end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[3]))
return {"updated"}
`;

function buildSearchRedisKey(normalizedQuery: string, limit: number): string {
  const safeLimit = Math.min(Math.max(1, Math.floor(limit) || 12), 50);
  return `${SEARCH_REDIS_KEY_PREFIX}${encodeURIComponent(normalizedQuery)}:${safeLimit}`;
}

function buildScopedSearchRedisValueKey(
  cleanQuery: string,
  limit: number,
  sourceScope?: RedisCatalogReadSource,
  searchMode?: RedisCatalogSearchMode,
): string {
  const baseKey = `${buildSearchRedisKey(cleanQuery, limit)}:v2`;
  if (getActiveRedisCatalogSource(sourceScope) === "turso") {
    const effectiveMode = getActiveRedisCatalogSearchMode(searchMode);
    return resolveCatalogScopedRedisKey(
      `${baseKey}:mode:${effectiveMode}`,
      sourceScope,
    );
  }
  return resolveCatalogScopedRedisKey(baseKey, sourceScope);
}

function isValidLocalCatalogSearchPayload(value: unknown): value is SlimAnime[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as SlimAnime).id === "string" &&
        (item as SlimAnime).id.length > 0 &&
        Boolean((item as SlimAnime).titles) &&
        typeof (item as SlimAnime).titles === "object",
    )
  );
}

export async function getRedisCatalogSearchWithFence(
  query: string,
  limit: number,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<SlimAnime[]>> {
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || Array.from(clean).length < 2 || clean.length > 100) {
    return { status: "unavailable", data: null, gens: null };
  }
  const scope = options?.sourceScope;
  const valueKey = buildScopedSearchRedisValueKey(
    clean,
    limit,
    scope,
    options?.searchMode,
  );
  return getRedisConventionalEnvelopeWithFence<SlimAnime[]>(
    valueKey,
    [
      resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidLocalCatalogSearchPayload,
    {
      cooldownState: catalogSearchRedisCooldownState,
      ...options,
    },
  );
}

export async function setRedisCatalogSearchWithFence(
  query: string,
  limit: number,
  items: SlimAnime[],
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || Array.from(clean).length < 2 || clean.length > 100 || !Array.isArray(items)) {
    return "skipped";
  }
  const scope = options?.sourceScope;
  const valueKey = buildScopedSearchRedisValueKey(
    clean,
    limit,
    scope,
    options?.searchMode,
  );
  return setRedisConventionalEnvelopeWithFence<SlimAnime[]>(
    valueKey,
    [
      resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    items,
    SEARCH_REDIS_TTL_SEC,
    expectedGens,
    isValidLocalCatalogSearchPayload,
    {
      cooldownState: catalogSearchRedisCooldownState,
      ...options,
    },
  );
}

export async function captureSearchGen(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<string> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return "0";
  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown>(
        CAPTURE_SEARCH_GEN_SCRIPT,
        [resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, sourceScope)],
        [],
      ),
      "captureSearchGen",
    );
    const token = extractGenToken(res);
    return token || "0";
  } catch (err) {
    console.warn("[redis] Aviso ao capturar geração de busca no Redis (fallback para '0'):", err instanceof Error ? err.message : err);
    return "0";
  }
}

function unwrapSearchGenEnvelope(
  cached: unknown,
  curGen: string,
): SlimAnime[] | null {
  if (!cached) return null;

  let parsed: unknown = cached;
  if (typeof cached === "string") {
    try {
      parsed = JSON.parse(cached);
    } catch {
      return null;
    }
  }

  if (Array.isArray(parsed)) {
    return curGen === "0" ? (parsed as SlimAnime[]) : null;
  }

  if (parsed && typeof parsed === "object") {
    const env = parsed as { v?: unknown; gen?: unknown; items?: unknown };
    if (
      env.v === 2 &&
      String(env.gen ?? "0") === curGen &&
      Array.isArray(env.items)
    ) {
      return env.items as SlimAnime[];
    }
  }

  return null;
}

export async function getRedisCatalogSearch(
  query: string,
  limit: number,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<SlimAnime[] | null> {
  const fenced = await getRedisCatalogSearchWithFence(query, limit, {
    redisOverride,
    sourceScope,
  });
  if (fenced.status === "hit") return fenced.data;
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || clean.length < 2 || clean.length > 100) return null;

  const key = resolveCatalogScopedRedisKey(buildSearchRedisKey(clean, limit), sourceScope);
  const genKey = resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, sourceScope);
  try {
    const pipe = client.pipeline();
    pipe.get<string | number>(genKey);
    pipe.get<unknown>(key);
    const results = await withRedisTimeout(
      pipe.exec<[string | number | null, unknown]>(),
      "getRedisCatalogSearch",
    );
    const curGen =
      results?.[0] !== null && results?.[0] !== undefined
        ? String(results[0])
        : "0";
    return unwrapSearchGenEnvelope(results?.[1], curGen);
  } catch (err) {
    console.warn("[redis] Aviso ao buscar pesquisa no Redis (fallback para DB):", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisCatalogSearch(
  query: string,
  limit: number,
  items: SlimAnime[],
  sourceScope?: RedisCatalogReadSource,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined" || !Array.isArray(items)) return;
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || clean.length < 2 || clean.length > 100) return;

  const key = resolveCatalogScopedRedisKey(buildSearchRedisKey(clean, limit), sourceScope);
  try {
    const curGen = await captureSearchGen(undefined, sourceScope);
    const payload = JSON.stringify({ v: 2, gen: curGen, items });
    await withRedisTimeout(
      client.set(key, payload, { ex: SEARCH_REDIS_TTL_SEC }),
      "setRedisCatalogSearch",
    );
  } catch (err) {
    console.warn("[redis] Aviso ao salvar pesquisa no Redis:", err instanceof Error ? err.message : err);
  }
}

export async function setRedisCatalogSearchWithGen(
  query: string,
  limit: number,
  items: SlimAnime[],
  observedGen: string,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<boolean> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client || !Array.isArray(items)) return false;
  const clean = normalizeCatalogSearchQuery(query);
  if (!clean || clean.length < 2 || clean.length > 100) return false;

  const key = resolveCatalogScopedRedisKey(buildSearchRedisKey(clean, limit), sourceScope);
  const genKey = resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, sourceScope);
  const serialized = JSON.stringify({ v: 2, gen: observedGen, items });
  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_SEARCH_WITH_GEN_SCRIPT,
        [key, genKey],
        [serialized, observedGen, String(SEARCH_REDIS_TTL_SEC)],
      ),
      "setRedisCatalogSearchWithGen",
    );
    return Array.isArray(res) && res[0] === "updated";
  } catch (err) {
    console.warn("[redis] Aviso ao salvar pesquisa com geração no Redis:", err instanceof Error ? err.message : err);
    return false;
  }
}

export async function invalidateRedisCatalogSearch(
  _query?: string,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  const genKey = resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(INCR_GLOBAL_GEN_SCRIPT, [genKey], []),
      "invalidateRedisCatalogSearch.incrGen",
    );
    emitCacheDiagnostic({
      domain: "catalog_search",
      event: "invalidation",
      key: genKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "catalog_search",
      event: "redis_failure",
      key: genKey,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar pesquisa no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

const DETAIL_REDIS_KEY_PREFIX = "hikari:catalog:detail:v1:";
const DETAIL_GLOBAL_GEN_KEY = "hikari:catalog:detail:gen:global:v1";
const DETAIL_ID_GEN_PREFIX = "hikari:catalog:detail:gen:id:v1:";
const DETAIL_REDIS_TTL_SEC = 1800; // 30 minutos (1800 segundos)
const DETAIL_CAS_MAX_ATTEMPTS = 4;

export type RedisAnimeDetailFence = {
  globalGen: string;
  idGens: Record<string, string>;
};

export type RedisAnimeDetailReadResult = {
  detail: Anime | null;
  fence: RedisAnimeDetailFence | null;
  status: "hit" | "miss" | "unavailable" | "failed";
  timedOut?: boolean;
};

export type RedisAnimeDetailWriteStatus =
  | "inserted"
  | "updated"
  | "unchanged"
  | "fenced"
  | "skipped"
  | "missing"
  | "conflict"
  | "unavailable"
  | "failed";

export type RedisAnimeDetailUpdateStatus =
  | "updated"
  | "unchanged"
  | "fenced"
  | "missing"
  | "conflict"
  | "unavailable"
  | "failed";

export type RedisAnimeDetailUpdateResult = {
  status: RedisAnimeDetailUpdateStatus;
  detail?: Anime;
};

// Prefixo ":" evita que o parseResponse automático do @upstash/redis faça JSON.parse
// e altere ordem/precisão antes da comparação byte-a-byte no CAS ou converta gerações.
const GET_DETAIL_OR_FENCE_SCRIPT = `
local v = redis.call("GET", KEYS[1])
local g = tostring(redis.call("GET", KEYS[2]) or "0")
if v then
  if #KEYS <= 2 then
    return {"hit", ":" .. v, ":" .. g}
  end
  local out = { "hit", ":" .. v, ":" .. g }
  for i = 3, #KEYS do
    out[#out + 1] = ":" .. tostring(redis.call("GET", KEYS[i]) or "0")
  end
  return out
end
local out = { "miss", ":" .. g }
for i = 3, #KEYS do
  out[#out + 1] = ":" .. tostring(redis.call("GET", KEYS[i]) or "0")
end
return out
`;

const CAPTURE_FENCE_SCRIPT = `
local out = { ":" .. tostring(redis.call("GET", KEYS[1]) or "0") }
for i = 2, #KEYS do
  out[#out + 1] = ":" .. tostring(redis.call("GET", KEYS[i]) or "0")
end
return out
`;

const READ_RAW_AND_FENCE_SCRIPT = `
local v = redis.call("GET", KEYS[1])
if not v then
  return {"missing"}
end
local g = tostring(redis.call("GET", KEYS[2]) or "0")
local idg = tostring(redis.call("GET", KEYS[3]) or "0")
return {"ok", ":" .. v, ":" .. g, ":" .. idg}
`;

const CAS_UPDATE_WITH_FENCE_SCRIPT = `
if #KEYS >= 2 then
  for i = 2, #KEYS do
    local currentGen = tostring(redis.call("GET", KEYS[i]) or "0")
    if currentGen ~= tostring(ARGV[i + 1]) then
      return {"fenced"}
    end
  end
end
local current = redis.call("GET", KEYS[1])
if not current then
  return {"missing"}
end
if current ~= ARGV[1] then
  return {"conflict", ":" .. current}
end
local pttl = redis.call("PTTL", KEYS[1])
if pttl > 0 then
  redis.call("SET", KEYS[1], ARGV[2], "PX", pttl)
elseif pttl == -1 then
  redis.call("SET", KEYS[1], ARGV[2])
else
  return {"missing"}
end
return {"updated"}
`;

const SET_IF_MISSING_OR_READ_WITH_FENCE_SCRIPT = `
if #KEYS >= 2 then
  for i = 2, #KEYS do
    local currentGen = tostring(redis.call("GET", KEYS[i]) or "0")
    if currentGen ~= tostring(ARGV[i + 1]) then
      return {"fenced"}
    end
  end
end
local current = redis.call("GET", KEYS[1])
if not current then
  redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]))
  return {"inserted"}
end
return {"exists", ":" .. current}
`;

const INVALIDATE_IDS_SCRIPT = `
local n = tonumber(ARGV[1]) or 0
for i = 1, n do
  redis.call("INCR", KEYS[i])
end
for i = n + 1, #KEYS do
  redis.call("DEL", KEYS[i])
end
return n
`;

const INCR_GLOBAL_GEN_SCRIPT = `
return ":" .. tostring(redis.call("INCR", KEYS[1]))
`;


function extractPrefixedRaw(value: unknown): string | null {
  if (typeof value === "string" && value.startsWith(":")) {
    return value.slice(1);
  }
  return null;
}

function extractGenToken(value: unknown): string | null {
  if (typeof value === "string") {
    const raw = value.startsWith(":") ? value.slice(1) : value;
    return raw.length > 0 ? raw : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function buildFenceKeysAndArgs(
  fence?: RedisAnimeDetailFence,
  sourceScope?: RedisCatalogReadSource,
): { keys: string[]; args: string[] } {
  if (!fence) {
    return { keys: [], args: [] };
  }
  const keys: string[] = [resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope)];
  const args: string[] = [fence.globalGen];
  for (const [fenceId, gen] of Object.entries(fence.idGens)) {
    const cleanFenceId = fenceId.trim();
    if (!cleanFenceId) continue;
    keys.push(resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}${cleanFenceId}`, sourceScope));
    args.push(gen);
  }
  return { keys, args };
}

type ParsedRedisDetailEnvelope = {
  globalGen: string;
  idGens?: Record<string, string>;
  anime: Anime;
};

function parseEnvelopeIdGens(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = k.trim();
    if (!cleanKey) continue;
    if (typeof v === "string" || typeof v === "number") {
      out[cleanKey] = String(v);
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

function parseDetailEnvelope(raw: string): ParsedRedisDetailEnvelope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.__v === 2 && obj.data && typeof obj.data === "object") {
      const anime = obj.data as Anime;
      if (typeof anime.id === "string") {
        const idGens = parseEnvelopeIdGens(obj.idGens);
        return {
          globalGen: String(obj.globalGen ?? "0"),
          ...(idGens ? { idGens } : {}),
          anime,
        };
      }
      return null;
    }
    const legacy = parsed as Anime;
    if (typeof legacy.id === "string") {
      return {
        globalGen: "0",
        anime: legacy,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function serializeDetailEnvelope(
  anime: Anime,
  globalGen: string,
  idGens?: Record<string, string>,
): string {
  const cleanIdGens = idGens ? parseEnvelopeIdGens(idGens) : undefined;
  return JSON.stringify({
    __v: 2,
    globalGen,
    ...(cleanIdGens ? { idGens: cleanIdGens } : {}),
    data: anime,
  });
}

function isGenericEpisodeTitle(title: string | undefined, epNumber: number): boolean {
  const clean = title?.trim() ?? "";
  return !clean || clean === `Episódio ${epNumber}`;
}

function mergeDetailPreservingEnrichments(incoming: Anime, existing: Anime): Anime | null {
  if (
    typeof existing.catalogUpdatedAt === "number" &&
    (typeof incoming.catalogUpdatedAt !== "number" ||
      existing.catalogUpdatedAt > incoming.catalogUpdatedAt)
  ) {
    return null;
  }

  let nextSeasons = incoming.seasons;
  if (
    (!incoming.streamingEpisodes || incoming.streamingEpisodes.length === 0) &&
    incoming.seasons?.[0]?.episodes?.length &&
    existing.seasons?.[0]?.episodes?.length
  ) {
    const existingEpMap = new Map<number, Episode>();
    for (const ep of existing.seasons[0].episodes) {
      if (!isGenericEpisodeTitle(ep.title, ep.number) || ep.aired) {
        existingEpMap.set(ep.number, ep);
      }
    }

    if (existingEpMap.size > 0) {
      let epsChanged = false;
      const mergedEpisodes = incoming.seasons[0].episodes.map((ep) => {
        const prev = existingEpMap.get(ep.number);
        if (!prev) return ep;

        const usePrevTitle =
          isGenericEpisodeTitle(ep.title, ep.number) &&
          !isGenericEpisodeTitle(prev.title, ep.number);
        const nextTitle = usePrevTitle ? prev.title : ep.title;
        const nextAired = ep.aired ?? prev.aired;

        if (nextTitle !== ep.title || nextAired !== ep.aired) {
          epsChanged = true;
          return {
            ...ep,
            title: nextTitle,
            ...(nextAired !== undefined ? { aired: nextAired } : {}),
          };
        }
        return ep;
      });

      if (epsChanged) {
        nextSeasons = [
          {
            ...incoming.seasons[0],
            episodes: mergedEpisodes,
          },
          ...incoming.seasons.slice(1),
        ];
      }
    }
  }

  return {
    ...incoming,
    characters:
      (incoming.characters?.length ?? 0) > 0
        ? incoming.characters
        : (existing.characters?.length ?? 0) > 0
          ? existing.characters
          : incoming.characters,
    staff:
      (incoming.staff?.length ?? 0) > 0
        ? incoming.staff
        : (existing.staff?.length ?? 0) > 0
          ? existing.staff
          : incoming.staff,
    studios:
      (incoming.studios?.length ?? 0) > 0
        ? incoming.studios
        : (existing.studios?.length ?? 0) > 0
          ? existing.studios
          : incoming.studios,
    images:
      (incoming.images?.length ?? 0) > 0
        ? incoming.images
        : (existing.images?.length ?? 0) > 0
          ? existing.images
          : incoming.images,
    resolvedMobileBanner: incoming.resolvedMobileBanner ?? existing.resolvedMobileBanner,
    seasons: nextSeasons,
  };
}

export async function captureRedisAnimeDetailFence(
  ids: string[],
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisAnimeDetailFence | null> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) return null;
  const cleanIds = Array.from(
    new Set(ids.map((v) => v.trim()).filter(Boolean)),
  );
  const keys = [
    resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope),
    ...cleanIds.map((cleanId) =>
      resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}${cleanId}`, sourceScope),
    ),
  ];

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(CAPTURE_FENCE_SCRIPT, keys, []),
      "captureRedisAnimeDetailFence",
    );
    if (!Array.isArray(res) || res.length !== keys.length) {
      return null;
    }
    const globalGen = extractGenToken(res[0]);
    if (!globalGen) return null;

    const idGens: Record<string, string> = {};
    for (let i = 0; i < cleanIds.length; i++) {
      const token = extractGenToken(res[i + 1]);
      if (!token) return null;
      idGens[cleanIds[i]] = token;
    }
    return { globalGen, idGens };
  } catch (err) {
    console.warn("[redis] Aviso ao capturar fence de geração no Redis:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function getRedisAnimeDetailWithFence(
  id: string,
  aliasIds?: string[],
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisAnimeDetailReadResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) {
    return { status: "unavailable", detail: null, fence: null };
  }
  const cleanId = id?.trim();
  if (!cleanId) {
    return { status: "unavailable", detail: null, fence: null };
  }

  const fenceIds = Array.from(
    new Set([cleanId, ...(aliasIds ?? []).map((v) => v.trim()).filter(Boolean)]),
  );
  const key = resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  const keys = [
    key,
    resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope),
    ...fenceIds.map((fid) =>
      resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}${fid}`, sourceScope),
    ),
  ];

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_DETAIL_OR_FENCE_SCRIPT,
        keys,
        [],
      ),
      "getRedisAnimeDetailWithFence",
    );

    if (!Array.isArray(res)) {
      return { status: "failed", detail: null, fence: null };
    }

    if (res[0] === "hit") {
      const raw = extractPrefixedRaw(res[1]);
      const currentGlobalGen = extractGenToken(res[2]) ?? "0";
      let currentIdGens: Record<string, string> | null = null;
      if (res.length === 3 + fenceIds.length) {
        const parsedCurrentIdGens: Record<string, string> = {};
        let validIdGens = true;
        for (let i = 0; i < fenceIds.length; i++) {
          const token = extractGenToken(res[3 + i]);
          if (!token) {
            validIdGens = false;
            break;
          }
          parsedCurrentIdGens[fenceIds[i]] = token;
        }
        if (validIdGens) {
          currentIdGens = parsedCurrentIdGens;
        }
      }

      const parsedEnv = raw ? parseDetailEnvelope(raw) : null;
      let idGensMatch = true;
      if (parsedEnv && currentIdGens && parsedEnv.idGens) {
        for (const [fid, storedGen] of Object.entries(parsedEnv.idGens)) {
          if (
            Object.prototype.hasOwnProperty.call(currentIdGens, fid) &&
            currentIdGens[fid] !== storedGen
          ) {
            idGensMatch = false;
            break;
          }
        }
      }

      if (parsedEnv && parsedEnv.globalGen === currentGlobalGen && idGensMatch) {
        return { status: "hit", detail: parsedEnv.anime, fence: null };
      }
      if (currentIdGens) {
        return {
          status: "miss",
          detail: null,
          fence: {
            globalGen: currentGlobalGen,
            idGens: currentIdGens,
          },
        };
      }
      const fallbackFence = await captureRedisAnimeDetailFence(fenceIds, redisOverride, sourceScope);
      if (!fallbackFence) {
        return { status: "failed", detail: null, fence: null };
      }
      return { status: "miss", detail: null, fence: fallbackFence };
    }

    if (res[0] === "miss") {
      if (res.length !== 2 + fenceIds.length) {
        return { status: "failed", detail: null, fence: null };
      }
      const globalGen = extractGenToken(res[1]);
      if (!globalGen) {
        return { status: "failed", detail: null, fence: null };
      }
      const idGens: Record<string, string> = {};
      for (let i = 0; i < fenceIds.length; i++) {
        const token = extractGenToken(res[i + 2]);
        if (!token) {
          return { status: "failed", detail: null, fence: null };
        }
        idGens[fenceIds[i]] = token;
      }
      return {
        status: "miss",
        detail: null,
        fence: {
          globalGen,
          idGens,
        },
      };
    }

    return { status: "failed", detail: null, fence: null };
  } catch (err) {
    console.warn("[redis] Aviso ao buscar detalhe do anime no Redis (fallback para DB/API):", err instanceof Error ? err.message : err);
    return {
      status: "failed",
      detail: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function getRedisAnimeDetail(
  id: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<Anime | null> {
  const client = getRedisPublic2Client();
  if (!client || typeof window !== "undefined" || !id) return null;
  const cleanId = id.trim();
  if (!cleanId) return null;
  const key = resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  const globalGenKey = resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope);
  try {
    const pipe = client.pipeline();
    pipe.get<string | number>(globalGenKey);
    pipe.get<unknown>(key);
    const results = await withRedisTimeout(
      pipe.exec<[string | number | null, unknown]>(),
      "getRedisAnimeDetail",
    );
    const curGen =
      results?.[0] !== null && results?.[0] !== undefined
        ? String(results[0])
        : "0";
    const payload = results?.[1];
    if (!payload) return null;
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    const env = parseDetailEnvelope(raw);
    if (env && env.globalGen === curGen) {
      return env.anime;
    }
    return null;
  } catch (err) {
    console.warn("[redis] Aviso ao buscar detalhe do anime no Redis (fallback para DB/API):", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisAnimeDetail(
  id: string,
  data: Anime,
  fence?: RedisAnimeDetailFence | null,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisAnimeDetailWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) {
    return "unavailable";
  }
  const cleanId = id?.trim();
  if (!cleanId || !data) {
    return "unavailable";
  }
  // Quando a captura de fence falhou em um Redis ativo (fence === null),
  // não gravamos sem proteção de geração (fail-open apenas no retorno ao usuário).
  if (fence === null) {
    return "failed";
  }

  // Cada chave gravada precisa ter seu próprio identificador protegido no fence.
  // Se o alias foi descoberto somente depois da captura do fence, recusamos gravar nele.
  if (fence !== undefined && !Object.prototype.hasOwnProperty.call(fence.idGens, cleanId)) {
    return "skipped";
  }

  const key = resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  const { keys: fenceKeys, args: fenceArgs } = buildFenceKeysAndArgs(fence, sourceScope);
  const envelopeGlobalGen = fence?.globalGen ?? "0";
  const envelopeIdGens = fence?.idGens;

  try {
    const initialRaw = serializeDetailEnvelope(data, envelopeGlobalGen, envelopeIdGens);
    const initialRes = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_IF_MISSING_OR_READ_WITH_FENCE_SCRIPT,
        [key, ...fenceKeys],
        [initialRaw, String(DETAIL_REDIS_TTL_SEC), ...fenceArgs],
      ),
      "setRedisAnimeDetail.setIfMissingOrRead",
    );

    if (!Array.isArray(initialRes)) {
      return "failed";
    }
    if (initialRes[0] === "fenced") {
      return "fenced";
    }
    if (initialRes[0] === "inserted") {
      return "inserted";
    }
    if (initialRes[0] !== "exists") {
      return "failed";
    }

    let expectedRaw = extractPrefixedRaw(initialRes[1]);
    if (!expectedRaw) return "failed";

    for (let attempt = 0; attempt < DETAIL_CAS_MAX_ATTEMPTS; attempt++) {
      const existingEnv = parseDetailEnvelope(expectedRaw);
      if (!existingEnv) return "failed";

      const merged =
        existingEnv.globalGen === envelopeGlobalGen
          ? mergeDetailPreservingEnrichments(data, existingEnv.anime)
          : data;
      if (!merged) return "unchanged";

      const nextRaw = serializeDetailEnvelope(
        merged,
        envelopeGlobalGen,
        envelopeIdGens ?? existingEnv.idGens,
      );
      if (nextRaw === expectedRaw) return "unchanged";

      const casRes = await withRedisTimeout(
        client.eval<string[], unknown[]>(
          CAS_UPDATE_WITH_FENCE_SCRIPT,
          [key, ...fenceKeys],
          [expectedRaw, nextRaw, ...fenceArgs],
        ),
        "setRedisAnimeDetail.casUpdate",
      );

      if (!Array.isArray(casRes)) return "failed";
      if (casRes[0] === "fenced") return "fenced";
      if (casRes[0] === "updated") return "updated";
      if (casRes[0] === "missing") return "missing";
      if (casRes[0] === "conflict") {
        const latestRaw = extractPrefixedRaw(casRes[1]);
        if (!latestRaw) return "conflict";
        expectedRaw = latestRaw;
        continue;
      }
      return "failed";
    }

    return "conflict";
  } catch (err) {
    console.warn("[redis] Aviso ao salvar detalhe do anime no Redis:", err instanceof Error ? err.message : err);
    return "failed";
  }
}

export async function updateRedisAnimeDetailAtomic(
  id: string,
  mergeDetail: (current: Anime) => Anime | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisAnimeDetailUpdateResult> {
  const client = getRedisPublic2Client();
  if (!client || typeof window !== "undefined") {
    return { status: "unavailable" };
  }
  const cleanId = id?.trim();
  if (!cleanId) {
    return { status: "unavailable" };
  }

  const key = resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  const globalGenKey = resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope);
  const idGenKey = resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}${cleanId}`, sourceScope);

  try {
    const readRes = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        READ_RAW_AND_FENCE_SCRIPT,
        [key, globalGenKey, idGenKey],
        [],
      ),
      "updateRedisAnimeDetailAtomic.readRawAndFence",
    );

    if (!Array.isArray(readRes) || readRes[0] === "missing") {
      return { status: "missing" };
    }

    if (readRes[0] !== "ok") {
      return { status: "failed" };
    }

    let expectedRaw = extractPrefixedRaw(readRes[1]);
    const globalGen = extractGenToken(readRes[2]);
    const idGen = extractGenToken(readRes[3]);
    if (!expectedRaw || !globalGen || !idGen) {
      return { status: "failed" };
    }

    for (let attempt = 0; attempt < DETAIL_CAS_MAX_ATTEMPTS; attempt++) {
      const currentEnv = parseDetailEnvelope(expectedRaw);
      if (!currentEnv) {
        return { status: "failed" };
      }
      if (currentEnv.globalGen !== globalGen) {
        return { status: "fenced" };
      }

      const nextObj = mergeDetail(currentEnv.anime);
      if (!nextObj) {
        return { status: "unchanged", detail: currentEnv.anime };
      }

      const nextRaw = serializeDetailEnvelope(nextObj, globalGen, {
        ...(currentEnv.idGens ?? {}),
        [cleanId]: idGen,
      });
      if (nextRaw === expectedRaw) {
        return { status: "unchanged", detail: currentEnv.anime };
      }

      const casRes = await withRedisTimeout(
        client.eval<string[], unknown[]>(
          CAS_UPDATE_WITH_FENCE_SCRIPT,
          [key, globalGenKey, idGenKey],
          [expectedRaw, nextRaw, globalGen, idGen],
        ),
        "updateRedisAnimeDetailAtomic.casUpdate",
      );

      if (!Array.isArray(casRes)) {
        return { status: "failed" };
      }

      if (casRes[0] === "fenced") {
        return { status: "fenced" };
      }

      if (casRes[0] === "missing") {
        return { status: "missing" };
      }

      if (casRes[0] === "updated") {
        return { status: "updated", detail: nextObj };
      }

      if (casRes[0] === "conflict") {
        const latestRaw = extractPrefixedRaw(casRes[1]);
        if (!latestRaw) {
          return { status: "conflict" };
        }
        expectedRaw = latestRaw;
        continue;
      }

      return { status: "failed" };
    }

    return { status: "conflict" };
  } catch (err) {
    console.warn("[redis] Aviso ao atualizar detalhe do anime atomicamente no Redis:", err instanceof Error ? err.message : err);
    return { status: "failed" };
  }
}

function extractSafeDetailAliasHintsFromPayload(
  payload: unknown,
  knownIdSet: Set<string>,
  knownAnilistId: number,
): string[] {
  let raw: string | null = null;
  if (typeof payload === "string") {
    raw = payload;
  } else if (payload && typeof payload === "object") {
    try {
      raw = JSON.stringify(payload);
    } catch {
      raw = null;
    }
  }
  if (!raw) return [];

  const env = parseDetailEnvelope(raw);
  const anime = env?.anime;
  if (!anime) return [];

  const cleanDetailId = typeof anime.id === "string" ? anime.id.trim() : "";
  const cleanServerCatalogId =
    typeof anime.serverCatalogId === "string" ? anime.serverCatalogId.trim() : "";
  const matchesKnownCatalogOrId =
    (cleanServerCatalogId && knownIdSet.has(cleanServerCatalogId)) ||
    (cleanDetailId && knownIdSet.has(cleanDetailId)) ||
    (!cleanServerCatalogId &&
      knownAnilistId > 0 &&
      typeof anime.anilistId === "number" &&
      anime.anilistId === knownAnilistId);

  if (!matchesKnownCatalogOrId) {
    return [];
  }

  const hints = new Set<string>();
  const addSafe = (value?: string | null) => {
    const clean = value?.trim();
    if (clean) hints.add(clean);
  };

  addSafe(cleanDetailId);
  addSafe(cleanServerCatalogId);
  addSafe(anime.resolvedFromAliasId);
  if (Array.isArray(anime.resolvedAliasIds)) {
    for (const a of anime.resolvedAliasIds) addSafe(a);
  }
  if (typeof anime.anilistId === "number" && anime.anilistId > 0) {
    const aniNum = Math.floor(anime.anilistId);
    addSafe(String(aniNum));
    addSafe(`anilist-${aniNum}`);
  }
  if (typeof anime.malId === "number" && anime.malId > 0) {
    addSafe(`mal-${Math.floor(anime.malId)}`);
  }
  if (typeof anime.kitsuId === "number" && anime.kitsuId > 0) {
    addSafe(`kitsu-${Math.floor(anime.kitsuId)}`);
  }

  return Array.from(hints);
}

export async function invalidateRedisAnimeDetail(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) return { ok: true, skipped: true };
  const globalGenKey = resolveCatalogScopedRedisKey(DETAIL_GLOBAL_GEN_KEY, sourceScope);
  try {
    const baseIdList = collectCatalogInvalidationTargetIds(animeId, externalIds);
    const expandedIdSet = new Set<string>(baseIdList);
    if (baseIdList.length > 0) {
      const mgetFn = (
        client as RedisEvalClient & {
          mget?: (...keys: string[]) => Promise<unknown[]>;
        }
      ).mget;
      if (typeof mgetFn === "function") {
        try {
          const baseDetailKeys = baseIdList.map((tid) =>
            resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${tid}`, sourceScope),
          );
          const cachedValues = await withRedisTimeout(
            mgetFn.call(client, ...baseDetailKeys),
            "invalidateRedisAnimeDetail.mgetHints",
          );
          if (Array.isArray(cachedValues)) {
            const knownAnilistId = normalizePositiveInt(externalIds?.anilistId);
            for (const payload of cachedValues) {
              if (!payload) continue;
              for (const hint of extractSafeDetailAliasHintsFromPayload(
                payload,
                expandedIdSet,
                knownAnilistId,
              )) {
                expandedIdSet.add(hint);
              }
            }
          }
        } catch {
          // fail-open: prossegue com baseIdList se mget de descoberta falhar
        }
      }
    }

    const idList = Array.from(expandedIdSet);
    if (idList.length > 0) {
      const genKeys = idList.map((tid) =>
        resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}${tid}`, sourceScope),
      );
      const detailKeys = idList.map((tid) =>
        resolveCatalogScopedRedisKey(`${DETAIL_REDIS_KEY_PREFIX}${tid}`, sourceScope),
      );
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [...genKeys, ...detailKeys],
          [String(genKeys.length)],
        ),
        "invalidateRedisAnimeDetail.ids",
      );
    } else {
      // O(1): incrementa a geração global atomicamente, invalidando imediatamente todas
      // as chaves anteriores sem usar KEYS/SCAN.
      await withRedisTimeout(
        client.eval<never[], string>(
          INCR_GLOBAL_GEN_SCRIPT,
          [globalGenKey],
          [],
        ),
        "invalidateRedisAnimeDetail.incrGlobalGen",
      );
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "anime_detail",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: globalGenKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar detalhe do anime no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

const HOME_CATALOG_REDIS_KEY_PREFIX = "hikari:home:catalog:v1:";
const HOME_CATALOG_REDIS_TTL_SEC = 600; // 10 minutos

const HOME_TODAY_RAW_REDIS_KEY_PREFIX = "hikari:home:today-raw:v1:";
const HOME_TODAY_RAW_REDIS_TTL_SEC = 900; // 15 minutos

const HOME_SEASON_REDIS_KEY_PREFIX = "hikari:home:season:v1:";
const HOME_SEASON_REDIS_TTL_SEC = 1800; // 30 minutos

const HOME_ENVELOPE_PREFIX = "v1|";

export type HomeTodayRawEntryShape = {
  id: number;
  airingAt: number;
  episode: number;
  media?: unknown;
};

export type RedisHomeWriteStatus =
  | "inserted"
  | "updated"
  | "kept"
  | "skipped"
  | "unavailable"
  | "failed";

const GET_HOME_CACHE_SCRIPT = `
local v = redis.call("GET", KEYS[1])
if not v then
  return nil
end
return ":" .. v
`;

// Grava somente se a chave não existir ou se o novo dado foi buscado mais recentemente
// que o atualmente armazenado, evitando que voos concorrentes mais antigos ou lentos
// sobrescrevam dados válidos mais novos.
const SET_NEWER_HOME_CACHE_SCRIPT = `
local cur = redis.call("GET", KEYS[1])
if not cur then
  redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[3]))
  return {"inserted"}
end
local curTs = tonumber(string.match(cur, "^v1|(%d+)|"))
local nextTs = tonumber(ARGV[2])
if curTs and nextTs and nextTs <= curTs then
  return {"kept"}
end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[3]))
return {"updated"}
`;

function encodeHomeEnvelope(fetchedAt: number, data: unknown): string {
  const safeTs =
    typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
      ? Math.floor(fetchedAt)
      : Date.now();
  return `${HOME_ENVELOPE_PREFIX}${safeTs}|${JSON.stringify(data)}`;
}

function decodeHomeEnvelope<T>(raw: string): T | null {
  try {
    let jsonPayload = raw;
    if (raw.startsWith(HOME_ENVELOPE_PREFIX)) {
      const secondSep = raw.indexOf("|", HOME_ENVELOPE_PREFIX.length);
      if (secondSep === -1) return null;
      jsonPayload = raw.slice(secondSep + 1);
    }
    return JSON.parse(jsonPayload) as T;
  } catch {
    return null;
  }
}

async function readHomeRedisEnvelope<T>(
  key: string,
  operation: string,
): Promise<T | null> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  const res = await withRedisTimeout(
    client.eval<never[], unknown>(GET_HOME_CACHE_SCRIPT, [key], []),
    operation,
  );
  const raw = extractPrefixedRaw(res);
  if (!raw) return null;
  return decodeHomeEnvelope<T>(raw);
}

async function writeHomeRedisEnvelope(
  key: string,
  ttlSec: number,
  fetchedAt: number,
  data: unknown,
  operation: string,
): Promise<RedisHomeWriteStatus> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") {
    return "unavailable";
  }
  const safeTs =
    typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
      ? Math.floor(fetchedAt)
      : Date.now();
  const payload = encodeHomeEnvelope(safeTs, data);
  const res = await withRedisTimeout(
    client.eval<string[], unknown[]>(
      SET_NEWER_HOME_CACHE_SCRIPT,
      [key],
      [payload, String(safeTs), String(ttlSec)],
    ),
    operation,
  );
  if (!Array.isArray(res)) return "failed";
  if (res[0] === "inserted") return "inserted";
  if (res[0] === "updated") return "updated";
  if (res[0] === "kept") return "kept";
  return "failed";
}

function isValidAniListHomeCatalog(value: unknown): value is HomeCatalog {
  if (!value || typeof value !== "object") return false;
  const cat = value as Partial<HomeCatalog>;
  return (
    cat.source === "anilist" &&
    Array.isArray(cat.trending) &&
    cat.trending.length > 0 &&
    Array.isArray(cat.popular) &&
    cat.popular.length > 0 &&
    Array.isArray(cat.season) &&
    cat.season.length > 0 &&
    Array.isArray(cat.todaySchedule) &&
    typeof cat.seasonYear === "number" &&
    typeof cat.seasonName === "string"
  );
}

function isValidTodayRawEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const item = entry as Partial<HomeTodayRawEntryShape>;
  return (
    typeof item.id === "number" &&
    Number.isFinite(item.id) &&
    typeof item.airingAt === "number" &&
    Number.isFinite(item.airingAt) &&
    item.airingAt > 0 &&
    typeof item.episode === "number" &&
    Number.isFinite(item.episode)
  );
}

function isValidAniListSlimList(items: unknown): items is SlimAnime[] {
  if (!Array.isArray(items) || items.length === 0) return false;
  return items.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SlimAnime).id === "string" &&
      (item as SlimAnime).id.length > 0 &&
      (item as SlimAnime).source === "anilist",
  );
}

export async function getRedisHomeCatalogWithStatus(
  todayKey: string,
): Promise<{
  status: "hit" | "miss" | "unavailable" | "failed";
  data: HomeCatalog | null;
  timedOut?: boolean;
}> {
  if (!getRedisPublicClient() || typeof window !== "undefined") {
    return { status: "unavailable", data: null };
  }
  const cleanDay = todayKey?.trim();
  if (!cleanDay) {
    return { status: "unavailable", data: null };
  }

  const key = `${HOME_CATALOG_REDIS_KEY_PREFIX}${cleanDay}`;
  try {
    const parsed = await readHomeRedisEnvelope<HomeCatalog>(
      key,
      "getRedisHomeCatalog",
    );
    if (isValidAniListHomeCatalog(parsed)) {
      return { status: "hit", data: parsed };
    }
    return { status: "miss", data: null };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar catálogo da Home no Redis (fallback para AniList):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function getRedisHomeCatalog(
  todayKey: string,
): Promise<HomeCatalog | null> {
  const res = await getRedisHomeCatalogWithStatus(todayKey);
  return res.status === "hit" ? res.data : null;
}

export async function setRedisHomeCatalog(
  todayKey: string,
  catalog: HomeCatalog,
  fetchedAt: number,
): Promise<RedisHomeWriteStatus> {
  if (!getRedisPublicClient() || typeof window !== "undefined") return "unavailable";
  const cleanDay = todayKey?.trim();
  if (!cleanDay || !isValidAniListHomeCatalog(catalog)) {
    return "skipped";
  }

  const key = `${HOME_CATALOG_REDIS_KEY_PREFIX}${cleanDay}`;
  try {
    return await writeHomeRedisEnvelope(
      key,
      HOME_CATALOG_REDIS_TTL_SEC,
      fetchedAt,
      catalog,
      "setRedisHomeCatalog",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar catálogo da Home no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function getRedisHomeTodayRaw<T extends HomeTodayRawEntryShape>(
  todayKey: string,
): Promise<T[] | null> {
  if (!getRedisPublicClient() || typeof window !== "undefined") return null;
  const cleanDay = todayKey?.trim();
  if (!cleanDay) return null;

  const key = `${HOME_TODAY_RAW_REDIS_KEY_PREFIX}${cleanDay}`;
  try {
    const parsed = await readHomeRedisEnvelope<unknown[]>(
      key,
      "getRedisHomeTodayRaw",
    );
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const valid = parsed.filter(isValidTodayRawEntry) as T[];
    return valid.length > 0 ? valid : null;
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar grade bruta de hoje no Redis (fallback para AniList):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export async function setRedisHomeTodayRaw<T extends HomeTodayRawEntryShape>(
  todayKey: string,
  entries: T[],
  fetchedAt: number,
): Promise<RedisHomeWriteStatus> {
  if (!getRedisPublicClient() || typeof window !== "undefined") return "unavailable";
  const cleanDay = todayKey?.trim();
  if (!cleanDay || !Array.isArray(entries) || entries.length === 0) {
    return "skipped";
  }
  const valid = entries.filter(isValidTodayRawEntry);
  if (valid.length === 0) {
    return "skipped";
  }

  const key = `${HOME_TODAY_RAW_REDIS_KEY_PREFIX}${cleanDay}`;
  try {
    return await writeHomeRedisEnvelope(
      key,
      HOME_TODAY_RAW_REDIS_TTL_SEC,
      fetchedAt,
      valid,
      "setRedisHomeTodayRaw",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar grade bruta de hoje no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function getRedisHomeSeason(
  year: number,
  season: string,
): Promise<SlimAnime[] | null> {
  if (!getRedisPublicClient() || typeof window !== "undefined") return null;
  const cleanSeason = season?.trim().toUpperCase();
  if (!Number.isFinite(year) || year <= 0 || !cleanSeason) return null;

  const key = `${HOME_SEASON_REDIS_KEY_PREFIX}${Math.floor(year)}:${cleanSeason}`;
  try {
    const parsed = await readHomeRedisEnvelope<SlimAnime[]>(
      key,
      "getRedisHomeSeason",
    );
    return isValidAniListSlimList(parsed) ? parsed : null;
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar temporada da Home no Redis (fallback para AniList):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export async function setRedisHomeSeason(
  year: number,
  season: string,
  items: SlimAnime[],
  fetchedAt: number,
): Promise<RedisHomeWriteStatus> {
  if (!getRedisPublicClient() || typeof window !== "undefined") return "unavailable";
  const cleanSeason = season?.trim().toUpperCase();
  if (
    !Number.isFinite(year) ||
    year <= 0 ||
    !cleanSeason ||
    !isValidAniListSlimList(items)
  ) {
    return "skipped";
  }

  const key = `${HOME_SEASON_REDIS_KEY_PREFIX}${Math.floor(year)}:${cleanSeason}`;
  try {
    return await writeHomeRedisEnvelope(
      key,
      HOME_SEASON_REDIS_TTL_SEC,
      fetchedAt,
      items,
      "setRedisHomeSeason",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar temporada da Home no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

const HOME_EPISODES_REDIS_KEY = "hikari:home:episodes:v3";
const HOME_EPISODES_GEN_KEY = "hikari:home:episodes:gen:v3";
const HOME_EPISODES_REDIS_TTL_SEC = 180; // 180 segundos

const PUBLIC_CATALOG_EPISODES_REDIS_KEY = "hikari:catalog:episodes:public:v3";
const PUBLIC_CATALOG_EPISODES_GEN_KEY = "hikari:catalog:episodes:public:gen:v3";
const PUBLIC_CATALOG_EPISODES_REDIS_TTL_SEC = 180; // 180 segundos

const PUBLIC_EPISODES_ENVELOPE_PREFIX = "v1|";
const PUBLIC_EPISODES_MAX_REDIS_BYTES = 950_000;

export type RedisPublicEpisodesReadResult<T> = {
  status: "hit" | "miss" | "unavailable" | "failed";
  data: T | null;
  fence: string | null;
  timedOut?: boolean;
};

export type RedisPublicEpisodesWriteStatus =
  | "inserted"
  | "updated"
  | "kept"
  | "fenced"
  | "skipped"
  | "unavailable"
  | "failed";

// Lê a chave verificando atomicamente se a geração embutida no valor bate com a geração atual.
// Em hit válido, devolve prefixado com ":" para evitar JSON.parse automático do @upstash/redis.
const GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT = `
local curGen = tostring(redis.call("GET", KEYS[2]) or "0")
local v = redis.call("GET", KEYS[1])
if v then
  local storedGen = string.match(v, "^v1|(%d+)|")
  if storedGen and storedGen == curGen then
    return {"hit", ":" .. v}
  end
end
return {"miss", ":" .. curGen}
`;

// Grava somente se a geração não mudou desde o início da consulta (fence) e, quando já existir
// dado válido na mesma geração, preserva o registro mais recente (por fetchedAt).
const SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT = `
local curGen = tostring(redis.call("GET", KEYS[2]) or "0")
if curGen ~= tostring(ARGV[2]) then
  return {"fenced"}
end
local cur = redis.call("GET", KEYS[1])
if not cur then
  redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[4]))
  return {"inserted"}
end
local curGenInVal, curTsStr = string.match(cur, "^v1|(%d+)|(%d+)|")
local curTs = tonumber(curTsStr)
local nextTs = tonumber(ARGV[3])
if curGenInVal == curGen and curTs and nextTs and nextTs <= curTs then
  return {"kept"}
end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[4]))
return {"updated"}
`;

const INVALIDATE_PUBLIC_EPISODES_SCRIPT = `
local newGen = redis.call("INCR", KEYS[1])
redis.call("DEL", KEYS[2])
return ":" .. tostring(newGen)
`;

function getUtf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).length;
  }
  return value.length;
}

function encodePublicEpisodesEnvelope(
  gen: string,
  fetchedAt: number,
  data: unknown,
): string {
  const safeGen = /^\d+$/.test(gen) ? gen : "0";
  const safeTs =
    typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
      ? Math.floor(fetchedAt)
      : Date.now();
  return `${PUBLIC_EPISODES_ENVELOPE_PREFIX}${safeGen}|${safeTs}|${JSON.stringify(data)}`;
}

function decodePublicEpisodesEnvelope<T>(raw: string): T | null {
  try {
    if (!raw.startsWith(PUBLIC_EPISODES_ENVELOPE_PREFIX)) return null;
    const genStart = PUBLIC_EPISODES_ENVELOPE_PREFIX.length;
    const secondSep = raw.indexOf("|", genStart);
    if (secondSep === -1) return null;
    const thirdSep = raw.indexOf("|", secondSep + 1);
    if (thirdSep === -1) return null;
    const jsonPayload = raw.slice(thirdSep + 1);
    return JSON.parse(jsonPayload) as T;
  } catch {
    return null;
  }
}

export function isValidPublicEpisodeShape(ep: unknown): boolean {
  if (!ep || typeof ep !== "object") return false;
  const row = ep as Record<string, unknown>;
  const hasValidOptionalAudio =
    row.audio === undefined || row.audio === null || typeof row.audio === "string";
  const hasValidOptionalDubFlag =
    row.hasValidDubSource === undefined || typeof row.hasValidDubSource === "boolean";
  return (
    typeof row.id === "string" &&
    row.id.length > 0 &&
    typeof row.animeId === "string" &&
    row.animeId.length > 0 &&
    typeof row.seasonNumber === "number" &&
    Number.isFinite(row.seasonNumber) &&
    typeof row.number === "number" &&
    Number.isFinite(row.number) &&
    row.published === true &&
    typeof row.badgeLancamento === "boolean" &&
    typeof row.badgeNovo === "boolean" &&
    typeof row.badgeFinal === "boolean" &&
    hasValidOptionalAudio &&
    hasValidOptionalDubFlag
  );
}

function isValidPublicEpisodesPayload(
  value: unknown,
): value is HomeEpisodesResult | PublicEpisodesResult {
  if (!value || typeof value !== "object") return false;
  const res = value as Partial<HomeEpisodesResult | PublicEpisodesResult>;
  if (res.status !== "success" && res.status !== "empty") return false;
  if (!Array.isArray(res.episodes)) return false;
  if (
    typeof res.total !== "number" ||
    !Number.isFinite(res.total) ||
    res.total !== res.episodes.length
  ) {
    return false;
  }
  if (res.status === "empty" && res.episodes.length !== 0) return false;
  if (res.status === "success" && res.episodes.length === 0) return false;
  return res.episodes.every(isValidPublicEpisodeShape);
}

async function readPublicEpisodesWithFence<T extends HomeEpisodesResult | PublicEpisodesResult>(
  valueKey: string,
  genKey: string,
  logLabel: string,
  operation: string,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisPublicEpisodesReadResult<T>> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", data: null, fence: null };
  }

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT,
        [valueKey, genKey],
        [],
      ),
      operation,
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", data: null, fence: null };
    }

    if (res[0] === "hit") {
      const raw = extractPrefixedRaw(res[1]);
      const parsed = raw ? decodePublicEpisodesEnvelope<T>(raw) : null;
      if (parsed && isValidPublicEpisodesPayload(parsed)) {
        return { status: "hit", data: parsed, fence: null };
      }
      // Payload inválido ou corrompido: captura fence atual e trata como miss
      const genRes = await withRedisTimeout(
        client.eval<never[], unknown[]>(
          CAPTURE_FENCE_SCRIPT,
          [genKey],
          [],
        ),
        `${operation}.captureFence`,
      );
      const genToken = Array.isArray(genRes) ? extractGenToken(genRes[0]) : null;
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    if (res[0] === "miss") {
      const genToken = extractGenToken(res[1]);
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    return { status: "failed", data: null, fence: null };
  } catch (err) {
    console.warn(
      `[redis] Aviso ao buscar ${logLabel} no Redis (fallback para DB):`,
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

async function writePublicEpisodesWithFence(
  valueKey: string,
  genKey: string,
  ttlSec: number,
  data: HomeEpisodesResult | PublicEpisodesResult,
  fence: string | null,
  fetchedAt: number,
  logLabel: string,
  operation: string,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisPublicEpisodesWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  if (!fence) {
    return "failed";
  }
  if (!isValidPublicEpisodesPayload(data)) {
    return "skipped";
  }

  try {
    const safeTs =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
        ? Math.floor(fetchedAt)
        : Date.now();
    const payload = encodePublicEpisodesEnvelope(fence, safeTs, data);
    if (getUtf8ByteLength(payload) > PUBLIC_EPISODES_MAX_REDIS_BYTES) {
      console.warn(
        `[redis] Payload de ${logLabel} excede limite seguro para Redis (${PUBLIC_EPISODES_MAX_REDIS_BYTES} bytes); mantendo somente DB/RAM.`,
      );
      return "skipped";
    }

    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT,
        [valueKey, genKey],
        [payload, fence, String(safeTs), String(ttlSec)],
      ),
      operation,
    );

    if (!Array.isArray(res)) return "failed";
    if (res[0] === "inserted") return "inserted";
    if (res[0] === "updated") return "updated";
    if (res[0] === "kept") return "kept";
    if (res[0] === "fenced") return "fenced";
    return "failed";
  } catch (err) {
    console.warn(
      `[redis] Aviso ao salvar ${logLabel} no Redis:`,
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

function buildHomeEpisodesRedisKey(limit = 10000, offset = 0): string {
  if (limit === 10000 && offset === 0) {
    return HOME_EPISODES_REDIS_KEY;
  }
  return `${HOME_EPISODES_REDIS_KEY}:${limit}:${offset}`;
}

export async function getRedisHomePublicEpisodesWithFence(
  limit = 10000,
  offset = 0,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesReadResult<HomeEpisodesResult>> {
  const valueKey = resolveCatalogScopedRedisKey(
    buildHomeEpisodesRedisKey(limit, offset),
    sourceScope,
  );
  return readPublicEpisodesWithFence<HomeEpisodesResult>(
    valueKey,
    resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, sourceScope),
    "episódios públicos da Home",
    "getRedisHomePublicEpisodesWithFence",
    redisOverride,
  );
}

export async function setRedisHomePublicEpisodes(
  result: HomeEpisodesResult,
  fence: string | null,
  fetchedAt: number,
  limit = 10000,
  offset = 0,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesWriteStatus> {
  const valueKey = resolveCatalogScopedRedisKey(
    buildHomeEpisodesRedisKey(limit, offset),
    sourceScope,
  );
  return writePublicEpisodesWithFence(
    valueKey,
    resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, sourceScope),
    HOME_EPISODES_REDIS_TTL_SEC,
    result,
    fence,
    fetchedAt,
    "episódios públicos da Home",
    "setRedisHomePublicEpisodes",
    redisOverride,
  );
}

export async function invalidateRedisHomePublicEpisodes(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_PUBLIC_EPISODES_SCRIPT,
        [
          resolveCatalogScopedRedisKey(HOME_EPISODES_GEN_KEY, sourceScope),
          resolveCatalogScopedRedisKey(HOME_EPISODES_REDIS_KEY, sourceScope),
        ],
        [],
      ),
      "invalidateRedisHomePublicEpisodes",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn(
      "[redis] Aviso ao invalidar episódios públicos da Home no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

export const HOME_RECENTLY_ADDED_REDIS_KEY = "hikari:home:recently-added:v1";
export const HOME_RECENTLY_ADDED_GEN_KEY = "hikari:home:recently-added:gen:v1";
export const HOME_RECENTLY_ADDED_REDIS_TTL_SEC = 180; // 180 segundos

export interface HomeRecentlyAddedCachePayload {
  status: "success" | "empty";
  items: SlimAnime[];
  total: number;
  enabledIdsKey?: string;
}

export function isValidHomeRecentlyAddedPayload(
  value: unknown,
): value is HomeRecentlyAddedCachePayload {
  if (!value || typeof value !== "object") return false;
  const res = value as Partial<HomeRecentlyAddedCachePayload>;
  if (res.status !== "success" && res.status !== "empty") return false;
  if (!Array.isArray(res.items)) return false;
  if (
    typeof res.total !== "number" ||
    !Number.isFinite(res.total) ||
    res.total !== res.items.length
  ) {
    return false;
  }
  if (res.status === "empty" && res.items.length !== 0) return false;
  if (res.status === "success" && res.items.length === 0) return false;
  return res.items.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      item.id.trim().length > 0 &&
      Boolean(item.titles) &&
      typeof item.titles === "object",
  );
}

export async function getRedisHomeRecentlyAddedWithFence(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesReadResult<HomeRecentlyAddedCachePayload>> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", data: null, fence: null };
  }
  const valueKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, sourceScope);

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT,
        [valueKey, genKey],
        [],
      ),
      "getRedisHomeRecentlyAddedWithFence",
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", data: null, fence: null };
    }

    if (res[0] === "hit") {
      const raw = extractPrefixedRaw(res[1]);
      const parsed = raw
        ? decodePublicEpisodesEnvelope<HomeRecentlyAddedCachePayload>(raw)
        : null;
      if (parsed && isValidHomeRecentlyAddedPayload(parsed)) {
        return { status: "hit", data: parsed, fence: null };
      }
      const genRes = await withRedisTimeout(
        client.eval<never[], unknown[]>(
          CAPTURE_FENCE_SCRIPT,
          [genKey],
          [],
        ),
        "getRedisHomeRecentlyAddedWithFence.captureFence",
      );
      const genToken = Array.isArray(genRes) ? extractGenToken(genRes[0]) : null;
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    if (res[0] === "miss") {
      const genToken = extractGenToken(res[1]);
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    return { status: "failed", data: null, fence: null };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar Animes Recém-Adicionados no Redis (fallback para DB):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisHomeRecentlyAdded(
  result: HomeRecentlyAddedCachePayload,
  fence: string | null,
  fetchedAt: number,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  if (!fence) {
    return "failed";
  }
  if (!isValidHomeRecentlyAddedPayload(result)) {
    return "skipped";
  }

  const valueKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, sourceScope);

  try {
    const safeTs =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
        ? Math.floor(fetchedAt)
        : Date.now();
    const payload = encodePublicEpisodesEnvelope(fence, safeTs, result);
    if (getUtf8ByteLength(payload) > PUBLIC_EPISODES_MAX_REDIS_BYTES) {
      console.warn(
        `[redis] Payload de Animes Recém-Adicionados excede limite seguro para Redis (${PUBLIC_EPISODES_MAX_REDIS_BYTES} bytes); mantendo somente DB/RAM.`,
      );
      return "skipped";
    }

    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT,
        [valueKey, genKey],
        [payload, fence, String(safeTs), String(HOME_RECENTLY_ADDED_REDIS_TTL_SEC)],
      ),
      "setRedisHomeRecentlyAdded",
    );

    if (!Array.isArray(res)) return "failed";
    if (res[0] === "inserted") return "inserted";
    if (res[0] === "updated") return "updated";
    if (res[0] === "kept") return "kept";
    if (res[0] === "fenced") return "fenced";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar Animes Recém-Adicionados no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisHomeRecentlyAdded(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  const valueKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(HOME_RECENTLY_ADDED_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_PUBLIC_EPISODES_SCRIPT,
        [genKey, valueKey],
        [],
      ),
      "invalidateRedisHomeRecentlyAdded",
    );
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "invalidation",
      key: valueKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "home_recently_added",
      event: "redis_failure",
      key: valueKey,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn(
      "[redis] Aviso ao invalidar Animes Recém-Adicionados no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

function buildPublicCatalogEpisodesRedisKey(
  limit: number,
  offset: number,
): string {
  if (limit === 10000 && offset === 0) {
    return PUBLIC_CATALOG_EPISODES_REDIS_KEY;
  }
  return `${PUBLIC_CATALOG_EPISODES_REDIS_KEY}:${limit}:${offset}`;
}

export async function getRedisPublicCatalogEpisodesWithFence(
  limit: number,
  offset: number,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesReadResult<PublicEpisodesResult>> {
  const valueKey = resolveCatalogScopedRedisKey(
    buildPublicCatalogEpisodesRedisKey(limit, offset),
    sourceScope,
  );
  return readPublicEpisodesWithFence<PublicEpisodesResult>(
    valueKey,
    resolveCatalogScopedRedisKey(PUBLIC_CATALOG_EPISODES_GEN_KEY, sourceScope),
    "listagem pública /episodes",
    "getRedisPublicCatalogEpisodesWithFence",
    redisOverride,
  );
}

export async function setRedisPublicCatalogEpisodes(
  result: PublicEpisodesResult,
  limit: number,
  offset: number,
  fence: string | null,
  fetchedAt: number,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesWriteStatus> {
  const valueKey = resolveCatalogScopedRedisKey(
    buildPublicCatalogEpisodesRedisKey(limit, offset),
    sourceScope,
  );
  return writePublicEpisodesWithFence(
    valueKey,
    resolveCatalogScopedRedisKey(PUBLIC_CATALOG_EPISODES_GEN_KEY, sourceScope),
    PUBLIC_CATALOG_EPISODES_REDIS_TTL_SEC,
    result,
    fence,
    fetchedAt,
    "listagem pública /episodes",
    "setRedisPublicCatalogEpisodes",
    redisOverride,
  );
}

export async function invalidateRedisPublicCatalogEpisodes(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_PUBLIC_EPISODES_SCRIPT,
        [
          resolveCatalogScopedRedisKey(PUBLIC_CATALOG_EPISODES_GEN_KEY, sourceScope),
          resolveCatalogScopedRedisKey(PUBLIC_CATALOG_EPISODES_REDIS_KEY, sourceScope),
        ],
        [],
      ),
      "invalidateRedisPublicCatalogEpisodes",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn(
      "[redis] Aviso ao invalidar listagem pública /episodes no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

const PUBLIC_CATALOG_ANIME_OPTIONS_REDIS_KEY = "hikari:catalog:anime-options:v1";
const PUBLIC_CATALOG_ANIME_OPTIONS_GEN_KEY = "hikari:catalog:anime-options:gen:v1";
const PUBLIC_CATALOG_ANIME_OPTIONS_TTL_SEC = 300; // 5 minutos

function isValidPublicCatalogAnimeOptionsPayload(
  value: unknown,
): value is PublicCatalogAnimeOption[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as PublicCatalogAnimeOption).id === "string" &&
      (item as PublicCatalogAnimeOption).id.length > 0 &&
      typeof (item as PublicCatalogAnimeOption).title === "string",
  );
}

export async function getRedisPublicCatalogAnimeOptionsWithFence(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesReadResult<PublicCatalogAnimeOption[]>> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) {
    return { status: "unavailable", data: null, fence: null };
  }
  const valueKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_GEN_KEY, sourceScope);

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT,
        [valueKey, genKey],
        [],
      ),
      "getRedisPublicCatalogAnimeOptionsWithFence",
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", data: null, fence: null };
    }

    if (res[0] === "hit") {
      const raw = extractPrefixedRaw(res[1]);
      const parsed = raw ? decodePublicEpisodesEnvelope<PublicCatalogAnimeOption[]>(raw) : null;
      if (parsed && isValidPublicCatalogAnimeOptionsPayload(parsed)) {
        return { status: "hit", data: parsed, fence: null };
      }
      const genRes = await withRedisTimeout(
        client.eval<never[], unknown[]>(
          CAPTURE_FENCE_SCRIPT,
          [genKey],
          [],
        ),
        "getRedisPublicCatalogAnimeOptionsWithFence.captureFence",
      );
      const genToken = Array.isArray(genRes) ? extractGenToken(genRes[0]) : null;
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    if (res[0] === "miss") {
      const genToken = extractGenToken(res[1]);
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    return { status: "failed", data: null, fence: null };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar opções de animes públicos no Redis (fallback para DB):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisPublicCatalogAnimeOptions(
  options: PublicCatalogAnimeOption[],
  fence: string | null,
  fetchedAt: number,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisPublicEpisodesWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) {
    return "unavailable";
  }
  if (!fence) {
    return "failed";
  }
  if (!isValidPublicCatalogAnimeOptionsPayload(options)) {
    return "skipped";
  }

  const valueKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_GEN_KEY, sourceScope);

  try {
    const safeTs =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
        ? Math.floor(fetchedAt)
        : Date.now();
    const payload = encodePublicEpisodesEnvelope(fence, safeTs, options);
    if (getUtf8ByteLength(payload) > PUBLIC_EPISODES_MAX_REDIS_BYTES) {
      return "skipped";
    }

    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT,
        [valueKey, genKey],
        [payload, fence, String(safeTs), String(PUBLIC_CATALOG_ANIME_OPTIONS_TTL_SEC)],
      ),
      "setRedisPublicCatalogAnimeOptions",
    );

    if (!Array.isArray(res)) return "failed";
    if (res[0] === "inserted") return "inserted";
    if (res[0] === "updated") return "updated";
    if (res[0] === "kept") return "kept";
    if (res[0] === "fenced") return "fenced";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar opções de animes públicos no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisPublicCatalogAnimeOptions(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) return { ok: true, skipped: true };
  const valueKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(PUBLIC_CATALOG_ANIME_OPTIONS_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_PUBLIC_EPISODES_SCRIPT,
        [genKey, valueKey],
        [],
      ),
      "invalidateRedisPublicCatalogAnimeOptions",
    );
    emitCacheDiagnostic({
      domain: "public_catalog_anime_options",
      event: "invalidation",
      key: valueKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "public_catalog_anime_options",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: valueKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn(
      "[redis] Aviso ao invalidar opções de animes públicos no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

const PUBLIC_SETTINGS_REDIS_KEY = "hikari:settings:public:v1";
const PUBLIC_SETTINGS_GEN_KEY = "hikari:settings:public:gen:v1";
const PUBLIC_SETTINGS_TTL_SEC = 3600; // 1 hora

function isValidPublicSettingsPayload(value: unknown): value is HikariPublicSettings {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<HikariPublicSettings>;
  return (
    typeof v.site_name === "string" &&
    Boolean(v.notice && typeof v.notice === "object") &&
    Boolean(v.modules && typeof v.modules === "object") &&
    Boolean(v.maintenance && typeof v.maintenance === "object")
  );
}

export async function getRedisPublicSettingsWithFence(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisPublicEpisodesReadResult<HikariPublicSettings>> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", data: null, fence: null };
  }

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_PUBLIC_EPISODES_OR_FENCE_SCRIPT,
        [PUBLIC_SETTINGS_REDIS_KEY, PUBLIC_SETTINGS_GEN_KEY],
        [],
      ),
      "getRedisPublicSettingsWithFence",
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", data: null, fence: null };
    }

    if (res[0] === "hit") {
      const raw = extractPrefixedRaw(res[1]);
      const parsed = raw ? decodePublicEpisodesEnvelope<HikariPublicSettings>(raw) : null;
      if (parsed && isValidPublicSettingsPayload(parsed)) {
        return { status: "hit", data: parsed, fence: null };
      }
      const genRes = await withRedisTimeout(
        client.eval<never[], unknown[]>(
          CAPTURE_FENCE_SCRIPT,
          [PUBLIC_SETTINGS_GEN_KEY],
          [],
        ),
        "getRedisPublicSettingsWithFence.captureFence",
      );
      const genToken = Array.isArray(genRes) ? extractGenToken(genRes[0]) : null;
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    if (res[0] === "miss") {
      const genToken = extractGenToken(res[1]);
      if (!genToken) {
        return { status: "failed", data: null, fence: null };
      }
      return { status: "miss", data: null, fence: genToken };
    }

    return { status: "failed", data: null, fence: null };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar configurações públicas no Redis (fallback para DB):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisPublicSettings(
  settings: HikariPublicSettings,
  fence: string | null,
  fetchedAt: number,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisPublicEpisodesWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  if (!fence) {
    return "failed";
  }
  if (!isValidPublicSettingsPayload(settings)) {
    return "skipped";
  }

  try {
    const safeTs =
      typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && fetchedAt > 0
        ? Math.floor(fetchedAt)
        : Date.now();
    const payload = encodePublicEpisodesEnvelope(fence, safeTs, settings);
    if (getUtf8ByteLength(payload) > PUBLIC_EPISODES_MAX_REDIS_BYTES) {
      return "skipped";
    }

    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_PUBLIC_EPISODES_WITH_FENCE_SCRIPT,
        [PUBLIC_SETTINGS_REDIS_KEY, PUBLIC_SETTINGS_GEN_KEY],
        [payload, fence, String(safeTs), String(PUBLIC_SETTINGS_TTL_SEC)],
      ),
      "setRedisPublicSettings",
    );

    if (!Array.isArray(res)) return "failed";
    if (res[0] === "inserted") return "inserted";
    if (res[0] === "updated") return "updated";
    if (res[0] === "kept") return "kept";
    if (res[0] === "fenced") return "fenced";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar configurações públicas no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisPublicSettings(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_PUBLIC_EPISODES_SCRIPT,
        [PUBLIC_SETTINGS_GEN_KEY, PUBLIC_SETTINGS_REDIS_KEY],
        [],
      ),
      "invalidateRedisPublicSettings",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "public_settings",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: PUBLIC_SETTINGS_REDIS_KEY,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn(
      "[redis] Aviso ao invalidar configurações públicas no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

export type CachedEpisodeSourcePayload = {
  directUrl: string | null;
  iframeUrl: string | null;
  provider?: string;
  resolvedAt: string | null;
  pageUrl?: string;
};

const EPISODE_SOURCE_REDIS_KEY_PREFIX = "ep:src:";
const EPISODE_SOURCE_MAX_TTL_SEC = 600; // 10 minutes

export async function getRedisEpisodeSource(
  episodeId: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<CachedEpisodeSourcePayload | null> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  const cleanId = episodeId?.trim();
  if (!cleanId) return null;
  const key = resolveCatalogScopedRedisKey(`${EPISODE_SOURCE_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  try {
    const data = await withRedisTimeout(
      client.get<CachedEpisodeSourcePayload>(key),
      "getRedisEpisodeSource",
    );
    if (data && typeof data === "object") {
      return data;
    }
    return null;
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar fonte do episódio no Redis (fallback para DB):",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

export async function setRedisEpisodeSource(
  episodeId: string,
  payload: CachedEpisodeSourcePayload,
  ttlSec: number,
  sourceScope?: RedisCatalogReadSource,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const cleanId = episodeId?.trim();
  if (!cleanId || !payload) return;
  const key = resolveCatalogScopedRedisKey(`${EPISODE_SOURCE_REDIS_KEY_PREFIX}${cleanId}`, sourceScope);
  const safeTtl = Math.min(
    Math.max(10, Math.floor(ttlSec)),
    EPISODE_SOURCE_MAX_TTL_SEC,
  );
  try {
    await withRedisTimeout(
      client.set(key, payload, { ex: safeTtl }),
      "setRedisEpisodeSource",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar fonte do episódio no Redis:",
      err instanceof Error ? err.message : err,
    );
  }
}

export async function invalidateRedisEpisodeSource(
  episodeId: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const cleanId = episodeId?.trim();
  if (!cleanId) return;

  const sourceKey = resolveCatalogScopedRedisKey(
    `${EPISODE_SOURCE_REDIS_KEY_PREFIX}${cleanId}`,
    sourceScope,
  );
  const genKey = resolveCatalogScopedRedisKey(`${EPISODE_GEN_KEY_PREFIX}${cleanId}`, sourceScope);

  try {
    await withRedisTimeout(
      client.eval<never[], unknown>(
        INVALIDATE_EPISODE_SOURCE_SCRIPT,
        [sourceKey, genKey],
        [],
      ),
      "invalidateRedisEpisodeSource",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao invalidar fonte do episódio no Redis:",
      err instanceof Error ? err.message : err,
    );
  }
}

export async function getRedisSegMode(host: string): Promise<string | null> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  const clean = host?.trim().toLowerCase();
  if (!clean) return null;
  try {
    return await withRedisTimeout(
      client.get<string>(`segmode:${clean}`),
      "getRedisSegMode",
    );
  } catch {
    return null;
  }
}

export async function setRedisSegMode(
  host: string,
  mode: string,
  ttl: number,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const clean = host?.trim().toLowerCase();
  if (!clean) return;
  try {
    await withRedisTimeout(
      client.set(`segmode:${clean}`, mode, { ex: ttl }),
      "setRedisSegMode",
    );
  } catch {
    // fail-open
  }
}

export async function getRedisPlaylistCache(
  url: string,
): Promise<string | null> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return null;
  const clean = url?.trim();
  if (!clean) return null;
  try {
    return await withRedisTimeout(
      client.get<string>(`p:${clean}`),
      "getRedisPlaylistCache",
    );
  } catch {
    return null;
  }
}

export async function setRedisPlaylistCache(
  url: string,
  content: string,
  ttl: number,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const clean = url?.trim();
  if (!clean) return;
  try {
    await withRedisTimeout(
      client.set(`p:${clean}`, content, { ex: ttl }),
      "setRedisPlaylistCache",
    );
  } catch {
    // fail-open
  }
}

export async function getRedisCircuitBreaker(
  episodeId: string,
): Promise<number> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return 0;
  const clean = episodeId?.trim();
  if (!clean) return 0;
  try {
    const val = await withRedisTimeout(
      client.get<number>(`cb:${clean}`),
      "getRedisCircuitBreaker",
    );
    return Number(val) || 0;
  } catch {
    return 0;
  }
}

export async function incrementRedisCircuitBreaker(
  episodeId: string,
  ttl: number,
): Promise<number> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return 0;
  const clean = episodeId?.trim();
  if (!clean) return 0;
  try {
    const count = await withRedisTimeout(
      client.incr(`cb:${clean}`),
      "incrementRedisCircuitBreaker.incr",
    );
    if (count === 1) {
      await withRedisTimeout(
        client.expire(`cb:${clean}`, ttl),
        "incrementRedisCircuitBreaker.expire",
      );
    }
    return Number(count) || 0;
  } catch {
    return 0;
  }
}

export async function resetRedisCircuitBreaker(
  episodeId: string,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const clean = episodeId?.trim();
  if (!clean) return;
  try {
    await withRedisTimeout(
      client.del(`cb:${clean}`),
      "resetRedisCircuitBreaker",
    );
  } catch {
    // fail-open
  }
}


const EPISODE_LOCK_KEY_PREFIX = "ep:lock:";
const EPISODE_GEN_KEY_PREFIX = "ep:gen:";
const EPISODE_LOCK_TTL_MS = 10000; // 10 seconds lock timeout

const ACQUIRE_EPISODE_LOCK_SCRIPT = `
local locked = redis.call("SET", KEYS[1], ARGV[1], "NX", "PX", tonumber(ARGV[2]))
local gen = redis.call("GET", KEYS[2])
if not gen then
  gen = "1"
  redis.call("SET", KEYS[2], gen)
end
if locked then
  return {"acquired", gen}
else
  return {"busy", gen}
end
`;

const RELEASE_EPISODE_LOCK_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return {"released"}
end
return {"not_owner"}
`;

const SET_EPISODE_SOURCE_WITH_FENCE_SCRIPT = `
local curGen = tostring(redis.call("GET", KEYS[2]) or "1")
if curGen ~= tostring(ARGV[2]) then
  return {"fenced"}
end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[3]))
return {"updated"}
`;

const INVALIDATE_EPISODE_SOURCE_SCRIPT = `
redis.call("DEL", KEYS[1])
local newGen = redis.call("INCR", KEYS[2])
return tostring(newGen)
`;

export async function acquireEpisodeResolutionLock(
  episodeId: string,
  token: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<{ acquired: boolean; generation: string }> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") {
    return { acquired: true, generation: "1" };
  }
  const cleanId = episodeId?.trim();
  if (!cleanId) return { acquired: true, generation: "1" };

  const lockKey = resolveCatalogScopedRedisKey(`${EPISODE_LOCK_KEY_PREFIX}${cleanId}`, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(`${EPISODE_GEN_KEY_PREFIX}${cleanId}`, sourceScope);

  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        ACQUIRE_EPISODE_LOCK_SCRIPT,
        [lockKey, genKey],
        [token, String(EPISODE_LOCK_TTL_MS)],
      ),
      "acquireEpisodeResolutionLock",
    );
    if (Array.isArray(res) && res.length >= 2) {
      const status = res[0];
      const gen = extractGenToken(res[1]) ?? "1";
      return { acquired: status === "acquired", generation: gen };
    }
    return { acquired: false, generation: "1" };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao adquirir lock de resolução do episódio (fallback fail-open):",
      err instanceof Error ? err.message : err,
    );
    return { acquired: true, generation: "1" };
  }
}

export async function releaseEpisodeResolutionLock(
  episodeId: string,
  token: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<void> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return;
  const cleanId = episodeId?.trim();
  if (!cleanId) return;

  const lockKey = resolveCatalogScopedRedisKey(`${EPISODE_LOCK_KEY_PREFIX}${cleanId}`, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<string[], unknown[]>(
        RELEASE_EPISODE_LOCK_SCRIPT,
        [lockKey],
        [token],
      ),
      "releaseEpisodeResolutionLock",
    );
  } catch (err) {
    console.warn(
      "[redis] Aviso ao liberar lock de resolução do episódio:",
      err instanceof Error ? err.message : err,
    );
  }
}

export async function setRedisEpisodeSourceWithFence(
  episodeId: string,
  payload: CachedEpisodeSourcePayload,
  ttlSec: number,
  generation: string,
  sourceScope?: RedisCatalogReadSource,
): Promise<"updated" | "fenced" | "failed" | "unavailable"> {
  const client = getRedisPublicClient();
  if (!client || typeof window !== "undefined") return "unavailable";
  const cleanId = episodeId?.trim();
  if (!cleanId || !payload) return "failed";

  const sourceKey = resolveCatalogScopedRedisKey(
    `${EPISODE_SOURCE_REDIS_KEY_PREFIX}${cleanId}`,
    sourceScope,
  );
  const genKey = resolveCatalogScopedRedisKey(`${EPISODE_GEN_KEY_PREFIX}${cleanId}`, sourceScope);
  const safeTtl = Math.min(
    Math.max(10, Math.floor(ttlSec)),
    EPISODE_SOURCE_MAX_TTL_SEC,
  );

  try {
    const raw = JSON.stringify(payload);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_EPISODE_SOURCE_WITH_FENCE_SCRIPT,
        [sourceKey, genKey],
        [raw, generation, String(safeTtl)],
      ),
      "setRedisEpisodeSourceWithFence",
    );
    if (Array.isArray(res)) {
      if (res[0] === "updated") return "updated";
      if (res[0] === "fenced") return "fenced";
    }
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar fonte do episódio com fence no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export type ProgressRecordPayload = {
  userKey: string;
  episodeId: string;
  position: number;
  duration: number;
  event: "interval" | "pause" | "seek" | "hide";
  updated_at?: string;
};

export type ProgressQueueRedisClient = Pick<
  Redis,
  "eval" | "hgetall" | "pipeline"
>;

export type ProgressQueueRedisOptions = {
  redisOverride?: ProgressQueueRedisClient | null;
  nowMs?: number;
  leaseTtlMs?: number;
  batchId?: string;
  timeoutMs?: number;
  requireRedis?: boolean;
};

export type ProgressLeaseRecoveryBatchReport = {
  batchId: string;
  status: "recovered" | "missing_list" | "empty_list";
  recoveredCount: number;
};

export type ProgressLeaseRecoveryResult = {
  ok: boolean;
  recoveredBatches: number;
  recoveredItems: number;
  inconsistencies: ProgressLeaseRecoveryBatchReport[];
  batches: ProgressLeaseRecoveryBatchReport[];
  error?: string;
};

export type DrainedProgressItem = {
  userKey: string;
  episodeId: string;
  position: number;
  duration: number;
  updated_at: string;
};

export type DrainProgressResult = {
  batchId: string;
  items: DrainedProgressItem[];
  hasProcessingBatch?: boolean;
  missingHashes?: string[];
  malformedEntries?: string[];
  recovery?: ProgressLeaseRecoveryResult;
};

export type AckDrainedProgressResult = {
  acked: boolean;
  reason:
    | "ok"
    | "invalid_batch"
    | "missing_lease"
    | "expired_lease"
    | "redis_error";
  deletedList?: number;
  removedLease?: number;
};

export type RequeueProgressResult = {
  requeued: boolean;
  count: number;
  reason: "ok" | "missing_lease" | "empty" | "redis_error";
};

const PROGRESS_TTL_SEC = 604800; // 7 dias
export const PROGRESS_LEASE_TTL_MS = 300_000; // 5 minutos
export const PROGRESS_DIRTY_SET_KEY = "prog:dirty";
export const PROGRESS_PROC_KEY_PREFIX = "prog:proc:";
export const PROGRESS_LEASES_KEY = "prog:proc:leases";
export const LEGACY_PROGRESS_QUEUE_KEY = "prog:queue";

export const RECORD_PROGRESS_SCRIPT = `
local existingUpdatedAt = redis.call("HGET", KEYS[2], "updated_at")
if existingUpdatedAt and existingUpdatedAt ~= "" and ARGV[5] < existingUpdatedAt then
  return 0
end
local isPeriodic = (ARGV[4] == "interval")
if isPeriodic then
  local rl = redis.call("SET", KEYS[1], "1", "EX", tonumber(ARGV[1]), "NX")
  if not rl then
    return 0
  end
else
  redis.call("SET", KEYS[1], "1", "EX", tonumber(ARGV[1]))
end
redis.call("HSET", KEYS[2], "position", ARGV[2], "duration", ARGV[3], "event", ARGV[4], "updated_at", ARGV[5])
redis.call("EXPIRE", KEYS[2], tonumber(ARGV[6]))
redis.call("SADD", KEYS[3], ARGV[7])
return 1
`;

export const MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT = `
local legacyKey = KEYS[1]
local dirtyKey = KEYS[2]
local limit = tonumber(ARGV[1]) or 500

local items = redis.call("LRANGE", legacyKey, 0, limit - 1)
if not items or #items == 0 then
  return 0
end

for i = 1, #items do
  local m = items[i]
  if type(m) == "string" and m ~= "" then
    redis.call("SADD", dirtyKey, m)
  end
end
redis.call("LTRIM", legacyKey, #items, -1)
return #items
`;

// Move identificadores de prog:dirty para prog:proc:<batchId> e registra o lease
// atomicamente na mesma execução Lua, SEM TTL destrutivo na lista de processamento.
export const DRAIN_TO_PROCESSING_SCRIPT = `
local dirtyKey = KEYS[1]
local procKey = KEYS[2]
local leasesKey = KEYS[3]
local limit = tonumber(ARGV[1]) or 500
local batchId = ARGV[2]
local leaseExpiresAt = tonumber(ARGV[3])

if not batchId or batchId == "" or not leaseExpiresAt then
  return redis.error_reply("INVALID_DRAIN_ARGS")
end

local members = redis.call("SRANDMEMBER", dirtyKey, limit)
if not members or #members == 0 then
  return {}
end

local out = {}
for i = 1, #members do
  local m = members[i]
  redis.call("SREM", dirtyKey, m)
  if type(m) == "string" and m ~= "" then
    redis.call("RPUSH", procKey, m)
    out[#out + 1] = m
  end
end

if #out > 0 then
  redis.call("ZADD", leasesKey, leaseExpiresAt, batchId)
end

return out
`;

// Recuperação atômica de leases expirados:
// 1. Identifica leases vencidos em prog:proc:leases
// 2. Localiza prog:proc:<batchId>
// 3. Lê todos os identificadores existentes
// 4. Reintroduz os identificadores em prog:dirty via SADD
// 5. Exclui a lista antiga somente após a reinserção
// 6. Remove o lease correspondente e reporta inconsistências (lista vazia/inexistente)
export const RECOVER_EXPIRED_LEASES_SCRIPT = `
local leasesKey = KEYS[1]
local dirtyKey = KEYS[2]
local now = tonumber(ARGV[1])
local procPrefix = ARGV[2]

if not now or not procPrefix or procPrefix == "" then
  return redis.error_reply("INVALID_RECOVERY_ARGS")
end

local expired = redis.call("ZRANGEBYSCORE", leasesKey, "-inf", now)
if not expired or #expired == 0 then
  return {}
end

local results = {}
for i = 1, #expired do
  local batchId = expired[i]
  local procKey = procPrefix .. batchId
  local existed = redis.call("EXISTS", procKey)
  local items = {}
  if existed == 1 then
    items = redis.call("LRANGE", procKey, 0, -1)
  end

  local validItems = {}
  if items and #items > 0 then
    for j = 1, #items do
      local m = items[j]
      if type(m) == "string" and m ~= "" then
        validItems[#validItems + 1] = m
      end
    end
  end

  local recoveredCount = 0
  if #validItems > 0 then
    local chunkSize = 200
    for idx = 1, #validItems, chunkSize do
      local endIdx = math.min(idx + chunkSize - 1, #validItems)
      redis.call("SADD", dirtyKey, unpack(validItems, idx, endIdx))
    end
    recoveredCount = #validItems
  end

  local status = "recovered"
  if existed == 0 then
    status = "missing_list"
  elseif recoveredCount == 0 then
    status = "empty_list"
  end

  if existed == 1 then
    redis.call("DEL", procKey)
  end

  redis.call("ZREM", leasesKey, batchId)

  results[#results + 1] = batchId
  results[#results + 1] = status
  results[#results + 1] = tostring(recoveredCount)
end

return results
`;

// ACK atômico protegido por validação de lease:
// Só remove prog:proc:<batchId> e o lease se o batchId ainda possuir lease válido (> now).
export const ACK_DRAINED_PROGRESS_SCRIPT = `
local leasesKey = KEYS[1]
local procKey = KEYS[2]
local batchId = ARGV[1]
local now = tonumber(ARGV[2])

if not batchId or batchId == "" or not now then
  return redis.error_reply("INVALID_ACK_ARGS")
end

local leaseScore = redis.call("ZSCORE", leasesKey, batchId)
if not leaseScore then
  return {"rejected", "missing_lease"}
end

local expiresAt = tonumber(leaseScore)
if not expiresAt or expiresAt <= now then
  return {"rejected", "expired_lease"}
end

local deletedList = redis.call("DEL", procKey)
local removedLease = redis.call("ZREM", leasesKey, batchId)
return {"acked", tostring(deletedList), tostring(removedLease)}
`;

// Re-enfileiramento atômico em caso de falha na persistência:
// Só re-enfileira e remove procKey/lease se o lote ainda estiver sob responsabilidade deste batchId.
// Executa SADD em prog:dirty ANTES de excluir prog:proc:<batchId> e o lease.
export const REQUEUE_PROGRESS_BATCH_SCRIPT = `
local leasesKey = KEYS[1]
local procKey = KEYS[2]
local dirtyKey = KEYS[3]
local batchId = ARGV[1]

if not batchId or batchId == "" then
  return {"rejected", "invalid_batch"}
end

local leaseScore = redis.call("ZSCORE", leasesKey, batchId)
if not leaseScore then
  return {"rejected", "missing_lease"}
end

local procItems = redis.call("LRANGE", procKey, 0, -1)
local seen = {}
local toRequeue = {}

if procItems and #procItems > 0 then
  for i = 1, #procItems do
    local m = procItems[i]
    if type(m) == "string" and m ~= "" and not seen[m] then
      seen[m] = true
      toRequeue[#toRequeue + 1] = m
    end
  end
end

for i = 2, #ARGV do
  local m = ARGV[i]
  if type(m) == "string" and m ~= "" and not seen[m] then
    seen[m] = true
    toRequeue[#toRequeue + 1] = m
  end
end

if #toRequeue > 0 then
  local chunkSize = 200
  for idx = 1, #toRequeue, chunkSize do
    local endIdx = math.min(idx + chunkSize - 1, #toRequeue)
    redis.call("SADD", dirtyKey, unpack(toRequeue, idx, endIdx))
  end
end

redis.call("DEL", procKey)
redis.call("ZREM", leasesKey, batchId)
return {"requeued", tostring(#toRequeue)}
`;

const _CLEANUP_DRAINED_HASH_SCRIPT = `
local cur = redis.call("HGET", KEYS[1], "updated_at")
if not cur or cur == ARGV[1] then
  return redis.call("HDEL", KEYS[1], "position", "duration", "event", "updated_at")
end
return 0
`;

const inMemoryProgressStore = new Map<
  string,
  { position: string; duration: string; event: string; updated_at: string }
>();
const inMemoryDirtySet = new Set<string>();
const inMemoryProcessingMap = new Map<
  string,
  { items: string[]; expiresAt: number }
>();
const inMemoryRateLimit = new Map<string, number>();

export function resetInMemoryProgressQueueForTests(): void {
  inMemoryProgressStore.clear();
  inMemoryDirtySet.clear();
  inMemoryProcessingMap.clear();
  inMemoryRateLimit.clear();
}

export const PROGRESS_QUEUE_MUTATION_RETRY_CONFIG = false as const;
export const PROGRESS_QUEUE_READ_RETRY_CONFIG = {
  retries: 1,
  backoff: () => 100,
} as const;

export class ProgressRedisUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProgressRedisUnavailableError";
  }
}

export function isProgressRedisRequired(requireRedisOverride?: boolean): boolean {
  if (requireRedisOverride !== undefined) {
    return requireRedisOverride;
  }
  const explicit =
    typeof process !== "undefined"
      ? process.env.HIKARI_PROGRESS_REQUIRE_REDIS?.trim().toLowerCase()
      : undefined;
  if (explicit === "true") return true;
  if (explicit === "false") return false;
  if (typeof process === "undefined") return false;
  const nodeEnv = process.env.NODE_ENV?.trim().toLowerCase();
  const vercelEnv = process.env.VERCEL_ENV?.trim().toLowerCase();
  return nodeEnv === "production" || vercelEnv === "production";
}

type ProgressRedisAccess =
  | { kind: "override"; client: ProgressQueueRedisClient }
  | {
      kind: "upstash";
      createClient: (
        mode: "mutation" | "read",
        signal: AbortSignal,
      ) => ProgressQueueRedisClient;
    }
  | { kind: "unconfigured" };

function resolveProgressRedisCredentials(): {
  url?: string;
  token?: string;
  partial: boolean;
} {
  const envUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL?.trim()
      : undefined;
  const envToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
      : undefined;
  const url = envUrl || restUrl;
  const token = envToken || restToken;
  const partial = Boolean(url) !== Boolean(token);
  return { url, token, partial };
}

function createProgressUpstashClient(
  url: string,
  token: string,
  mode: "mutation" | "read",
  signal: AbortSignal,
): ProgressQueueRedisClient {
  try {
    return new Redis({
      url,
      token,
      enableAutoPipelining: false,
      retry:
        mode === "mutation"
          ? PROGRESS_QUEUE_MUTATION_RETRY_CONFIG
          : { ...PROGRESS_QUEUE_READ_RETRY_CONFIG },
      // Função de signal é obrigatória no @upstash/redis@1.41.1 para relançar
      // o AbortError em vez de sintetizar `{ result: null }`.
      signal: () => signal,
    });
  } catch (err) {
    throw new ProgressRedisUnavailableError(
      "Falha ao inicializar cliente Upstash Redis para a fila de progresso.",
      { cause: err },
    );
  }
}

function resolveProgressRedisAccess(
  override?: ProgressQueueRedisClient | null,
): ProgressRedisAccess {
  if (override !== undefined) {
    return override === null
      ? { kind: "unconfigured" }
      : { kind: "override", client: override };
  }
  if (typeof window !== "undefined") {
    return { kind: "unconfigured" };
  }

  const { url, token, partial } = resolveProgressRedisCredentials();
  if (partial) {
    throw new ProgressRedisUnavailableError(
      "Configuração parcial de Upstash Redis para fila de progresso.",
    );
  }
  if (!url || !token) {
    return { kind: "unconfigured" };
  }

  return {
    kind: "upstash",
    createClient: (mode, signal) =>
      createProgressUpstashClient(url, token, mode, signal),
  };
}

async function runProgressRedisCall<T>(
  access: Exclude<ProgressRedisAccess, { kind: "unconfigured" }>,
  mode: "mutation" | "read",
  operation: string,
  fn: (client: ProgressQueueRedisClient) => Promise<T>,
  timeoutMs?: number,
): Promise<T> {
  return withRedisTimeout(
    (signal) => {
      const client =
        access.kind === "override"
          ? access.client
          : access.createClient(mode, signal);
      return fn(client);
    },
    operation,
    timeoutMs,
  );
}

function generateProgressBatchId(nowMs: number): string {
  const randomPart =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : `${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 6)}`;
  return `b-${nowMs}-${randomPart}`;
}

export function splitProgressQueueEntry(
  entry: string,
): { userKey: string; episodeId: string } | null {
  const sepIdx = entry.lastIndexOf("|");
  if (sepIdx <= 0 || sepIdx >= entry.length - 1) return null;
  return {
    userKey: entry.slice(0, sepIdx),
    episodeId: entry.slice(sepIdx + 1),
  };
}

export async function recordProgressInRedis(
  payload: ProgressRecordPayload,
  options?: Pick<
    ProgressQueueRedisOptions,
    "redisOverride" | "nowMs" | "timeoutMs" | "requireRedis"
  >,
): Promise<{ accepted: boolean; storage?: "redis" | "memory" }> {
  const { userKey, episodeId, position, duration, event } = payload;
  const nowMs = options?.nowMs ?? Date.now();
  const parsedUpdatedMs = payload.updated_at ? Date.parse(payload.updated_at) : NaN;
  const effectiveUpdatedMs = Number.isFinite(parsedUpdatedMs) ? parsedUpdatedMs : nowMs;
  const nowIso = new Date(effectiveUpdatedMs).toISOString();
  const rlKey = `prog:rl:${userKey}:${episodeId}`;
  const hashKey = `prog:${userKey}:${episodeId}`;
  const queueVal = `${userKey}|${episodeId}`;
  const access = resolveProgressRedisAccess(options?.redisOverride);

  if (access.kind !== "unconfigured") {
    try {
      const res = await runProgressRedisCall(
        access,
        "mutation",
        "recordProgressInRedis",
        (client) =>
          client.eval<string[], number>(
            RECORD_PROGRESS_SCRIPT,
            [rlKey, hashKey, PROGRESS_DIRTY_SET_KEY],
            [
              "5",
              String(position),
              String(duration),
              event,
              nowIso,
              String(PROGRESS_TTL_SEC),
              queueVal,
            ],
          ),
        options?.timeoutMs,
      );
      return { accepted: Number(res) === 1, storage: "redis" };
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.error(
        "[redis] Falha ao gravar progresso no Redis configurado:",
        errorMessage,
      );
      throw err;
    }
  }

  if (isProgressRedisRequired(options?.requireRedis)) {
    throw new ProgressRedisUnavailableError(
      "Redis obrigatório para persistência da fila de progresso não está configurado.",
    );
  }

  const existingMem = inMemoryProgressStore.get(hashKey);
  if (existingMem?.updated_at) {
    const existingMs = Date.parse(existingMem.updated_at);
    if (Number.isFinite(existingMs) && effectiveUpdatedMs < existingMs) {
      return { accepted: false, storage: "memory" };
    }
  }

  const rlMemKey = `${userKey}|${episodeId}`;
  const lastTime = inMemoryRateLimit.get(rlMemKey);
  if (event === "interval" && lastTime !== undefined && nowMs - lastTime < 5000) {
    return { accepted: false, storage: "memory" };
  }
  inMemoryRateLimit.set(rlMemKey, nowMs);
  inMemoryProgressStore.set(hashKey, {
    position: String(position),
    duration: String(duration),
    event,
    updated_at: nowIso,
  });
  inMemoryDirtySet.add(queueVal);
  return { accepted: true, storage: "memory" };
}

export async function getProgressEntryWithTimestampFromRedis(
  userKey: string,
  episodeId: string,
  options?: Pick<ProgressQueueRedisOptions, "redisOverride" | "timeoutMs">,
): Promise<{ position: number; duration: number; updated_at: string | null } | null> {
  const hashKey = `prog:${userKey}:${episodeId}`;
  let access: ProgressRedisAccess;
  try {
    access = resolveProgressRedisAccess(options?.redisOverride);
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Falha de configuração ao ler progresso do Redis:", errorMessage);
    return null;
  }

  if (access.kind !== "unconfigured") {
    try {
      const data = await runProgressRedisCall(
        access,
        "read",
        "getProgressFromRedis",
        (client) => client.hgetall<Record<string, string>>(hashKey),
        options?.timeoutMs,
      );
      if (data && data.position !== undefined) {
        return {
          position: Math.max(0, parseInt(String(data.position), 10) || 0),
          duration: Math.max(0, parseInt(String(data.duration), 10) || 0),
          updated_at:
            typeof data.updated_at === "string" && data.updated_at.trim()
              ? data.updated_at.trim()
              : null,
        };
      }
      return null;
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.warn("[redis] Falha ao ler progresso do Redis:", errorMessage);
      return null;
    }
  }

  const mem = inMemoryProgressStore.get(hashKey);
  if (mem && mem.position) {
    return {
      position: Math.max(0, parseInt(mem.position, 10) || 0),
      duration: Math.max(0, parseInt(mem.duration, 10) || 0),
      updated_at:
        typeof mem.updated_at === "string" && mem.updated_at.trim()
          ? mem.updated_at.trim()
          : null,
    };
  }
  return null;
}

export async function getProgressFromRedis(
  userKey: string,
  episodeId: string,
  options?: Pick<ProgressQueueRedisOptions, "redisOverride" | "timeoutMs">,
): Promise<{ position: number; duration: number } | null> {
  const entry = await getProgressEntryWithTimestampFromRedis(
    userKey,
    episodeId,
    options,
  );
  if (!entry) return null;
  return {
    position: entry.position,
    duration: entry.duration,
  };
}

export async function recoverExpiredProgressLeases(
  options?: Pick<
    ProgressQueueRedisOptions,
    "redisOverride" | "nowMs" | "timeoutMs" | "requireRedis"
  >,
): Promise<ProgressLeaseRecoveryResult> {
  if (typeof window !== "undefined") {
    return {
      ok: true,
      recoveredBatches: 0,
      recoveredItems: 0,
      inconsistencies: [],
      batches: [],
    };
  }

  const now = options?.nowMs ?? Date.now();
  const access = resolveProgressRedisAccess(options?.redisOverride);

  if (access.kind !== "unconfigured") {
    try {
      const raw = await runProgressRedisCall(
        access,
        "mutation",
        "recoverExpiredProgressLeases",
        (client) =>
          client.eval<string[], unknown[]>(
            RECOVER_EXPIRED_LEASES_SCRIPT,
            [PROGRESS_LEASES_KEY, PROGRESS_DIRTY_SET_KEY],
            [String(now), PROGRESS_PROC_KEY_PREFIX],
          ),
        options?.timeoutMs,
      );

      if (!Array.isArray(raw)) {
        const message =
          "Resposta inesperada do script Lua de recuperação de leases de progresso.";
        console.error("[redis]", message);
        return {
          ok: false,
          recoveredBatches: 0,
          recoveredItems: 0,
          inconsistencies: [],
          batches: [],
          error: message,
        };
      }

      const batches: ProgressLeaseRecoveryBatchReport[] = [];
      const inconsistencies: ProgressLeaseRecoveryBatchReport[] = [];
      let recoveredItems = 0;

      for (let i = 0; i + 2 < raw.length; i += 3) {
        const batchId = String(raw[i] ?? "");
        const statusRaw = String(raw[i + 1] ?? "recovered");
        const status: ProgressLeaseRecoveryBatchReport["status"] =
          statusRaw === "missing_list" || statusRaw === "empty_list"
            ? statusRaw
            : "recovered";
        const recoveredCount = Math.max(0, Number(raw[i + 2]) || 0);

        const report: ProgressLeaseRecoveryBatchReport = {
          batchId,
          status,
          recoveredCount,
        };
        batches.push(report);
        recoveredItems += recoveredCount;

        if (status !== "recovered") {
          inconsistencies.push(report);
          console.warn(
            `[redis] Inconsistência detectada ao recuperar lote expirado (${status}):`,
            { batchId, procKey: `${PROGRESS_PROC_KEY_PREFIX}${batchId}`, status },
          );
        }
      }

      return {
        ok: true,
        recoveredBatches: batches.length,
        recoveredItems,
        inconsistencies,
        batches,
      };
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.error(
        "[redis] Falha ao recuperar leases expirados da fila de progresso (leases preservados):",
        errorMessage,
      );
      return {
        ok: false,
        recoveredBatches: 0,
        recoveredItems: 0,
        inconsistencies: [],
        batches: [],
        error: errorMessage,
      };
    }
  }

  if (isProgressRedisRequired(options?.requireRedis)) {
    throw new ProgressRedisUnavailableError(
      "Redis obrigatório para recuperação de leases da fila de progresso não está configurado.",
    );
  }

  const batches: ProgressLeaseRecoveryBatchReport[] = [];
  const inconsistencies: ProgressLeaseRecoveryBatchReport[] = [];
  let recoveredItems = 0;

  for (const [batchId, entry] of Array.from(inMemoryProcessingMap.entries())) {
    if (entry.expiresAt > now) continue;
    const validItems = entry.items.filter((m) => typeof m === "string" && m.length > 0);
    for (const item of validItems) {
      inMemoryDirtySet.add(item);
    }
    inMemoryProcessingMap.delete(batchId);
    const status: ProgressLeaseRecoveryBatchReport["status"] =
      validItems.length === 0 ? "empty_list" : "recovered";
    const report: ProgressLeaseRecoveryBatchReport = {
      batchId,
      status,
      recoveredCount: validItems.length,
    };
    batches.push(report);
    recoveredItems += validItems.length;
    if (status !== "recovered") {
      inconsistencies.push(report);
      console.warn(
        `[redis] Inconsistência detectada ao recuperar lote em memória (${status}):`,
        { batchId },
      );
    }
  }

  return {
    ok: true,
    recoveredBatches: batches.length,
    recoveredItems,
    inconsistencies,
    batches,
  };
}

export async function drainProgressFromQueue(
  limit = 500,
  options?: ProgressQueueRedisOptions,
): Promise<DrainProgressResult> {
  if (typeof window !== "undefined") {
    return { batchId: "client", items: [], hasProcessingBatch: false };
  }

  const safeLimit = Math.min(Math.max(1, Math.floor(limit)), 500);
  const now = options?.nowMs ?? Date.now();
  const leaseTtlMs = Math.max(
    1_000,
    Math.floor(options?.leaseTtlMs ?? PROGRESS_LEASE_TTL_MS),
  );
  const batchId = options?.batchId?.trim() || generateProgressBatchId(now);
  const procKey = `${PROGRESS_PROC_KEY_PREFIX}${batchId}`;
  const rawItems: string[] = [];
  const access = resolveProgressRedisAccess(options?.redisOverride);
  let recovery: ProgressLeaseRecoveryResult | undefined;
  let hasProcessingBatch = false;

  if (access.kind !== "unconfigured") {
    // 1. Recuperar atomicamente lotes abandonados cujos leases expiraram
    recovery = await recoverExpiredProgressLeases({
      redisOverride: options?.redisOverride,
      nowMs: now,
      timeoutMs: options?.timeoutMs,
    });
    if (!recovery.ok) {
      throw new Error(
        recovery.error || "Redis indisponível durante recuperação da fila de progresso",
      );
    }

    // 1.5 Migrar eventual fila legada prog:queue atomicamente para prog:dirty antes do dreno
    try {
      await runProgressRedisCall(
        access,
        "mutation",
        "drainProgressFromQueue.migrateLegacy",
        (client) =>
          client.eval<string[], number>(
            MIGRATE_LEGACY_PROGRESS_QUEUE_SCRIPT,
            [LEGACY_PROGRESS_QUEUE_KEY, PROGRESS_DIRTY_SET_KEY],
            [String(safeLimit)],
          ),
        options?.timeoutMs,
      );
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.warn(
        "[redis] Aviso ao verificar/migrar fila legada prog:queue:",
        errorMessage,
      );
    }

    // 2. Mover lote de prog:dirty para procKey + registrar lease atomicamente via Lua (sem retry automático)
    const leaseExpiresAt = now + leaseTtlMs;
    const moved = await runProgressRedisCall(
      access,
      "mutation",
      "drainProgressFromQueue.evalDrain",
      (client) =>
        client.eval<string[], string[]>(
          DRAIN_TO_PROCESSING_SCRIPT,
          [PROGRESS_DIRTY_SET_KEY, procKey, PROGRESS_LEASES_KEY],
          [String(safeLimit), batchId, String(leaseExpiresAt)],
        ),
      options?.timeoutMs,
    );

    if (Array.isArray(moved)) {
      for (const item of moved) {
        if (typeof item === "string" && item) rawItems.push(item);
      }
    }

    hasProcessingBatch = rawItems.length > 0;
  } else {
    if (isProgressRedisRequired(options?.requireRedis)) {
      throw new ProgressRedisUnavailableError(
        "Redis obrigatório para dreno da fila de progresso não está configurado.",
      );
    }

    // Fallback em memória (somente quando Redis não está configurado e não é obrigatório)
    recovery = await recoverExpiredProgressLeases({
      redisOverride: null,
      nowMs: now,
      requireRedis: false,
    });
    for (const item of inMemoryDirtySet) {
      if (rawItems.length >= safeLimit) break;
      rawItems.push(item);
      inMemoryDirtySet.delete(item);
    }
    if (rawItems.length > 0) {
      inMemoryProcessingMap.set(batchId, {
        items: [...rawItems],
        expiresAt: now + leaseTtlMs,
      });
      hasProcessingBatch = true;
    }
  }

  if (rawItems.length === 0) {
    return {
      batchId,
      items: [],
      hasProcessingBatch: false,
      ...(recovery ? { recovery } : {}),
    };
  }

  // Deduplica mantendo a ocorrência mais recente do lote
  const orderedUniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (let i = rawItems.length - 1; i >= 0; i--) {
    const key = rawItems[i];
    if (!seen.has(key)) {
      seen.add(key);
      orderedUniqueKeys.push(key);
    }
  }
  orderedUniqueKeys.reverse();

  const parsedEntries: Array<{
    raw: string;
    userKey: string;
    episodeId: string;
    hashKey: string;
  }> = [];
  const malformedEntries: string[] = [];

  for (const item of orderedUniqueKeys) {
    const split = splitProgressQueueEntry(item);
    if (!split) {
      malformedEntries.push(item);
      console.warn(
        "[redis] Entrada malformada encontrada na fila de progresso durante o dreno:",
        { batchId, entry: item },
      );
      continue;
    }
    parsedEntries.push({
      raw: item,
      userKey: split.userKey,
      episodeId: split.episodeId,
      hashKey: `prog:${split.userKey}:${split.episodeId}`,
    });
  }

  if (parsedEntries.length === 0) {
    return {
      batchId,
      items: [],
      hasProcessingBatch,
      ...(malformedEntries.length > 0 ? { malformedEntries } : {}),
      ...(recovery ? { recovery } : {}),
    };
  }

  const dedupedMap = new Map<string, DrainedProgressItem>();
  const missingHashes: string[] = [];

  if (access.kind !== "unconfigured") {
    try {
      const results = await runProgressRedisCall(
        access,
        "read",
        "drainProgressFromQueue.hgetallBatch",
        (client) => {
          const pipe = client.pipeline();
          for (const entry of parsedEntries) {
            pipe.hgetall<Record<string, string>>(entry.hashKey);
          }
          return pipe.exec<Array<Record<string, string> | null>>();
        },
        options?.timeoutMs,
      );

      for (let i = 0; i < parsedEntries.length; i++) {
        const entry = parsedEntries[i];
        const data = results[i];
        if (!data || data.position === undefined) {
          missingHashes.push(entry.raw);
          console.warn(
            "[redis] Hash de progresso inexistente ou expirado durante o dreno:",
            { batchId, entry: entry.raw, hashKey: entry.hashKey },
          );
          continue;
        }
        const position = Math.max(0, parseInt(String(data.position), 10) || 0);
        const duration = Math.max(0, parseInt(String(data.duration), 10) || 0);
        const updated_at =
          typeof data.updated_at === "string" && data.updated_at
            ? data.updated_at
            : new Date(now).toISOString();

        const existing = dedupedMap.get(entry.raw);
        if (!existing || existing.updated_at < updated_at) {
          dedupedMap.set(entry.raw, {
            userKey: entry.userKey,
            episodeId: entry.episodeId,
            position,
            duration,
            updated_at,
          });
        }
      }
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.error("[redis] Falha ao ler hashes de progresso no dreno:", errorMessage);
      // Tenta devolver imediatamente para prog:dirty; se o Redis estiver fora,
      // procKey e o lease continuam intactos para recuperação posterior.
      await requeueProgressItems([], batchId, {
        redisOverride: options?.redisOverride,
        nowMs: now,
        timeoutMs: options?.timeoutMs,
      }).catch(() => {});
      throw err;
    }
  } else {
    for (const entry of parsedEntries) {
      const data = inMemoryProgressStore.get(entry.hashKey) ?? null;
      if (!data || data.position === undefined) {
        missingHashes.push(entry.raw);
        console.warn(
          "[redis] Hash de progresso em memória inexistente durante o dreno:",
          { batchId, entry: entry.raw, hashKey: entry.hashKey },
        );
        continue;
      }
      const position = Math.max(0, parseInt(data.position, 10) || 0);
      const duration = Math.max(0, parseInt(data.duration, 10) || 0);
      const updated_at = data.updated_at || new Date(now).toISOString();
      dedupedMap.set(entry.raw, {
        userKey: entry.userKey,
        episodeId: entry.episodeId,
        position,
        duration,
        updated_at,
      });
    }
  }

  return {
    batchId,
    items: Array.from(dedupedMap.values()),
    hasProcessingBatch,
    ...(missingHashes.length > 0 ? { missingHashes } : {}),
    ...(malformedEntries.length > 0 ? { malformedEntries } : {}),
    ...(recovery ? { recovery } : {}),
  };
}

export async function ackDrainedProgress(
  batchId: string,
  options?: Pick<
    ProgressQueueRedisOptions,
    "redisOverride" | "nowMs" | "timeoutMs" | "requireRedis"
  >,
): Promise<AckDrainedProgressResult> {
  if (!batchId || batchId === "client") {
    return { acked: false, reason: "invalid_batch" };
  }

  const now = options?.nowMs ?? Date.now();
  const access = resolveProgressRedisAccess(options?.redisOverride);

  if (access.kind !== "unconfigured") {
    try {
      const procKey = `${PROGRESS_PROC_KEY_PREFIX}${batchId}`;
      const res = await runProgressRedisCall(
        access,
        "mutation",
        "ackDrainedProgress",
        (client) =>
          client.eval<string[], unknown[]>(
            ACK_DRAINED_PROGRESS_SCRIPT,
            [PROGRESS_LEASES_KEY, procKey],
            [batchId, String(now)],
          ),
        options?.timeoutMs,
      );

      if (Array.isArray(res) && res[0] === "acked") {
        const deletedList = Number(res[1]) || 0;
        const removedLease = Number(res[2]) || 0;
        if (deletedList === 0) {
          console.warn(
            "[redis] ACK concluído, porém a lista de processamento já estava ausente:",
            { batchId, procKey },
          );
        }
        return {
          acked: true,
          reason: "ok",
          deletedList,
          removedLease,
        };
      }

      const rejectReason =
        Array.isArray(res) && res[1] === "expired_lease"
          ? "expired_lease"
          : "missing_lease";
      console.warn("[redis] ACK de lote de progresso rejeitado:", {
        batchId,
        reason: rejectReason,
      });
      return {
        acked: false,
        reason: rejectReason,
      };
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.warn(
        "[redis] Falha ao confirmar lote de progresso (ack):",
        errorMessage,
      );
      return { acked: false, reason: "redis_error" };
    }
  }

  if (isProgressRedisRequired(options?.requireRedis)) {
    throw new ProgressRedisUnavailableError(
      "Redis obrigatório para confirmação de lote (ACK) da fila de progresso não está configurado.",
    );
  }

  const memBatch = inMemoryProcessingMap.get(batchId);
  if (!memBatch) {
    console.warn("[redis] ACK em memória rejeitado (lease ausente):", {
      batchId,
    });
    return { acked: false, reason: "missing_lease" };
  }
  if (memBatch.expiresAt <= now) {
    console.warn("[redis] ACK em memória rejeitado (lease expirado):", {
      batchId,
    });
    return { acked: false, reason: "expired_lease" };
  }
  inMemoryProcessingMap.delete(batchId);
  return { acked: true, reason: "ok", deletedList: 1, removedLease: 1 };
}

export async function requeueProgressItems(
  items: Array<{ userKey: string; episodeId: string }>,
  batchId?: string,
  options?: Pick<
    ProgressQueueRedisOptions,
    "redisOverride" | "nowMs" | "timeoutMs" | "requireRedis"
  >,
): Promise<RequeueProgressResult> {
  const serializedItems = Array.from(
    new Set(
      items
        .map((item) =>
          item.userKey && item.episodeId
            ? `${item.userKey}|${item.episodeId}`
            : "",
        )
        .filter(Boolean),
    ),
  );
  const access = resolveProgressRedisAccess(options?.redisOverride);

  if (access.kind !== "unconfigured") {
    try {
      if (batchId && batchId !== "client") {
        const procKey = `${PROGRESS_PROC_KEY_PREFIX}${batchId}`;
        const res = await runProgressRedisCall(
          access,
          "mutation",
          "requeueProgressItems.atomicBatch",
          (client) =>
            client.eval<string[], unknown[]>(
              REQUEUE_PROGRESS_BATCH_SCRIPT,
              [PROGRESS_LEASES_KEY, procKey, PROGRESS_DIRTY_SET_KEY],
              [batchId, ...serializedItems],
            ),
          options?.timeoutMs,
        );
        if (Array.isArray(res) && res[0] === "requeued") {
          return {
            requeued: true,
            count: Number(res[1]) || 0,
            reason: "ok",
          };
        }
        console.warn("[redis] Re-enfileiramento de lote rejeitado:", {
          batchId,
          reason: Array.isArray(res) ? res[1] : "unknown",
        });
        return { requeued: false, count: 0, reason: "missing_lease" };
      }

      if (serializedItems.length === 0) {
        return { requeued: false, count: 0, reason: "empty" };
      }
      await runProgressRedisCall(
        access,
        "mutation",
        "requeueProgressItems",
        (client) => {
          const pipe = client.pipeline();
          for (const entry of serializedItems) {
            pipe.sadd(PROGRESS_DIRTY_SET_KEY, entry);
          }
          return pipe.exec();
        },
        options?.timeoutMs,
      );
      return { requeued: true, count: serializedItems.length, reason: "ok" };
    } catch (err) {
      const { errorMessage } = sanitizeRedisErrorMessage(err);
      console.warn(
        "[redis] Falha ao re-enfileirar itens de progresso:",
        errorMessage,
      );
      return { requeued: false, count: 0, reason: "redis_error" };
    }
  }

  if (isProgressRedisRequired(options?.requireRedis)) {
    throw new ProgressRedisUnavailableError(
      "Redis obrigatório para re-enfileiramento da fila de progresso não está configurado.",
    );
  }

  if (batchId && batchId !== "client") {
    const memBatch = inMemoryProcessingMap.get(batchId);
    if (!memBatch) {
      return { requeued: false, count: 0, reason: "missing_lease" };
    }
    const merged = new Set([...memBatch.items, ...serializedItems]);
    for (const entry of merged) {
      inMemoryDirtySet.add(entry);
    }
    inMemoryProcessingMap.delete(batchId);
    return { requeued: true, count: merged.size, reason: "ok" };
  }

  if (serializedItems.length === 0) {
    return { requeued: false, count: 0, reason: "empty" };
  }
  for (const entry of serializedItems) {
    inMemoryDirtySet.add(entry);
  }
  return { requeued: true, count: serializedItems.length, reason: "ok" };
}

export async function cleanupDrainedProgressHashes(
  _drained: Array<{ userKey: string; episodeId: string; updated_at: string }>,
): Promise<void> {
  // Otimização Etapa 2.1: Preserva os hashes no Redis até o TTL natural de 7 dias expirar,
  // mantendo o cache de leitura para retomada imediata sem consultar o Neon.
}

/* ============================================================================
 * CALENDÁRIO SEMANAL E DO DIA: Cache e Invalidação com Shared Generation Counter
 * Chaves:
 *   - hikari:calendar:gen:v1 (contador atômico de geração)
 *   - hikari:calendar:week:v1:<weekKey> (dados da semana serializados com geração)
 *   - hikari:calendar:today:v1:<dayKey> (programação de hoje serializada com geração)
 * ============================================================================ */

const CALENDAR_WEEK_REDIS_KEY_PREFIX = "hikari:calendar:week:v1:";
const CALENDAR_TODAY_REDIS_KEY_PREFIX = "hikari:calendar:today:v1:";
export const CALENDAR_GEN_KEY = "hikari:calendar:gen:v1";
const CALENDAR_REDIS_TTL_SEC = 1800; // 30 minutos
const CALENDAR_TODAY_REDIS_TTL_SEC = 900; // 15 minutos

export async function getRedisCalendarGen(): Promise<string> {
  const client = getRedisPublic3Client();
  if (!client || typeof window !== "undefined") return "0";
  try {
    const gen = await withRedisTimeout(
      client.get<string | number>(CALENDAR_GEN_KEY),
      "getRedisCalendarGen",
    );
    return gen !== null && gen !== undefined ? String(gen) : "0";
  } catch (err) {
    console.warn("[redis] Falha ao ler geração do calendário:", err instanceof Error ? err.message : err);
    return "0";
  }
}

function unwrapCalendarGenEnvelope<T>(cached: unknown, curGen: string): T | null {
  if (!cached) return null;

  let envelope: { gen?: string; data?: T } | null = null;
  if (typeof cached === "string") {
    try {
      envelope = JSON.parse(cached);
    } catch {
      return null;
    }
  } else if (typeof cached === "object" && cached !== null) {
    envelope = cached as { gen?: string; data?: T };
  }

  if (envelope && envelope.gen === curGen && envelope.data !== undefined && envelope.data !== null) {
    return envelope.data;
  }
  return null;
}

export async function getRedisCalendarScheduleWithFence<T = unknown>(
  weekKey: string,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<T>> {
  if (!weekKey) return { status: "unavailable", data: null, gens: null };
  const key = `${CALENDAR_WEEK_REDIS_KEY_PREFIX}${weekKey}:v2`;
  return getRedisConventionalEnvelopeWithFence<T>(
    key,
    [CALENDAR_GEN_KEY, CATALOG_INDEX_GEN_KEY, PUBLIC_VISIBILITY_GEN_KEY],
    (val): val is T => val !== null && val !== undefined,
    {
      cooldownState: calendarRedisCooldownState,
      ...options,
      clientRole: "public_3",
    },
  );
}

export async function setRedisCalendarScheduleWithFence<T = unknown>(
  weekKey: string,
  data: T,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  if (!weekKey || data === undefined || data === null) return "skipped";
  const key = `${CALENDAR_WEEK_REDIS_KEY_PREFIX}${weekKey}:v2`;
  return setRedisConventionalEnvelopeWithFence<T>(
    key,
    [CALENDAR_GEN_KEY, CATALOG_INDEX_GEN_KEY, PUBLIC_VISIBILITY_GEN_KEY],
    data,
    CALENDAR_REDIS_TTL_SEC,
    expectedGens,
    (val): val is T => val !== null && val !== undefined,
    {
      cooldownState: calendarRedisCooldownState,
      ...options,
      clientRole: "public_3",
    },
  );
}

export async function getRedisCalendarTodayWithFence<T = unknown>(
  dayKey: string,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<T>> {
  if (!dayKey) return { status: "unavailable", data: null, gens: null };
  const key = `${CALENDAR_TODAY_REDIS_KEY_PREFIX}${dayKey}:v2`;
  return getRedisConventionalEnvelopeWithFence<T>(
    key,
    [CALENDAR_GEN_KEY, CATALOG_INDEX_GEN_KEY, PUBLIC_VISIBILITY_GEN_KEY],
    (val): val is T => val !== null && val !== undefined,
    {
      cooldownState: calendarRedisCooldownState,
      ...options,
      clientRole: "public_3",
    },
  );
}

export async function setRedisCalendarTodayWithFence<T = unknown>(
  dayKey: string,
  data: T,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  if (!dayKey || data === undefined || data === null) return "skipped";
  const key = `${CALENDAR_TODAY_REDIS_KEY_PREFIX}${dayKey}:v2`;
  return setRedisConventionalEnvelopeWithFence<T>(
    key,
    [CALENDAR_GEN_KEY, CATALOG_INDEX_GEN_KEY, PUBLIC_VISIBILITY_GEN_KEY],
    data,
    CALENDAR_TODAY_REDIS_TTL_SEC,
    expectedGens,
    (val): val is T => val !== null && val !== undefined,
    {
      cooldownState: calendarRedisCooldownState,
      ...options,
      clientRole: "public_3",
    },
  );
}

export async function getRedisCalendarSchedule<T = unknown>(weekKey: string): Promise<T | null> {
  const client = getRedisPublic3Client();
  if (!client || typeof window !== "undefined" || !weekKey) return null;
  const fenced = await getRedisCalendarScheduleWithFence<T>(weekKey);
  if (fenced.status === "hit") return fenced.data;
  const key = `${CALENDAR_WEEK_REDIS_KEY_PREFIX}${weekKey}`;
  try {
    const pipe = client.pipeline();
    pipe.get<string | number>(CALENDAR_GEN_KEY);
    pipe.get<{ gen: string; data: T } | string>(key);
    const results = await withRedisTimeout(
      pipe.exec<[string | number | null, unknown]>(),
      "getRedisCalendarSchedule",
    );

    const curGen = results[0] !== null && results[0] !== undefined ? String(results[0]) : "0";
    return unwrapCalendarGenEnvelope<T>(results[1], curGen);
  } catch (err) {
    console.warn("[redis] Falha ao buscar calendário no Redis:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisCalendarSchedule<T = unknown>(weekKey: string, data: T): Promise<void> {
  const client = getRedisPublic3Client();
  if (!client || typeof window !== "undefined" || !weekKey || data === undefined || data === null) return;
  const key = `${CALENDAR_WEEK_REDIS_KEY_PREFIX}${weekKey}`;
  try {
    const curGen = await getRedisCalendarGen();
    const payload = JSON.stringify({ gen: curGen, data });
    await withRedisTimeout(
      client.set(key, payload, { ex: CALENDAR_REDIS_TTL_SEC }),
      "setRedisCalendarSchedule",
    );
  } catch (err) {
    console.warn("[redis] Falha ao salvar calendário no Redis:", err instanceof Error ? err.message : err);
  }
}

export async function getRedisCalendarToday<T = unknown>(dayKey: string): Promise<T | null> {
  const client = getRedisPublic3Client();
  if (!client || typeof window !== "undefined" || !dayKey) return null;
  const fenced = await getRedisCalendarTodayWithFence<T>(dayKey);
  if (fenced.status === "hit") return fenced.data;
  const key = `${CALENDAR_TODAY_REDIS_KEY_PREFIX}${dayKey}`;
  try {
    const pipe = client.pipeline();
    pipe.get<string | number>(CALENDAR_GEN_KEY);
    pipe.get<{ gen: string; data: T } | string>(key);
    const results = await withRedisTimeout(
      pipe.exec<[string | number | null, unknown]>(),
      "getRedisCalendarToday",
    );

    const curGen = results[0] !== null && results[0] !== undefined ? String(results[0]) : "0";
    return unwrapCalendarGenEnvelope<T>(results[1], curGen);
  } catch (err) {
    console.warn("[redis] Falha ao buscar programação de hoje no Redis:", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisCalendarToday<T = unknown>(dayKey: string, data: T): Promise<void> {
  const client = getRedisPublic3Client();
  if (!client || typeof window !== "undefined" || !dayKey || data === undefined || data === null) return;
  const key = `${CALENDAR_TODAY_REDIS_KEY_PREFIX}${dayKey}`;
  try {
    const curGen = await getRedisCalendarGen();
    const payload = JSON.stringify({ gen: curGen, data });
    await withRedisTimeout(
      client.set(key, payload, { ex: CALENDAR_TODAY_REDIS_TTL_SEC }),
      "setRedisCalendarToday",
    );
  } catch (err) {
    console.warn("[redis] Falha ao salvar programação de hoje no Redis:", err instanceof Error ? err.message : err);
  }
}

export type CalendarRedisInvalidationClient = {
  incr?: (key: string) => Promise<unknown>;
  del?: (...keys: string[]) => Promise<unknown>;
  eval?: <TArgs extends unknown[], TResult>(
    script: string,
    keys: string[],
    args: TArgs,
  ) => Promise<TResult>;
};

export async function invalidateRedisCalendar(
  redisOverride?: CalendarRedisInvalidationClient | null,
): Promise<RedisInvalidationResult> {
  if (typeof window !== "undefined") return { ok: true, skipped: true };
  const client: CalendarRedisInvalidationClient | null =
    redisOverride !== undefined ? redisOverride : getRedisPublic3Client();
  if (!client) return { ok: true, skipped: true };

  try {
    if (typeof client.incr === "function") {
      await withRedisTimeout(
        client.incr(CALENDAR_GEN_KEY),
        "invalidateRedisCalendar",
      );
    } else if (typeof client.eval === "function") {
      await withRedisTimeout(
        client.eval<never[], unknown>(
          INCR_GLOBAL_GEN_SCRIPT,
          [CALENDAR_GEN_KEY],
          [],
        ),
        "invalidateRedisCalendar.eval",
      );
    } else {
      return { ok: true, skipped: true };
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn(
      "[redis] Falha ao invalidar cache do calendário:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

/* ============================================================================
 * CRÉDITOS E EPISÓDIOS EXTERNOS (ELENCO/STAFF E EPISÓDIOS JIKAN)
 * Chaves versionadas e isoladas por anime com fence atômico de geração:
 *   - hikari:catalog:credits:v1:<scopeKey> (TTL 7200s = 2h)
 *   - hikari:catalog:credits:gen:global:v1
 *   - hikari:catalog:credits:gen:id:v1:<id>
 *   - hikari:catalog:jikan-episodes:v1:<malId> (TTL 1800s = 30m)
 *   - hikari:catalog:jikan-episodes:gen:global:v1
 *   - hikari:catalog:jikan-episodes:gen:id:v1:<id>
 * ============================================================================ */

export type RedisEvalClient = Pick<Redis, "eval" | "del">;

export const CREDITS_REDIS_KEY_PREFIX = "hikari:catalog:credits:v1:";
export const CREDITS_GLOBAL_GEN_KEY = "hikari:catalog:credits:gen:global:v1";
export const CREDITS_ID_GEN_PREFIX = "hikari:catalog:credits:gen:id:v1:";
export const CREDITS_REDIS_TTL_SEC = 7200; // 2 horas (alinhado ao domínio credits)

export const JIKAN_EPISODES_REDIS_KEY_PREFIX = "hikari:catalog:jikan-episodes:v1:";
export const JIKAN_EPISODES_GLOBAL_GEN_KEY = "hikari:catalog:jikan-episodes:gen:global:v1";
export const JIKAN_EPISODES_ID_GEN_PREFIX = "hikari:catalog:jikan-episodes:gen:id:v1:";
export const JIKAN_EPISODES_REDIS_TTL_SEC = 1800; // 30 minutos

export type RedisScopedFence = {
  globalGen: string;
  idGens: Record<string, string>;
};

export type RedisCreditsReadResult = {
  status: "hit" | "miss" | "unavailable" | "failed";
  credits: AnimeCreditsResult | null;
  fence: RedisScopedFence | null;
};

export type RedisJikanEpisodesReadResult = {
  status: "hit" | "miss" | "unavailable" | "failed";
  seasons: Season[] | null;
  fence: RedisScopedFence | null;
};

export type RedisScopedWriteStatus =
  | "inserted"
  | "fenced"
  | "skipped"
  | "unavailable"
  | "failed";

type RedisScopedEnvelope<T> = {
  v: 1;
  globalGen: string;
  idGens: Record<string, string>;
  data: T;
};

const GET_ENVELOPE_OR_FENCE_SCRIPT = `
local v = redis.call("GET", KEYS[1])
local g = tostring(redis.call("GET", KEYS[2]) or "0")
local out = { v and (":" .. v) or "", ":" .. g }
for i = 3, #KEYS do
  out[#out + 1] = ":" .. tostring(redis.call("GET", KEYS[i]) or "0")
end
return out
`;

const SET_ENVELOPE_WITH_FENCE_SCRIPT = `
if #KEYS >= 2 then
  for i = 2, #KEYS do
    local currentGen = tostring(redis.call("GET", KEYS[i]) or "0")
    if currentGen ~= tostring(ARGV[i + 1]) then
      return {"fenced"}
    end
  end
end
redis.call("SET", KEYS[1], ARGV[1], "EX", tonumber(ARGV[2]))
return {"inserted"}
`;

function resolveScopedRedisClient(
  override?: RedisEvalClient | null,
  role: RedisClientRole = "public",
): RedisEvalClient | null {
  if (override !== undefined) {
    return override;
  }
  if (typeof window !== "undefined") {
    return null;
  }
  if (role === "internal") {
    return getRedisInternalClient();
  }
  if (role === "public_2") {
    return getRedisPublic2Client();
  }
  if (role === "public_3") {
    return getRedisPublic3Client();
  }
  return getRedisPublicClient();
}

function normalizeScopeText(value?: string | null): string {
  return (value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizePositiveInt(value?: number | null): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function collectCatalogInvalidationTargetIds(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
): string[] {
  const targetIds = new Set<string>();
  const addNormalizedId = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    targetIds.add(clean);
    const anilistPrefixed = /^anilist-(\d+)$/.exec(clean);
    if (anilistPrefixed) {
      targetIds.add(anilistPrefixed[1]);
    }
  };

  const cleanId = animeId?.trim();
  const anilistId = normalizePositiveInt(externalIds?.anilistId);
  if (cleanId) {
    addNormalizedId(cleanId);
    if (/^\d+$/.test(cleanId) && (anilistId === 0 || String(anilistId) === cleanId)) {
      targetIds.add(`anilist-${cleanId}`);
    }
  }
  if (anilistId > 0) {
    targetIds.add(String(anilistId));
    targetIds.add(`anilist-${anilistId}`);
  }
  const malId = normalizePositiveInt(externalIds?.malId);
  if (malId > 0) {
    targetIds.add(`mal-${malId}`);
  }
  const kitsuId = normalizePositiveInt(externalIds?.kitsuId);
  if (kitsuId > 0) {
    targetIds.add(`kitsu-${kitsuId}`);
  }
  if (Array.isArray(externalIds?.extraIds)) {
    for (const extra of externalIds.extraIds) {
      if (typeof extra === "string" && extra.trim()) {
        addNormalizedId(extra);
      } else if (typeof extra === "number" && Number.isFinite(extra) && extra > 0) {
        targetIds.add(String(Math.floor(extra)));
      }
    }
  }
  return Array.from(targetIds);
}

export function buildCreditsRedisScopeKey(input: {
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
  skipAnilist?: boolean;
  titles?: string[];
  year?: number | null;
  format?: string | null;
  animeId?: string;
}): string {
  const ani = normalizePositiveInt(input.anilistId);
  const mal = normalizePositiveInt(input.malId);
  const kit = normalizePositiveInt(input.kitsuId);
  const skip = input.skipAnilist ? 1 : 0;
  const year = normalizePositiveInt(input.year);
  const fmt = normalizeScopeText(input.format) || "-";

  const cleanTitles = (input.titles ?? [])
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const firstNorm = normalizeScopeText(cleanTitles[0] ?? "");
  const allNorm = cleanTitles.map((t) => normalizeScopeText(t)).filter(Boolean);
  const titlePart =
    allNorm.length <= 1
      ? encodeURIComponent(firstNorm).slice(0, 64) || "-"
      : `${encodeURIComponent(firstNorm).slice(0, 48)}~${fnv1aHex(allNorm.join("|"))}`;

  if (ani === 0 && mal === 0 && kit === 0) {
    const cleanAnimeId = input.animeId?.trim();
    const idSeg = cleanAnimeId ? `id-${encodeURIComponent(cleanAnimeId).slice(0, 64)}` : "local";
    return `${idSeg}:${skip}:${year}:${fmt}:${titlePart}`;
  }

  return `${ani}:${mal}:${kit}:${skip}:${year}:${fmt}:${titlePart}`;
}

export function buildCreditsRedisKey(scopeKey: string): string {
  return `${CREDITS_REDIS_KEY_PREFIX}${scopeKey.trim()}`;
}

export function buildJikanEpisodesRedisKey(malId: number): string {
  return `${JIKAN_EPISODES_REDIS_KEY_PREFIX}${Math.floor(malId)}`;
}

function buildScopedFenceArrays(
  globalGenKey: string,
  idGenPrefix: string,
  fence: RedisScopedFence,
): { keys: string[]; args: string[] } {
  const keys: string[] = [globalGenKey];
  const args: string[] = [fence.globalGen];
  for (const [fid, gen] of Object.entries(fence.idGens)) {
    const cleanFid = fid.trim();
    if (!cleanFid) continue;
    keys.push(`${idGenPrefix}${cleanFid}`);
    args.push(gen);
  }
  return { keys, args };
}

function isEnvelopeFenceValid(
  envelope: { globalGen?: unknown; idGens?: unknown },
  currentGlobalGen: string,
  currentIdGens: Record<string, string>,
): boolean {
  if (String(envelope.globalGen ?? "") !== currentGlobalGen) {
    return false;
  }
  const storedIdGens =
    envelope.idGens && typeof envelope.idGens === "object"
      ? (envelope.idGens as Record<string, unknown>)
      : {};
  for (const [fid, curGen] of Object.entries(currentIdGens)) {
    const stored = String(storedIdGens[fid] ?? "0");
    if (stored !== curGen) {
      return false;
    }
  }
  return true;
}

function isValidCreditsData(data: unknown): data is AnimeCreditsResult {
  if (!data || typeof data !== "object") return false;
  const c = data as AnimeCreditsResult;
  return (
    Array.isArray(c.studios) &&
    Array.isArray(c.characters) &&
    Array.isArray(c.staff)
  );
}

function isValidJikanEpisodesData(data: unknown): data is Season[] {
  if (!Array.isArray(data) || data.length === 0) return false;
  const first = data[0] as Season | undefined;
  return Boolean(first && Array.isArray(first.episodes) && first.episodes.length > 0);
}

export async function getRedisAnimeCreditsWithFence(
  scopeKey: string,
  aliasIds?: string[],
  redisOverride?: RedisEvalClient | null,
): Promise<RedisCreditsReadResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", credits: null, fence: null };
  }
  const cleanScope = scopeKey?.trim();
  if (!cleanScope) {
    return { status: "unavailable", credits: null, fence: null };
  }

  const fenceIds = Array.from(
    new Set((aliasIds ?? []).map((v) => v.trim()).filter(Boolean)),
  );
  const valueKey = buildCreditsRedisKey(cleanScope);
  const keys = [
    valueKey,
    CREDITS_GLOBAL_GEN_KEY,
    ...fenceIds.map((fid) => `${CREDITS_ID_GEN_PREFIX}${fid}`),
  ];

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(GET_ENVELOPE_OR_FENCE_SCRIPT, keys, []),
      "getRedisAnimeCreditsWithFence",
    );
    if (!Array.isArray(res) || res.length !== 2 + fenceIds.length) {
      return { status: "failed", credits: null, fence: null };
    }

    const globalGen = extractGenToken(res[1]);
    if (!globalGen) {
      return { status: "failed", credits: null, fence: null };
    }

    const idGens: Record<string, string> = {};
    for (let i = 0; i < fenceIds.length; i++) {
      const token = extractGenToken(res[i + 2]);
      if (!token) {
        return { status: "failed", credits: null, fence: null };
      }
      idGens[fenceIds[i]] = token;
    }

    const fence: RedisScopedFence = { globalGen, idGens };
    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as RedisScopedEnvelope<AnimeCreditsResult>;
        if (
          parsed &&
          parsed.v === 1 &&
          isEnvelopeFenceValid(parsed, globalGen, idGens) &&
          isValidCreditsData(parsed.data)
        ) {
          return { status: "hit", credits: parsed.data, fence };
        }
      } catch {
        // Envelope inválido: trata como miss para rebuscar e sobrescrever
      }
    }

    return { status: "miss", credits: null, fence };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar créditos do anime no Redis (fail-open para upstream):",
      err instanceof Error ? err.message : err,
    );
    return { status: "failed", credits: null, fence: null };
  }
}

export async function setRedisAnimeCredits(
  scopeKey: string,
  credits: AnimeCreditsResult,
  fence?: RedisScopedFence | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  const cleanScope = scopeKey?.trim();
  if (!cleanScope || !isValidCreditsData(credits)) {
    return "skipped";
  }
  if (fence === null) {
    return "failed";
  }

  const activeFence: RedisScopedFence = fence ?? { globalGen: "0", idGens: {} };
  const envelope: RedisScopedEnvelope<AnimeCreditsResult> = {
    v: 1,
    globalGen: activeFence.globalGen,
    idGens: activeFence.idGens,
    data: credits,
  };

  const valueKey = buildCreditsRedisKey(cleanScope);
  const { keys: fenceKeys, args: fenceArgs } = buildScopedFenceArrays(
    CREDITS_GLOBAL_GEN_KEY,
    CREDITS_ID_GEN_PREFIX,
    activeFence,
  );

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [valueKey, ...fenceKeys],
        [raw, String(CREDITS_REDIS_TTL_SEC), ...fenceArgs],
      ),
      "setRedisAnimeCredits",
    );
    if (!Array.isArray(res)) return "failed";
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar créditos do anime no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisAnimeCredits(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  try {
    const idList = collectCatalogInvalidationTargetIds(animeId, externalIds);
    if (idList.length > 0) {
      const genKeys = idList.map((tid) => `${CREDITS_ID_GEN_PREFIX}${tid}`);
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          genKeys,
          [String(genKeys.length)],
        ),
        "invalidateRedisAnimeCredits.ids",
      );
    } else {
      await withRedisTimeout(
        client.eval<never[], string>(
          INCR_GLOBAL_GEN_SCRIPT,
          [CREDITS_GLOBAL_GEN_KEY],
          [],
        ),
        "invalidateRedisAnimeCredits.incrGlobalGen",
      );
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "anime_credits",
      event: "redis_failure",
      key: CREDITS_GLOBAL_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar créditos no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export async function getRedisAnimeJikanEpisodesWithFence(
  malId: number,
  aliasIds?: string[],
  redisOverride?: RedisEvalClient | null,
): Promise<RedisJikanEpisodesReadResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", seasons: null, fence: null };
  }
  const cleanMalId = normalizePositiveInt(malId);
  if (cleanMalId <= 0) {
    return { status: "unavailable", seasons: null, fence: null };
  }

  const fenceIds = Array.from(
    new Set([
      `mal-${cleanMalId}`,
      ...(aliasIds ?? []).map((v) => v.trim()).filter(Boolean),
    ]),
  );
  const valueKey = buildJikanEpisodesRedisKey(cleanMalId);
  const keys = [
    valueKey,
    JIKAN_EPISODES_GLOBAL_GEN_KEY,
    ...fenceIds.map((fid) => `${JIKAN_EPISODES_ID_GEN_PREFIX}${fid}`),
  ];

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(GET_ENVELOPE_OR_FENCE_SCRIPT, keys, []),
      "getRedisAnimeJikanEpisodesWithFence",
    );
    if (!Array.isArray(res) || res.length !== 2 + fenceIds.length) {
      return { status: "failed", seasons: null, fence: null };
    }

    const globalGen = extractGenToken(res[1]);
    if (!globalGen) {
      return { status: "failed", seasons: null, fence: null };
    }

    const idGens: Record<string, string> = {};
    for (let i = 0; i < fenceIds.length; i++) {
      const token = extractGenToken(res[i + 2]);
      if (!token) {
        return { status: "failed", seasons: null, fence: null };
      }
      idGens[fenceIds[i]] = token;
    }

    const fence: RedisScopedFence = { globalGen, idGens };
    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as RedisScopedEnvelope<Season[]>;
        if (
          parsed &&
          parsed.v === 1 &&
          isEnvelopeFenceValid(parsed, globalGen, idGens) &&
          isValidJikanEpisodesData(parsed.data)
        ) {
          return { status: "hit", seasons: parsed.data, fence };
        }
      } catch {
        // Envelope inválido: trata como miss
      }
    }

    return { status: "miss", seasons: null, fence };
  } catch (err) {
    console.warn(
      "[redis] Aviso ao buscar episódios Jikan no Redis (fail-open para upstream):",
      err instanceof Error ? err.message : err,
    );
    return { status: "failed", seasons: null, fence: null };
  }
}

export async function setRedisAnimeJikanEpisodes(
  malId: number,
  seasons: Season[],
  fence?: RedisScopedFence | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  const cleanMalId = normalizePositiveInt(malId);
  if (cleanMalId <= 0 || !isValidJikanEpisodesData(seasons)) {
    return "skipped";
  }
  if (fence === null) {
    return "failed";
  }

  const activeFence: RedisScopedFence = fence ?? { globalGen: "0", idGens: {} };
  const envelope: RedisScopedEnvelope<Season[]> = {
    v: 1,
    globalGen: activeFence.globalGen,
    idGens: activeFence.idGens,
    data: seasons,
  };

  const valueKey = buildJikanEpisodesRedisKey(cleanMalId);
  const { keys: fenceKeys, args: fenceArgs } = buildScopedFenceArrays(
    JIKAN_EPISODES_GLOBAL_GEN_KEY,
    JIKAN_EPISODES_ID_GEN_PREFIX,
    activeFence,
  );

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [valueKey, ...fenceKeys],
        [raw, String(JIKAN_EPISODES_REDIS_TTL_SEC), ...fenceArgs],
      ),
      "setRedisAnimeJikanEpisodes",
    );
    if (!Array.isArray(res)) return "failed";
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar episódios Jikan no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisAnimeJikanEpisodes(
  animeId?: string | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  try {
    const idList = collectCatalogInvalidationTargetIds(animeId, externalIds);
    if (idList.length > 0) {
      const genKeys = idList.map((tid) => `${JIKAN_EPISODES_ID_GEN_PREFIX}${tid}`);
      const directValueKeys = new Set<string>();
      const explicitMalId = normalizePositiveInt(externalIds?.malId);
      if (explicitMalId > 0) {
        directValueKeys.add(buildJikanEpisodesRedisKey(explicitMalId));
      }
      for (const tid of idList) {
        const malMatch = /^mal-(\d+)$/.exec(tid);
        if (malMatch) {
          const parsed = normalizePositiveInt(Number(malMatch[1]));
          if (parsed > 0) {
            directValueKeys.add(buildJikanEpisodesRedisKey(parsed));
          }
        }
      }
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [...genKeys, ...Array.from(directValueKeys)],
          [String(genKeys.length)],
        ),
        "invalidateRedisAnimeJikanEpisodes.ids",
      );
    } else {
      await withRedisTimeout(
        client.eval<never[], string>(
          INCR_GLOBAL_GEN_SCRIPT,
          [JIKAN_EPISODES_GLOBAL_GEN_KEY],
          [],
        ),
        "invalidateRedisAnimeJikanEpisodes.incrGlobalGen",
      );
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "anime_jikan_episodes",
      event: "redis_failure",
      key: JIKAN_EPISODES_GLOBAL_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar episódios Jikan no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

type EpisodesRamInvalidator = (ids: string[]) => void;
const episodesRamInvalidators = new Set<EpisodesRamInvalidator>();

export function registerJikanEpisodesRamInvalidator(fn: EpisodesRamInvalidator): () => void {
  episodesRamInvalidators.add(fn);
  return () => {
    episodesRamInvalidators.delete(fn);
  };
}

export function notifyJikanEpisodesRamInvalidation(ids: string[]): void {
  for (const fn of episodesRamInvalidators) {
    try {
      fn(ids);
    } catch {
      // ignore
    }
  }
}

export const HERO_BANNER_REDIS_KEY = "hikari:home:hero-banner:v2";
export const HERO_BANNER_GEN_KEY = "hikari:home:hero-banner:gen:v2";
export const HERO_BANNER_REDIS_TTL_SEC = 1200; // 20 minutos
export const HERO_BANNER_PAYLOAD_VERSION = 2 as const;

export function resolveHeroEnvironmentName(): string {
  const venv = typeof process !== "undefined" ? process.env.VERCEL_ENV?.trim().toLowerCase() : undefined;
  if (venv === "production" || venv === "preview" || venv === "development") {
    return venv;
  }
  const nodeEnv = typeof process !== "undefined" ? process.env.NODE_ENV?.trim().toLowerCase() : undefined;
  if (nodeEnv === "production") {
    return "production";
  }
  return "development";
}

export function getHeroRedisKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveHeroEnvironmentName();
  return resolveCatalogScopedRedisKey(`hikari:${env}:home:hero-banner:v4`, sourceScope);
}

export function getHeroGenKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveHeroEnvironmentName();
  return resolveCatalogScopedRedisKey(`hikari:${env}:home:hero-banner:gen:v4`, sourceScope);
}

export type HeroBannerBucket =
  | "em_alta"
  | "episodios_publicados"
  | "novidade"
  | "episodio_novo"
  | "engajamento"
  | "calendario"
  | "preenchimento";

export interface HeroBannerPoolItem {
  anime: SlimAnime;
  bucket: HeroBannerBucket;
  score: number;
  hasDistinctBanner: boolean;
  titleKey: string;
  rank: number;
  isEmAlta?: boolean;
  isCalendarToday?: boolean;
}

export interface HeroBannerPoolPayload {
  v: typeof HERO_BANNER_PAYLOAD_VERSION;
  env?: string;
  source?: RedisCatalogReadSource;
  generatedAt: number;
  items: HeroBannerPoolItem[];
}

export interface RedisHeroBannerPoolReadResult {
  status: "hit" | "miss" | "unavailable" | "failed";
  payload: HeroBannerPoolPayload | null;
  fence: string | null;
  timedOut?: boolean;
}

function isValidHeroBannerPoolPayload(
  raw: unknown,
  currentEnv?: string,
  expectedSource?: RedisCatalogReadSource,
): raw is HeroBannerPoolPayload {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<HeroBannerPoolPayload>;
  if (candidate.v !== HERO_BANNER_PAYLOAD_VERSION) {
    return false;
  }
  if (typeof candidate.env !== "string" || candidate.env.trim().length === 0) {
    return false;
  }
  if (currentEnv && candidate.env !== currentEnv) {
    return false;
  }
  if (
    expectedSource &&
    typeof candidate.source === "string" &&
    candidate.source !== expectedSource
  ) {
    return false;
  }
  if (
    expectedSource === "turso" &&
    candidate.source !== undefined &&
    candidate.source !== "turso"
  ) {
    return false;
  }
  return (
    typeof candidate.generatedAt === "number" &&
    Number.isFinite(candidate.generatedAt) &&
    Array.isArray(candidate.items) &&
    candidate.items.length > 0 &&
    candidate.items.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        Boolean(item.anime?.id) &&
        typeof item.bucket === "string",
    )
  );
}

export async function getRedisHeroBannerPoolWithFence(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisHeroBannerPoolReadResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", payload: null, fence: null };
  }

  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHeroRedisKey(currentEnv, activeSource);
  const genKey = getHeroGenKey(currentEnv, activeSource);

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_ENVELOPE_OR_FENCE_SCRIPT,
        [redisKey, genKey],
        [],
      ),
      "getRedisHeroBannerPoolWithFence",
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", payload: null, fence: null };
    }

    const globalGen = extractGenToken(res[1]);
    if (!globalGen) {
      return { status: "failed", payload: null, fence: null };
    }

    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as RedisScopedEnvelope<HeroBannerPoolPayload>;
        if (
          parsed &&
          parsed.v === 1 &&
          parsed.globalGen === globalGen &&
          isValidHeroBannerPoolPayload(parsed.data, currentEnv, activeSource)
        ) {
          return { status: "hit", payload: parsed.data, fence: globalGen };
        }
      } catch {
        // Payload inválido, legado ou de outro ambiente/origem no Redis: trata como miss para recalcular com segurança
      }
    }

    return { status: "miss", payload: null, fence: globalGen };
  } catch (err) {
    console.warn(
      `[redis] Aviso ao buscar pool do banner Hero no Redis (${activeSource}):`,
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      payload: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisHeroBannerPool(
  payload: HeroBannerPoolPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisScopedWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  if (payload.env && payload.env !== currentEnv) {
    return "skipped";
  }
  if (payload.source && payload.source !== activeSource) {
    return "skipped";
  }
  const stampedPayload: HeroBannerPoolPayload = {
    ...payload,
    env: currentEnv,
    source: activeSource,
  };
  if (!isValidHeroBannerPoolPayload(stampedPayload, currentEnv, activeSource)) {
    return "skipped";
  }
  if (fence === null) {
    return "failed";
  }

  const activeGen = fence ?? "0";
  const envelope: RedisScopedEnvelope<HeroBannerPoolPayload> = {
    v: 1,
    globalGen: activeGen,
    idGens: {},
    data: stampedPayload,
  };

  const redisKey = getHeroRedisKey(currentEnv, activeSource);
  const genKey = getHeroGenKey(currentEnv, activeSource);

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [redisKey, genKey],
        [raw, String(HERO_BANNER_REDIS_TTL_SEC), activeGen],
      ),
      "setRedisHeroBannerPool",
    );
    if (!Array.isArray(res)) return "failed";
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar pool do banner Hero no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisHeroBannerPool(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHeroRedisKey(currentEnv, activeSource);
  const genKey = getHeroGenKey(currentEnv, activeSource);

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey, redisKey],
        ["1"],
      ),
      "invalidateRedisHeroBannerPool",
    );
    emitCacheDiagnostic({
      domain: "hero_banner",
      event: "invalidation",
      key: redisKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "hero_banner",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: redisKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar pool do banner Hero no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export const HOME_TRENDING_REDIS_KEY = "hikari:home:trending:v2";
export const HOME_TRENDING_GEN_KEY = "hikari:home:trending:gen:v2";
export const HOME_TRENDING_REDIS_TTL_SEC = 720; // 12 minutos
export const HOME_TRENDING_PAYLOAD_VERSION = 3 as const;

export function resolveTrendingEnvironmentName(): string {
  return resolveHeroEnvironmentName();
}

export function getHomeTrendingRedisKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveTrendingEnvironmentName();
  return resolveCatalogScopedRedisKey(`hikari:${env}:home:trending:v3`, sourceScope);
}

export function getHomeTrendingGenKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveTrendingEnvironmentName();
  return resolveCatalogScopedRedisKey(`hikari:${env}:home:trending:gen:v3`, sourceScope);
}

export interface HomeTrendingPayload {
  v: typeof HOME_TRENDING_PAYLOAD_VERSION;
  env?: string;
  source?: RedisCatalogReadSource;
  generatedAt: number;
  items: SlimAnime[];
}

export interface RedisHomeTrendingReadResult {
  status: "hit" | "miss" | "unavailable" | "failed";
  payload: HomeTrendingPayload | null;
  fence: string | null;
  timedOut?: boolean;
}

function isValidHomeTrendingPayload(
  raw: unknown,
  currentEnv?: string,
  expectedSource?: RedisCatalogReadSource,
): raw is HomeTrendingPayload {
  if (!raw || typeof raw !== "object") return false;
  const candidate = raw as Partial<HomeTrendingPayload>;
  if (candidate.v !== HOME_TRENDING_PAYLOAD_VERSION) {
    return false;
  }
  if (typeof candidate.env !== "string" || candidate.env.trim().length === 0) {
    return false;
  }
  if (currentEnv && candidate.env !== currentEnv) {
    return false;
  }
  if (
    expectedSource &&
    typeof candidate.source === "string" &&
    candidate.source !== expectedSource
  ) {
    return false;
  }
  return (
    typeof candidate.generatedAt === "number" &&
    Number.isFinite(candidate.generatedAt) &&
    Array.isArray(candidate.items) &&
    candidate.items.length > 0 &&
    candidate.items.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof item.id === "string" &&
        item.id.trim().length > 0,
    )
  );
}

export async function getRedisHomeTrendingWithFence(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisHomeTrendingReadResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", payload: null, fence: null };
  }

  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHomeTrendingRedisKey(currentEnv, activeSource);
  const genKey = getHomeTrendingGenKey(currentEnv, activeSource);

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_ENVELOPE_OR_FENCE_SCRIPT,
        [redisKey, genKey],
        [],
      ),
      "getRedisHomeTrendingWithFence",
    );

    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", payload: null, fence: null };
    }

    const globalGen = extractGenToken(res[1]);
    if (!globalGen) {
      return { status: "failed", payload: null, fence: null };
    }

    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as RedisScopedEnvelope<HomeTrendingPayload>;
        if (
          parsed &&
          parsed.v === 1 &&
          parsed.globalGen === globalGen &&
          isValidHomeTrendingPayload(parsed.data, currentEnv, activeSource)
        ) {
          return { status: "hit", payload: parsed.data, fence: globalGen };
        }
      } catch {
        // Payload inválido, legado ou de outro ambiente/origem no Redis: trata como miss para recalcular com segurança
      }
    }

    return { status: "miss", payload: null, fence: globalGen };
  } catch (err) {
    console.warn(
      `[redis] Aviso ao buscar ranking Em Alta no Redis (${activeSource}):`,
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      payload: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisHomeTrending(
  payload: HomeTrendingPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisScopedWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return "unavailable";
  }
  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  if (payload.env && payload.env !== currentEnv) {
    return "skipped";
  }
  if (payload.source && payload.source !== activeSource) {
    return "skipped";
  }
  const stampedPayload: HomeTrendingPayload = {
    ...payload,
    env: currentEnv,
    source: activeSource,
  };
  if (!isValidHomeTrendingPayload(stampedPayload, currentEnv, activeSource)) {
    return "skipped";
  }
  if (fence === null) {
    return "failed";
  }

  const activeGen = fence ?? "0";
  const envelope: RedisScopedEnvelope<HomeTrendingPayload> = {
    v: 1,
    globalGen: activeGen,
    idGens: {},
    data: stampedPayload,
  };

  const redisKey = getHomeTrendingRedisKey(currentEnv, activeSource);
  const genKey = getHomeTrendingGenKey(currentEnv, activeSource);

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [redisKey, genKey],
        [raw, String(HOME_TRENDING_REDIS_TTL_SEC), activeGen],
      ),
      "setRedisHomeTrending",
    );
    if (!Array.isArray(res)) return "failed";
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao salvar ranking Em Alta no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisHomeTrending(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHomeTrendingRedisKey(currentEnv, activeSource);
  const genKey = getHomeTrendingGenKey(currentEnv, activeSource);

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey, redisKey],
        ["1"],
      ),
      "invalidateRedisHomeTrending",
    );
    emitCacheDiagnostic({
      domain: "home_trending",
      event: "invalidation",
      key: redisKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "home_trending",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: redisKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar ranking Em Alta no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

// =============================================================================
// Caches Separados da Home (T4.2):
// 1. Candidatos públicos do catálogo (isolados por origem neon/turso)
// 2. Sinais agregados de audiência (exclusivo Neon, sem PII)
// 3. Sinais de calendário/recorrência do dia e semana (exclusivo Neon)
// =============================================================================

export const HOME_CATALOG_CANDIDATES_REDIS_TTL_SEC = 900; // 15 minutos
export const HOME_TRENDING_AUDIENCE_SIGNALS_REDIS_TTL_SEC = 1800; // 30 minutos
export const HOME_TRENDING_COMMENT_SIGNALS_REDIS_TTL_SEC = 3600; // 60 minutos
export const HOME_CALENDAR_SIGNALS_REDIS_TTL_SEC = 1800; // 30 minutos

export interface PublicHeroEpisodeSourceCacheRow {
  number?: number | null;
  seasonNumber?: number | null;
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}

export interface PublicHeroCatalogCandidateCacheRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  banner: string | null;
  synopsis: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  trailerId: string | null;
  hidden: boolean | null;
  archivedAt?: string | null;
  score: number | null;
  popularity: number | null;
  trending: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  publishedEpisodeCount: number;
  firstEpisodePublishedAt: string | null;
  latestEpisodePublishedAt: string | null;
  ep1Sources?: PublicHeroEpisodeSourceCacheRow[] | null;
  epSources?: PublicHeroEpisodeSourceCacheRow[] | null;
}

export interface HomeHeroCatalogCandidatesPayload {
  v: 1;
  env: string;
  source: RedisCatalogReadSource;
  dayKey: string;
  generatedAt: number;
  rows: PublicHeroCatalogCandidateCacheRow[];
}

export interface PublicTrendingEpisodeSourceCacheRow {
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
}

export interface PublicTrendingCatalogCandidateCacheRow {
  id: string;
  title: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  cover: string | null;
  format: string | null;
  status: string | null;
  episodesCount: number | null;
  year: number | null;
  season: string | null;
  genres: string[] | null;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  hidden: boolean | null;
  score: number | null;
  popularity: number | null;
  trending?: number | null;
  updatedAt: string | null;
  publishedEpisodeCount: number;
  hasDubbedEpisode?: boolean | null;
  latestEpisodePublishedAt: string | null;
  epSources: PublicTrendingEpisodeSourceCacheRow[] | null;
}

export interface HomeTrendingCatalogCandidatesPayload {
  v: 1;
  env: string;
  source: RedisCatalogReadSource;
  dayKey: string;
  generatedAt: number;
  rows: PublicTrendingCatalogCandidateCacheRow[];
}

export interface SanitizedTrendingAudienceSignal {
  /** Discriminador opaco não reversível (hash SHA-256 truncado) para contagem de usuários únicos */
  u: string;
  a: string;
  p?: number;
  g?: number;
  c?: number;
}

export interface HomeTrendingAudienceSignalsPayload {
  v: 1;
  env: string;
  generatedAt: number;
  windowDays: number;
  signals: SanitizedTrendingAudienceSignal[];
}

export interface SanitizedTrendingCommentSignal {
  /** Discriminador opaco não reversível (hash SHA-256 truncado) para contagem de usuários únicos */
  u: string;
  a: string;
  c: number;
}

export interface HomeTrendingCommentSignalsPayload {
  v: 1;
  env: string;
  generatedAt: number;
  windowDays: number;
  signals: SanitizedTrendingCommentSignal[];
}

export interface HomeCalendarSignalEntry {
  animeId: string;
  hasTodayAiringSchedule: boolean;
  hasWeekAiringSchedule: boolean;
  hasTodayWeeklyRecurrence: boolean;
  hasActiveWeeklyRecurrence: boolean;
  todayAiringAtEpoch: number | null;
}

export interface HomeCalendarSignalsPayload {
  v: 1;
  env: string;
  dayKey: string;
  generatedAt: number;
  entries: HomeCalendarSignalEntry[];
}

export function getHomeHeroCatalogCandidatesRedisKey(
  envName?: string,
  dayKey?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveHeroEnvironmentName();
  const safeDay = dayKey?.trim() || "today";
  return resolveCatalogScopedRedisKey(
    `hikari:${env}:home:hero-candidates:v1:${safeDay}`,
    sourceScope,
  );
}

export function getHomeHeroCatalogCandidatesGenKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveHeroEnvironmentName();
  return resolveCatalogScopedRedisKey(
    `hikari:${env}:home:hero-candidates:gen:v1`,
    sourceScope,
  );
}

export function getHomeTrendingCatalogCandidatesRedisKey(
  envName?: string,
  dayKey?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveTrendingEnvironmentName();
  const safeDay = dayKey?.trim() || "today";
  return resolveCatalogScopedRedisKey(
    `hikari:${env}:home:trending-candidates:v1:${safeDay}`,
    sourceScope,
  );
}

export function getHomeTrendingCatalogCandidatesGenKey(
  envName?: string,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = envName || resolveTrendingEnvironmentName();
  return resolveCatalogScopedRedisKey(
    `hikari:${env}:home:trending-candidates:gen:v1`,
    sourceScope,
  );
}

export function getHomeTrendingAudienceSignalsRedisKey(envName?: string): string {
  const env = envName || resolveTrendingEnvironmentName();
  return `hikari:${env}:home:trending:audience-signals:v1`;
}

export function getHomeTrendingAudienceSignalsGenKey(envName?: string): string {
  const env = envName || resolveTrendingEnvironmentName();
  return `hikari:${env}:home:trending:audience-signals:gen:v1`;
}

export function getHomeTrendingCommentSignalsRedisKey(envName?: string): string {
  const env = envName || resolveTrendingEnvironmentName();
  return `hikari:${env}:home:trending:comment-signals:v1`;
}

export function getHomeTrendingCommentSignalsGenKey(envName?: string): string {
  const env = envName || resolveTrendingEnvironmentName();
  return `hikari:${env}:home:trending:comment-signals:gen:v1`;
}

export function getHomeTrendingCommentSignalsLockKey(envName?: string): string {
  const env = envName || resolveTrendingEnvironmentName();
  return `hikari:${env}:home:trending:comment-signals:lock:v1`;
}

export function getHomeCalendarSignalsRedisKey(
  envName?: string,
  dayKey?: string,
): string {
  const env = envName || resolveHeroEnvironmentName();
  const safeDay = dayKey?.trim() || "today";
  return `hikari:${env}:home:calendar-signals:v1:${safeDay}`;
}

export function getHomeCalendarSignalsGenKey(envName?: string): string {
  const env = envName || resolveHeroEnvironmentName();
  return `hikari:${env}:home:calendar-signals:gen:v1`;
}

function isValidHomeHeroCatalogCandidatesPayload(
  raw: unknown,
  currentEnv: string,
  expectedSource: RedisCatalogReadSource,
  expectedDayKey: string,
): raw is HomeHeroCatalogCandidatesPayload {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Partial<HomeHeroCatalogCandidatesPayload>;
  return (
    c.v === 1 &&
    c.env === currentEnv &&
    c.source === expectedSource &&
    c.dayKey === expectedDayKey &&
    typeof c.generatedAt === "number" &&
    Number.isFinite(c.generatedAt) &&
    Array.isArray(c.rows) &&
    c.rows.every((r) => Boolean(r) && typeof r === "object" && typeof r.id === "string" && r.id.length > 0)
  );
}

function isValidHomeTrendingCatalogCandidatesPayload(
  raw: unknown,
  currentEnv: string,
  expectedSource: RedisCatalogReadSource,
  expectedDayKey: string,
): raw is HomeTrendingCatalogCandidatesPayload {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Partial<HomeTrendingCatalogCandidatesPayload>;
  return (
    c.v === 1 &&
    c.env === currentEnv &&
    c.source === expectedSource &&
    c.dayKey === expectedDayKey &&
    typeof c.generatedAt === "number" &&
    Number.isFinite(c.generatedAt) &&
    Array.isArray(c.rows) &&
    c.rows.every((r) => Boolean(r) && typeof r === "object" && typeof r.id === "string" && r.id.length > 0)
  );
}

function isValidHomeTrendingAudienceSignalsPayload(
  raw: unknown,
  currentEnv: string,
): raw is HomeTrendingAudienceSignalsPayload {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Partial<HomeTrendingAudienceSignalsPayload>;
  return (
    c.v === 1 &&
    c.env === currentEnv &&
    typeof c.generatedAt === "number" &&
    Number.isFinite(c.generatedAt) &&
    typeof c.windowDays === "number" &&
    c.windowDays > 0 &&
    Array.isArray(c.signals) &&
    c.signals.every(
      (s) =>
        Boolean(s) &&
        typeof s === "object" &&
        typeof s.u === "string" &&
        s.u.length > 0 &&
        typeof s.a === "string" &&
        s.a.length > 0,
    )
  );
}

function isValidHomeTrendingCommentSignalsPayload(
  raw: unknown,
  currentEnv: string,
): raw is HomeTrendingCommentSignalsPayload {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Partial<HomeTrendingCommentSignalsPayload>;
  return (
    c.v === 1 &&
    c.env === currentEnv &&
    typeof c.generatedAt === "number" &&
    Number.isFinite(c.generatedAt) &&
    typeof c.windowDays === "number" &&
    c.windowDays > 0 &&
    Array.isArray(c.signals) &&
    c.signals.every(
      (s) =>
        Boolean(s) &&
        typeof s === "object" &&
        typeof s.u === "string" &&
        s.u.length > 0 &&
        typeof s.a === "string" &&
        s.a.length > 0 &&
        typeof s.c === "number" &&
        Number.isFinite(s.c) &&
        s.c > 0,
    )
  );
}

function isValidHomeCalendarSignalsPayload(
  raw: unknown,
  currentEnv: string,
  expectedDayKey: string,
): raw is HomeCalendarSignalsPayload {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Partial<HomeCalendarSignalsPayload>;
  return (
    c.v === 1 &&
    c.env === currentEnv &&
    c.dayKey === expectedDayKey &&
    typeof c.generatedAt === "number" &&
    Number.isFinite(c.generatedAt) &&
    Array.isArray(c.entries) &&
    c.entries.every(
      (e) =>
        Boolean(e) &&
        typeof e === "object" &&
        typeof e.animeId === "string" &&
        e.animeId.length > 0,
    )
  );
}

async function readFencedRedisPayload<T>(
  redisKey: string,
  genKey: string,
  operation: string,
  validator: (raw: unknown) => raw is T,
  redisOverride?: RedisEvalClient | null,
): Promise<{ status: "hit" | "miss" | "unavailable" | "failed"; payload: T | null; fence: string | null; timedOut?: boolean }> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) {
    return { status: "unavailable", payload: null, fence: null };
  }
  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(GET_ENVELOPE_OR_FENCE_SCRIPT, [redisKey, genKey], []),
      operation,
    );
    if (!Array.isArray(res) || res.length < 2) {
      return { status: "failed", payload: null, fence: null };
    }
    const globalGen = extractGenToken(res[1]);
    if (!globalGen) {
      return { status: "failed", payload: null, fence: null };
    }
    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as RedisScopedEnvelope<T>;
        if (
          parsed &&
          parsed.v === 1 &&
          parsed.globalGen === globalGen &&
          validator(parsed.data)
        ) {
          return { status: "hit", payload: parsed.data, fence: globalGen };
        }
      } catch {
        // Ignora payload malformado/incompatível
      }
    }
    return { status: "miss", payload: null, fence: globalGen };
  } catch (err) {
    console.warn(
      `[redis] Aviso em ${operation}:`,
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      payload: null,
      fence: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

async function writeFencedRedisPayload<T>(
  redisKey: string,
  genKey: string,
  payload: T,
  ttlSec: number,
  operation: string,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return "unavailable";
  if (fence === null) return "failed";
  const activeGen = fence ?? "0";
  const envelope: RedisScopedEnvelope<T> = {
    v: 1,
    globalGen: activeGen,
    idGens: {},
    data: payload,
  };
  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [redisKey, genKey],
        [raw, String(ttlSec), activeGen],
      ),
      operation,
    );
    if (!Array.isArray(res)) return "failed";
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    console.warn(
      `[redis] Aviso em ${operation}:`,
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

async function invalidateFencedRedisGen(
  genKey: string,
  domain: string,
  operation: string,
  redisOverride?: RedisEvalClient | null,
  delKeys: string[] = [],
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  try {
    await withRedisTimeout(
      client.eval<string[], number>(INVALIDATE_IDS_SCRIPT, [genKey, ...delKeys], ["1"]),
      operation,
    );
    emitCacheDiagnostic({
      domain,
      event: "invalidation",
      key: genKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain,
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: genKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    return { ok: false, error: errorMessage };
  }
}

export async function getRedisHomeHeroCatalogCandidatesWithFence(
  dayKey: string,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
) {
  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHomeHeroCatalogCandidatesRedisKey(currentEnv, dayKey, activeSource);
  const genKey = getHomeHeroCatalogCandidatesGenKey(currentEnv, activeSource);
  return readFencedRedisPayload<HomeHeroCatalogCandidatesPayload>(
    redisKey,
    genKey,
    "getRedisHomeHeroCatalogCandidatesWithFence",
    (raw): raw is HomeHeroCatalogCandidatesPayload =>
      isValidHomeHeroCatalogCandidatesPayload(raw, currentEnv, activeSource, dayKey),
    redisOverride,
  );
}

export async function setRedisHomeHeroCatalogCandidates(
  payload: HomeHeroCatalogCandidatesPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisScopedWriteStatus> {
  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  if (payload.env !== currentEnv || payload.source !== activeSource) {
    return "skipped";
  }
  const redisKey = getHomeHeroCatalogCandidatesRedisKey(currentEnv, payload.dayKey, activeSource);
  const genKey = getHomeHeroCatalogCandidatesGenKey(currentEnv, activeSource);
  return writeFencedRedisPayload(
    redisKey,
    genKey,
    payload,
    HOME_CATALOG_CANDIDATES_REDIS_TTL_SEC,
    "setRedisHomeHeroCatalogCandidates",
    fence,
    redisOverride,
  );
}

export async function invalidateRedisHomeHeroCatalogCandidates(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const currentEnv = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const genKey = getHomeHeroCatalogCandidatesGenKey(currentEnv, activeSource);
  return invalidateFencedRedisGen(
    genKey,
    "home_hero_catalog_candidates",
    "invalidateRedisHomeHeroCatalogCandidates",
    redisOverride,
  );
}

export async function getRedisHomeTrendingCatalogCandidatesWithFence(
  dayKey: string,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
) {
  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const redisKey = getHomeTrendingCatalogCandidatesRedisKey(currentEnv, dayKey, activeSource);
  const genKey = getHomeTrendingCatalogCandidatesGenKey(currentEnv, activeSource);
  return readFencedRedisPayload<HomeTrendingCatalogCandidatesPayload>(
    redisKey,
    genKey,
    "getRedisHomeTrendingCatalogCandidatesWithFence",
    (raw): raw is HomeTrendingCatalogCandidatesPayload =>
      isValidHomeTrendingCatalogCandidatesPayload(raw, currentEnv, activeSource, dayKey),
    redisOverride,
  );
}

export async function setRedisHomeTrendingCatalogCandidates(
  payload: HomeTrendingCatalogCandidatesPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisScopedWriteStatus> {
  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  if (payload.env !== currentEnv || payload.source !== activeSource) {
    return "skipped";
  }
  const redisKey = getHomeTrendingCatalogCandidatesRedisKey(
    currentEnv,
    payload.dayKey,
    activeSource,
  );
  const genKey = getHomeTrendingCatalogCandidatesGenKey(currentEnv, activeSource);
  return writeFencedRedisPayload(
    redisKey,
    genKey,
    payload,
    HOME_CATALOG_CANDIDATES_REDIS_TTL_SEC,
    "setRedisHomeTrendingCatalogCandidates",
    fence,
    redisOverride,
  );
}

export async function invalidateRedisHomeTrendingCatalogCandidates(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const currentEnv = resolveTrendingEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const genKey = getHomeTrendingCatalogCandidatesGenKey(currentEnv, activeSource);
  return invalidateFencedRedisGen(
    genKey,
    "home_trending_catalog_candidates",
    "invalidateRedisHomeTrendingCatalogCandidates",
    redisOverride,
  );
}

export async function getRedisHomeTrendingAudienceSignalsWithFence(
  redisOverride?: RedisEvalClient | null,
) {
  const currentEnv = resolveTrendingEnvironmentName();
  const redisKey = getHomeTrendingAudienceSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingAudienceSignalsGenKey(currentEnv);
  return readFencedRedisPayload<HomeTrendingAudienceSignalsPayload>(
    redisKey,
    genKey,
    "getRedisHomeTrendingAudienceSignalsWithFence",
    (raw): raw is HomeTrendingAudienceSignalsPayload =>
      isValidHomeTrendingAudienceSignalsPayload(raw, currentEnv),
    redisOverride,
  );
}

export async function setRedisHomeTrendingAudienceSignals(
  payload: HomeTrendingAudienceSignalsPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const currentEnv = resolveTrendingEnvironmentName();
  if (
    payload.env !== currentEnv ||
    !isValidHomeTrendingAudienceSignalsPayload(payload, currentEnv)
  ) {
    return "skipped";
  }
  const redisKey = getHomeTrendingAudienceSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingAudienceSignalsGenKey(currentEnv);
  return writeFencedRedisPayload(
    redisKey,
    genKey,
    payload,
    HOME_TRENDING_AUDIENCE_SIGNALS_REDIS_TTL_SEC,
    "setRedisHomeTrendingAudienceSignals",
    fence,
    redisOverride,
  );
}

export async function invalidateRedisHomeTrendingAudienceSignals(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const currentEnv = resolveTrendingEnvironmentName();
  const redisKey = getHomeTrendingAudienceSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingAudienceSignalsGenKey(currentEnv);
  return invalidateFencedRedisGen(
    genKey,
    "home_trending_audience_signals",
    "invalidateRedisHomeTrendingAudienceSignals",
    redisOverride,
    [redisKey],
  );
}

const homeTrendingCommentSignalsRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};

export function resetHomeTrendingCommentSignalsRedisCooldown(): void {
  resetConventionalRedisCooldown(homeTrendingCommentSignalsRedisCooldownState);
}

export async function getRedisHomeTrendingCommentSignalsWithFence(
  redisOverride?: RedisEvalClient | null,
) {
  const currentEnv = resolveTrendingEnvironmentName();
  const redisKey = getHomeTrendingCommentSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingCommentSignalsGenKey(currentEnv);
  return readFencedRedisPayload<HomeTrendingCommentSignalsPayload>(
    redisKey,
    genKey,
    "getRedisHomeTrendingCommentSignalsWithFence",
    (raw): raw is HomeTrendingCommentSignalsPayload =>
      isValidHomeTrendingCommentSignalsPayload(raw, currentEnv),
    redisOverride,
  );
}

export async function setRedisHomeTrendingCommentSignals(
  payload: HomeTrendingCommentSignalsPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const currentEnv = resolveTrendingEnvironmentName();
  if (
    payload.env !== currentEnv ||
    !isValidHomeTrendingCommentSignalsPayload(payload, currentEnv)
  ) {
    return "skipped";
  }
  const redisKey = getHomeTrendingCommentSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingCommentSignalsGenKey(currentEnv);
  return writeFencedRedisPayload(
    redisKey,
    genKey,
    payload,
    HOME_TRENDING_COMMENT_SIGNALS_REDIS_TTL_SEC,
    "setRedisHomeTrendingCommentSignals",
    fence,
    redisOverride,
  );
}

export async function invalidateRedisHomeTrendingCommentSignals(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const currentEnv = resolveTrendingEnvironmentName();
  const redisKey = getHomeTrendingCommentSignalsRedisKey(currentEnv);
  const genKey = getHomeTrendingCommentSignalsGenKey(currentEnv);
  return invalidateFencedRedisGen(
    genKey,
    "home_trending_comment_signals",
    "invalidateRedisHomeTrendingCommentSignals",
    redisOverride,
    [redisKey],
  );
}

export async function acquireHomeTrendingCommentSignalsLock(
  ownerToken: string,
  ttlSec = 30,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalLockAcquireResult> {
  const currentEnv = resolveTrendingEnvironmentName();
  return acquireConventionalCacheLock(
    getHomeTrendingCommentSignalsLockKey(currentEnv),
    [getHomeTrendingCommentSignalsGenKey(currentEnv)],
    ownerToken,
    ttlSec,
    {
      cooldownState: homeTrendingCommentSignalsRedisCooldownState,
      ...options,
    },
  );
}

export async function releaseHomeTrendingCommentSignalsLock(
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<"released" | "not_owner" | "unavailable" | "failed"> {
  const currentEnv = resolveTrendingEnvironmentName();
  return releaseConventionalCacheLock(
    getHomeTrendingCommentSignalsLockKey(currentEnv),
    ownerToken,
    options,
  );
}

export async function getRedisHomeCalendarSignalsWithFence(
  dayKey: string,
  redisOverride?: RedisEvalClient | null,
) {
  const currentEnv = resolveHeroEnvironmentName();
  const redisKey = getHomeCalendarSignalsRedisKey(currentEnv, dayKey);
  const genKey = getHomeCalendarSignalsGenKey(currentEnv);
  return readFencedRedisPayload<HomeCalendarSignalsPayload>(
    redisKey,
    genKey,
    "getRedisHomeCalendarSignalsWithFence",
    (raw): raw is HomeCalendarSignalsPayload =>
      isValidHomeCalendarSignalsPayload(raw, currentEnv, dayKey),
    redisOverride,
  );
}

export async function setRedisHomeCalendarSignals(
  payload: HomeCalendarSignalsPayload,
  fence?: string | null,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisScopedWriteStatus> {
  const currentEnv = resolveHeroEnvironmentName();
  if (payload.env !== currentEnv) {
    return "skipped";
  }
  const redisKey = getHomeCalendarSignalsRedisKey(currentEnv, payload.dayKey);
  const genKey = getHomeCalendarSignalsGenKey(currentEnv);
  return writeFencedRedisPayload(
    redisKey,
    genKey,
    payload,
    HOME_CALENDAR_SIGNALS_REDIS_TTL_SEC,
    "setRedisHomeCalendarSignals",
    fence,
    redisOverride,
  );
}

export async function invalidateRedisHomeCalendarSignals(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const currentEnv = resolveHeroEnvironmentName();
  const genKey = getHomeCalendarSignalsGenKey(currentEnv);
  return invalidateFencedRedisGen(
    genKey,
    "home_calendar_signals",
    "invalidateRedisHomeCalendarSignals",
    redisOverride,
  );
}


export interface RedisHealthPingResult {
  configured: boolean;
  ok: boolean;
  status: "ok" | "unconfigured" | "timeout" | "error";
  latencyMs: number | null;
  error?: string;
}

export interface TypingViewPayload {
  isTyping: boolean;
  typingCount: number;
  expiresInMs: number;
}

const TYPING_REDIS_KEY_PREFIX = "hikari:comments:typing:v1:";
const ROOM_VER_REDIS_KEY_PREFIX = "hikari:comments:roomver:v1:";
const ROOM_TS_REDIS_KEY_PREFIX = "hikari:comments:roomts:v1:";

export type CommentsInternalRedisLike = Pick<
  Redis,
  "pipeline" | "zrem" | "get" | "set" | "incr" | "expire" | "del" | "eval"
>;

function resolveCommentsInternalRedisClient(
  override?: CommentsInternalRedisLike | null,
): CommentsInternalRedisLike | null {
  if (override !== undefined) {
    return override;
  }
  if (typeof window !== "undefined") {
    return null;
  }
  return getRedisInternalClient();
}

export async function getRedisTypingStatus(
  animeId: string,
  episodeId: string,
  viewerUserId: string | null,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<TypingViewPayload | null> {
  const client = resolveCommentsInternalRedisClient(options?.redisOverride);
  if (!client || typeof window !== "undefined") return null;
  const cleanAnime = animeId?.trim();
  const cleanEp = (episodeId?.trim() || "anime");
  if (!cleanAnime) return null;
  const key = `${TYPING_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
  const now = Date.now();

  try {
    const pipe = client.pipeline();
    pipe.zremrangebyscore(key, 0, now);
    pipe.zrange<Array<string | number>>(key, 0, -1, { withScores: true });
    const results = await withRedisTimeout(
      pipe.exec<[number, Array<string | number>]>(),
      "getRedisTypingStatus",
    );

    const rawList = results?.[1];
    if (!Array.isArray(rawList)) return null;

    const activeTypers: Array<{ userId: string; remainingMs: number }> = [];
    for (let i = 0; i < rawList.length; i += 2) {
      const userId = String(rawList[i] ?? "");
      const score = Number(rawList[i + 1]) || 0;
      const remainingMs = Math.max(0, score - now);
      if (userId && remainingMs > 0) {
        activeTypers.push({ userId, remainingMs });
      }
    }

    const others = viewerUserId
      ? activeTypers.filter((t) => t.userId !== viewerUserId)
      : activeTypers;

    if (others.length === 0) {
      return {
        isTyping: false,
        typingCount: 0,
        expiresInMs: 0,
      };
    }

    const maxRemaining = Math.max(...others.map((t) => t.remainingMs));
    return {
      isTyping: true,
      typingCount: others.length,
      expiresInMs: Math.max(400, Math.min(4500, Math.ceil(maxRemaining))),
    };
  } catch (err) {
    console.warn("[redis] Aviso ao buscar status de digitação no Redis (fallback para DB):", err instanceof Error ? err.message : err);
    return null;
  }
}

export async function setRedisTypingStatus(
  animeId: string,
  episodeId: string,
  userId: string,
  active: boolean,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<boolean> {
  const client = resolveCommentsInternalRedisClient(options?.redisOverride);
  if (!client || typeof window !== "undefined") return false;
  const cleanAnime = animeId?.trim();
  const cleanEp = (episodeId?.trim() || "anime");
  const cleanUser = userId?.trim();
  if (!cleanAnime || !cleanUser) return false;
  const key = `${TYPING_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;

  try {
    if (active) {
      const expiresAt = Date.now() + 4500;
      const pipe = client.pipeline();
      pipe.zadd(key, { score: expiresAt, member: cleanUser });
      pipe.expire(key, 60);
      await withRedisTimeout(pipe.exec(), "setRedisTypingStatus.add");
    } else {
      await withRedisTimeout(
        client.zrem(key, cleanUser),
        "setRedisTypingStatus.rem",
      );
    }
    return true;
  } catch (err) {
    console.warn("[redis] Aviso ao atualizar status de digitação no Redis:", err instanceof Error ? err.message : err);
    return false;
  }
}

const CACHE_SYNC_REDIS_KEY_PREFIX = "hikari:comments:sync:v1:";

export interface RoomSyncState {
  roomts: number | null;
  cacheSyncedAt: number | null;
}

export async function bumpRedisRoomVersion(
  animeId: string,
  episodeId: string,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<void> {
  const client = resolveCommentsInternalRedisClient(options?.redisOverride);
  if (!client || typeof window !== "undefined") return;
  const cleanAnime = animeId?.trim();
  const cleanEp = (episodeId?.trim() || "anime");
  if (!cleanAnime) return;
  const tsKey = `${ROOM_TS_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
  const verKey = `${ROOM_VER_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
  const syncKey = `${CACHE_SYNC_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
  const now = Date.now();

  try {
    const pipe = client.pipeline();
    pipe.set(tsKey, String(now), { ex: 3600 });
    pipe.incr(verKey);
    pipe.expire(verKey, 3600);
    // Invalida o cacheSyncedAt para forçar re-verificação/reconciliação após mutação
    pipe.del(syncKey);
    scheduleRedisBackgroundWrite(pipe.exec(), "bumpRedisRoomVersion");
  } catch (err) {
    console.warn("[redis] Aviso ao atualizar versão da sala no Redis:", err instanceof Error ? err.message : err);
  }
}

export async function getRedisRoomSyncState(
  animeId: string,
  episodeId: string,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<RoomSyncState> {
  const client = resolveCommentsInternalRedisClient(options?.redisOverride);
  if (!client || typeof window !== "undefined") {
    return { roomts: null, cacheSyncedAt: null };
  }
  const cleanAnime = animeId?.trim();
  const cleanEp = (episodeId?.trim() || "anime");
  if (!cleanAnime) {
    return { roomts: null, cacheSyncedAt: null };
  }
  const tsKey = `${ROOM_TS_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
  const syncKey = `${CACHE_SYNC_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;

  try {
    const pipe = client.pipeline();
    pipe.get<string | number>(tsKey);
    pipe.get<string | number>(syncKey);
    const results = await withRedisTimeout(
      pipe.exec<[string | number | null, string | number | null]>(),
      "getRedisRoomSyncState",
    );

    const roomtsVal = Number(results?.[0]);
    const syncVal = Number(results?.[1]);

    return {
      roomts: Number.isFinite(roomtsVal) && roomtsVal > 0 ? roomtsVal : null,
      cacheSyncedAt: Number.isFinite(syncVal) && syncVal > 0 ? syncVal : null,
    };
  } catch (err) {
    console.warn("[redis] Aviso ao buscar estado de sincronização da sala no Redis:", err instanceof Error ? err.message : err);
    return { roomts: null, cacheSyncedAt: null };
  }
}

export async function setRedisCacheSyncedAt(
  animeId: string,
  episodeId: string,
  syncedAt: number,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<void> {
  const client = resolveCommentsInternalRedisClient(options?.redisOverride);
  if (!client || typeof window !== "undefined") return;
  const cleanAnime = animeId?.trim();
  const cleanEp = (episodeId?.trim() || "anime");
  if (!cleanAnime) return;
  const syncKey = `${CACHE_SYNC_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;

  try {
    const pipe = client.pipeline();
    pipe.set(syncKey, String(syncedAt), { ex: 3600 });
    scheduleRedisBackgroundWrite(pipe.exec(), "setRedisCacheSyncedAt");
  } catch (err) {
    console.warn("[redis] Aviso ao atualizar cacheSyncedAt no Redis:", err instanceof Error ? err.message : err);
  }
}

export async function getRedisRoomLatestTs(
  animeId: string,
  episodeId: string,
  options?: { redisOverride?: CommentsInternalRedisLike | null },
): Promise<number | null> {
  const state = await getRedisRoomSyncState(animeId, episodeId, options);
  return state.roomts;
}

async function pingRedisClientHealthInternal(
  client: Redis | null,
  operation: string,
  unconfiguredError?: string,
): Promise<RedisHealthPingResult> {
  if (typeof window !== "undefined" || !client) {
    return {
      configured: false,
      ok: false,
      status: "unconfigured",
      latencyMs: null,
      ...(unconfiguredError ? { error: unconfiguredError } : {}),
    };
  }

  const start = performance.now();
  try {
    const pong = await withRedisTimeout(client.ping(), operation);
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    if (typeof pong === "string" && pong.toUpperCase() === "PONG") {
      return {
        configured: true,
        ok: true,
        status: "ok",
        latencyMs,
      };
    }
    return {
      configured: true,
      ok: false,
      status: "error",
      latencyMs,
      error: "Resposta inesperada ao comando PING do Redis.",
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - start));
    const { errorName, errorMessage } = sanitizeRedisErrorMessage(err);
    const isTimeout =
      err instanceof Error &&
      (err.message === "Redis timeout" || err.name === "TimeoutError");
    return {
      configured: true,
      ok: false,
      status: isTimeout ? "timeout" : "error",
      latencyMs,
      error: isTimeout
        ? `Timeout após ${REDIS_TIMEOUT_MS} ms no PING do Redis.`
        : errorName === "UnknownError"
          ? errorMessage
          : `${errorName}: ${errorMessage}`,
    };
  }
}

export async function pingRedisHealth(): Promise<RedisHealthPingResult> {
  return pingRedisClientHealthInternal(
    getRedisPublicClient(),
    "pingRedisHealth",
  );
}

export async function pingRedisPublicHealth(options?: {
  envOverride?: Record<string, string | undefined>;
}): Promise<RedisHealthPingResult> {
  const status = getRedisPublicConfigStatus(options?.envOverride);
  const client = getRedisPublicClient(options);
  return pingRedisClientHealthInternal(
    client,
    "pingRedisPublicHealth",
    status.configured ? undefined : status.errorMessage,
  );
}

export async function pingRedisPublic2Health(options?: {
  envOverride?: Record<string, string | undefined>;
}): Promise<RedisHealthPingResult> {
  const status = getRedisPublic2ConfigStatus(options?.envOverride);
  const client = getRedisPublic2Client({
    envOverride: options?.envOverride,
    silent: true,
  });
  return pingRedisClientHealthInternal(
    client,
    "pingRedisPublic2Health",
    status.configured ? undefined : status.errorMessage,
  );
}

export async function pingRedisPublic3Health(options?: {
  envOverride?: Record<string, string | undefined>;
}): Promise<RedisHealthPingResult> {
  const status = getRedisPublic3ConfigStatus(options?.envOverride);
  const client = getRedisPublic3Client({
    envOverride: options?.envOverride,
    silent: true,
  });
  return pingRedisClientHealthInternal(
    client,
    "pingRedisPublic3Health",
    status.configured ? undefined : status.errorMessage,
  );
}

export async function pingRedisInternalHealth(options?: {
  envOverride?: Record<string, string | undefined>;
}): Promise<RedisHealthPingResult> {
  const status = getRedisInternalConfigStatus(options?.envOverride);
  const client = getRedisInternalClient({
    envOverride: options?.envOverride,
    silent: true,
  });
  return pingRedisClientHealthInternal(
    client,
    "pingRedisInternalHealth",
    status.configured ? undefined : status.errorMessage,
  );
}

// =============================================================================
// Etapa A1.2 — Cache Redis L2 Hentai (Catálogo, Tags) e Notícias Adultas
// =============================================================================

function parseAdultIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw =
    typeof process !== "undefined" ? process.env[name]?.trim() : undefined;
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export const ADULT_CATALOG_REDIS_KEY_PREFIX = "hikari:adult:catalog:v1:";
export const ADULT_CATALOG_GEN_KEY = "hikari:adult:catalog:gen:v1";

export const ADULT_TAGS_REDIS_KEY = "hikari:adult:tags:v1";
export const ADULT_TAGS_GEN_KEY = "hikari:adult:tags:gen:v1";

export const ADULT_NEWS_REDIS_KEY_PREFIX = "hikari:adult:news:v1:";
export const ADULT_NEWS_GEN_KEY = "hikari:adult:news:gen:v1";

export const ADULT_LOCK_KEY_PREFIX = "hikari:adult:lock:v1:";

export const ADULT_CATALOG_REDIS_TTL_SEC = parseAdultIntEnv(
  "HIKARI_ADULT_CATALOG_REDIS_TTL_SEC",
  900,
  30,
  86_400,
);
export const ADULT_CATALOG_L1_TTL_MS = parseAdultIntEnv(
  "HIKARI_ADULT_CATALOG_L1_TTL_MS",
  300_000,
  5_000,
  3_600_000,
);

export const ADULT_TAGS_REDIS_TTL_SEC = parseAdultIntEnv(
  "HIKARI_ADULT_TAGS_REDIS_TTL_SEC",
  3_600,
  60,
  86_400,
);
export const ADULT_TAGS_L1_TTL_MS = parseAdultIntEnv(
  "HIKARI_ADULT_TAGS_L1_TTL_MS",
  900_000,
  5_000,
  3_600_000,
);

export const ADULT_NEWS_REDIS_TTL_SEC = parseAdultIntEnv(
  "HIKARI_ADULT_NEWS_REDIS_TTL_SEC",
  900,
  30,
  86_400,
);
export const ADULT_NEWS_L1_TTL_MS = parseAdultIntEnv(
  "HIKARI_ADULT_NEWS_L1_TTL_MS",
  600_000,
  5_000,
  3_600_000,
);

export const ADULT_LOCK_TTL_SEC = parseAdultIntEnv(
  "HIKARI_ADULT_LOCK_TTL_SEC",
  20,
  5,
  120,
);
export const ADULT_TAGS_LOCK_TTL_SEC = parseAdultIntEnv(
  "HIKARI_ADULT_TAGS_LOCK_TTL_SEC",
  45,
  10,
  180,
);
export const ADULT_REDIS_COOLDOWN_MS = parseAdultIntEnv(
  "HIKARI_ADULT_REDIS_COOLDOWN_MS",
  30_000,
  1_000,
  300_000,
);

export interface AdultRedisCooldownState {
  cooldownUntil: number;
}

const defaultAdultRedisCooldownState: AdultRedisCooldownState = {
  cooldownUntil: 0,
};

export function isAdultRedisInCooldown(
  now = Date.now(),
  state: AdultRedisCooldownState = defaultAdultRedisCooldownState,
): boolean {
  return now < state.cooldownUntil;
}

export function tripAdultRedisCooldown(
  cooldownMs = ADULT_REDIS_COOLDOWN_MS,
  now = Date.now(),
  state: AdultRedisCooldownState = defaultAdultRedisCooldownState,
): void {
  const safeMs = Math.max(0, Math.floor(cooldownMs));
  state.cooldownUntil = Math.max(state.cooldownUntil, now + safeMs);
}

export function resetAdultRedisCooldown(
  state: AdultRedisCooldownState = defaultAdultRedisCooldownState,
): void {
  state.cooldownUntil = 0;
}

export function buildAdultCatalogRedisKey(scopeKey: string): string {
  const clean = scopeKey.trim() || "default";
  return `${ADULT_CATALOG_REDIS_KEY_PREFIX}${clean}`;
}

export function buildAdultNewsRedisKey(season: string, year: number): string {
  const cleanSeason = String(season || "WINTER").trim().toUpperCase();
  const safeYear = Number.isFinite(year) && year > 0 ? Math.floor(year) : 2026;
  return `${ADULT_NEWS_REDIS_KEY_PREFIX}${cleanSeason}:${safeYear}`;
}

export function buildAdultLockRedisKey(lockScope: string): string {
  const clean = lockScope.trim() || "default";
  return `${ADULT_LOCK_KEY_PREFIX}${clean}`;
}

export function hashAdultScope(input: string): string {
  return fnv1aHex(input);
}

const ACQUIRE_ADULT_LOCK_SCRIPT = `
local locked = redis.call("SET", KEYS[1], ARGV[1], "NX", "EX", tonumber(ARGV[2]))
local gen = tostring(redis.call("GET", KEYS[2]) or "0")
if locked then
  return {"acquired", ":" .. gen}
end
return {"busy", ":" .. gen}
`;

const RELEASE_ADULT_LOCK_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return {"released"}
end
return {"not_owner"}
`;

export interface AdultRedisEnvelope<T> {
  v: 1;
  gen: string;
  cachedAt: number;
  data: T;
}

export type AdultRedisReadResult<T> =
  | { status: "hit"; data: T; gen: string; cachedAt: number }
  | { status: "miss"; data: null; gen: string }
  | { status: "unavailable" | "cooldown" | "failed"; data: null; gen: null; timedOut?: boolean };

export type AdultRedisWriteStatus =
  | "inserted"
  | "fenced"
  | "skipped"
  | "unavailable"
  | "cooldown"
  | "failed";

export interface AdultRedisCallOptions {
  redisOverride?: RedisEvalClient | null;
  cooldownState?: AdultRedisCooldownState;
  cooldownMs?: number;
  now?: () => number;
}

export async function getRedisAdultEnvelopeWithFence<T>(
  valueKey: string,
  genKey: string,
  validator: (data: unknown) => data is T,
  options?: AdultRedisCallOptions,
): Promise<AdultRedisReadResult<T>> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client) {
    return { status: "unavailable", data: null, gen: null };
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState = options?.cooldownState ?? defaultAdultRedisCooldownState;
  if (isAdultRedisInCooldown(now, cooldownState)) {
    return { status: "cooldown", data: null, gen: null };
  }

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_ENVELOPE_OR_FENCE_SCRIPT,
        [valueKey, genKey],
        [],
      ),
      "getRedisAdultEnvelopeWithFence",
    );
    if (!Array.isArray(res) || res.length < 2) {
      tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
      return { status: "failed", data: null, gen: null };
    }

    const currentGen = extractGenToken(res[1]) ?? "0";
    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as AdultRedisEnvelope<unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.v === 1 &&
          typeof parsed.gen === "string" &&
          parsed.gen === currentGen &&
          validator(parsed.data)
        ) {
          return {
            status: "hit",
            data: parsed.data,
            gen: currentGen,
            cachedAt:
              typeof parsed.cachedAt === "number" &&
              Number.isFinite(parsed.cachedAt)
                ? parsed.cachedAt
                : now,
          };
        }
      } catch {
        // Payload inválido no Redis: trata como miss para reconstruir com segurança
      }
    }

    return { status: "miss", data: null, gen: currentGen };
  } catch (err) {
    tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao ler cache adulto no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      gen: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisAdultEnvelopeWithFence<T>(
  valueKey: string,
  genKey: string,
  data: T,
  ttlSec: number,
  expectedGen: string,
  validator: (value: unknown) => value is T,
  options?: AdultRedisCallOptions,
): Promise<AdultRedisWriteStatus> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client) {
    return "unavailable";
  }

  if (!validator(data)) {
    return "skipped";
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState = options?.cooldownState ?? defaultAdultRedisCooldownState;
  if (isAdultRedisInCooldown(now, cooldownState)) {
    return "cooldown";
  }

  const safeTtl = Math.max(10, Math.floor(ttlSec));
  const envelope: AdultRedisEnvelope<T> = {
    v: 1,
    gen: expectedGen || "0",
    cachedAt: now,
    data,
  };

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [valueKey, genKey],
        [raw, String(safeTtl), expectedGen || "0"],
      ),
      "setRedisAdultEnvelopeWithFence",
    );
    if (!Array.isArray(res)) {
      tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
      return "failed";
    }
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao gravar cache adulto no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export interface AdultLockAcquireResult {
  status: "acquired" | "busy" | "unavailable" | "cooldown" | "failed";
  acquired: boolean;
  generation: string;
}

export async function acquireAdultCacheLock(
  lockKey: string,
  genKey: string,
  ownerToken: string,
  ttlSec = ADULT_LOCK_TTL_SEC,
  options?: AdultRedisCallOptions,
): Promise<AdultLockAcquireResult> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client) {
    return { status: "unavailable", acquired: false, generation: "0" };
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState = options?.cooldownState ?? defaultAdultRedisCooldownState;
  if (isAdultRedisInCooldown(now, cooldownState)) {
    return { status: "cooldown", acquired: false, generation: "0" };
  }

  const safeTtl = Math.max(2, Math.floor(ttlSec));

  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        ACQUIRE_ADULT_LOCK_SCRIPT,
        [lockKey, genKey],
        [ownerToken, String(safeTtl)],
      ),
      "acquireAdultCacheLock",
    );
    if (!Array.isArray(res) || res.length < 2) {
      tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
      return { status: "failed", acquired: false, generation: "0" };
    }
    const status = res[0] === "acquired" ? "acquired" : "busy";
    const gen = extractGenToken(res[1]) ?? "0";
    return {
      status,
      acquired: status === "acquired",
      generation: gen,
    };
  } catch (err) {
    tripAdultRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao adquirir lock adulto no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return { status: "failed", acquired: false, generation: "0" };
  }
}

export async function releaseAdultCacheLock(
  lockKey: string,
  ownerToken: string,
  options?: AdultRedisCallOptions,
): Promise<"released" | "not_owner" | "unavailable" | "failed"> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client) {
    return "unavailable";
  }

  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        RELEASE_ADULT_LOCK_SCRIPT,
        [lockKey],
        [ownerToken],
      ),
      "releaseAdultCacheLock",
    );
    if (Array.isArray(res) && res[0] === "released") {
      return "released";
    }
    if (Array.isArray(res) && res[0] === "not_owner") {
      return "not_owner";
    }
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao liberar lock adulto no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisAdultCatalogAndTags(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [ADULT_CATALOG_GEN_KEY, ADULT_TAGS_GEN_KEY, ADULT_TAGS_REDIS_KEY],
        ["2"],
      ),
      "invalidateRedisAdultCatalogAndTags",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "adult_catalog",
      event: "redis_failure",
      key: ADULT_CATALOG_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar cache adulto no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export async function invalidateRedisAdultNews(
  season?: string,
  year?: number,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  const keys = [ADULT_NEWS_GEN_KEY];
  if (season && year) {
    keys.push(buildAdultNewsRedisKey(season, year));
  }

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        keys,
        ["1"],
      ),
      "invalidateRedisAdultNews",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "adult_news",
      event: "redis_failure",
      key: ADULT_NEWS_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar notícias adultas no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

// =============================================================================
// Etapa A1.3 — Cache Redis L2 Notícias Convencionais, Calendário, Recomendações e Anime Info
// =============================================================================

function parseConventionalIntEnv(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw =
    typeof process !== "undefined" ? process.env[name]?.trim() : undefined;
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

export const CONVENTIONAL_NEWS_REDIS_KEY_PREFIX = "hikari:news:automatic:v1:";
export const CONVENTIONAL_NEWS_GEN_KEY = "hikari:news:automatic:gen:v1";

export const NEWS_CALENDAR_REDIS_KEY_PREFIX = "hikari:calendar:news:v1:";
export const NEWS_CALENDAR_GEN_KEY = "hikari:calendar:news:gen:v1";

export const RECOMMENDATIONS_REDIS_KEY_PREFIX = "hikari:recommendations:v1:";
export const RECOMMENDATIONS_GEN_KEY = "hikari:recommendations:gen:v1";

export const ANIME_INFO_REDIS_KEY_PREFIX = "hikari:anime-info:v1:";
export const ANIME_INFO_GLOBAL_GEN_KEY = "hikari:anime-info:gen:global:v1";
export const ANIME_INFO_ID_GEN_PREFIX = "hikari:anime-info:gen:id:v1:";

export const CONVENTIONAL_LOCK_KEY_PREFIX = "hikari:cache:lock:v1:";

export function getConventionalNewsRedisTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_NEWS_REDIS_TTL_SEC", 900, 30, 86_400);
}
export function getConventionalNewsL1TtlMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_NEWS_L1_TTL_MS",
    600_000,
    5_000,
    3_600_000,
  );
}

export function getNewsCalendarRedisTtlSec(): number {
  return parseConventionalIntEnv(
    "HIKARI_CALENDAR_REDIS_TTL_SEC",
    900,
    30,
    86_400,
  );
}
export function getNewsCalendarL1TtlMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_CALENDAR_L1_TTL_MS",
    300_000,
    5_000,
    3_600_000,
  );
}

export function getRecommendationsRedisTtlSec(): number {
  return parseConventionalIntEnv(
    "HIKARI_RECOMMENDATIONS_REDIS_TTL_SEC",
    1_800,
    30,
    86_400,
  );
}
export function getRecommendationsL1TtlMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_RECOMMENDATIONS_L1_TTL_MS",
    600_000,
    5_000,
    3_600_000,
  );
}

export function getAnimeInfoRedisTtlSec(): number {
  return parseConventionalIntEnv(
    "HIKARI_ANIME_INFO_REDIS_TTL_SEC",
    3_600,
    60,
    86_400,
  );
}
export function getAnimeInfoL1TtlMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_ANIME_INFO_L1_TTL_MS",
    900_000,
    5_000,
    3_600_000,
  );
}

export function getConventionalLockTtlSec(): number {
  return parseConventionalIntEnv(
    "HIKARI_CONVENTIONAL_LOCK_TTL_SEC",
    25,
    5,
    120,
  );
}
export function getConventionalNewsLockTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_NEWS_LOCK_TTL_SEC", 45, 5, 180);
}
export function getConventionalRedisCooldownMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_CONVENTIONAL_REDIS_COOLDOWN_MS",
    30_000,
    1_000,
    300_000,
  );
}

export const CONVENTIONAL_NEWS_REDIS_TTL_SEC = getConventionalNewsRedisTtlSec();
export const CONVENTIONAL_NEWS_L1_TTL_MS = getConventionalNewsL1TtlMs();
export const NEWS_CALENDAR_REDIS_TTL_SEC = getNewsCalendarRedisTtlSec();
export const NEWS_CALENDAR_L1_TTL_MS = getNewsCalendarL1TtlMs();
export const RECOMMENDATIONS_REDIS_TTL_SEC = getRecommendationsRedisTtlSec();
export const RECOMMENDATIONS_L1_TTL_MS = getRecommendationsL1TtlMs();
export const ANIME_INFO_REDIS_TTL_SEC = getAnimeInfoRedisTtlSec();
export const ANIME_INFO_L1_TTL_MS = getAnimeInfoL1TtlMs();
export const CONVENTIONAL_LOCK_TTL_SEC = getConventionalLockTtlSec();
export const CONVENTIONAL_NEWS_LOCK_TTL_SEC = getConventionalNewsLockTtlSec();
export const CONVENTIONAL_REDIS_COOLDOWN_MS = getConventionalRedisCooldownMs();

export interface ConventionalRedisCooldownState {
  cooldownUntil: number;
}

const defaultConventionalRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};

export function isConventionalRedisInCooldown(
  now = Date.now(),
  state: ConventionalRedisCooldownState = defaultConventionalRedisCooldownState,
): boolean {
  return now < state.cooldownUntil;
}

export function tripConventionalRedisCooldown(
  cooldownMs = getConventionalRedisCooldownMs(),
  now = Date.now(),
  state: ConventionalRedisCooldownState = defaultConventionalRedisCooldownState,
): void {
  const safeMs = Math.max(0, Math.floor(cooldownMs));
  state.cooldownUntil = Math.max(state.cooldownUntil, now + safeMs);
}

export function resetConventionalRedisCooldown(
  state: ConventionalRedisCooldownState = defaultConventionalRedisCooldownState,
): void {
  state.cooldownUntil = 0;
}

export function buildConventionalNewsRedisKey(
  season: string,
  year: number,
): string {
  const cleanSeason = String(season || "WINTER").trim().toUpperCase();
  const safeYear = Number.isFinite(year) && year > 0 ? Math.floor(year) : 2026;
  return `${CONVENTIONAL_NEWS_REDIS_KEY_PREFIX}${cleanSeason}:${safeYear}`;
}

export function buildNewsCalendarRedisKey(scopeKey: string): string {
  const clean = scopeKey.trim() || "default";
  return `${NEWS_CALENDAR_REDIS_KEY_PREFIX}${clean}`;
}

export function buildRecommendationsRedisKey(scopeKey: string): string {
  const clean = scopeKey.trim() || "default";
  return `${RECOMMENDATIONS_REDIS_KEY_PREFIX}${clean}`;
}

export function buildAnimeInfoRedisKey(animeId: number | string): string {
  const clean = String(animeId).trim();
  return `${ANIME_INFO_REDIS_KEY_PREFIX}${clean}`;
}

export function buildConventionalLockRedisKey(lockScope: string): string {
  const clean = lockScope.trim() || "default";
  return `${CONVENTIONAL_LOCK_KEY_PREFIX}${clean}`;
}

export function hashConventionalScope(input: string): string {
  return fnv1aHex(input);
}

const ACQUIRE_CONVENTIONAL_LOCK_SCRIPT = `
local locked = redis.call("SET", KEYS[1], ARGV[1], "NX", "EX", tonumber(ARGV[2]))
local out = { locked and "acquired" or "busy" }
for i = 2, #KEYS do
  out[#out + 1] = ":" .. tostring(redis.call("GET", KEYS[i]) or "0")
end
return out
`;

const RELEASE_CONVENTIONAL_LOCK_SCRIPT = `
local current = redis.call("GET", KEYS[1])
if current == ARGV[1] then
  redis.call("DEL", KEYS[1])
  return {"released"}
end
return {"not_owner"}
`;

export interface ConventionalRedisEnvelope<T> {
  v: 1;
  gens: string[];
  cachedAt: number;
  data: T;
}

export type ConventionalRedisReadResult<T> =
  | { status: "hit"; data: T; gens: string[]; cachedAt: number }
  | { status: "miss"; data: null; gens: string[] }
  | { status: "unavailable" | "cooldown" | "failed"; data: null; gens: null; timedOut?: boolean };

export type ConventionalRedisWriteStatus =
  | "inserted"
  | "fenced"
  | "skipped"
  | "unavailable"
  | "cooldown"
  | "failed";

export interface ConventionalRedisCallOptions {
  redisOverride?: RedisEvalClient | null;
  clientRole?: RedisClientRole;
  cooldownState?: ConventionalRedisCooldownState;
  cooldownMs?: number;
  now?: () => number;
  sourceScope?: RedisCatalogReadSource;
  searchMode?: RedisCatalogSearchMode;
}

function normalizeGenKeys(genKeys: string | string[]): string[] {
  const list = Array.isArray(genKeys) ? genKeys : [genKeys];
  return list.map((k) => k.trim()).filter(Boolean);
}

export async function getRedisConventionalEnvelopeWithFence<T>(
  valueKey: string,
  genKeys: string | string[],
  validator: (data: unknown) => data is T,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<T>> {
  const client = resolveScopedRedisClient(
    options?.redisOverride,
    options?.clientRole ?? "public",
  );
  if (!client) {
    return { status: "unavailable", data: null, gens: null };
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState =
    options?.cooldownState ?? defaultConventionalRedisCooldownState;
  if (isConventionalRedisInCooldown(now, cooldownState)) {
    return { status: "cooldown", data: null, gens: null };
  }

  const normalizedGenKeys = normalizeGenKeys(genKeys);

  try {
    const res = await withRedisTimeout(
      client.eval<never[], unknown[]>(
        GET_ENVELOPE_OR_FENCE_SCRIPT,
        [valueKey, ...normalizedGenKeys],
        [],
      ),
      "getRedisConventionalEnvelopeWithFence",
    );
    if (!Array.isArray(res) || res.length < 1 + normalizedGenKeys.length) {
      tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
      return { status: "failed", data: null, gens: null };
    }

    const currentGens = normalizedGenKeys.map(
      (_, idx) => extractGenToken(res[idx + 1]) ?? "0",
    );
    const raw = extractPrefixedRaw(res[0]);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as ConventionalRedisEnvelope<unknown>;
        if (
          parsed &&
          typeof parsed === "object" &&
          parsed.v === 1 &&
          Array.isArray(parsed.gens) &&
          parsed.gens.length === currentGens.length &&
          parsed.gens.every((g, i) => String(g) === currentGens[i]) &&
          validator(parsed.data)
        ) {
          return {
            status: "hit",
            data: parsed.data,
            gens: currentGens,
            cachedAt:
              typeof parsed.cachedAt === "number" &&
              Number.isFinite(parsed.cachedAt)
                ? parsed.cachedAt
                : now,
          };
        }
      } catch {
        // Payload inválido no Redis: trata como miss para reconstruir com segurança
      }
    }

    return { status: "miss", data: null, gens: currentGens };
  } catch (err) {
    tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao ler cache convencional no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return {
      status: "failed",
      data: null,
      gens: null,
      ...(isRedisTimeoutError(err) ? { timedOut: true } : {}),
    };
  }
}

export async function setRedisConventionalEnvelopeWithFence<T>(
  valueKey: string,
  genKeys: string | string[],
  data: T,
  ttlSec: number,
  expectedGens: string[],
  validator: (value: unknown) => value is T,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const client = resolveScopedRedisClient(
    options?.redisOverride,
    options?.clientRole ?? "public",
  );
  if (!client) {
    return "unavailable";
  }

  if (!validator(data)) {
    return "skipped";
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState =
    options?.cooldownState ?? defaultConventionalRedisCooldownState;
  if (isConventionalRedisInCooldown(now, cooldownState)) {
    return "cooldown";
  }

  const normalizedGenKeys = normalizeGenKeys(genKeys);
  const alignedGens = normalizedGenKeys.map(
    (_, idx) => expectedGens[idx] ?? "0",
  );
  const safeTtl = Math.max(10, Math.floor(ttlSec));
  const envelope: ConventionalRedisEnvelope<T> = {
    v: 1,
    gens: alignedGens,
    cachedAt: now,
    data,
  };

  try {
    const raw = JSON.stringify(envelope);
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        SET_ENVELOPE_WITH_FENCE_SCRIPT,
        [valueKey, ...normalizedGenKeys],
        [raw, String(safeTtl), ...alignedGens],
      ),
      "setRedisConventionalEnvelopeWithFence",
    );
    if (!Array.isArray(res)) {
      tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
      return "failed";
    }
    if (res[0] === "fenced") return "fenced";
    if (res[0] === "inserted") return "inserted";
    return "failed";
  } catch (err) {
    tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao gravar cache convencional no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export interface ConventionalLockAcquireResult {
  status: "acquired" | "busy" | "unavailable" | "cooldown" | "failed";
  acquired: boolean;
  generations: string[];
}

export async function acquireConventionalCacheLock(
  lockKey: string,
  genKeys: string | string[],
  ownerToken: string,
  ttlSec = getConventionalLockTtlSec(),
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalLockAcquireResult> {
  const client = resolveScopedRedisClient(
    options?.redisOverride,
    options?.clientRole ?? "public",
  );
  if (!client) {
    return { status: "unavailable", acquired: false, generations: [] };
  }

  const now = options?.now ? options.now() : Date.now();
  const cooldownState =
    options?.cooldownState ?? defaultConventionalRedisCooldownState;
  if (isConventionalRedisInCooldown(now, cooldownState)) {
    return { status: "cooldown", acquired: false, generations: [] };
  }

  const normalizedGenKeys = normalizeGenKeys(genKeys);
  const safeTtl = Math.max(2, Math.floor(ttlSec));

  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        ACQUIRE_CONVENTIONAL_LOCK_SCRIPT,
        [lockKey, ...normalizedGenKeys],
        [ownerToken, String(safeTtl)],
      ),
      "acquireConventionalCacheLock",
    );
    if (!Array.isArray(res) || res.length < 1 + normalizedGenKeys.length) {
      tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
      return { status: "failed", acquired: false, generations: [] };
    }
    const status = res[0] === "acquired" ? "acquired" : "busy";
    const generations = normalizedGenKeys.map(
      (_, idx) => extractGenToken(res[idx + 1]) ?? "0",
    );
    return {
      status,
      acquired: status === "acquired",
      generations,
    };
  } catch (err) {
    tripConventionalRedisCooldown(options?.cooldownMs, now, cooldownState);
    console.warn(
      "[redis] Aviso ao adquirir lock convencional no Redis (cooldown ativado):",
      err instanceof Error ? err.message : err,
    );
    return { status: "failed", acquired: false, generations: [] };
  }
}

export async function releaseConventionalCacheLock(
  lockKey: string,
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<"released" | "not_owner" | "unavailable" | "failed"> {
  const client = resolveScopedRedisClient(
    options?.redisOverride,
    options?.clientRole ?? "public",
  );
  if (!client) {
    return "unavailable";
  }

  try {
    const res = await withRedisTimeout(
      client.eval<string[], unknown[]>(
        RELEASE_CONVENTIONAL_LOCK_SCRIPT,
        [lockKey],
        [ownerToken],
      ),
      "releaseConventionalCacheLock",
    );
    if (Array.isArray(res) && res[0] === "released") {
      return "released";
    }
    if (Array.isArray(res) && res[0] === "not_owner") {
      return "not_owner";
    }
    return "failed";
  } catch (err) {
    console.warn(
      "[redis] Aviso ao liberar lock convencional no Redis:",
      err instanceof Error ? err.message : err,
    );
    return "failed";
  }
}

export async function invalidateRedisAutomaticNews(
  season?: string,
  year?: number,
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  const keys = [CONVENTIONAL_NEWS_GEN_KEY];
  if (season && year) {
    keys.push(buildConventionalNewsRedisKey(season, year));
  }

  try {
    await withRedisTimeout(
      client.eval<[string], number>(INVALIDATE_IDS_SCRIPT, keys, ["1"]),
      "invalidateRedisAutomaticNews",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "automatic_news",
      event: "redis_failure",
      key: CONVENTIONAL_NEWS_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar notícias automáticas no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export async function invalidateRedisNewsCalendar(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_3");
  if (!client) return { ok: true, skipped: true };

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [NEWS_CALENDAR_GEN_KEY],
        ["1"],
      ),
      "invalidateRedisNewsCalendar",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "news_calendar",
      event: "redis_failure",
      key: NEWS_CALENDAR_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar calendário de notícias no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export async function invalidateRedisRecommendations(
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [RECOMMENDATIONS_GEN_KEY],
        ["1"],
      ),
      "invalidateRedisRecommendations",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    emitCacheDiagnostic({
      domain: "recommendations",
      event: "redis_failure",
      key: RECOMMENDATIONS_GEN_KEY,
      status: "invalidation_failed",
      error: errorMessage,
    });
    console.warn("[redis] Aviso ao invalidar recomendações no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export async function invalidateRedisAnimeInfo(
  animeId?: string | number | null,
  externalIds?: {
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
    extraIds?: Array<string | number | null | undefined>;
  },
  redisOverride?: RedisEvalClient | null,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };

  try {
    const normalizedAnimeId =
      typeof animeId === "number"
        ? Number.isFinite(animeId) && animeId > 0
          ? String(Math.floor(animeId))
          : null
        : animeId;
    const idList = collectCatalogInvalidationTargetIds(
      normalizedAnimeId,
      externalIds,
    );
    if (idList.length > 0) {
      const genKeys = idList.map((tid) => `${ANIME_INFO_ID_GEN_PREFIX}${tid}`);
      const directValueKeys = new Set<string>();
      for (const tid of idList) {
        if (/^\d+$/.test(tid)) {
          directValueKeys.add(buildAnimeInfoRedisKey(tid));
        }
      }
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [...genKeys, ...Array.from(directValueKeys)],
          [String(genKeys.length)],
        ),
        "invalidateRedisAnimeInfo.ids",
      );
    } else {
      await withRedisTimeout(
        client.eval<[string], number>(
          INVALIDATE_IDS_SCRIPT,
          [ANIME_INFO_GLOBAL_GEN_KEY],
          ["1"],
        ),
        "invalidateRedisAnimeInfo.global",
      );
    }
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "anime_info",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: ANIME_INFO_GLOBAL_GEN_KEY,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar info de anime no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

// =============================================================================
// Etapa A1.4 — Visibilidade Pública L2, Sitemap L2, Episódios Paginados L2,
// Browse/Busca L2, Cooldown States e Diagnóstico Agregado
// =============================================================================

export type CacheDiagnosticEventType =
  | "l1_hit"
  | "l1_miss"
  | "l2_hit"
  | "l2_timeout"
  | "miss"
  | "rebuild"
  | "fallback"
  | "neon_query"
  | "turso_query"
  | "db_query_error"
  | "neon_query_error"
  | "turso_query_error"
  | "invalidation"
  | "redis_failure"
  | "rebuild_failure"
  | "visibility_blocked";

export function resolveRedisReadDiagnosticStatus(
  read: { status: string; timedOut?: boolean } | null | undefined,
): string {
  if (!read) return "unavailable";
  if (read.status === "failed" && read.timedOut) return "timeout";
  return read.status;
}

export interface CacheDiagnosticEvent {
  domain: string;
  event: CacheDiagnosticEventType;
  key?: string;
  status?: string;
  durationMs?: number;
  count?: number;
  error?: string;
  meta?: Record<string, string | number | boolean | null | undefined>;
}

const SENSITIVE_KEY_VALUE_RE =
  /\b(token|auth|password|passwd|secret|apikey|api_key|cookie|session|authorization)\s*[:=]\s*[^\s,;]+/gi;

function sanitizeDiagnosticText(raw?: string): string | undefined {
  if (!raw) return undefined;
  let cleaned = raw;
  const livePublicUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL?.trim()
      : undefined;
  const livePublicToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN?.trim()
      : undefined;
  const livePublic2Url =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_PUBLIC_2?.trim()
      : undefined;
  const livePublic2Token =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_2?.trim()
      : undefined;
  const livePublic3Url =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_PUBLIC_3?.trim()
      : undefined;
  const livePublic3Token =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_PUBLIC_3?.trim()
      : undefined;
  const liveInternalUrl =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_URL_INTERNAL?.trim()
      : undefined;
  const liveInternalToken =
    typeof process !== "undefined"
      ? process.env.UPSTASH_REDIS_REST_TOKEN_INTERNAL?.trim()
      : undefined;

  for (const urlSecret of [
    restUrl,
    livePublicUrl,
    public2RestUrl,
    livePublic2Url,
    public3RestUrl,
    livePublic3Url,
    internalRestUrl,
    liveInternalUrl,
  ]) {
    if (urlSecret) cleaned = cleaned.split(urlSecret).join("[REDACTED_URL]");
  }
  for (const tokenSecret of [
    restToken,
    livePublicToken,
    public2RestToken,
    livePublic2Token,
    public3RestToken,
    livePublic3Token,
    internalRestToken,
    liveInternalToken,
  ]) {
    if (tokenSecret) cleaned = cleaned.split(tokenSecret).join("[REDACTED]");
  }
  return cleaned
    .replace(/https?:\/\/[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(SENSITIVE_KEY_VALUE_RE, "$1=[REDACTED]")
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
    .slice(0, 180);
}

export function emitCacheDiagnostic(input: CacheDiagnosticEvent): void {
  try {
    ingestCacheDiagnosticEvent(input);
    const payload: Record<string, unknown> = {
      telemetry: true,
      layer: "hikari_cache_a1_4",
      domain: input.domain,
      event: input.event,
      timestamp: new Date().toISOString(),
    };
    if (input.key) {
      payload.key = sanitizeDiagnosticText(input.key);
    }
    if (input.status) {
      payload.status = input.status;
    }
    if (typeof input.durationMs === "number" && Number.isFinite(input.durationMs)) {
      payload.durationMs = Math.max(0, Math.round(input.durationMs));
    }
    if (typeof input.count === "number" && Number.isFinite(input.count)) {
      payload.count = Math.max(0, Math.floor(input.count));
    }
    if (input.error) {
      payload.error = sanitizeDiagnosticText(input.error);
    }
    if (input.meta) {
      const safeMeta: Record<string, string | number | boolean | null> = {};
      for (const [k, v] of Object.entries(input.meta)) {
        if (v === undefined) continue;
        if (/token|secret|password|auth|email|cookie|session|key|url/i.test(k)) {
          continue;
        }
        safeMeta[k] = typeof v === "string" ? sanitizeDiagnosticText(v) ?? "" : v;
      }
      if (Object.keys(safeMeta).length > 0) {
        payload.meta = safeMeta;
      }
    }

    const line = JSON.stringify(payload);
    if (
      input.event === "redis_failure" ||
      input.event === "rebuild_failure" ||
      input.event === "l2_timeout" ||
      input.event === "db_query_error" ||
      input.event === "neon_query_error" ||
      input.event === "turso_query_error"
    ) {
      console.warn(line);
    } else if (
      typeof process !== "undefined" &&
      process.env.HIKARI_CACHE_DIAGNOSTICS === "1"
    ) {
      console.info(line);
    }
  } catch {
    // Fail-open: nunca quebra fluxo por falha de logging
  }
}

export const catalogIndexRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const catalogEpisodesRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const visibilityRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const sitemapRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const paginatedEpisodesRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const browseRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const publicSearchRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const calendarRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};
export const catalogSearchRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};

// --- Visibilidade Pública L2 (A1.1 + A1.4) ---
export const PUBLIC_VISIBILITY_REDIS_KEY = "hikari:public:visibility:v1";
export const PUBLIC_VISIBILITY_GEN_KEY = "hikari:public:visibility:gen:v1";
export const PUBLIC_VISIBILITY_LOCK_KEY = "hikari:cache:lock:v1:public-visibility";

export function getPublicVisibilityRedisTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_VISIBILITY_REDIS_TTL_SEC", 300, 15, 86_400);
}
export function getPublicVisibilityL1TtlMs(): number {
  return parseConventionalIntEnv("HIKARI_VISIBILITY_L1_TTL_MS", 30_000, 1_000, 600_000);
}
export function getPublicVisibilityLockTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_VISIBILITY_LOCK_TTL_SEC", 15, 2, 120);
}
export function getPublicVisibilityRedisCooldownMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_VISIBILITY_REDIS_COOLDOWN_MS",
    30_000,
    1_000,
    300_000,
  );
}

export interface SerializedPublicVisibilityContext {
  blockedCatalogIds: string[];
  blockedAnilistIds: number[];
  blockedMalIds: number[];
  blockedKitsuIds: number[];
  countryByCatalogId: Array<[string, string]>;
  countryByAnilistId: Array<[number, string]>;
  aliasToCanonicalId: Array<[string, string]>;
}

export function isValidSerializedVisibilityContext(
  value: unknown,
): value is SerializedPublicVisibilityContext {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SerializedPublicVisibilityContext>;
  return (
    Array.isArray(v.blockedCatalogIds) &&
    v.blockedCatalogIds.every((id) => typeof id === "string") &&
    Array.isArray(v.blockedAnilistIds) &&
    v.blockedAnilistIds.every((id) => typeof id === "number" && Number.isFinite(id)) &&
    Array.isArray(v.blockedMalIds) &&
    v.blockedMalIds.every((id) => typeof id === "number" && Number.isFinite(id)) &&
    Array.isArray(v.blockedKitsuIds) &&
    v.blockedKitsuIds.every((id) => typeof id === "number" && Number.isFinite(id)) &&
    Array.isArray(v.countryByCatalogId) &&
    v.countryByCatalogId.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    ) &&
    Array.isArray(v.countryByAnilistId) &&
    v.countryByAnilistId.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "number" &&
        typeof pair[1] === "string",
    ) &&
    Array.isArray(v.aliasToCanonicalId) &&
    v.aliasToCanonicalId.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    )
  );
}

export async function getRedisPublicVisibilityWithFence(
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<SerializedPublicVisibilityContext>> {
  const scope = options?.sourceScope;
  return getRedisConventionalEnvelopeWithFence<SerializedPublicVisibilityContext>(
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_REDIS_KEY, scope),
    [resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope)],
    isValidSerializedVisibilityContext,
    {
      cooldownState: visibilityRedisCooldownState,
      cooldownMs: getPublicVisibilityRedisCooldownMs(),
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function setRedisPublicVisibilityWithFence(
  data: SerializedPublicVisibilityContext,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  return setRedisConventionalEnvelopeWithFence<SerializedPublicVisibilityContext>(
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_REDIS_KEY, scope),
    [resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope)],
    data,
    getPublicVisibilityRedisTtlSec(),
    expectedGens,
    isValidSerializedVisibilityContext,
    {
      cooldownState: visibilityRedisCooldownState,
      cooldownMs: getPublicVisibilityRedisCooldownMs(),
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function acquirePublicVisibilityLock(
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalLockAcquireResult> {
  const scope = options?.sourceScope;
  return acquireConventionalCacheLock(
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_LOCK_KEY, scope),
    [resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope)],
    ownerToken,
    getPublicVisibilityLockTtlSec(),
    {
      cooldownState: visibilityRedisCooldownState,
      cooldownMs: getPublicVisibilityRedisCooldownMs(),
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function releasePublicVisibilityLock(
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<"released" | "not_owner" | "unavailable" | "failed"> {
  return releaseConventionalCacheLock(
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_LOCK_KEY, options?.sourceScope),
    ownerToken,
    {
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function invalidateRedisPublicVisibility(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) return { ok: true, skipped: true };
  const valueKey = resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey, valueKey],
        ["1"],
      ),
      "invalidateRedisPublicVisibility",
    );
    emitCacheDiagnostic({
      domain: "visibility",
      event: "invalidation",
      key: valueKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "visibility",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: valueKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar visibilidade pública no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

// --- Sitemap L2 (A1.4) ---
export const SITEMAP_REDIS_KEY = "hikari:sitemap:animes:v1";
export const SITEMAP_GEN_KEY = "hikari:sitemap:gen:v1";
export const SITEMAP_LOCK_KEY = "hikari:cache:lock:v1:sitemap";

export function getSitemapRedisTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_SITEMAP_REDIS_TTL_SEC", 86_400, 60, 604_800);
}
export function getSitemapL1TtlMs(): number {
  return parseConventionalIntEnv("HIKARI_SITEMAP_L1_TTL_MS", 3_600_000, 5_000, 86_400_000);
}
export function getSitemapLockTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_SITEMAP_LOCK_TTL_SEC", 20, 2, 180);
}
export function getSitemapRedisCooldownMs(): number {
  return parseConventionalIntEnv("HIKARI_SITEMAP_REDIS_COOLDOWN_MS", 30_000, 1_000, 300_000);
}

export interface SitemapCacheItem {
  id: string;
  episodesCount: number;
  lastmod: string;
}

export function isValidSitemapCachePayload(
  value: unknown,
): value is SitemapCacheItem[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SitemapCacheItem).id === "string" &&
      (item as SitemapCacheItem).id.trim().length > 0 &&
      typeof (item as SitemapCacheItem).episodesCount === "number" &&
      Number.isFinite((item as SitemapCacheItem).episodesCount) &&
      (item as SitemapCacheItem).episodesCount >= 1 &&
      typeof (item as SitemapCacheItem).lastmod === "string" &&
      (item as SitemapCacheItem).lastmod.trim().length > 0,
  );
}

export async function getRedisSitemapCatalogWithFence(
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<SitemapCacheItem[]>> {
  const scope = options?.sourceScope;
  return getRedisConventionalEnvelopeWithFence<SitemapCacheItem[]>(
    resolveCatalogScopedRedisKey(SITEMAP_REDIS_KEY, scope),
    [
      resolveCatalogScopedRedisKey(SITEMAP_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidSitemapCachePayload,
    {
      cooldownState: sitemapRedisCooldownState,
      cooldownMs: getSitemapRedisCooldownMs(),
      ...options,
    },
  );
}

export async function setRedisSitemapCatalogWithFence(
  items: SitemapCacheItem[],
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  return setRedisConventionalEnvelopeWithFence<SitemapCacheItem[]>(
    resolveCatalogScopedRedisKey(SITEMAP_REDIS_KEY, scope),
    [
      resolveCatalogScopedRedisKey(SITEMAP_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    items,
    getSitemapRedisTtlSec(),
    expectedGens,
    isValidSitemapCachePayload,
    {
      cooldownState: sitemapRedisCooldownState,
      cooldownMs: getSitemapRedisCooldownMs(),
      ...options,
    },
  );
}

export async function acquireSitemapLock(
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalLockAcquireResult> {
  const scope = options?.sourceScope;
  return acquireConventionalCacheLock(
    resolveCatalogScopedRedisKey(SITEMAP_LOCK_KEY, scope),
    [
      resolveCatalogScopedRedisKey(SITEMAP_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    ownerToken,
    getSitemapLockTtlSec(),
    {
      cooldownState: sitemapRedisCooldownState,
      cooldownMs: getSitemapRedisCooldownMs(),
      ...options,
    },
  );
}

export async function releaseSitemapLock(
  ownerToken: string,
  options?: ConventionalRedisCallOptions,
): Promise<"released" | "not_owner" | "unavailable" | "failed"> {
  return releaseConventionalCacheLock(
    resolveCatalogScopedRedisKey(SITEMAP_LOCK_KEY, options?.sourceScope),
    ownerToken,
    options,
  );
}

export async function invalidateRedisSitemap(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  const valueKey = resolveCatalogScopedRedisKey(SITEMAP_REDIS_KEY, sourceScope);
  const genKey = resolveCatalogScopedRedisKey(SITEMAP_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey, valueKey],
        ["1"],
      ),
      "invalidateRedisSitemap",
    );
    emitCacheDiagnostic({
      domain: "sitemap",
      event: "invalidation",
      key: valueKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "sitemap",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: valueKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar sitemap no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

// --- Episódios Paginados `/episodes` L2 (A1.4) ---
export const PUBLIC_PAGINATED_EPISODES_REDIS_KEY_PREFIX =
  "hikari:episodes:public:paginated:v1:";
export const PUBLIC_PAGINATED_EPISODES_GEN_KEY =
  "hikari:episodes:public:paginated:gen:v1";
export const PUBLIC_PAGINATED_EPISODES_LOCK_KEY_PREFIX =
  "hikari:cache:lock:v1:paginated-episodes:";

export function getPaginatedPublicEpisodesRedisTtlSec(): number {
  return parseConventionalIntEnv(
    "HIKARI_PUBLIC_EPISODES_REDIS_TTL_SEC",
    120,
    15,
    86_400,
  );
}
export function getPaginatedPublicEpisodesL1TtlMs(): number {
  return parseConventionalIntEnv(
    "HIKARI_PUBLIC_EPISODES_L1_TTL_MS",
    60_000,
    1_000,
    600_000,
  );
}

export function buildPaginatedPublicEpisodesRedisKey(params: {
  page: number;
  pageSize: number;
  animeId?: string | null;
  q?: string | null;
}): string {
  const cleanAnimeId = params.animeId?.trim() || "all";
  const cleanQ = params.q?.trim().toLowerCase().replace(/\s+/g, " ") || "";
  const scope = `${params.page}:${params.pageSize}:${cleanAnimeId}:${cleanQ}`;
  return `${PUBLIC_PAGINATED_EPISODES_REDIS_KEY_PREFIX}${fnv1aHex(scope)}`;
}

export function isValidPaginatedPublicEpisodesPayload(
  value: unknown,
): value is PaginatedPublicEpisodesResult {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<PaginatedPublicEpisodesResult>;
  if (v.status !== "success" && v.status !== "empty") return false;
  if (!Array.isArray(v.episodes)) return false;
  if (
    typeof v.totalCount !== "number" ||
    !Number.isFinite(v.totalCount) ||
    v.totalCount < 0 ||
    typeof v.page !== "number" ||
    !Number.isFinite(v.page) ||
    v.page < 1 ||
    typeof v.pageSize !== "number" ||
    !Number.isFinite(v.pageSize) ||
    v.pageSize < 1 ||
    typeof v.totalPages !== "number" ||
    !Number.isFinite(v.totalPages) ||
    v.totalPages < 1
  ) {
    return false;
  }
  return v.episodes.every(isValidPublicEpisodeShape);
}

export async function getRedisPaginatedPublicEpisodesWithFence(
  params: {
    page: number;
    pageSize: number;
    animeId?: string | null;
    q?: string | null;
  },
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<PaginatedPublicEpisodesResult>> {
  const scope = options?.sourceScope;
  const valueKey = resolveCatalogScopedRedisKey(
    buildPaginatedPublicEpisodesRedisKey(params),
    scope,
  );
  return getRedisConventionalEnvelopeWithFence<PaginatedPublicEpisodesResult>(
    valueKey,
    [
      resolveCatalogScopedRedisKey(PUBLIC_PAGINATED_EPISODES_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidPaginatedPublicEpisodesPayload,
    {
      cooldownState: paginatedEpisodesRedisCooldownState,
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function setRedisPaginatedPublicEpisodesWithFence(
  params: {
    page: number;
    pageSize: number;
    animeId?: string | null;
    q?: string | null;
  },
  data: PaginatedPublicEpisodesResult,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  const valueKey = resolveCatalogScopedRedisKey(
    buildPaginatedPublicEpisodesRedisKey(params),
    scope,
  );
  return setRedisConventionalEnvelopeWithFence<PaginatedPublicEpisodesResult>(
    valueKey,
    [
      resolveCatalogScopedRedisKey(PUBLIC_PAGINATED_EPISODES_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    data,
    getPaginatedPublicEpisodesRedisTtlSec(),
    expectedGens,
    isValidPaginatedPublicEpisodesPayload,
    {
      cooldownState: paginatedEpisodesRedisCooldownState,
      ...options,
      clientRole: "public_2",
    },
  );
}

export async function invalidateRedisPublicPaginatedEpisodes(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride, "public_2");
  if (!client) return { ok: true, skipped: true };
  const genKey = resolveCatalogScopedRedisKey(
    PUBLIC_PAGINATED_EPISODES_GEN_KEY,
    sourceScope,
  );
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey],
        ["1"],
      ),
      "invalidateRedisPublicPaginatedEpisodes",
    );
    emitCacheDiagnostic({
      domain: "paginated_episodes",
      event: "invalidation",
      key: genKey,
      status: "ok",
    });
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "paginated_episodes",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: genKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn(
      "[redis] Aviso ao invalidar episódios paginados no Redis:",
      errorMessage,
    );
    return { ok: false, error: errorMessage };
  }
}

// --- Browse & Busca Pública L2 (A1.4) ---
export const BROWSE_REDIS_KEY_PREFIX = "hikari:browse:v1:";
export const BROWSE_GEN_KEY = "hikari:browse:gen:v1";

export const SEARCH_PUBLIC_REDIS_KEY_PREFIX = "hikari:search:public:v1:";
export const SEARCH_PUBLIC_GEN_KEY = "hikari:search:public:gen:v1";

export function getBrowseRedisTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_BROWSE_REDIS_TTL_SEC", 600, 30, 86_400);
}
export function getPublicSearchRedisTtlSec(): number {
  return parseConventionalIntEnv("HIKARI_PUBLIC_SEARCH_REDIS_TTL_SEC", 300, 30, 86_400);
}

export function isValidSearchResultPayload(
  value: unknown,
): value is SearchResult {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<SearchResult>;
  if (!Array.isArray(v.items)) return false;
  if (typeof v.page !== "number" || !Number.isFinite(v.page)) return false;
  if (typeof v.hasNext !== "boolean") return false;
  if (v.source !== "anilist" && v.source !== "jikan" && v.source !== "kitsu") {
    return false;
  }
  return v.items.every(
    (item) =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SlimAnime).id === "string" &&
      (item as SlimAnime).id.length > 0 &&
      Boolean((item as SlimAnime).titles) &&
      typeof (item as SlimAnime).titles === "object",
  );
}

export function buildBrowseRedisKey(params: {
  section: string;
  season?: string;
  year?: number;
  genre?: string;
  page: number;
}): string {
  const scope = [
    params.section,
    params.season || "",
    params.year ?? "",
    params.genre || "all",
    params.page,
  ].join(":");
  return `${BROWSE_REDIS_KEY_PREFIX}${fnv1aHex(scope)}`;
}

export async function getRedisBrowseWithFence(
  params: {
    section: string;
    season?: string;
    year?: number;
    genre?: string;
    page: number;
  },
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<SearchResult>> {
  const scope = options?.sourceScope;
  return getRedisConventionalEnvelopeWithFence<SearchResult>(
    resolveCatalogScopedRedisKey(buildBrowseRedisKey(params), scope),
    [
      resolveCatalogScopedRedisKey(BROWSE_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidSearchResultPayload,
    {
      cooldownState: browseRedisCooldownState,
      ...options,
    },
  );
}

export async function setRedisBrowseWithFence(
  params: {
    section: string;
    season?: string;
    year?: number;
    genre?: string;
    page: number;
  },
  data: SearchResult,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  return setRedisConventionalEnvelopeWithFence<SearchResult>(
    resolveCatalogScopedRedisKey(buildBrowseRedisKey(params), scope),
    [
      resolveCatalogScopedRedisKey(BROWSE_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    data,
    getBrowseRedisTtlSec(),
    expectedGens,
    isValidSearchResultPayload,
    {
      cooldownState: browseRedisCooldownState,
      ...options,
    },
  );
}

export async function invalidateRedisBrowse(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  const genKey = resolveCatalogScopedRedisKey(BROWSE_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey],
        ["1"],
      ),
      "invalidateRedisBrowse",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "browse",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: genKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar browse no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

export function buildPublicSearchRedisKey(params: {
  q?: string;
  genre?: string;
  year?: string;
  format?: string;
  status?: string;
  sort?: string;
  page?: number;
}): string {
  const scope = [
    (params.q || "").trim().toLowerCase().replace(/\s+/g, " "),
    params.genre || "",
    params.year || "",
    params.format || "",
    params.status || "",
    params.sort || "",
    params.page ?? 1,
  ].join("|");
  return `${SEARCH_PUBLIC_REDIS_KEY_PREFIX}${fnv1aHex(scope)}`;
}

export async function getRedisPublicSearchWithFence(
  params: {
    q?: string;
    genre?: string;
    year?: string;
    format?: string;
    status?: string;
    sort?: string;
    page?: number;
  },
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<SearchResult>> {
  const scope = options?.sourceScope;
  return getRedisConventionalEnvelopeWithFence<SearchResult>(
    resolveCatalogScopedRedisKey(buildPublicSearchRedisKey(params), scope),
    [
      resolveCatalogScopedRedisKey(SEARCH_PUBLIC_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    isValidSearchResultPayload,
    {
      cooldownState: publicSearchRedisCooldownState,
      ...options,
    },
  );
}

export async function setRedisPublicSearchWithFence(
  params: {
    q?: string;
    genre?: string;
    year?: string;
    format?: string;
    status?: string;
    sort?: string;
    page?: number;
  },
  data: SearchResult,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const scope = options?.sourceScope;
  return setRedisConventionalEnvelopeWithFence<SearchResult>(
    resolveCatalogScopedRedisKey(buildPublicSearchRedisKey(params), scope),
    [
      resolveCatalogScopedRedisKey(SEARCH_PUBLIC_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, scope),
      resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, scope),
    ],
    data,
    getPublicSearchRedisTtlSec(),
    expectedGens,
    isValidSearchResultPayload,
    {
      cooldownState: publicSearchRedisCooldownState,
      ...options,
    },
  );
}

export async function invalidateRedisPublicSearch(
  redisOverride?: RedisEvalClient | null,
  sourceScope?: RedisCatalogReadSource,
): Promise<RedisInvalidationResult> {
  const client = resolveScopedRedisClient(redisOverride);
  if (!client) return { ok: true, skipped: true };
  const genKey = resolveCatalogScopedRedisKey(SEARCH_PUBLIC_GEN_KEY, sourceScope);
  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        INVALIDATE_IDS_SCRIPT,
        [genKey],
        ["1"],
      ),
      "invalidateRedisPublicSearch",
    );
    return { ok: true };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    const timedOut = isRedisTimeoutError(err);
    emitCacheDiagnostic({
      domain: "public_search",
      event: timedOut ? "l2_timeout" : "redis_failure",
      key: genKey,
      status: timedOut ? "invalidation_timeout" : "invalidation_failed",
      error: errorMessage,
      meta: { countsAsFallback: false },
    });
    console.warn("[redis] Aviso ao invalidar busca pública no Redis:", errorMessage);
    return { ok: false, error: errorMessage };
  }
}

/* ============================================================================
 * Segurança adaptativa: Rate limiting atômico e revogação de cookie de confiança
 * ========================================================================== */

const SECURITY_GATE_ATOMIC_SCRIPT = `
local checkRevoked = tonumber(ARGV[1]) or 0
local windowSec = tonumber(ARGV[2]) or 60
local weight = tonumber(ARGV[3]) or 1

local revoked = 0
if checkRevoked == 1 and KEYS[1] ~= "__none__" then
  revoked = redis.call("EXISTS", KEYS[1])
end

local primaryCount = 0
local primaryTtl = windowSec
if KEYS[2] ~= "__none__" then
  if weight > 0 then
    primaryCount = redis.call("INCRBY", KEYS[2], weight)
    if primaryCount == weight then
      redis.call("EXPIRE", KEYS[2], windowSec)
      primaryTtl = windowSec
    else
      local ttl = redis.call("TTL", KEYS[2])
      if ttl < 0 then
        redis.call("EXPIRE", KEYS[2], windowSec)
        primaryTtl = windowSec
      else
        primaryTtl = ttl
      end
    end
  else
    primaryCount = tonumber(redis.call("GET", KEYS[2]) or "0") or 0
    local ttl = redis.call("TTL", KEYS[2])
    primaryTtl = ttl > 0 and ttl or 0
  end
end

local secondaryCount = 0
local secondaryTtl = windowSec
if KEYS[3] ~= "__none__" then
  if weight > 0 then
    secondaryCount = redis.call("INCRBY", KEYS[3], weight)
    if secondaryCount == weight then
      redis.call("EXPIRE", KEYS[3], windowSec)
      secondaryTtl = windowSec
    else
      local ttl = redis.call("TTL", KEYS[3])
      if ttl < 0 then
        redis.call("EXPIRE", KEYS[3], windowSec)
        secondaryTtl = windowSec
      else
        secondaryTtl = ttl
      end
    end
  else
    secondaryCount = tonumber(redis.call("GET", KEYS[3]) or "0") or 0
    local ttl = redis.call("TTL", KEYS[3])
    secondaryTtl = ttl > 0 and ttl or 0
  end
end

return { revoked, primaryCount, primaryTtl, secondaryCount, secondaryTtl }
`;

const SECURITY_REVOKE_JTI_SCRIPT = `
local ttl = tonumber(ARGV[1]) or 86400
if ttl < 60 then ttl = 60 end
redis.call("SET", KEYS[1], "1", "EX", ttl)
return 1
`;

export function buildTrustRevokedRedisKey(jti: string): string {
  return `sec:trust:revoked:${jti}`;
}

export interface AdaptiveSecurityRedisCheckInput {
  revokedKey?: string | null;
  primaryKey?: string | null;
  secondaryKey?: string | null;
  windowSec: number;
  weight?: number;
  redisOverride?: RedisEvalClient | null;
  timeoutMs?: number;
}

export interface AdaptiveSecurityRedisCheckResult {
  available: boolean;
  revoked: boolean;
  primaryCount: number;
  primaryTtlSec: number;
  secondaryCount: number;
  secondaryTtlSec: number;
}

export async function checkAndTrackAdaptiveSecurityGate(
  input: AdaptiveSecurityRedisCheckInput,
): Promise<AdaptiveSecurityRedisCheckResult> {
  const client = resolveScopedRedisClient(input.redisOverride);
  if (!client) {
    return {
      available: false,
      revoked: false,
      primaryCount: 0,
      primaryTtlSec: 0,
      secondaryCount: 0,
      secondaryTtlSec: 0,
    };
  }

  const key1 = input.revokedKey?.trim() || "__none__";
  const key2 = input.primaryKey?.trim() || "__none__";
  const key3 = input.secondaryKey?.trim() || "__none__";
  const checkRevoked = key1 !== "__none__" ? "1" : "0";
  const windowSec = Math.max(1, Math.floor(input.windowSec));
  const weight = Math.max(0, Math.floor(input.weight ?? 1));

  try {
    const raw = await withRedisTimeout(
      client.eval<[string, string, string], unknown>(
        SECURITY_GATE_ATOMIC_SCRIPT,
        [key1, key2, key3],
        [checkRevoked, String(windowSec), String(weight)],
      ),
      "checkAndTrackAdaptiveSecurityGate",
      input.timeoutMs ?? REDIS_TIMEOUT_MS,
    );

    const arr = Array.isArray(raw) ? raw : [];
    return {
      available: true,
      revoked: Number(arr[0]) === 1,
      primaryCount: Number(arr[1]) || 0,
      primaryTtlSec: Math.max(0, Number(arr[2]) || 0),
      secondaryCount: Number(arr[3]) || 0,
      secondaryTtlSec: Math.max(0, Number(arr[4]) || 0),
    };
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Falha no rate limit adaptativo (fallback seguro):", errorMessage);
    return {
      available: false,
      revoked: false,
      primaryCount: 0,
      primaryTtlSec: 0,
      secondaryCount: 0,
      secondaryTtlSec: 0,
    };
  }
}

export async function revokeTrustJtiInRedis(
  jti: string,
  ttlSec: number,
  options?: { redisOverride?: RedisEvalClient | null; timeoutMs?: number },
): Promise<boolean> {
  const cleanJti = jti.trim();
  if (!cleanJti) return false;
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client) return false;

  try {
    await withRedisTimeout(
      client.eval<[string], number>(
        SECURITY_REVOKE_JTI_SCRIPT,
        [buildTrustRevokedRedisKey(cleanJti)],
        [String(Math.max(60, Math.floor(ttlSec)))],
      ),
      "revokeTrustJtiInRedis",
      options?.timeoutMs ?? REDIS_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

export async function deleteSecurityRedisKey(
  key: string,
  options?: { redisOverride?: RedisEvalClient | null; timeoutMs?: number },
): Promise<void> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client || !key.trim()) return;
  try {
    await withRedisTimeout(
      client.del(key.trim()),
      "deleteSecurityRedisKey",
      options?.timeoutMs ?? REDIS_TIMEOUT_MS,
    );
  } catch {
    // ignore
  }
}

const HOME_CACHE_RELEASE_LOCK_SCRIPT = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export async function acquireHomeCacheLock(
  lockKey: string,
  token: string,
  ttlSec = 10,
  options?: { redisOverride?: RedisEvalClient | null; timeoutMs?: number },
): Promise<boolean> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client || !lockKey.trim() || !token.trim()) return false;
  try {
    const safeTtl = Math.max(1, Math.floor(ttlSec));
    if (typeof (client as any).set === "function") {
      const res = await withRedisTimeout(
        (client as any).set(lockKey.trim(), token.trim(), { nx: true, ex: safeTtl }),
        "acquireHomeCacheLock",
        options?.timeoutMs ?? REDIS_TIMEOUT_MS,
      );
      return res === "OK" || res === true;
    }
    return false;
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Falha ao adquirir lock distribuído (fail-open):", errorMessage);
    return false;
  }
}

export async function releaseHomeCacheLock(
  lockKey: string,
  token: string,
  options?: { redisOverride?: RedisEvalClient | null; timeoutMs?: number },
): Promise<boolean> {
  const client = resolveScopedRedisClient(options?.redisOverride);
  if (!client || !lockKey.trim() || !token.trim()) return false;
  try {
    const res = await withRedisTimeout(
      client.eval<[string], number>(
        HOME_CACHE_RELEASE_LOCK_SCRIPT,
        [lockKey.trim()],
        [token.trim()],
      ),
      "releaseHomeCacheLock",
      options?.timeoutMs ?? REDIS_TIMEOUT_MS,
    );
    return Number(res) === 1;
  } catch (err) {
    const { errorMessage } = sanitizeRedisErrorMessage(err);
    console.warn("[redis] Falha ao liberar lock distribuído:", errorMessage);
    return false;
  }
}

// =============================================================================
// Public Comments & Comment Updates Redis Cache (Anonymous Only)
// =============================================================================

export const COMMENTS_PUBLIC_LIST_REDIS_TTL_SEC = 60;
export const COMMENTS_PUBLIC_UPDATES_REDIS_TTL_SEC = 15;

const COMMENTS_PUBLIC_LIST_REDIS_KEY_PREFIX = "hikari:comments:public:list:v1:";
const COMMENTS_PUBLIC_UPDATES_REDIS_KEY_PREFIX = "hikari:comments:public:updates:v1:";

const defaultCommentsPublicRedisCooldownState: ConventionalRedisCooldownState = {
  cooldownUntil: 0,
};

export function createCommentsPublicRedisCooldownState(): ConventionalRedisCooldownState {
  return { cooldownUntil: 0 };
}

export function resetCommentsPublicRedisCooldown(): void {
  defaultCommentsPublicRedisCooldownState.cooldownUntil = 0;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const hi = Math.floor(bitLen / 0x100000000);
  const lo = bitLen >>> 0;
  view.setUint32(paddedLen - 8, hi, false);
  view.setUint32(paddedLen - 4, lo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

export interface PublicCommentItem {
  id: string;
  animeId: string;
  episodeId: string;
  content: string;
  imageUrl: string | null;
  parentId: string | null;
  isSpoiler: boolean;
  createdAt: string;
  updatedAt: string;
  userId: string;
  userName: string;
  userImage: string | null;
  userNick: string | null;
  likes: number;
  dislikes: number;
  liked: false;
  disliked: false;
  userReaction: null;
}

export interface PublicCommentsListPayload {
  comments: PublicCommentItem[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
  totalRoots: number;
  targetFound: boolean;
  currentUserId: null;
  isAdmin: false;
  currentUserBan: null;
  serverTime: string;
}

export interface PublicCommentsListCacheKeyParams {
  animeId: string;
  episodeId: string | null;
  limit: number;
  sortBy: "recent" | "oldest" | "highlight";
  cursor: {
    v: 1;
    sortBy: "recent" | "oldest";
    createdAt: string;
    id: string;
  } | null;
  targetCommentId: string | null;
}

export interface PublicCommentUpdateItem {
  id: string;
  parentId: string | null;
  userId: string;
  createdAt: string;
}

export interface PublicCommentUpdatesPayload {
  items: PublicCommentUpdateItem[];
  serverTime: string;
  comments?: PublicCommentItem[];
  totalCount?: number;
  totalRoots?: number;
}

export interface PublicCommentUpdatesCacheKeyParams {
  animeId: string;
  episodeId: string;
  since: string;
  includeComments: boolean;
}

export function buildCommentsRoomVersionKey(
  animeId: string,
  episodeId?: string | null,
): string {
  const cleanAnime = animeId.trim();
  const cleanEp = episodeId?.trim() || "anime";
  return `${ROOM_VER_REDIS_KEY_PREFIX}${cleanAnime}:${cleanEp}`;
}

export function buildPublicCommentsListRedisKey(
  params: PublicCommentsListCacheKeyParams,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const canonical = JSON.stringify([
    params.animeId.trim(),
    params.episodeId ? params.episodeId.trim() : null,
    params.limit,
    params.sortBy,
    params.cursor
      ? [
          params.cursor.v,
          params.cursor.sortBy,
          params.cursor.createdAt.trim(),
          params.cursor.id.trim(),
        ]
      : null,
    params.targetCommentId ? params.targetCommentId.trim() : null,
  ]);
  return `${COMMENTS_PUBLIC_LIST_REDIS_KEY_PREFIX}${env}:${activeSource}:${sha256Hex(canonical)}`;
}

export function buildPublicCommentUpdatesRedisKey(
  params: PublicCommentUpdatesCacheKeyParams,
  sourceScope?: RedisCatalogReadSource,
): string {
  const env = resolveHeroEnvironmentName();
  const activeSource = getActiveRedisCatalogSource(sourceScope);
  const canonical = JSON.stringify([
    params.animeId.trim(),
    params.episodeId.trim() || "anime",
    params.since.trim(),
    Boolean(params.includeComments),
  ]);
  return `${COMMENTS_PUBLIC_UPDATES_REDIS_KEY_PREFIX}${env}:${activeSource}:${sha256Hex(canonical)}`;
}

export function isValidPublicCommentItem(raw: unknown): raw is PublicCommentItem {
  if (!raw || typeof raw !== "object") return false;
  const c = raw as Record<string, unknown>;
  return (
    typeof c.id === "string" &&
    c.id.length > 0 &&
    typeof c.animeId === "string" &&
    c.animeId.length > 0 &&
    typeof c.episodeId === "string" &&
    c.episodeId.length > 0 &&
    typeof c.content === "string" &&
    (c.imageUrl === null || typeof c.imageUrl === "string") &&
    (c.parentId === null || typeof c.parentId === "string") &&
    typeof c.isSpoiler === "boolean" &&
    typeof c.createdAt === "string" &&
    c.createdAt.length > 0 &&
    typeof c.updatedAt === "string" &&
    c.updatedAt.length > 0 &&
    typeof c.userId === "string" &&
    c.userId.length > 0 &&
    typeof c.userName === "string" &&
    (c.userImage === null || typeof c.userImage === "string") &&
    (c.userNick === null || typeof c.userNick === "string") &&
    typeof c.likes === "number" &&
    Number.isFinite(c.likes) &&
    c.likes >= 0 &&
    typeof c.dislikes === "number" &&
    Number.isFinite(c.dislikes) &&
    c.dislikes >= 0 &&
    c.liked === false &&
    c.disliked === false &&
    c.userReaction === null
  );
}

export function isValidPublicCommentsListPayload(
  raw: unknown,
): raw is PublicCommentsListPayload {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  if (
    p.currentUserId !== null ||
    p.isAdmin !== false ||
    p.currentUserBan !== null ||
    typeof p.hasMore !== "boolean" ||
    typeof p.targetFound !== "boolean" ||
    typeof p.totalCount !== "number" ||
    !Number.isInteger(p.totalCount) ||
    p.totalCount < 0 ||
    typeof p.totalRoots !== "number" ||
    !Number.isInteger(p.totalRoots) ||
    p.totalRoots < 0 ||
    (p.nextCursor !== null &&
      (typeof p.nextCursor !== "string" || p.nextCursor.length === 0)) ||
    typeof p.serverTime !== "string" ||
    p.serverTime.length === 0 ||
    !Array.isArray(p.comments)
  ) {
    return false;
  }
  return p.comments.every((item) => isValidPublicCommentItem(item));
}

function isValidPublicCommentUpdateItem(
  raw: unknown,
): raw is PublicCommentUpdateItem {
  if (!raw || typeof raw !== "object") return false;
  const item = raw as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    (item.parentId === null || typeof item.parentId === "string") &&
    typeof item.userId === "string" &&
    item.userId.length > 0 &&
    typeof item.createdAt === "string" &&
    item.createdAt.length > 0
  );
}

export function isValidPublicCommentUpdatesPayload(
  raw: unknown,
  expectIncludeComments: boolean,
): raw is PublicCommentUpdatesPayload {
  if (!raw || typeof raw !== "object") return false;
  const p = raw as Record<string, unknown>;
  if (
    "typing" in p ||
    !Array.isArray(p.items) ||
    typeof p.serverTime !== "string" ||
    p.serverTime.length === 0 ||
    !p.items.every((item) => isValidPublicCommentUpdateItem(item))
  ) {
    return false;
  }

  if (expectIncludeComments) {
    if (
      !Array.isArray(p.comments) ||
      !p.comments.every((c) => isValidPublicCommentItem(c)) ||
      typeof p.totalCount !== "number" ||
      !Number.isInteger(p.totalCount) ||
      p.totalCount < 0 ||
      typeof p.totalRoots !== "number" ||
      !Number.isInteger(p.totalRoots) ||
      p.totalRoots < 0
    ) {
      return false;
    }
  } else if (
    p.comments !== undefined ||
    p.totalCount !== undefined ||
    p.totalRoots !== undefined
  ) {
    return false;
  }

  return true;
}

export async function getRedisPublicCommentsListWithFence(
  params: PublicCommentsListCacheKeyParams,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<PublicCommentsListPayload>> {
  const valueKey = buildPublicCommentsListRedisKey(params, options?.sourceScope);
  const genKey = buildCommentsRoomVersionKey(params.animeId, params.episodeId);
  return getRedisConventionalEnvelopeWithFence<PublicCommentsListPayload>(
    valueKey,
    genKey,
    isValidPublicCommentsListPayload,
    {
      ...options,
      clientRole: "internal",
      cooldownState:
        options?.cooldownState ?? defaultCommentsPublicRedisCooldownState,
    },
  );
}

export async function setRedisPublicCommentsListWithFence(
  params: PublicCommentsListCacheKeyParams,
  payload: PublicCommentsListPayload,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const valueKey = buildPublicCommentsListRedisKey(params, options?.sourceScope);
  const genKey = buildCommentsRoomVersionKey(params.animeId, params.episodeId);
  return setRedisConventionalEnvelopeWithFence<PublicCommentsListPayload>(
    valueKey,
    genKey,
    payload,
    COMMENTS_PUBLIC_LIST_REDIS_TTL_SEC,
    expectedGens,
    isValidPublicCommentsListPayload,
    {
      ...options,
      clientRole: "internal",
      cooldownState:
        options?.cooldownState ?? defaultCommentsPublicRedisCooldownState,
    },
  );
}

export async function getRedisPublicCommentUpdatesWithFence(
  params: PublicCommentUpdatesCacheKeyParams,
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisReadResult<PublicCommentUpdatesPayload>> {
  const valueKey = buildPublicCommentUpdatesRedisKey(
    params,
    options?.sourceScope,
  );
  const genKey = buildCommentsRoomVersionKey(params.animeId, params.episodeId);
  return getRedisConventionalEnvelopeWithFence<PublicCommentUpdatesPayload>(
    valueKey,
    genKey,
    (raw): raw is PublicCommentUpdatesPayload =>
      isValidPublicCommentUpdatesPayload(raw, params.includeComments),
    {
      ...options,
      clientRole: "internal",
      cooldownState:
        options?.cooldownState ?? defaultCommentsPublicRedisCooldownState,
    },
  );
}

export async function setRedisPublicCommentUpdatesWithFence(
  params: PublicCommentUpdatesCacheKeyParams,
  payload: PublicCommentUpdatesPayload,
  expectedGens: string[],
  options?: ConventionalRedisCallOptions,
): Promise<ConventionalRedisWriteStatus> {
  const valueKey = buildPublicCommentUpdatesRedisKey(
    params,
    options?.sourceScope,
  );
  const genKey = buildCommentsRoomVersionKey(params.animeId, params.episodeId);
  return setRedisConventionalEnvelopeWithFence<PublicCommentUpdatesPayload>(
    valueKey,
    genKey,
    payload,
    COMMENTS_PUBLIC_UPDATES_REDIS_TTL_SEC,
    expectedGens,
    (raw): raw is PublicCommentUpdatesPayload =>
      isValidPublicCommentUpdatesPayload(raw, params.includeComments),
    {
      ...options,
      clientRole: "internal",
      cooldownState:
        options?.cooldownState ?? defaultCommentsPublicRedisCooldownState,
    },
  );
}







