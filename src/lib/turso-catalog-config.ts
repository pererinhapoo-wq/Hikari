import type { Client } from "@libsql/client/web";
import {
  executeTursoQuery,
  isTursoConfigured,
  pingTurso,
  readTursoConfig,
  sanitizeTursoErrorMessage,
  TursoError,
  type TursoEnvInput,
} from "@/lib/turso";
export const TURSO_PUBLIC_CATALOG_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
] as const;

export const TURSO_CONTROL_TABLES = [
  "_turso_migrations",
  "turso_sync_state",
] as const;

export const TURSO_EXPECTED_CATALOG_INDEXES = [
  "catalog_anime_anilist_idx",
  "catalog_anime_mal_idx",
  "catalog_anime_kitsu_idx",
  "catalog_anime_title_norm_idx",
  "idx_catalog_anime_hidden",
  "catalog_anime_active_idx",
  "idx_catalog_anime_popularity",
  "idx_catalog_anime_trending",
  "idx_catalog_anime_score",
  "idx_catalog_anime_season_year",
  "catalog_anime_country_of_origin_idx",
  "catalog_anime_duplicate_of_id_idx",
  "catalog_anime_updated_id_idx",
  "catalog_season_anime_position_idx",
  "catalog_episode_animeId_idx",
  "catalog_episode_published_recent_idx",
  "catalog_episode_updated_id_idx",
  "episode_sources_ep",
  "episode_sources_ep_lang_prio_idx",
  "episode_sources_ep_prov_lang_url_uidx",
  "idx_catalog_anime_id_alias_current_id",
  "idx_catalog_anime_id_alias_anilist_dub",
  "idx_catalog_anime_id_alias_mal_dub",
  "idx_catalog_anime_id_alias_kitsu_dub",
  "idx_catalog_anime_id_alias_identity_attr",
  "anime_alias_norm_idx",
] as const;

export const TURSO_CATALOG_MIGRATION_MANIFEST = [
  { version: 1, name: "0001_turso_public_catalog_core" },
  { version: 2, name: "0002_turso_public_catalog_indexes" },
] as const;

export const LATEST_TURSO_CATALOG_SCHEMA_VERSION = 2;

export type CatalogReadSource = "neon" | "turso";

export interface CatalogFeatureFlagEnv extends TursoEnvInput {
  HIKARI_CATALOG_READ_SOURCE?: string;
  TURSO_CATALOG_SYNC_ENABLED?: string;
}

export interface TursoPendingMigrationInfo {
  version: number;
  name: string;
}

export interface TursoCatalogReadinessResult {
  ready: boolean;
  source: CatalogReadSource;
  configured: boolean;
  reachable: boolean;
  schemaValid: boolean;
  currentVersion: number;
  expectedVersion: number;
  missingTables: string[];
  missingIndexes?: string[];
  pendingMigrations?: TursoPendingMigrationInfo[];
  errorCode?: string;
  errorMessage?: string;
}

export interface TursoCatalogReadinessOptions {
  clientOverride?: Client | null;
  envOverride?: CatalogFeatureFlagEnv;
  timeoutMs?: number;
  bypassCache?: boolean;
  forceCheck?: boolean;
}

const READINESS_POSITIVE_TTL_MS = 15_000;

let cachedPositiveReadiness: {
  fingerprint: string;
  timestamp: number;
  result: TursoCatalogReadinessResult;
} | null = null;

export function resetTursoCatalogReadinessCacheForTests(): void {
  cachedPositiveReadiness = null;
}

/**
 * Resolve a fonte de leitura do catálogo público.
 * Permanece explicitamente em "neon" por padrão,
 * habilitando "turso" apenas quando HIKARI_CATALOG_READ_SOURCE === "turso".
 */
export function getConfiguredCatalogReadSource(
  env?: CatalogFeatureFlagEnv,
): CatalogReadSource {
  const raw =
    env !== undefined
      ? env.HIKARI_CATALOG_READ_SOURCE
      : typeof process !== "undefined"
        ? process.env.HIKARI_CATALOG_READ_SOURCE
        : undefined;

  return raw?.trim().toLowerCase() === "turso" ? "turso" : "neon";
}

/**
 * Indica se a leitura do catálogo público por Turso foi explicitamente ativada.
 * Desabilitada por padrão.
 */
export function isTursoCatalogReadEnabled(env?: CatalogFeatureFlagEnv): boolean {
  return getConfiguredCatalogReadSource(env) === "turso";
}

/**
 * Valida prontidão síncrona de credenciais para leitura no Turso quando a flag estiver ativa.
 * Nunca faz fallback silencioso para Neon quando Turso é escolhido e não está pronto.
 */
