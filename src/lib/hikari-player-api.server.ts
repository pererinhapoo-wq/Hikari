import { env } from "./env.server";
import { validateHikariPlayerEpisodeId } from "./hikari-player";
import { sanitizeEpisodeThumbnailUrl } from "./published-episodes";

export const DEFAULT_HIKARI_PLAYER_API_TIMEOUT_MS = 5000;

export type HikariPlayerApiConfig =
  | {
      configured: true;
      baseUrl: string;
      token: string;
    }
  | {
      configured: false;
      reason: "missing_env" | "invalid_base_url";
    };

export type HikariPlayerPosterLookupResult =
  | {
      ok: true;
      id: string;
      posterUrl: string | null;
    }
  | {
      ok: false;
      kind:
        | "invalid_id"
        | "unavailable"
        | "not_found"
        | "upstream_auth_error"
        | "upstream_error"
        | "timeout"
        | "aborted"
        | "network_error";
      id: string | null;
      status?: number;
      error: string;
    };

function normalizeHikariPlayerBaseUrl(rawBaseUrl?: string | null): string | null {
  if (!rawBaseUrl || typeof rawBaseUrl !== "string") return null;
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return null;
  }
}

/**
 * Lê e valida exclusivamente no servidor as variáveis de ambiente privadas do Hikari Player:
 * - HIKARI_PLAYER_BASE_URL
 * - HIKARI_PLAYER_API_TOKEN
 *
 * Nunca retorna nem expõe segredos em logs ou respostas HTTP.
 */
export function getHikariPlayerApiConfig(overrides?: {
  baseUrl?: string | null;
  apiToken?: string | null;
}): HikariPlayerApiConfig {
  const rawBaseUrl =
    overrides?.baseUrl !== undefined
      ? overrides.baseUrl?.trim() || undefined
      : env("HIKARI_PLAYER_BASE_URL");
  const rawToken =
    overrides?.apiToken !== undefined
      ? overrides.apiToken?.trim() || undefined
      : env("HIKARI_PLAYER_API_TOKEN");

  if (!rawBaseUrl || !rawToken) {
    return { configured: false, reason: "missing_env" };
  }

  const normalizedBaseUrl = normalizeHikariPlayerBaseUrl(rawBaseUrl);
  if (!normalizedBaseUrl) {
    return { configured: false, reason: "invalid_base_url" };
  }

  return {
    configured: true,
    baseUrl: normalizedBaseUrl,
    token: rawToken,
  };
}

/**
 * Consulta servidor-servidor o endpoint privado do Hikari Player:
 * GET {HIKARI_PLAYER_BASE_URL}/api/internal/episodes/{id}
 * com Authorization: Bearer <HIKARI_PLAYER_API_TOKEN>
 *
 * Extrai exclusivamente `poster_url` e sanitiza a URL antes de retornar.
 */