export function assertTursoCatalogReadReady(env?: CatalogFeatureFlagEnv): void {
  if (!isTursoCatalogReadEnabled(env)) {
    return;
  }
  if (typeof window !== "undefined") {
    throw new TursoError(
      "Leitura do catálogo via Turso é exclusiva do servidor.",
      "SERVER_ONLY",
    );
  }
  if (!isTursoConfigured(env)) {
    throw new TursoError(
      "Leitura do catálogo via Turso está ativa, mas as credenciais TURSO_DATABASE_URL/TURSO_AUTH_TOKEN não estão configuradas.",
      "CONFIG_ERROR",
    );
  }
}

/**
 * Verifica prontidão real e leve para leitura no Turso:
 * 1. Contexto server-only
 * 2. Credenciais válidas (ou clientOverride explícito em testes)
 * 3. Conectividade ativa (ping SELECT 1 dentro do timeout limitado)
 * 4. Presença de todas as tabelas públicas e de controle exigidas
 * 5. Versão de schema compatível (>= LATEST_TURSO_CATALOG_SCHEMA_VERSION)
 *
 * Nunca armazena falhas em cache; apenas resultados positivos são brevemente memoizados.
 */
export async function verifyTursoCatalogReadiness(
  options?: TursoCatalogReadinessOptions,
): Promise<TursoCatalogReadinessResult> {
  const source = getConfiguredCatalogReadSource(options?.envOverride);
  const expectedVersion = LATEST_TURSO_CATALOG_SCHEMA_VERSION;
  const requiredTables = [
    ...TURSO_PUBLIC_CATALOG_TABLES,
    ...TURSO_CONTROL_TABLES,
  ];

  if (typeof window !== "undefined") {
    return {
      ready: false,
      source,
      configured: false,
      reachable: false,
      schemaValid: false,
      currentVersion: 0,
      expectedVersion,
      missingTables: [...requiredTables],
      errorCode: "SERVER_ONLY",
      errorMessage: "Leitura do catálogo via Turso é exclusiva do servidor.",
    };
  }

  const hasClientOverride = Boolean(options?.clientOverride);
  const cfg = hasClientOverride ? null : readTursoConfig(options?.envOverride);
  if (!hasClientOverride && (!cfg || !cfg.configured)) {
    return {
      ready: false,
      source,
      configured: false,
      reachable: false,
      schemaValid: false,
      currentVersion: 0,
      expectedVersion,
      missingTables: [...requiredTables],
      errorCode: "CONFIG_ERROR",
      errorMessage: `Turso não configurado para leitura do catálogo (${cfg?.reason ?? "missing_both"}).`,
    };
  }

  const canUseCache =
    !options?.bypassCache && !hasClientOverride && !options?.envOverride;
  const fingerprint = cfg?.hostHash
    ? `${cfg.hostHash}:${cfg.protocol ?? ""}:${expectedVersion}`
    : "default";

  if (
    canUseCache &&
    cachedPositiveReadiness &&
    cachedPositiveReadiness.fingerprint === fingerprint &&
    Date.now() - cachedPositiveReadiness.timestamp < READINESS_POSITIVE_TTL_MS
  ) {
    return cachedPositiveReadiness.result;
  }

  const pingRes = await pingTurso({
    clientOverride: options?.clientOverride,
    envOverride: options?.envOverride,
    timeoutMs: options?.timeoutMs,
  });

  if (!pingRes.ok) {
    return {
      ready: false,
      source,
      configured: pingRes.status !== "unconfigured" && pingRes.status !== "invalid_config",
      reachable: false,
      schemaValid: false,
      currentVersion: 0,
      expectedVersion,
      missingTables: [...requiredTables],
      errorCode: pingRes.errorCode ?? pingRes.status,
      errorMessage:
        pingRes.errorMessage ?? "Falha de conectividade ao verificar Turso.",
    };
  }

  try {
    const masterRes = await executeTursoQuery(
      `SELECT "type", "name" FROM "sqlite_master" WHERE "type" IN ('table', 'index') AND "name" NOT LIKE 'sqlite_%'`,
      [],
      {
        clientOverride: options?.clientOverride,
        envOverride: options?.envOverride,
        timeoutMs: options?.timeoutMs,
      },
    );
    const existingTablesSet = new Set<string>();
    const existingIndexesSet = new Set<string>();
    for (const row of masterRes.rows) {
      const r = row as Record<string, unknown>;
      const kind = String(r.type ?? "");
      const name = String(r.name ?? "");
      if (!name) continue;
      if (kind === "table") existingTablesSet.add(name);
      if (kind === "index") existingIndexesSet.add(name);
    }

    const missingTables = requiredTables.filter((t) => !existingTablesSet.has(t));
    const missingIndexes = TURSO_EXPECTED_CATALOG_INDEXES.filter(
      (idx) => !existingIndexesSet.has(idx),
    );

    let currentVersion = 0;
    const appliedVersions = new Set<number>();
    if (existingTablesSet.has("_turso_migrations")) {
      const migRes = await executeTursoQuery(
        `SELECT "version" FROM "_turso_migrations" ORDER BY "version" ASC`,
        [],
        {
          clientOverride: options?.clientOverride,
          envOverride: options?.envOverride,
          timeoutMs: options?.timeoutMs,
        },
      );
      for (const row of migRes.rows) {
        const ver = Number((row as Record<string, unknown>).version ?? 0);
        if (Number.isInteger(ver) && ver > 0) {
          appliedVersions.add(ver);
          if (ver > currentVersion) currentVersion = ver;
        }
      }
    }

    const pendingMigrations = TURSO_CATALOG_MIGRATION_MANIFEST.filter(
      (m) => !appliedVersions.has(m.version),
    ).map((m) => ({ version: m.version, name: m.name }));

    const schemaValid =
      missingTables.length === 0 &&
      missingIndexes.length === 0 &&
      currentVersion >= expectedVersion &&
      pendingMigrations.length === 0;

    if (!schemaValid) {
      const reasonParts: string[] = [];
      if (missingTables.length > 0) {
        reasonParts.push(`tabelas ausentes: ${missingTables.join(", ")}`);
      }
      if (missingIndexes.length > 0) {
        reasonParts.push(`índices ausentes: ${missingIndexes.join(", ")}`);
      }
      if (currentVersion < expectedVersion || pendingMigrations.length > 0) {
        reasonParts.push(
          `versão de schema incompatível (atual=${currentVersion}, esperada>=${expectedVersion})`,
        );
      }
      return {
        ready: false,
        source,
        configured: true,
        reachable: true,
        schemaValid: false,
        currentVersion,
        expectedVersion,
        missingTables,
        missingIndexes,
        pendingMigrations,
        errorCode: "SCHEMA_NOT_READY",
        errorMessage: `Schema do Turso incompatível ou incompleto (${reasonParts.join("; ")}).`,
      };
    }

    const result: TursoCatalogReadinessResult = {
      ready: true,
      source,
      configured: true,
      reachable: true,
      schemaValid: true,
      currentVersion,
      expectedVersion,
      missingTables: [],
      missingIndexes: [],
      pendingMigrations: [],
    };

    if (canUseCache) {
      cachedPositiveReadiness = {
        fingerprint,
        timestamp: Date.now(),
        result,
      };
    }

    return result;
  } catch (err) {
    const sanitized = sanitizeTursoErrorMessage(err, {
      url: cfg?.url,
      authToken: cfg?.authToken,
    });
    return {
      ready: false,
      source,
      configured: true,
      reachable: false,
      schemaValid: false,
      currentVersion: 0,
      expectedVersion,
      missingTables: [...requiredTables],
      missingIndexes: [...TURSO_EXPECTED_CATALOG_INDEXES],
      pendingMigrations: TURSO_CATALOG_MIGRATION_MANIFEST.map((m) => ({
        version: m.version,
        name: m.name,
      })),
      errorCode:
        err instanceof TursoError
          ? err.code
          : sanitized.errorCode ?? "CONNECTION_ERROR",
      errorMessage: sanitized.errorMessage,
    };
  }
}

/**
 * Exige prontidão completa (credenciais + ping + schema compatível) antes de ler do Turso.
 * Nunca faz fallback silencioso para Neon quando Turso é a fonte ativa.
 */
export async function assertTursoCatalogSchemaAndReady(
  options?: TursoCatalogReadinessOptions,
): Promise<TursoCatalogReadinessResult | null> {
  if (!options?.forceCheck && !isTursoCatalogReadEnabled(options?.envOverride)) {
    return null;
  }

  const readiness = await verifyTursoCatalogReadiness(options);
  if (!readiness.ready) {
    const code =
      readiness.errorCode === "timeout" ||
      readiness.errorCode === "unauthorized" ||
      readiness.errorCode === "connection_error" ||
      readiness.errorCode === "SERVER_ONLY"
        ? readiness.errorCode
        : "CONFIG_ERROR";
    throw new TursoError(
      readiness.errorMessage || "Banco Turso não está pronto para leitura.",
      code,
    );
  }
  return readiness;
}

/**
 * Feature flag de sincronização Neon -> Turso.
 * Desabilitada por padrão (somente "true" habilita execução real).
 */
export function isTursoCatalogSyncEnabled(env?: CatalogFeatureFlagEnv): boolean {
  const raw =
    env !== undefined
      ? env.TURSO_CATALOG_SYNC_ENABLED
      : typeof process !== "undefined"
        ? process.env.TURSO_CATALOG_SYNC_ENABLED
        : undefined;

  return raw?.trim().toLowerCase() === "true";
}