export async function fetchHikariPlayerEpisodePoster(
  rawEpisodeId: string | null | undefined,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
    baseUrl?: string | null;
    apiToken?: string | null;
  },
): Promise<HikariPlayerPosterLookupResult> {
  const validation = validateHikariPlayerEpisodeId(rawEpisodeId);
  if (!validation.valid || !validation.value) {
    return {
      ok: false,
      kind: "invalid_id",
      id: null,
      error: validation.error || "ID do episódio no Hikari Player inválido.",
    };
  }

  const episodeId = validation.value;
  const config = getHikariPlayerApiConfig(
    options?.baseUrl !== undefined || options?.apiToken !== undefined
      ? {
          baseUrl: options.baseUrl,
          apiToken: options.apiToken,
        }
      : undefined,
  );

  if (!config.configured) {
    return {
      ok: false,
      kind: "unavailable",
      id: episodeId,
      error: "Integração com o Hikari Player indisponível no servidor.",
    };
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs =
    typeof options?.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_HIKARI_PLAYER_API_TIMEOUT_MS;

  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;

  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      return {
        ok: false,
        kind: "aborted",
        id: episodeId,
        error: "Consulta cancelada.",
      };
    }
    options.signal.addEventListener("abort", onCallerAbort, { once: true });
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const targetUrl = `${config.baseUrl}/api/internal/episodes/${encodeURIComponent(episodeId)}`;

  try {
    const response = await fetchImpl(targetUrl, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${config.token}`,
      },
      signal: controller.signal,
    });

    if (response.status === 404) {
      return {
        ok: false,
        kind: "not_found",
        id: episodeId,
        status: 404,
        error: "Episódio não encontrado no Hikari Player.",
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        kind: "upstream_auth_error",
        id: episodeId,
        status: response.status,
        error: "Falha de autenticação ao consultar o Hikari Player.",
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        kind: "upstream_error",
        id: episodeId,
        status: response.status,
        error: `Falha ao consultar o Hikari Player (HTTP ${response.status}).`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        kind: "network_error",
        id: episodeId,
        error: "Resposta inválida do Hikari Player.",
      };
    }

    const rawPosterUrl =
      payload &&
      typeof payload === "object" &&
      "poster_url" in payload &&
      typeof (payload as { poster_url?: unknown }).poster_url === "string"
        ? (payload as { poster_url: string }).poster_url
        : null;

    const cleanPosterUrl = sanitizeEpisodeThumbnailUrl(rawPosterUrl);

    return {
      ok: true,
      id: episodeId,
      posterUrl: cleanPosterUrl,
    };
  } catch {
    if (abortedByCaller) {
      return {
        ok: false,
        kind: "aborted",
        id: episodeId,
        error: "Consulta cancelada.",
      };
    }
    if (timedOut) {
      return {
        ok: false,
        kind: "timeout",
        id: episodeId,
        error: "Tempo esgotado ao consultar o Hikari Player.",
      };
    }
    return {
      ok: false,
      kind: "network_error",
      id: episodeId,
      error: "Falha de comunicação ao consultar o Hikari Player.",
    };
  } finally {
    clearTimeout(timeoutHandle);
    if (options?.signal) {
      options.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

export const HIKARI_PLAYER_POSTER_CACHE_TTL_MS = 10 * 60 * 1000;
export const HIKARI_PLAYER_POSTER_EMPTY_TTL_MS = 2 * 60 * 1000;
export const HIKARI_PLAYER_POSTER_NOT_FOUND_TTL_MS = 60 * 1000;
export const HIKARI_PLAYER_POSTER_FAILURE_COOLDOWN_MS = 30 * 1000;
export const HIKARI_PLAYER_CIRCUIT_BREAKER_THRESHOLD = 3;
export const HIKARI_PLAYER_CIRCUIT_BREAKER_OPEN_MS = 30 * 1000;
export const HIKARI_PLAYER_POSTER_CACHE_MAX_ENTRIES = 1000;

interface CachedPosterEntry {
  result: HikariPlayerPosterLookupResult;
  expiresAt: number;
}

const serverPosterCache = new Map<string, CachedPosterEntry>();
const serverPosterInFlight = new Map<
  string,
  Promise<HikariPlayerPosterLookupResult>
>();
let consecutiveUpstreamFailures = 0;
let circuitOpenUntil = 0;

function setBoundedPosterCacheEntry(
  episodeId: string,
  entry: CachedPosterEntry,
): void {
  if (serverPosterCache.has(episodeId)) {
    serverPosterCache.delete(episodeId);
  } else if (serverPosterCache.size >= HIKARI_PLAYER_POSTER_CACHE_MAX_ENTRIES) {
    const oldestKey = serverPosterCache.keys().next().value;
    if (oldestKey !== undefined) {
      serverPosterCache.delete(oldestKey);
    }
  }
  serverPosterCache.set(episodeId, entry);
}

export function resetHikariPlayerPosterCacheForTesting(): void {
  serverPosterCache.clear();
  serverPosterInFlight.clear();
  consecutiveUpstreamFailures = 0;
  circuitOpenUntil = 0;
}

/**
 * Wrapper com cache TTL limitado em memória, deduplicação singleflight
 * e proteção contra enxurrada de requisições (backoff + circuit breaker)
 * reutilizando integralmente `fetchHikariPlayerEpisodePoster`.
 */
export async function fetchHikariPlayerEpisodePosterCached(
  rawEpisodeId: string | null | undefined,
  options?: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    baseUrl?: string | null;
    apiToken?: string | null;
    now?: () => number;
    positiveTtlMs?: number;
    emptyTtlMs?: number;
    notFoundTtlMs?: number;
    failureCooldownMs?: number;
    circuitBreakerOpenMs?: number;
  },
): Promise<HikariPlayerPosterLookupResult> {
  const validation = validateHikariPlayerEpisodeId(rawEpisodeId);
  if (!validation.valid || !validation.value) {
    return {
      ok: false,
      kind: "invalid_id",
      id: null,
      error: validation.error || "ID do episódio no Hikari Player inválido.",
    };
  }

  const episodeId = validation.value;
  const nowFn = options?.now ?? Date.now;
  const now = nowFn();

  const cached = serverPosterCache.get(episodeId);
  if (cached) {
    if (now < cached.expiresAt) {
      return cached.result;
    }
    serverPosterCache.delete(episodeId);
  }

  if (now < circuitOpenUntil) {
    return {
      ok: false,
      kind: "unavailable",
      id: episodeId,
      error: "Consulta ao Hikari Player temporariamente pausada após falhas recentes.",
    };
  }

  const existingFlight = serverPosterInFlight.get(episodeId);
  if (existingFlight) {
    return existingFlight;
  }

  const positiveTtlMs =
    options?.positiveTtlMs ?? HIKARI_PLAYER_POSTER_CACHE_TTL_MS;
  const emptyTtlMs = options?.emptyTtlMs ?? HIKARI_PLAYER_POSTER_EMPTY_TTL_MS;
  const notFoundTtlMs =
    options?.notFoundTtlMs ?? HIKARI_PLAYER_POSTER_NOT_FOUND_TTL_MS;
  const failureCooldownMs =
    options?.failureCooldownMs ?? HIKARI_PLAYER_POSTER_FAILURE_COOLDOWN_MS;
  const circuitBreakerOpenMs =
    options?.circuitBreakerOpenMs ?? HIKARI_PLAYER_CIRCUIT_BREAKER_OPEN_MS;

  let flightRef: Promise<HikariPlayerPosterLookupResult> | null = null;
  const currentFlight = (async (): Promise<HikariPlayerPosterLookupResult> => {
    try {
      const result = await fetchHikariPlayerEpisodePoster(episodeId, {
        fetchImpl: options?.fetchImpl,
        timeoutMs: options?.timeoutMs,
        baseUrl: options?.baseUrl,
        apiToken: options?.apiToken,
      });

      const settledAt = nowFn();

      if (result.ok) {
        consecutiveUpstreamFailures = 0;
        circuitOpenUntil = 0;
        const ttl = result.posterUrl ? positiveTtlMs : emptyTtlMs;
        if (ttl > 0) {
          setBoundedPosterCacheEntry(episodeId, {
            result,
            expiresAt: settledAt + ttl,
          });
        }
        return result;
      }

      if (result.kind === "not_found") {
        consecutiveUpstreamFailures = 0;
        circuitOpenUntil = 0;
        if (notFoundTtlMs > 0) {
          setBoundedPosterCacheEntry(episodeId, {
            result,
            expiresAt: settledAt + notFoundTtlMs,
          });
        }
        return result;
      }

      if (result.kind === "unavailable") {
        if (failureCooldownMs > 0) {
          setBoundedPosterCacheEntry(episodeId, {
            result,
            expiresAt: settledAt + failureCooldownMs,
          });
        }
        return result;
      }

      if (
        result.kind === "timeout" ||
        result.kind === "network_error" ||
        result.kind === "upstream_error" ||
        result.kind === "upstream_auth_error"
      ) {
        consecutiveUpstreamFailures += 1;
        if (
          consecutiveUpstreamFailures >= HIKARI_PLAYER_CIRCUIT_BREAKER_THRESHOLD
        ) {
          circuitOpenUntil = settledAt + circuitBreakerOpenMs;
        }
        if (failureCooldownMs > 0) {
          setBoundedPosterCacheEntry(episodeId, {
            result,
            expiresAt: settledAt + failureCooldownMs,
          });
        }
      }

      return result;
    } finally {
      if (serverPosterInFlight.get(episodeId) === flightRef) {
        serverPosterInFlight.delete(episodeId);
      }
    }
  })();

  flightRef = currentFlight;
  serverPosterInFlight.set(episodeId, currentFlight);
  return currentFlight;
}

