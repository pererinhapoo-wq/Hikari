import type { Client } from "@libsql/client/web";
import {
  runCatalogSyncCycle,
  type CatalogSyncCursor,
  type CatalogSyncRunReport,
  type CatalogSyncWriter,
} from "@/lib/catalog-sync-coordinator.server";
import {
  createReadOnlyClientProxy,
  DryRunMutationBlockedError,
} from "@/lib/kitsu-import/importer.server";
import {
  createKitsuIncrementalAdapter,
  KITSU_INCREMENTAL_API_CAPABILITIES,
  type KitsuIncrementalAdapterOptions,
  type KitsuIncrementalAdapterStats,
  type KitsuIncrementalPreparedRecord,
} from "@/lib/kitsu-import/incremental-adapter.server";
import {
  createTaizenScheduleAdapter,
  loadExistingEpisodesForTaizenWindow,
  type ExistingEpisodesLoadState,
  type ExistingEpisodesLoadStatus,
  type TaizenPreparedScheduleRecord,
  type TaizenRemovedEpisodeEntry,
  type TaizenScheduleAdapterOptions,
  type TaizenScheduleAdapterStats,
} from "@/lib/taizen-schedule-adapter.server";
import {
  createDryRunSyncStores,
} from "@/lib/sync-state-store.server";
import {
  planPublicReadReconcile,
  PUBLIC_READ_FORBIDDEN_COLUMNS,
  type PublicReadConsistencyReport,
} from "@/lib/turso-public-read.server";

/**
 * Exatamente os quatro bancos Turso autorizados pela arquitetura do Hikari Principal.
 * É proibido adicionar um quinto banco, `hikari-staging`, `hikari-catalog` legado,
 * Neon CORE ou CORE 2.
 */
export const ALLOWED_FOUR_TURSO_DATABASES = [
  "hikari-catalog-principal",
  "hikari-entities",
  "hikari-episodes",
  "hikari-public-read",
] as const;

export type AllowedFourTursoDatabase = (typeof ALLOWED_FOUR_TURSO_DATABASES)[number];

const FORBIDDEN_DATABASE_LABELS = [
  "hikari-staging",
  "hikari-catalog",
  "neon",
  "neon-core",
  "core2",
  "core-2",
  "database_url_core_2",
] as const;

export function assertAllowedFourDbName(name: string): AllowedFourTursoDatabase {
  const normalized = name.trim().toLowerCase();
  if ((FORBIDDEN_DATABASE_LABELS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Banco de destino proibido para integração incremental: "${name}". Use exclusivamente os 4 bancos Turso autorizados (${ALLOWED_FOUR_TURSO_DATABASES.join(", ")}).`,
    );
  }
  if (!(ALLOWED_FOUR_TURSO_DATABASES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Banco não autorizado: "${name}". Não é permitido criar um quinto banco além de ${ALLOWED_FOUR_TURSO_DATABASES.join(", ")}.`,
    );
  }
  return normalized as AllowedFourTursoDatabase;
}

export interface FourDbReadOnlyClients {
  catalogPrincipal?: Client;
  entities?: Client;
  episodes?: Client;
  publicRead?: Client;
}

export interface FourDbSnapshot {
  catalogAnime?: Array<{
    id: string;
    title: string;
    kitsuId: number | null;
    malId: number | null;
    anilistId: number | null;
    titleRomaji?: string | null;
    titleEnglish?: string | null;
    titleNative?: string | null;
    cover?: string | null;
    banner?: string | null;
    synopsis?: string | null;
    format?: string | null;
    status?: string | null;
    episodesCount?: number | null;
    year?: number | null;
    season?: string | null;
    genres?: string[] | string | null;
    trailerId?: string | null;
    score?: number | null;
    popularity?: number | null;
    trending?: number | null;
    hidden?: number | boolean | null;
    country_of_origin?: string | null;
    archived_at?: string | null;
    duplicate_of_id?: string | null;
    updatedAt?: string | null;
  }>;
  animeAliases?: Array<{ anime_id: string; alias_norm: string; alias: string }>;
  animeIdAliases?: Array<{
    old_id: string;
    current_id: string | null;
    anilist_id: number | null;
    mal_id: number | null;
    kitsu_id: number | null;
    title_norm: string | null;
    format: string | null;
    year: number | null;
    is_dubbed: number;
  }>;
  characters?: Array<{
    id: string;
    name: string;
    nativeName?: string | null;
    imageUrl?: string | null;
    description?: string | null;
  }>;
  people?: Array<{
    id: string;
    name: string;
    nativeName?: string | null;
    imageUrl?: string | null;
    biography?: string | null;
  }>;
  studios?: Array<{ id: string; name: string }>;
  companies?: Array<{ id: string; name: string }>;
  animeCharacters?: Array<{ animeId: string; characterId: string; role: string }>;
  voiceActors?: Array<{
    animeId: string;
    characterId: string;
    personId: string;
    language: string;
  }>;
  animeStudios?: Array<{ animeId: string; studioId: string; isMain: number }>;
  animeCompanies?: Array<{ animeId: string; companyId: string; role: string }>;
  animeStaff?: Array<{ animeId: string; personId: string; role: string }>;
  seasons?: Array<{ animeId: string; number: number; title?: string | null }>;
  episodes?: Array<{
    id: string;
    animeId: string;
    seasonNumber: number;
    number: number;
    title?: string | null;
    duration?: string | null;
    synopsis?: string | null;
    audio?: string | null;
    published?: number | boolean | null;
    publishedAt?: string | null;
    badge_lancamento?: number | null;
    badge_novo?: number | null;
    badge_final?: number | null;
    videoUrl?: string | null;
    opening_start_seconds?: number | null;
    opening_end_seconds?: number | null;
  }>;
  episodeSources?: Array<{
    id: string;
    episode_id: string;
    status?: string | null;
    direct_url?: string | null;
    url_path?: string | null;
    page_url?: string | null;
  }>;
  publicAnimeProjections?: Array<{
    anime_id: string;
    title: string;
    format: string | null;
    status: string | null;
    episodes_count: number | null;
    year: number | null;
    season: string | null;
    score: number | null;
    popularity: number | null;
    published_episode_count: number;
    latest_episode_published_at: string | null;
    country_of_origin: string | null;
  }>;
  publicEpisodeProjections?: Array<{
    episode_id: string;
    anime_id: string;
    season_number: number;
    episode_number: number;
    title: string | null;
    published: number;
    published_at: string | null;
    source_count: number;
    has_playable_source: number;
  }>;
  publicAliasProjections?: Array<{
    old_id: string;
    current_id: string | null;
    anilist_id: number | null;
    mal_id: number | null;
    kitsu_id: number | null;
  }>;
  collisionAudit?: CollisionLookupAudit;
}

export type CollisionCheckStatus = "verified" | "not_queried" | "query_failed";

export interface CollisionLookupAudit {
  catalogById: CollisionCheckStatus;
  catalogByKitsuId: CollisionCheckStatus;
  catalogByMalId: CollisionCheckStatus;
  catalogByAnilistId: CollisionCheckStatus;
  idAliasesByOldId: CollisionCheckStatus;
  episodesById: CollisionCheckStatus;
  episodesByAnimeId: CollisionCheckStatus;
  studiosByNameAndId: CollisionCheckStatus;
  companiesByNameAndId: CollisionCheckStatus;
  errors: Array<{
    check: string;
    database: AllowedFourTursoDatabase;
    message: string;
  }>;
}

export interface TableDiffSummary {
  inserts: number;
  updates: number;
  unchanged: number;
  conflicts: number;
  removalsDetected: number;
}

export interface PlanConflict {
  database: AllowedFourTursoDatabase;
  table: string;
  key: string;
  code:
    | "anime_id_kitsu_mismatch"
    | "kitsu_id_points_to_other_anime"
    | "mal_id_collision"
    | "anilist_id_collision"
    | "existing_mal_id_mismatch"
    | "existing_anilist_id_mismatch"
    | "intra_batch_id_collision"
    | "studio_name_id_collision"
    | "studio_id_name_collision"
    | "company_name_id_collision"
    | "company_id_name_collision"
    | "episode_identity_conflict"
    | "alias_target_conflict"
    | "alias_external_id_conflict"
    | "collision_check_unavailable";
  identifierType?:
    | "anime_id"
    | "kitsuId"
    | "malId"
    | "anilistId"
    | "alias_old_id"
    | "episode_id"
    | "studio_name"
    | "studio_id"
    | "company_name"
    | "company_id";
  identifierValue?: string | number;
  conflictingRecordId?: string;
  reason?: string;
  message: string;
}

export interface UnmatchedReference {
  database: AllowedFourTursoDatabase;
  table: string;
  key: string;
  referencedEntity: string;
  referencedId: string;
  message: string;
}

export interface PlannedProjectionPreview {
  publicAnimeProjection: Array<Record<string, unknown>>;
  publicEpisodeProjection: Array<Record<string, unknown>>;
  publicAnimeAliasProjection: Array<Record<string, unknown>>;
  forbiddenColumnsExposed: string[];
}

export interface FourDbDryRunPlanReport {
  mode: "DRY_RUN";
  writesExecuted: 0;
  generatedAt: string;
  sourcesIncluded: Array<"kitsu" | "taizen">;
  affectedDatabases: AllowedFourTursoDatabase[];
  byDatabase: {
    "hikari-catalog-principal": {
      catalog_anime: TableDiffSummary;
      anime_alias: TableDiffSummary;
      catalog_anime_id_alias: TableDiffSummary;
    };
    "hikari-entities": {
      catalog_character: TableDiffSummary;
      catalog_person: TableDiffSummary;
      catalog_studio: TableDiffSummary;
      catalog_company: TableDiffSummary;
      anime_character: TableDiffSummary;
      character_voice_actor: TableDiffSummary;
      anime_studio: TableDiffSummary;
      anime_company: TableDiffSummary;
      anime_staff: TableDiffSummary;
    };
    "hikari-episodes": {
      catalog_season: TableDiffSummary;
      catalog_episode: TableDiffSummary;
      episode_sources_preserved: number;
    };
    "hikari-public-read": {
      public_anime_projection: TableDiffSummary;
      public_episode_projection: TableDiffSummary;
      public_anime_alias_projection: TableDiffSummary;
    };
  };
  preservedHikariFields: Array<{
    database: AllowedFourTursoDatabase;
    table: string;
    recordId: string;
    fields: string[];
  }>;
  conflicts: PlanConflict[];
  collisionVerificationComplete: boolean;
  collisionAudit: CollisionLookupAudit;
  unmatchedReferences: UnmatchedReference[];
  removedFromSchedule: TaizenRemovedEpisodeEntry[];
  anomalies: string[];
  projectionPreview: PlannedProjectionPreview;
  publicReadBaselineAudit: {
    mode: "DRY_RUN";
    animeInserts: number;
    animeUpdates: number;
    animeDeletes: number;
    episodeInserts: number;
    episodeUpdates: number;
    episodeDeletes: number;
    aliasInserts: number;
    aliasUpdates: number;
    aliasDeletes: number;
    consistency: PublicReadConsistencyReport;
  } | null;
}

function emptyDiff(): TableDiffSummary {
  return {
    inserts: 0,
    updates: 0,
    unchanged: 0,
    conflicts: 0,
    removalsDetected: 0,
  };
}

function wrapReadOnlyClients(clients?: FourDbReadOnlyClients): {
  catalogPrincipal?: Client;
  entities?: Client;
  episodes?: Client;
  publicRead?: Client;
} {
  if (!clients) return {};
  return {
    ...(clients.catalogPrincipal
      ? { catalogPrincipal: createReadOnlyClientProxy(clients.catalogPrincipal) }
      : {}),
    ...(clients.entities ? { entities: createReadOnlyClientProxy(clients.entities) } : {}),
    ...(clients.episodes ? { episodes: createReadOnlyClientProxy(clients.episodes) } : {}),
    ...(clients.publicRead ? { publicRead: createReadOnlyClientProxy(clients.publicRead) } : {}),
  };
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseGenresArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((item) => String(item).trim()).filter(Boolean))).sort();
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(
          new Set(parsed.map((item) => String(item).trim()).filter(Boolean)),
        ).sort();
      }
    } catch {
      return [];
    }
  }
  return [];
}

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function toBit(value: unknown, fallback: 0 | 1 = 0): 0 | 1 {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value !== 0 ? 1 : 0;
  const text = String(value).trim().toLowerCase();
  if (text === "1" || text === "true") return 1;
  if (text === "0" || text === "false") return 0;
  return fallback;
}

function chunkIds(ids: readonly string[], size = 100): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    out.push(ids.slice(i, i + size));
  }
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function chunkNumbers(ids: readonly number[], size = 100): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < ids.length; i += size) {
    out.push(ids.slice(i, i + size));
  }
  return out;
}

function emptyCollisionAudit(): CollisionLookupAudit {
  return {
    catalogById: "not_queried",
    catalogByKitsuId: "not_queried",
    catalogByMalId: "not_queried",
    catalogByAnilistId: "not_queried",
    idAliasesByOldId: "not_queried",
    episodesById: "not_queried",
    episodesByAnimeId: "not_queried",
    studiosByNameAndId: "not_queried",
    companiesByNameAndId: "not_queried",
    errors: [],
  };
}

function recordAuditFailure(
  audit: CollisionLookupAudit,
  check: Exclude<keyof CollisionLookupAudit, "errors">,
  database: AllowedFourTursoDatabase,
  error: unknown,
): void {
  audit[check] = "query_failed";
  audit.errors.push({
    check,
    database,
    message: error instanceof Error ? error.message : String(error),
  });
}

function isCollisionAuditComplete(audit: CollisionLookupAudit): boolean {
  const statuses: CollisionCheckStatus[] = [
    audit.catalogById,
    audit.catalogByKitsuId,
    audit.catalogByMalId,
    audit.catalogByAnilistId,
    audit.idAliasesByOldId,
    audit.episodesById,
    audit.episodesByAnimeId,
    audit.studiosByNameAndId,
    audit.companiesByNameAndId,
  ];
  return audit.errors.length === 0 && statuses.every((s) => s === "verified");
}

/**
 * Lê somente os registros relevantes dos 4 bancos Turso através de proxies
 * estruturalmente somente leitura (`createReadOnlyClientProxy`).
 * Consulta em lotes por todos os identificadores externos (kitsuId, malId, anilistId),
 * aliases, episódios (por animeId e por id), estúdios e empresas (por nome normalizado e id).
 * Falhas de leitura são registradas explicitamente em `collisionAudit` e nunca
 * interpretadas como ausência de colisão.
 */
export async function loadReadOnlySnapshotForPlan(params: {
  clients: FourDbReadOnlyClients;
  animeIds: readonly string[];
  kitsuIds: readonly number[];
  malIds?: readonly number[];
  anilistIds?: readonly number[];
  episodeIds: readonly string[];
  characterIds: readonly string[];
  personIds: readonly string[];
  studioNames: readonly string[];
  studioIds?: readonly string[];
  companyNames: readonly string[];
  companyIds?: readonly string[];
  aliasOldIds: readonly string[];
}): Promise<FourDbSnapshot> {
  const ro = wrapReadOnlyClients(params.clients);
  const collisionAudit = emptyCollisionAudit();
  const snapshot: FourDbSnapshot = {
    catalogAnime: [],
    animeAliases: [],
    animeIdAliases: [],
    characters: [],
    people: [],
    studios: [],
    companies: [],
    animeCharacters: [],
    voiceActors: [],
    animeStudios: [],
    animeCompanies: [],
    animeStaff: [],
    seasons: [],
    episodes: [],
    episodeSources: [],
    publicAnimeProjections: [],
    publicEpisodeProjections: [],
    publicAliasProjections: [],
    collisionAudit,
  };

  const uniqueAnimeIds = Array.from(new Set(params.animeIds)).filter(Boolean);
  const uniqueKitsuIds = Array.from(new Set(params.kitsuIds)).filter((n) => Number.isSafeInteger(n) && n > 0);
  const uniqueMalIds = Array.from(new Set(params.malIds ?? [])).filter((n) => Number.isSafeInteger(n) && n > 0);
  const uniqueAnilistIds = Array.from(new Set(params.anilistIds ?? [])).filter((n) => Number.isSafeInteger(n) && n > 0);
  const uniqueAliasOldIds = Array.from(new Set(params.aliasOldIds)).filter(Boolean);
  const uniqueEpisodeIds = Array.from(new Set(params.episodeIds)).filter(Boolean);
  const uniqueStudioNamesLower = Array.from(
    new Set(params.studioNames.map((n) => n.trim().toLowerCase()).filter(Boolean)),
  );
  const uniqueStudioIds = Array.from(new Set(params.studioIds ?? [])).filter(Boolean);
  const uniqueCompanyNamesLower = Array.from(
    new Set(params.companyNames.map((n) => n.trim().toLowerCase()).filter(Boolean)),
  );
  const uniqueCompanyIds = Array.from(new Set(params.companyIds ?? [])).filter(Boolean);

  const seenAnimeIds = new Set<string>();
  const pushUniqueAnimeRows = (rows: unknown[]) => {
    for (const row of rows as NonNullable<FourDbSnapshot["catalogAnime"]>) {
      if (!row?.id || seenAnimeIds.has(row.id)) continue;
      seenAnimeIds.add(row.id);
      snapshot.catalogAnime!.push(row);
    }
  };

  const catalogSelectCols = `"id", "title", "kitsuId", "malId", "anilistId",
    "titleRomaji", "titleEnglish", "titleNative",
    "cover", "banner", "synopsis", "format", "status",
    "episodesCount", "year", "season", "genres", "trailerId",
    "score", "popularity", "trending", "hidden",
    "country_of_origin", "archived_at", "duplicate_of_id", "updatedAt"`;

  if (ro.catalogPrincipal) {
    // 1) catalog_anime por id + anime_alias por anime_id
    if (uniqueAnimeIds.length === 0) {
      collisionAudit.catalogById = "verified";
    } else {
      try {
        for (const chunk of chunkIds(uniqueAnimeIds)) {
          const res = await ro.catalogPrincipal.execute({
            sql: `SELECT ${catalogSelectCols}
                  FROM "catalog_anime"
                  WHERE "id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushUniqueAnimeRows(res.rows);

          const aliasRes = await ro.catalogPrincipal.execute({
            sql: `SELECT "anime_id", "alias_norm", "alias"
                  FROM "anime_alias"
                  WHERE "anime_id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          snapshot.animeAliases!.push(
            ...(aliasRes.rows as unknown as NonNullable<FourDbSnapshot["animeAliases"]>),
          );
        }
        collisionAudit.catalogById = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "catalogById", "hikari-catalog-principal", error);
      }
    }

    // 2) catalog_anime por kitsuId (lotes <= 100)
    if (uniqueKitsuIds.length === 0) {
      collisionAudit.catalogByKitsuId = "verified";
    } else {
      try {
        for (const chunk of chunkNumbers(uniqueKitsuIds)) {
          const res = await ro.catalogPrincipal.execute({
            sql: `SELECT ${catalogSelectCols}
                  FROM "catalog_anime"
                  WHERE "kitsuId" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushUniqueAnimeRows(res.rows);
        }
        collisionAudit.catalogByKitsuId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "catalogByKitsuId", "hikari-catalog-principal", error);
      }
    }

    // 3) catalog_anime por malId (lotes <= 100) — detecta colisões fora da busca por kitsuId!
    if (uniqueMalIds.length === 0) {
      collisionAudit.catalogByMalId = "verified";
    } else {
      try {
        for (const chunk of chunkNumbers(uniqueMalIds)) {
          const res = await ro.catalogPrincipal.execute({
            sql: `SELECT ${catalogSelectCols}
                  FROM "catalog_anime"
                  WHERE "malId" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushUniqueAnimeRows(res.rows);
        }
        collisionAudit.catalogByMalId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "catalogByMalId", "hikari-catalog-principal", error);
      }
    }

    // 4) catalog_anime por anilistId (lotes <= 100) — detecta colisões fora da busca por kitsuId!
    if (uniqueAnilistIds.length === 0) {
      collisionAudit.catalogByAnilistId = "verified";
    } else {
      try {
        for (const chunk of chunkNumbers(uniqueAnilistIds)) {
          const res = await ro.catalogPrincipal.execute({
            sql: `SELECT ${catalogSelectCols}
                  FROM "catalog_anime"
                  WHERE "anilistId" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushUniqueAnimeRows(res.rows);
        }
        collisionAudit.catalogByAnilistId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "catalogByAnilistId", "hikari-catalog-principal", error);
      }
    }

    // 5) catalog_anime_id_alias por old_id (lotes <= 100)
    if (uniqueAliasOldIds.length === 0) {
      collisionAudit.idAliasesByOldId = "verified";
    } else {
      try {
        for (const chunk of chunkIds(uniqueAliasOldIds)) {
          const res = await ro.catalogPrincipal.execute({
            sql: `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
                         "title_norm", "format", "year", "is_dubbed"
                  FROM "catalog_anime_id_alias"
                  WHERE "old_id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          snapshot.animeIdAliases!.push(
            ...(res.rows as unknown as NonNullable<FourDbSnapshot["animeIdAliases"]>),
          );
        }
        collisionAudit.idAliasesByOldId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "idAliasesByOldId", "hikari-catalog-principal", error);
      }
    }
  } else {
    if (uniqueAnimeIds.length === 0) collisionAudit.catalogById = "verified";
    if (uniqueKitsuIds.length === 0) collisionAudit.catalogByKitsuId = "verified";
    if (uniqueMalIds.length === 0) collisionAudit.catalogByMalId = "verified";
    if (uniqueAnilistIds.length === 0) collisionAudit.catalogByAnilistId = "verified";
    if (uniqueAliasOldIds.length === 0) collisionAudit.idAliasesByOldId = "verified";
  }

  if (ro.entities) {
    for (const chunk of chunkIds(Array.from(new Set(params.characterIds)))) {
      const res = await ro.entities.execute({
        sql: `SELECT "id", "name", "nativeName", "imageUrl", "description"
              FROM "catalog_character" WHERE "id" IN (${placeholders(chunk.length)})`,
        args: chunk,
      });
      snapshot.characters!.push(...(res.rows as unknown as NonNullable<FourDbSnapshot["characters"]>));
    }
    for (const chunk of chunkIds(Array.from(new Set(params.personIds)))) {
      const res = await ro.entities.execute({
        sql: `SELECT "id", "name", "nativeName", "imageUrl", "biography"
              FROM "catalog_person" WHERE "id" IN (${placeholders(chunk.length)})`,
        args: chunk,
      });
      snapshot.people!.push(...(res.rows as unknown as NonNullable<FourDbSnapshot["people"]>));
    }

    // Estúdios por LOWER(name) e id
    if (uniqueStudioNamesLower.length === 0 && uniqueStudioIds.length === 0) {
      collisionAudit.studiosByNameAndId = "verified";
    } else {
      try {
        const seenStudioIds = new Set<string>();
        const pushStudios = (rows: unknown[]) => {
          for (const row of rows as NonNullable<FourDbSnapshot["studios"]>) {
            if (!row?.id || seenStudioIds.has(row.id)) continue;
            seenStudioIds.add(row.id);
            snapshot.studios!.push(row);
          }
        };
        for (const chunk of chunkIds(uniqueStudioNamesLower)) {
          const res = await ro.entities.execute({
            sql: `SELECT "id", "name" FROM "catalog_studio" WHERE LOWER("name") IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushStudios(res.rows);
        }
        for (const chunk of chunkIds(uniqueStudioIds)) {
          const res = await ro.entities.execute({
            sql: `SELECT "id", "name" FROM "catalog_studio" WHERE "id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushStudios(res.rows);
        }
        collisionAudit.studiosByNameAndId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "studiosByNameAndId", "hikari-entities", error);
      }
    }

    // Empresas por LOWER(name) e id
    if (uniqueCompanyNamesLower.length === 0 && uniqueCompanyIds.length === 0) {
      collisionAudit.companiesByNameAndId = "verified";
    } else {
      try {
        const seenCompanyIds = new Set<string>();
        const pushCompanies = (rows: unknown[]) => {
          for (const row of rows as NonNullable<FourDbSnapshot["companies"]>) {
            if (!row?.id || seenCompanyIds.has(row.id)) continue;
            seenCompanyIds.add(row.id);
            snapshot.companies!.push(row);
          }
        };
        for (const chunk of chunkIds(uniqueCompanyNamesLower)) {
          const res = await ro.entities.execute({
            sql: `SELECT "id", "name" FROM "catalog_company" WHERE LOWER("name") IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushCompanies(res.rows);
        }
        for (const chunk of chunkIds(uniqueCompanyIds)) {
          const res = await ro.entities.execute({
            sql: `SELECT "id", "name" FROM "catalog_company" WHERE "id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushCompanies(res.rows);
        }
        collisionAudit.companiesByNameAndId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "companiesByNameAndId", "hikari-entities", error);
      }
    }

    for (const chunk of chunkIds(uniqueAnimeIds)) {
      const [ac, va, ast, aco, asf] = await Promise.all([
        ro.entities.execute({
          sql: `SELECT "animeId", "characterId", "role" FROM "anime_character" WHERE "animeId" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
        ro.entities.execute({
          sql: `SELECT "animeId", "characterId", "personId", "language" FROM "character_voice_actor" WHERE "animeId" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
        ro.entities.execute({
          sql: `SELECT "animeId", "studioId", "isMain" FROM "anime_studio" WHERE "animeId" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
        ro.entities.execute({
          sql: `SELECT "animeId", "companyId", "role" FROM "anime_company" WHERE "animeId" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
        ro.entities.execute({
          sql: `SELECT "animeId", "personId", "role" FROM "anime_staff" WHERE "animeId" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
      ]);
      snapshot.animeCharacters!.push(...(ac.rows as unknown as NonNullable<FourDbSnapshot["animeCharacters"]>));
      snapshot.voiceActors!.push(...(va.rows as unknown as NonNullable<FourDbSnapshot["voiceActors"]>));
      snapshot.animeStudios!.push(...(ast.rows as unknown as NonNullable<FourDbSnapshot["animeStudios"]>));
      snapshot.animeCompanies!.push(...(aco.rows as unknown as NonNullable<FourDbSnapshot["animeCompanies"]>));
      snapshot.animeStaff!.push(...(asf.rows as unknown as NonNullable<FourDbSnapshot["animeStaff"]>));
    }
  } else {
    if (uniqueStudioNamesLower.length === 0 && uniqueStudioIds.length === 0) {
      collisionAudit.studiosByNameAndId = "verified";
    }
    if (uniqueCompanyNamesLower.length === 0 && uniqueCompanyIds.length === 0) {
      collisionAudit.companiesByNameAndId = "verified";
    }
  }

  if (ro.episodes) {
    const seenEpIds = new Set<string>();
    const pushUniqueEpisodes = (rows: unknown[]) => {
      for (const row of rows as NonNullable<FourDbSnapshot["episodes"]>) {
        if (!row?.id || seenEpIds.has(row.id)) continue;
        seenEpIds.add(row.id);
        snapshot.episodes!.push(row);
      }
    };

    const epSelectCols = `"id", "animeId", "seasonNumber", "number", "title", "duration",
      "synopsis", "audio", "published", "publishedAt",
      "badge_lancamento", "badge_novo", "badge_final",
      "videoUrl", "opening_start_seconds", "opening_end_seconds"`;

    if (uniqueAnimeIds.length === 0) {
      collisionAudit.episodesByAnimeId = "verified";
    } else {
      try {
        for (const chunk of chunkIds(uniqueAnimeIds)) {
          const [sRes, eRes] = await Promise.all([
            ro.episodes.execute({
              sql: `SELECT "animeId", "number", "title" FROM "catalog_season" WHERE "animeId" IN (${placeholders(chunk.length)})`,
              args: chunk,
            }),
            ro.episodes.execute({
              sql: `SELECT ${epSelectCols} FROM "catalog_episode" WHERE "animeId" IN (${placeholders(chunk.length)})`,
              args: chunk,
            }),
          ]);
          snapshot.seasons!.push(...(sRes.rows as unknown as NonNullable<FourDbSnapshot["seasons"]>));
          pushUniqueEpisodes(eRes.rows);
        }
        collisionAudit.episodesByAnimeId = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "episodesByAnimeId", "hikari-episodes", error);
      }
    }

    // Episódios por ID — detecta ID de episódio já pertencente a outro anime!
    if (uniqueEpisodeIds.length === 0) {
      collisionAudit.episodesById = "verified";
    } else {
      try {
        for (const chunk of chunkIds(uniqueEpisodeIds)) {
          const eRes = await ro.episodes.execute({
            sql: `SELECT ${epSelectCols} FROM "catalog_episode" WHERE "id" IN (${placeholders(chunk.length)})`,
            args: chunk,
          });
          pushUniqueEpisodes(eRes.rows);
        }
        collisionAudit.episodesById = "verified";
      } catch (error) {
        recordAuditFailure(collisionAudit, "episodesById", "hikari-episodes", error);
      }
    }

    const epIds = Array.from(
      new Set([...uniqueEpisodeIds, ...snapshot.episodes!.map((ep) => ep.id)]),
    );
    try {
      for (const chunk of chunkIds(epIds)) {
        const srcRes = await ro.episodes.execute({
          sql: `SELECT "id", "episode_id", "status", "direct_url", "url_path", "page_url"
                FROM "episode_sources" WHERE "episode_id" IN (${placeholders(chunk.length)})`,
          args: chunk,
        });
        snapshot.episodeSources!.push(
          ...(srcRes.rows as unknown as NonNullable<FourDbSnapshot["episodeSources"]>),
        );
      }
    } catch (error) {
      recordAuditFailure(collisionAudit, "episodesById", "hikari-episodes", error);
    }
  } else {
    if (uniqueAnimeIds.length === 0) collisionAudit.episodesByAnimeId = "verified";
    if (uniqueEpisodeIds.length === 0) collisionAudit.episodesById = "verified";
  }

  if (ro.publicRead) {
    for (const chunk of chunkIds(uniqueAnimeIds)) {
      const [pa, pe] = await Promise.all([
        ro.publicRead.execute({
          sql: `SELECT "anime_id", "title", "format", "status", "episodes_count",
                       "year", "season", "score", "popularity",
                       "published_episode_count", "latest_episode_published_at",
                       "country_of_origin"
                FROM "public_anime_projection"
                WHERE "anime_id" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
        ro.publicRead.execute({
          sql: `SELECT "episode_id", "anime_id", "season_number", "episode_number",
                       "title", "published", "published_at",
                       "source_count", "has_playable_source"
                FROM "public_episode_projection"
                WHERE "anime_id" IN (${placeholders(chunk.length)})`,
          args: chunk,
        }),
      ]);
      snapshot.publicAnimeProjections!.push(
        ...(pa.rows as unknown as NonNullable<FourDbSnapshot["publicAnimeProjections"]>),
      );
      snapshot.publicEpisodeProjections!.push(
        ...(pe.rows as unknown as NonNullable<FourDbSnapshot["publicEpisodeProjections"]>),
      );
    }

    for (const chunk of chunkIds(uniqueAliasOldIds)) {
      const res = await ro.publicRead.execute({
        sql: `SELECT "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id"
              FROM "public_anime_alias_projection"
              WHERE "old_id" IN (${placeholders(chunk.length)})`,
        args: chunk,
      });
      snapshot.publicAliasProjections!.push(
        ...(res.rows as unknown as NonNullable<FourDbSnapshot["publicAliasProjections"]>),
      );
    }
  }

  return snapshot;
}

export interface BuildFourDbDryRunPlanInput {
  kitsuRecords?: KitsuIncrementalPreparedRecord[];
  taizenRecords?: TaizenPreparedScheduleRecord[];
  taizenRemovedEpisodes?: TaizenRemovedEpisodeEntry[];
  snapshot?: FourDbSnapshot;
  clients?: FourDbReadOnlyClients;
  includeExistingPublicReadAudit?: boolean;
  extraAnomalies?: string[];
  nowIso?: string;
}

/**
 * Planejador estritamente DRY-RUN para os 4 bancos Turso.
 * Nunca executa INSERT, UPDATE, UPSERT ou DELETE.
 */
export async function buildFourDbDryRunPlan(
  input: BuildFourDbDryRunPlanInput,
): Promise<FourDbDryRunPlanReport> {
  const kitsuRecords = input.kitsuRecords ?? [];
  const taizenRecords = input.taizenRecords ?? [];
  const removedFromSchedule = input.taizenRemovedEpisodes ?? [];
  const anomalies: string[] = [...(input.extraAnomalies ?? [])];
  const conflicts: PlanConflict[] = [];
  const unmatchedReferences: UnmatchedReference[] = [];
  const preservedHikariFields: FourDbDryRunPlanReport["preservedHikariFields"] = [];

  const roClients = wrapReadOnlyClients(input.clients);

  const animeIdsForRead = Array.from(
    new Set([
      ...kitsuRecords.map((r) => r.canonicalId),
      ...taizenRecords.map((r) => r.animeId),
    ]),
  );
  const kitsuIdsForRead = Array.from(new Set(kitsuRecords.map((r) => r.kitsuId)));
  const malIdsForRead = Array.from(
    new Set(
      kitsuRecords
        .map((r) => r.catalog.anime.malId)
        .filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0),
    ),
  );
  const anilistIdsForRead = Array.from(
    new Set(
      kitsuRecords
        .map((r) => r.catalog.anime.anilistId)
        .filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0),
    ),
  );
  const episodeIdsForRead = Array.from(
    new Set([
      ...kitsuRecords.flatMap((r) => r.episodes.episodes.map((ep) => ep.id)),
      ...taizenRecords.map((r) => r.canonicalEpisodeId),
    ]),
  );
  const charIdsForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.characters.map((c) => c.id))),
  );
  const personIdsForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.people.map((p) => p.id))),
  );
  const studioNamesForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.studios.map((s) => s.name))),
  );
  const studioIdsForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.studios.map((s) => s.id))),
  );
  const companyNamesForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.companies.map((c) => c.name))),
  );
  const companyIdsForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.entities.companies.map((c) => c.id))),
  );
  const aliasOldIdsForRead = Array.from(
    new Set(kitsuRecords.flatMap((r) => r.catalog.idAliases.map((a) => a.old_id))),
  );

  const snapshot: FourDbSnapshot =
    input.snapshot ??
    (input.clients
      ? await loadReadOnlySnapshotForPlan({
          clients: roClients,
          animeIds: animeIdsForRead,
          kitsuIds: kitsuIdsForRead,
          malIds: malIdsForRead,
          anilistIds: anilistIdsForRead,
          episodeIds: episodeIdsForRead,
          characterIds: charIdsForRead,
          personIds: personIdsForRead,
          studioNames: studioNamesForRead,
          studioIds: studioIdsForRead,
          companyNames: companyNamesForRead,
          companyIds: companyIdsForRead,
          aliasOldIds: aliasOldIdsForRead,
        })
      : {});

  const collisionAudit: CollisionLookupAudit = snapshot.collisionAudit
    ? {
        ...snapshot.collisionAudit,
        errors: [...snapshot.collisionAudit.errors],
      }
    : {
        catalogById:
          snapshot.catalogAnime !== undefined || animeIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        catalogByKitsuId:
          snapshot.catalogAnime !== undefined || kitsuIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        catalogByMalId:
          snapshot.catalogAnime !== undefined || malIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        catalogByAnilistId:
          snapshot.catalogAnime !== undefined || anilistIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        idAliasesByOldId:
          snapshot.animeIdAliases !== undefined || aliasOldIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        episodesById:
          snapshot.episodes !== undefined || episodeIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        episodesByAnimeId:
          snapshot.episodes !== undefined || animeIdsForRead.length === 0
            ? "verified"
            : "not_queried",
        studiosByNameAndId:
          snapshot.studios !== undefined ||
          (studioNamesForRead.length === 0 && studioIdsForRead.length === 0)
            ? "verified"
            : "not_queried",
        companiesByNameAndId:
          snapshot.companies !== undefined ||
          (companyNamesForRead.length === 0 && companyIdsForRead.length === 0)
            ? "verified"
            : "not_queried",
        errors: [],
      };

  const collisionVerificationComplete = isCollisionAuditComplete(collisionAudit);
  for (const err of collisionAudit.errors) {
    anomalies.push(
      `[collision_check_failed:${err.database}:${err.check}] Consulta falhou (${err.message}); ausência de resultado NÃO significa ausência de colisão.`,
    );
    conflicts.push({
      database: err.database,
      table: err.check,
      key: err.check,
      code: "collision_check_unavailable",
      reason: `query_failed: ${err.message}`,
      message: `Verificação de colisão indisponível em ${err.database} (${err.check}): ${err.message}.`,
    });
  }
  const unqueriedChecks = (
    [
      "catalogById",
      "catalogByKitsuId",
      "catalogByMalId",
      "catalogByAnilistId",
      "idAliasesByOldId",
      "episodesById",
      "episodesByAnimeId",
      "studiosByNameAndId",
      "companiesByNameAndId",
    ] as const
  ).filter((k) => collisionAudit[k] === "not_queried");
  if (unqueriedChecks.length > 0) {
    anomalies.push(
      `[collision_check_not_queried] Verificações não executadas: ${unqueriedChecks.join(", ")}; ausência de resultado NÃO significa ausência de colisão.`,
    );
  }

  const byDatabase: FourDbDryRunPlanReport["byDatabase"] = {
    "hikari-catalog-principal": {
      catalog_anime: emptyDiff(),
      anime_alias: emptyDiff(),
      catalog_anime_id_alias: emptyDiff(),
    },
    "hikari-entities": {
      catalog_character: emptyDiff(),
      catalog_person: emptyDiff(),
      catalog_studio: emptyDiff(),
      catalog_company: emptyDiff(),
      anime_character: emptyDiff(),
      character_voice_actor: emptyDiff(),
      anime_studio: emptyDiff(),
      anime_company: emptyDiff(),
      anime_staff: emptyDiff(),
    },
    "hikari-episodes": {
      catalog_season: emptyDiff(),
      catalog_episode: emptyDiff(),
      episode_sources_preserved: 0,
    },
    "hikari-public-read": {
      public_anime_projection: emptyDiff(),
      public_episode_projection: emptyDiff(),
      public_anime_alias_projection: emptyDiff(),
    },
  };

  // Índices existentes — multi-valor para preservar TODAS as colisões pré-existentes!
  type SnapshotAnimeRow = NonNullable<FourDbSnapshot["catalogAnime"]>[number];
  const existingAnimeById = new Map((snapshot.catalogAnime ?? []).map((a) => [a.id, a]));
  const existingAnimeByKitsuId = new Map<number, SnapshotAnimeRow[]>();
  const existingAnimeByMalId = new Map<number, SnapshotAnimeRow[]>();
  const existingAnimeByAnilistId = new Map<number, SnapshotAnimeRow[]>();
  const pushIndex = (map: Map<number, SnapshotAnimeRow[]>, key: number, row: SnapshotAnimeRow) => {
    const list = map.get(key) ?? [];
    if (!list.some((r) => r.id === row.id)) list.push(row);
    map.set(key, list);
  };
  for (const anime of snapshot.catalogAnime ?? []) {
    if (typeof anime.kitsuId === "number" && anime.kitsuId > 0) {
      pushIndex(existingAnimeByKitsuId, anime.kitsuId, anime);
    }
    if (typeof anime.malId === "number" && anime.malId > 0) {
      pushIndex(existingAnimeByMalId, anime.malId, anime);
    }
    if (typeof anime.anilistId === "number" && anime.anilistId > 0) {
      pushIndex(existingAnimeByAnilistId, anime.anilistId, anime);
    }
  }

  const existingAliasKeySet = new Set(
    (snapshot.animeAliases ?? []).map((a) => `${a.anime_id}::${a.alias_norm}`),
  );
  const existingIdAliasByOldId = new Map(
    (snapshot.animeIdAliases ?? []).map((a) => [a.old_id, a]),
  );

  const existingCharById = new Map((snapshot.characters ?? []).map((c) => [c.id, c]));
  const existingPersonById = new Map((snapshot.people ?? []).map((p) => [p.id, p]));
  const existingStudioByName = new Map(
    (snapshot.studios ?? []).map((s) => [s.name.toLowerCase(), s]),
  );
  const existingStudioById = new Map((snapshot.studios ?? []).map((s) => [s.id, s]));
  const existingCompanyByName = new Map(
    (snapshot.companies ?? []).map((c) => [c.name.toLowerCase(), c]),
  );
  const existingCompanyById = new Map((snapshot.companies ?? []).map((c) => [c.id, c]));
  const existingAnimeCharMap = new Map(
    (snapshot.animeCharacters ?? []).map((r) => [`${r.animeId}::${r.characterId}`, r]),
  );
  const existingVoiceSet = new Set(
    (snapshot.voiceActors ?? []).map(
      (r) => `${r.animeId}::${r.characterId}::${r.personId}::${r.language}`,
    ),
  );
  const existingAnimeStudioMap = new Map(
    (snapshot.animeStudios ?? []).map((r) => [`${r.animeId}::${r.studioId}`, r]),
  );
  const existingAnimeCompanySet = new Set(
    (snapshot.animeCompanies ?? []).map((r) => `${r.animeId}::${r.companyId}::${r.role}`),
  );
  const existingAnimeStaffSet = new Set(
    (snapshot.animeStaff ?? []).map((r) => `${r.animeId}::${r.personId}::${r.role}`),
  );

  const existingSeasonMap = new Map(
    (snapshot.seasons ?? []).map((s) => [`${s.animeId}::${s.number}`, s]),
  );
  const existingEpById = new Map((snapshot.episodes ?? []).map((e) => [e.id, e]));
  const existingEpByComposite = new Map(
    (snapshot.episodes ?? []).map((e) => [`${e.animeId}::${e.seasonNumber}::${e.number}`, e]),
  );

  const sourceAggByEpId = new Map<string, { count: number; hasActive: boolean }>();
  for (const src of snapshot.episodeSources ?? []) {
    byDatabase["hikari-episodes"].episode_sources_preserved += 1;
    if (!existingEpById.has(src.episode_id)) {
      unmatchedReferences.push({
        database: "hikari-episodes",
        table: "episode_sources",
        key: src.id,
        referencedEntity: "catalog_episode",
        referencedId: src.episode_id,
        message: `Fonte ${src.id} referencia episódio inexistente/não carregado: ${src.episode_id}.`,
      });
    }
    const prev = sourceAggByEpId.get(src.episode_id) ?? { count: 0, hasActive: false };
    const isActive =
      String(src.status ?? "").toLowerCase() === "active" &&
      Boolean(normalizeText(src.direct_url) || normalizeText(src.url_path) || normalizeText(src.page_url));
    sourceAggByEpId.set(src.episode_id, {
      count: prev.count + 1,
      hasActive: prev.hasActive || isActive,
    });
  }

  // Conjuntos projetados em memória para `hikari-public-read`
  const plannedAnimeIds = new Set<string>(existingAnimeById.keys());
  const projectedAnimeMap = new Map<string, Record<string, unknown>>();
  const projectedEpisodeMap = new Map<string, Record<string, unknown>>();
  const projectedAliasMap = new Map<string, Record<string, unknown>>();

  for (const existingEp of snapshot.episodes ?? []) {
    const agg = sourceAggByEpId.get(existingEp.id) ?? { count: 0, hasActive: false };
    projectedEpisodeMap.set(existingEp.id, {
      episode_id: existingEp.id,
      anime_id: existingEp.animeId,
      season_number: existingEp.seasonNumber,
      episode_number: existingEp.number,
      title: existingEp.title ?? null,
      audio: existingEp.audio ?? null,
      published: toBit(existingEp.published, 1),
      published_at: existingEp.publishedAt ?? null,
      badge_lancamento: toBit(existingEp.badge_lancamento, 0),
      badge_novo: toBit(existingEp.badge_novo, 0),
      badge_final: toBit(existingEp.badge_final, 0),
      source_count: agg.count,
      has_playable_source: agg.hasActive || hasText(existingEp.videoUrl) ? 1 : 0,
    });
  }

  // ---------------------------------------------------------------------------
  // 1) Kitsu -> hikari-catalog-principal, hikari-entities, hikari-episodes
  // ---------------------------------------------------------------------------
  const seenBatchAnimeIds = new Set<string>();
  const seenBatchCharIds = new Set<string>();
  const seenBatchPersonIds = new Set<string>();
  const seenBatchStudioIds = new Set<string>();
  const seenBatchCompanyIds = new Set<string>();
  const seenBatchAliasKeys = new Set<string>();
  const seenBatchIdAliases = new Set<string>();
  const seenBatchAnimeCharKeys = new Set<string>();
  const seenBatchVoiceKeys = new Set<string>();
  const seenBatchAnimeStudioKeys = new Set<string>();
  const seenBatchAnimeCompanyKeys = new Set<string>();
  const seenBatchAnimeStaffKeys = new Set<string>();
  const resolvedStudioIdByName = new Map<string, string>();
  const resolvedCompanyIdByName = new Map<string, string>();

  const batchAnimeByKitsuId = new Map<number, string>();
  const batchAnimeByMalId = new Map<number, string>();
  const batchAnimeByAnilistId = new Map<number, string>();

  for (const rec of kitsuRecords) {
    for (const warning of rec.warnings) {
      anomalies.push(`${rec.canonicalId}: ${warning}`);
    }

    const incoming = rec.catalog.anime;
    if (seenBatchAnimeIds.has(incoming.id)) {
      anomalies.push(`Anime duplicado no lote do planejador: ${incoming.id}`);
      continue;
    }
    seenBatchAnimeIds.add(incoming.id);

    // Verifica conflitos de identidade no catálogo principal (multi-registro + intra-lote)
    const existingById = existingAnimeById.get(incoming.id);
    const existingByKitsuList = existingAnimeByKitsuId.get(incoming.kitsuId) ?? [];
    const existingByMalList = incoming.malId ? existingAnimeByMalId.get(incoming.malId) ?? [] : [];
    const existingByAnilistList = incoming.anilistId
      ? existingAnimeByAnilistId.get(incoming.anilistId) ?? []
      : [];

    let hasAnimeConflict = false;
    if (
      existingById &&
      typeof existingById.kitsuId === "number" &&
      existingById.kitsuId > 0 &&
      existingById.kitsuId !== incoming.kitsuId
    ) {
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "anime_id_kitsu_mismatch",
        identifierType: "kitsuId",
        identifierValue: incoming.kitsuId,
        conflictingRecordId: existingById.id,
        reason: `existing_kitsuId=${existingById.kitsuId} != incoming_kitsuId=${incoming.kitsuId}`,
        message: `Registro existente ${incoming.id} possui kitsuId=${existingById.kitsuId}, divergente de ${incoming.kitsuId}.`,
      });
    }
    if (
      existingById &&
      typeof existingById.malId === "number" &&
      existingById.malId > 0 &&
      typeof incoming.malId === "number" &&
      incoming.malId > 0 &&
      existingById.malId !== incoming.malId
    ) {
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "existing_mal_id_mismatch",
        identifierType: "malId",
        identifierValue: incoming.malId,
        conflictingRecordId: existingById.id,
        reason: `existing_malId=${existingById.malId} != incoming_malId=${incoming.malId}`,
        message: `Registro existente ${incoming.id} possui malId=${existingById.malId}, divergente de ${incoming.malId}.`,
      });
    }
    if (
      existingById &&
      typeof existingById.anilistId === "number" &&
      existingById.anilistId > 0 &&
      typeof incoming.anilistId === "number" &&
      incoming.anilistId > 0 &&
      existingById.anilistId !== incoming.anilistId
    ) {
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "existing_anilist_id_mismatch",
        identifierType: "anilistId",
        identifierValue: incoming.anilistId,
        conflictingRecordId: existingById.id,
        reason: `existing_anilistId=${existingById.anilistId} != incoming_anilistId=${incoming.anilistId}`,
        message: `Registro existente ${incoming.id} possui anilistId=${existingById.anilistId}, divergente de ${incoming.anilistId}.`,
      });
    }

    for (const row of existingByKitsuList) {
      if (row.id === incoming.id) continue;
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "kitsu_id_points_to_other_anime",
        identifierType: "kitsuId",
        identifierValue: incoming.kitsuId,
        conflictingRecordId: row.id,
        reason: `kitsuId=${incoming.kitsuId} já vinculado a ${row.id}`,
        message: `kitsuId=${incoming.kitsuId} já pertence a ${row.id} (esperado ${incoming.id}).`,
      });
    }
    for (const row of existingByMalList) {
      if (row.id === incoming.id) continue;
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "mal_id_collision",
        identifierType: "malId",
        identifierValue: incoming.malId ?? undefined,
        conflictingRecordId: row.id,
        reason: `malId=${incoming.malId} já vinculado a ${row.id}`,
        message: `malId=${incoming.malId} já pertence a ${row.id} (conflito com ${incoming.id}).`,
      });
    }
    for (const row of existingByAnilistList) {
      if (row.id === incoming.id) continue;
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "anilist_id_collision",
        identifierType: "anilistId",
        identifierValue: incoming.anilistId ?? undefined,
        conflictingRecordId: row.id,
        reason: `anilistId=${incoming.anilistId} já vinculado a ${row.id}`,
        message: `anilistId=${incoming.anilistId} já pertence a ${row.id} (conflito com ${incoming.id}).`,
      });
    }

    // Conflitos intra-lote (dois registros recebidos no mesmo ciclo disputando o mesmo ID externo)
    const prevBatchKitsuOwner = batchAnimeByKitsuId.get(incoming.kitsuId);
    if (prevBatchKitsuOwner && prevBatchKitsuOwner !== incoming.id) {
      hasAnimeConflict = true;
      conflicts.push({
        database: "hikari-catalog-principal",
        table: "catalog_anime",
        key: incoming.id,
        code: "intra_batch_id_collision",
        identifierType: "kitsuId",
        identifierValue: incoming.kitsuId,
        conflictingRecordId: prevBatchKitsuOwner,
        reason: `duplicate_kitsuId_in_batch`,
        message: `kitsuId=${incoming.kitsuId} disputado no mesmo lote por ${prevBatchKitsuOwner} e ${incoming.id}.`,
      });
    } else {
      batchAnimeByKitsuId.set(incoming.kitsuId, incoming.id);
    }

    if (incoming.malId && incoming.malId > 0) {
      const prevBatchMalOwner = batchAnimeByMalId.get(incoming.malId);
      if (prevBatchMalOwner && prevBatchMalOwner !== incoming.id) {
        hasAnimeConflict = true;
        conflicts.push({
          database: "hikari-catalog-principal",
          table: "catalog_anime",
          key: incoming.id,
          code: "intra_batch_id_collision",
          identifierType: "malId",
          identifierValue: incoming.malId,
          conflictingRecordId: prevBatchMalOwner,
          reason: `duplicate_malId_in_batch`,
          message: `malId=${incoming.malId} disputado no mesmo lote por ${prevBatchMalOwner} e ${incoming.id}.`,
        });
      } else {
        batchAnimeByMalId.set(incoming.malId, incoming.id);
      }
    }

    if (incoming.anilistId && incoming.anilistId > 0) {
      const prevBatchAnilistOwner = batchAnimeByAnilistId.get(incoming.anilistId);
      if (prevBatchAnilistOwner && prevBatchAnilistOwner !== incoming.id) {
        hasAnimeConflict = true;
        conflicts.push({
          database: "hikari-catalog-principal",
          table: "catalog_anime",
          key: incoming.id,
          code: "intra_batch_id_collision",
          identifierType: "anilistId",
          identifierValue: incoming.anilistId,
          conflictingRecordId: prevBatchAnilistOwner,
          reason: `duplicate_anilistId_in_batch`,
          message: `anilistId=${incoming.anilistId} disputado no mesmo lote por ${prevBatchAnilistOwner} e ${incoming.id}.`,
        });
      } else {
        batchAnimeByAnilistId.set(incoming.anilistId, incoming.id);
      }
    }

    if (hasAnimeConflict) {
      byDatabase["hikari-catalog-principal"].catalog_anime.conflicts += 1;
      continue;
    }

    plannedAnimeIds.add(incoming.id);

    if (!existingById) {
      byDatabase["hikari-catalog-principal"].catalog_anime.inserts += 1;
      projectedAnimeMap.set(incoming.id, {
        anime_id: incoming.id,
        title: incoming.title,
        format: incoming.format,
        status: incoming.status,
        episodes_count: incoming.episodesCount,
        year: incoming.year,
        season: incoming.season,
        score: incoming.score,
        popularity: incoming.popularity,
        country_of_origin: null,
        hidden: incoming.hidden,
      });
    } else {
      // Preserva campos próprios do Hikari que o Kitsu não fornece ou não deve sobrescrever.
      const preserved: string[] = [];
      if (hasText(existingById.country_of_origin)) preserved.push("country_of_origin");
      if (existingById.trending !== null && existingById.trending !== undefined) preserved.push("trending");
      if (existingById.hidden !== null && existingById.hidden !== undefined) preserved.push("hidden");
      if (preserved.length > 0) {
        preservedHikariFields.push({
          database: "hikari-catalog-principal",
          table: "catalog_anime",
          recordId: incoming.id,
          fields: preserved,
        });
      }

      const nextTitle = normalizeText(existingById.title) ?? incoming.title;
      const nextFormat = normalizeText(existingById.format) ?? incoming.format;
      const nextStatus = normalizeText(existingById.status) ?? incoming.status;
      const nextEpCount = existingById.episodesCount ?? incoming.episodesCount;
      const nextYear = existingById.year ?? incoming.year;
      const nextSeason = normalizeText(existingById.season) ?? incoming.season;
      const nextScore = existingById.score ?? incoming.score;
      const nextPop = existingById.popularity ?? incoming.popularity;
      const nextGenres = parseGenresArray(existingById.genres).length > 0
        ? parseGenresArray(existingById.genres)
        : incoming.genres;

      const changed =
        nextTitle !== normalizeText(existingById.title) ||
        nextFormat !== normalizeText(existingById.format) ||
        nextStatus !== normalizeText(existingById.status) ||
        nextEpCount !== (existingById.episodesCount ?? null) ||
        nextYear !== (existingById.year ?? null) ||
        nextSeason !== normalizeText(existingById.season) ||
        nextScore !== (existingById.score ?? null) ||
        nextPop !== (existingById.popularity ?? null) ||
        JSON.stringify(nextGenres) !== JSON.stringify(parseGenresArray(existingById.genres)) ||
        (existingById.malId === null && incoming.malId !== null) ||
        (existingById.anilistId === null && incoming.anilistId !== null) ||
        (!hasText(existingById.cover) && hasText(incoming.cover)) ||
        (!hasText(existingById.banner) && hasText(incoming.banner)) ||
        (!hasText(existingById.synopsis) && hasText(incoming.synopsis));

      if (changed) {
        byDatabase["hikari-catalog-principal"].catalog_anime.updates += 1;
      } else {
        byDatabase["hikari-catalog-principal"].catalog_anime.unchanged += 1;
      }

      projectedAnimeMap.set(incoming.id, {
        anime_id: incoming.id,
        title: nextTitle,
        format: nextFormat,
        status: nextStatus,
        episodes_count: nextEpCount,
        year: nextYear,
        season: nextSeason,
        score: nextScore,
        popularity: nextPop,
        country_of_origin: existingById.country_of_origin ?? null,
        hidden: toBit(existingById.hidden, incoming.hidden),
      });
    }

    // Aliases
    for (const alias of rec.catalog.aliases) {
      const key = `${alias.anime_id}::${alias.alias_norm}`;
      if (seenBatchAliasKeys.has(key)) continue;
      seenBatchAliasKeys.add(key);
      if (existingAliasKeySet.has(key)) {
        byDatabase["hikari-catalog-principal"].anime_alias.unchanged += 1;
      } else {
        byDatabase["hikari-catalog-principal"].anime_alias.inserts += 1;
      }
    }

    // ID Aliases (ex.: "1" -> "kitsu-1")
    for (const idAlias of rec.catalog.idAliases) {
      if (seenBatchIdAliases.has(idAlias.old_id)) continue;
      seenBatchIdAliases.add(idAlias.old_id);
      const existing = existingIdAliasByOldId.get(idAlias.old_id);
      if (!existing) {
        byDatabase["hikari-catalog-principal"].catalog_anime_id_alias.inserts += 1;
      } else if (existing.current_id && existing.current_id !== idAlias.current_id) {
        byDatabase["hikari-catalog-principal"].catalog_anime_id_alias.conflicts += 1;
        conflicts.push({
          database: "hikari-catalog-principal",
          table: "catalog_anime_id_alias",
          key: idAlias.old_id,
          code: "alias_target_conflict",
          identifierType: "alias_old_id",
          identifierValue: idAlias.old_id,
          conflictingRecordId: existing.current_id,
          reason: `existing_current_id=${existing.current_id} != incoming_current_id=${idAlias.current_id}`,
          message: `Alias ${idAlias.old_id} já aponta para ${existing.current_id} (divergente de ${idAlias.current_id}).`,
        });
        continue;
      } else if (
        (existing.kitsu_id && idAlias.kitsu_id && existing.kitsu_id !== idAlias.kitsu_id) ||
        (existing.mal_id && idAlias.mal_id && existing.mal_id !== idAlias.mal_id) ||
        (existing.anilist_id && idAlias.anilist_id && existing.anilist_id !== idAlias.anilist_id)
      ) {
        byDatabase["hikari-catalog-principal"].catalog_anime_id_alias.conflicts += 1;
        conflicts.push({
          database: "hikari-catalog-principal",
          table: "catalog_anime_id_alias",
          key: idAlias.old_id,
          code: "alias_external_id_conflict",
          identifierType: "alias_old_id",
          identifierValue: idAlias.old_id,
          conflictingRecordId: existing.current_id ?? existing.old_id,
          reason: `external_ids_mismatch`,
          message: `Alias ${idAlias.old_id} já possui IDs externos divergentes (kitsu=${existing.kitsu_id}/${idAlias.kitsu_id}, mal=${existing.mal_id}/${idAlias.mal_id}, anilist=${existing.anilist_id}/${idAlias.anilist_id}).`,
        });
        continue;
      } else if (
        existing.anilist_id !== idAlias.anilist_id ||
        existing.mal_id !== idAlias.mal_id ||
        existing.kitsu_id !== idAlias.kitsu_id
      ) {
        byDatabase["hikari-catalog-principal"].catalog_anime_id_alias.updates += 1;
      } else {
        byDatabase["hikari-catalog-principal"].catalog_anime_id_alias.unchanged += 1;
      }

      projectedAliasMap.set(idAlias.old_id, {
        old_id: idAlias.old_id,
        current_id: idAlias.current_id,
        anilist_id: existing?.anilist_id ?? idAlias.anilist_id,
        mal_id: existing?.mal_id ?? idAlias.mal_id,
        kitsu_id: existing?.kitsu_id ?? idAlias.kitsu_id,
      });
    }

    // Entidades -> hikari-entities (estritamente separado de hikari-catalog-principal!)
    for (const ch of rec.entities.characters) {
      if (seenBatchCharIds.has(ch.id)) continue;
      seenBatchCharIds.add(ch.id);
      const existing = existingCharById.get(ch.id);
      if (!existing) {
        byDatabase["hikari-entities"].catalog_character.inserts += 1;
      } else if (
        (!hasText(existing.name) && hasText(ch.name)) ||
        (!hasText(existing.nativeName) && hasText(ch.nativeName)) ||
        (!hasText(existing.imageUrl) && hasText(ch.imageUrl)) ||
        (!hasText(existing.description) && hasText(ch.description))
      ) {
        byDatabase["hikari-entities"].catalog_character.updates += 1;
      } else {
        byDatabase["hikari-entities"].catalog_character.unchanged += 1;
      }
    }

    for (const p of rec.entities.people) {
      if (seenBatchPersonIds.has(p.id)) continue;
      seenBatchPersonIds.add(p.id);
      const existing = existingPersonById.get(p.id);
      if (!existing) {
        byDatabase["hikari-entities"].catalog_person.inserts += 1;
      } else if (
        (!hasText(existing.name) && hasText(p.name)) ||
        (!hasText(existing.imageUrl) && hasText(p.imageUrl)) ||
        (!hasText(existing.biography) && hasText(p.biography))
      ) {
        byDatabase["hikari-entities"].catalog_person.updates += 1;
      } else {
        byDatabase["hikari-entities"].catalog_person.unchanged += 1;
      }
    }

    for (const st of rec.entities.studios) {
      const nameKey = st.name.toLowerCase();
      const existingByName = existingStudioByName.get(nameKey);
      const existingById = existingStudioById.get(st.id);
      if (existingById && existingById.name.toLowerCase() !== nameKey) {
        conflicts.push({
          database: "hikari-entities",
          table: "catalog_studio",
          key: st.id,
          code: "studio_id_name_collision",
          identifierType: "studio_id",
          identifierValue: st.id,
          conflictingRecordId: existingById.id,
          reason: `existing_name="${existingById.name}" != incoming_name="${st.name}"`,
          message: `Estúdio id=${st.id} já existe com nome "${existingById.name}" (Kitsu trouxe "${st.name}"). Nenhuma substituição automática planejada.`,
        });
        byDatabase["hikari-entities"].catalog_studio.conflicts += 1;
        continue;
      }
      if (existingByName && existingByName.id !== st.id) {
        conflicts.push({
          database: "hikari-entities",
          table: "catalog_studio",
          key: st.id,
          code: "studio_name_id_collision",
          identifierType: "studio_name",
          identifierValue: st.name,
          conflictingRecordId: existingByName.id,
          reason: `existing_id=${existingByName.id} != incoming_id=${st.id}`,
          message: `Estúdio "${st.name}" já existe com id=${existingByName.id} (Kitsu trouxe ${st.id}). Nenhuma substituição automática planejada.`,
        });
        byDatabase["hikari-entities"].catalog_studio.conflicts += 1;
        continue;
      }
      resolvedStudioIdByName.set(nameKey, existingByName?.id ?? st.id);
      if (seenBatchStudioIds.has(st.id)) continue;
      seenBatchStudioIds.add(st.id);
      if (!existingByName) {
        byDatabase["hikari-entities"].catalog_studio.inserts += 1;
      } else {
        byDatabase["hikari-entities"].catalog_studio.unchanged += 1;
      }
    }

    for (const comp of rec.entities.companies) {
      const nameKey = comp.name.toLowerCase();
      const existingByName = existingCompanyByName.get(nameKey);
      const existingById = existingCompanyById.get(comp.id);
      if (existingById && existingById.name.toLowerCase() !== nameKey) {
        conflicts.push({
          database: "hikari-entities",
          table: "catalog_company",
          key: comp.id,
          code: "company_id_name_collision",
          identifierType: "company_id",
          identifierValue: comp.id,
          conflictingRecordId: existingById.id,
          reason: `existing_name="${existingById.name}" != incoming_name="${comp.name}"`,
          message: `Empresa id=${comp.id} já existe com nome "${existingById.name}" (Kitsu trouxe "${comp.name}"). Nenhuma substituição automática planejada.`,
        });
        byDatabase["hikari-entities"].catalog_company.conflicts += 1;
        continue;
      }
      if (existingByName && existingByName.id !== comp.id) {
        conflicts.push({
          database: "hikari-entities",
          table: "catalog_company",
          key: comp.id,
          code: "company_name_id_collision",
          identifierType: "company_name",
          identifierValue: comp.name,
          conflictingRecordId: existingByName.id,
          reason: `existing_id=${existingByName.id} != incoming_id=${comp.id}`,
          message: `Empresa "${comp.name}" já existe com id=${existingByName.id} (Kitsu trouxe ${comp.id}). Nenhuma substituição automática planejada.`,
        });
        byDatabase["hikari-entities"].catalog_company.conflicts += 1;
        continue;
      }
      resolvedCompanyIdByName.set(nameKey, existingByName?.id ?? comp.id);
      if (seenBatchCompanyIds.has(comp.id)) continue;
      seenBatchCompanyIds.add(comp.id);
      if (!existingByName) {
        byDatabase["hikari-entities"].catalog_company.inserts += 1;
      } else {
        byDatabase["hikari-entities"].catalog_company.unchanged += 1;
      }
    }

    const availableCharIds = new Set([...existingCharById.keys(), ...seenBatchCharIds]);
    const availablePersonIds = new Set([...existingPersonById.keys(), ...seenBatchPersonIds]);
    const studioNameById = new Map(rec.entities.studios.map((s) => [s.id, s.name.toLowerCase()]));
    const companyNameById = new Map(rec.entities.companies.map((c) => [c.id, c.name.toLowerCase()]));

    for (const rel of rec.entities.animeCharacters) {
      if (!availableCharIds.has(rel.characterId)) {
        unmatchedReferences.push({
          database: "hikari-entities",
          table: "anime_character",
          key: `${rel.animeId}::${rel.characterId}`,
          referencedEntity: "catalog_character",
          referencedId: rel.characterId,
          message: `Relação anime_character sem personagem correspondente: ${rel.characterId}.`,
        });
        continue;
      }
      const key = `${rel.animeId}::${rel.characterId}`;
      if (seenBatchAnimeCharKeys.has(key)) continue;
      seenBatchAnimeCharKeys.add(key);
      const prev = existingAnimeCharMap.get(key);
      if (!prev) byDatabase["hikari-entities"].anime_character.inserts += 1;
      else if (prev.role !== rel.role && !hasText(prev.role)) {
        byDatabase["hikari-entities"].anime_character.updates += 1;
      } else byDatabase["hikari-entities"].anime_character.unchanged += 1;
    }

    for (const va of rec.entities.voiceActors) {
      if (!availableCharIds.has(va.characterId) || !availablePersonIds.has(va.personId)) {
        unmatchedReferences.push({
          database: "hikari-entities",
          table: "character_voice_actor",
          key: `${va.animeId}::${va.characterId}::${va.personId}`,
          referencedEntity: !availableCharIds.has(va.characterId)
            ? "catalog_character"
            : "catalog_person",
          referencedId: !availableCharIds.has(va.characterId) ? va.characterId : va.personId,
          message: `Dublador sem referência correspondente em ${va.animeId}.`,
        });
        continue;
      }
      const key = `${va.animeId}::${va.characterId}::${va.personId}::${va.language}`;
      if (seenBatchVoiceKeys.has(key)) continue;
      seenBatchVoiceKeys.add(key);
      if (existingVoiceSet.has(key)) byDatabase["hikari-entities"].character_voice_actor.unchanged += 1;
      else byDatabase["hikari-entities"].character_voice_actor.inserts += 1;
    }

    for (const rel of rec.entities.animeStudios) {
      const resolvedId = resolvedStudioIdByName.get(studioNameById.get(rel.studioId) ?? "") ?? rel.studioId;
      if (!seenBatchStudioIds.has(resolvedId) && !Array.from(existingStudioByName.values()).some((s) => s.id === resolvedId)) {
        unmatchedReferences.push({
          database: "hikari-entities",
          table: "anime_studio",
          key: `${rel.animeId}::${rel.studioId}`,
          referencedEntity: "catalog_studio",
          referencedId: rel.studioId,
          message: `Relação anime_studio sem estúdio correspondente: ${rel.studioId}.`,
        });
        continue;
      }
      const key = `${rel.animeId}::${resolvedId}`;
      if (seenBatchAnimeStudioKeys.has(key)) continue;
      seenBatchAnimeStudioKeys.add(key);
      const prev = existingAnimeStudioMap.get(key);
      if (!prev) byDatabase["hikari-entities"].anime_studio.inserts += 1;
      else if (rel.isMain === 1 && prev.isMain !== 1) {
        byDatabase["hikari-entities"].anime_studio.updates += 1;
      } else byDatabase["hikari-entities"].anime_studio.unchanged += 1;
    }

    for (const rel of rec.entities.animeCompanies) {
      const resolvedId = resolvedCompanyIdByName.get(companyNameById.get(rel.companyId) ?? "") ?? rel.companyId;
      if (!seenBatchCompanyIds.has(resolvedId) && !Array.from(existingCompanyByName.values()).some((c) => c.id === resolvedId)) {
        unmatchedReferences.push({
          database: "hikari-entities",
          table: "anime_company",
          key: `${rel.animeId}::${rel.companyId}::${rel.role}`,
          referencedEntity: "catalog_company",
          referencedId: rel.companyId,
          message: `Relação anime_company sem empresa correspondente: ${rel.companyId}.`,
        });
        continue;
      }
      const key = `${rel.animeId}::${resolvedId}::${rel.role}`;
      if (seenBatchAnimeCompanyKeys.has(key)) continue;
      seenBatchAnimeCompanyKeys.add(key);
      if (existingAnimeCompanySet.has(key)) byDatabase["hikari-entities"].anime_company.unchanged += 1;
      else byDatabase["hikari-entities"].anime_company.inserts += 1;
    }

    for (const st of rec.entities.staff) {
      if (!availablePersonIds.has(st.personId)) {
        unmatchedReferences.push({
          database: "hikari-entities",
          table: "anime_staff",
          key: `${st.animeId}::${st.personId}::${st.role}`,
          referencedEntity: "catalog_person",
          referencedId: st.personId,
          message: `Relação anime_staff sem pessoa correspondente: ${st.personId}.`,
        });
        continue;
      }
      const key = `${st.animeId}::${st.personId}::${st.role}`;
      if (seenBatchAnimeStaffKeys.has(key)) continue;
      seenBatchAnimeStaffKeys.add(key);
      if (existingAnimeStaffSet.has(key)) byDatabase["hikari-entities"].anime_staff.unchanged += 1;
      else byDatabase["hikari-entities"].anime_staff.inserts += 1;
    }

    // Temporadas e episódios vindos do Kitsu (se habilitados) -> hikari-episodes
    for (const season of rec.episodes.seasons) {
      const sKey = `${season.animeId}::${season.number}`;
      if (existingSeasonMap.has(sKey)) byDatabase["hikari-episodes"].catalog_season.unchanged += 1;
      else byDatabase["hikari-episodes"].catalog_season.inserts += 1;
    }

    for (const ep of rec.episodes.episodes) {
      const existingByComp = existingEpByComposite.get(`${ep.animeId}::${ep.seasonNumber}::${ep.number}`);
      const existingByEpId = existingEpById.get(ep.id);
      if (existingByComp && existingByEpId && existingByComp.id !== existingByEpId.id) {
        byDatabase["hikari-episodes"].catalog_episode.conflicts += 1;
        conflicts.push({
          database: "hikari-episodes",
          table: "catalog_episode",
          key: ep.id,
          code: "episode_identity_conflict",
          identifierType: "episode_id",
          identifierValue: ep.id,
          conflictingRecordId: existingByComp.id,
          reason: `composite_matches_${existingByComp.id}_id_matches_${existingByEpId.id}`,
          message: `Conflito de episódio para ${ep.animeId} S${ep.seasonNumber}E${ep.number}: ${existingByComp.id} vs ${existingByEpId.id}.`,
        });
        continue;
      }
      if (
        existingByEpId &&
        (existingByEpId.animeId !== ep.animeId ||
          existingByEpId.seasonNumber !== ep.seasonNumber ||
          existingByEpId.number !== ep.number)
      ) {
        byDatabase["hikari-episodes"].catalog_episode.conflicts += 1;
        conflicts.push({
          database: "hikari-episodes",
          table: "catalog_episode",
          key: ep.id,
          code: "episode_identity_conflict",
          identifierType: "episode_id",
          identifierValue: ep.id,
          conflictingRecordId: existingByEpId.id,
          reason: `existing_owner=${existingByEpId.animeId}:S${existingByEpId.seasonNumber}E${existingByEpId.number} != incoming=${ep.animeId}:S${ep.seasonNumber}E${ep.number}`,
          message: `Episódio id=${ep.id} já pertence a ${existingByEpId.animeId} S${existingByEpId.seasonNumber}E${existingByEpId.number} (divergente de ${ep.animeId} S${ep.seasonNumber}E${ep.number}).`,
        });
        continue;
      }
      const existing = existingByEpId ?? existingByComp;
      const agg = sourceAggByEpId.get(existing?.id ?? ep.id) ?? { count: 0, hasActive: false };
      if (!existing) {
        byDatabase["hikari-episodes"].catalog_episode.inserts += 1;
        projectedEpisodeMap.set(ep.id, {
          episode_id: ep.id,
          anime_id: ep.animeId,
          season_number: ep.seasonNumber,
          episode_number: ep.number,
          title: ep.title,
          audio: null,
          published: ep.published,
          published_at: ep.publishedAt,
          badge_lancamento: 0,
          badge_novo: 0,
          badge_final: 0,
          source_count: agg.count,
          has_playable_source: agg.hasActive ? 1 : 0,
        });
      } else {
        const preserved: string[] = [];
        if (hasText(existing.videoUrl)) preserved.push("videoUrl");
        if (hasText(existing.audio)) preserved.push("audio");
        if (existing.opening_start_seconds !== null && existing.opening_start_seconds !== undefined) {
          preserved.push("opening_start_seconds");
        }
        if (existing.opening_end_seconds !== null && existing.opening_end_seconds !== undefined) {
          preserved.push("opening_end_seconds");
        }
        if (preserved.length > 0) {
          preservedHikariFields.push({
            database: "hikari-episodes",
            table: "catalog_episode",
            recordId: existing.id,
            fields: preserved,
          });
        }
        const changed =
          (!hasText(existing.title) && hasText(ep.title)) ||
          (!hasText(existing.duration) && hasText(ep.duration)) ||
          (!hasText(existing.synopsis) && hasText(ep.synopsis)) ||
          (!hasText(existing.publishedAt) && hasText(ep.publishedAt));
        if (changed) byDatabase["hikari-episodes"].catalog_episode.updates += 1;
        else byDatabase["hikari-episodes"].catalog_episode.unchanged += 1;

        projectedEpisodeMap.set(existing.id, {
          episode_id: existing.id,
          anime_id: existing.animeId,
          season_number: existing.seasonNumber,
          episode_number: existing.number,
          title: normalizeText(existing.title) ?? ep.title,
          audio: existing.audio ?? null,
          published: toBit(existing.published, ep.published),
          published_at: normalizeText(existing.publishedAt) ?? ep.publishedAt,
          badge_lancamento: toBit(existing.badge_lancamento, 0),
          badge_novo: toBit(existing.badge_novo, 0),
          badge_final: toBit(existing.badge_final, 0),
          source_count: agg.count,
          has_playable_source: agg.hasActive || hasText(existing.videoUrl) ? 1 : 0,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 2) Taizen -> SOMENTE hikari-episodes e projeções públicas (zero catálogo/entidades!)
  // ---------------------------------------------------------------------------
  for (const tRec of taizenRecords) {
    if (!plannedAnimeIds.has(tRec.animeId)) {
      unmatchedReferences.push({
        database: "hikari-episodes",
        table: "catalog_episode",
        key: tRec.canonicalEpisodeId,
        referencedEntity: "catalog_anime",
        referencedId: tRec.animeId,
        message: `Programação Taizen referencia anime ausente em hikari-catalog-principal: ${tRec.animeId}.`,
      });
    }

    const existing =
      existingEpById.get(tRec.canonicalEpisodeId) ??
      existingEpByComposite.get(`${tRec.animeId}::${tRec.seasonNumber}::${tRec.episodeNumber}`);
    const agg = sourceAggByEpId.get(existing?.id ?? tRec.canonicalEpisodeId) ?? {
      count: 0,
      hasActive: false,
    };

    if (tRec.kind === "insert") {
      byDatabase["hikari-episodes"].catalog_episode.inserts += 1;
      projectedEpisodeMap.set(tRec.canonicalEpisodeId, {
        episode_id: tRec.canonicalEpisodeId,
        anime_id: tRec.animeId,
        season_number: tRec.seasonNumber,
        episode_number: tRec.episodeNumber,
        title: null,
        audio: null,
        published: 1,
        published_at: tRec.nextAiringAtIso,
        badge_lancamento: 0,
        badge_novo: 0,
        badge_final: 0,
        source_count: agg.count,
        has_playable_source: agg.hasActive ? 1 : 0,
      });
    } else if (tRec.kind === "rescheduled") {
      byDatabase["hikari-episodes"].catalog_episode.updates += 1;
      if (existing) {
        const preserved: string[] = [];
        if (hasText(existing.videoUrl)) preserved.push("videoUrl");
        if (hasText(existing.audio)) preserved.push("audio");
        if (preserved.length > 0) {
          preservedHikariFields.push({
            database: "hikari-episodes",
            table: "catalog_episode",
            recordId: existing.id,
            fields: preserved,
          });
        }
      }
      projectedEpisodeMap.set(existing?.id ?? tRec.canonicalEpisodeId, {
        episode_id: existing?.id ?? tRec.canonicalEpisodeId,
        anime_id: existing?.animeId ?? tRec.animeId,
        season_number: existing?.seasonNumber ?? tRec.seasonNumber,
        episode_number: existing?.number ?? tRec.episodeNumber,
        title: existing?.title ?? null,
        audio: existing?.audio ?? null,
        published: toBit(existing?.published, 1),
        published_at: tRec.nextAiringAtIso,
        badge_lancamento: toBit(existing?.badge_lancamento, 0),
        badge_novo: toBit(existing?.badge_novo, 0),
        badge_final: toBit(existing?.badge_final, 0),
        source_count: agg.count,
        has_playable_source: agg.hasActive || hasText(existing?.videoUrl) ? 1 : 0,
      });
    } else if (tRec.kind === "removed_from_schedule") {
      byDatabase["hikari-episodes"].catalog_episode.removalsDetected += 1;
      anomalies.push(
        `Episódio removido da janela Taizen (nenhuma exclusão executada em DRY-RUN): ${tRec.canonicalEpisodeId}.`,
      );
    } else {
      byDatabase["hikari-episodes"].catalog_episode.unchanged += 1;
    }
  }

  // ---------------------------------------------------------------------------
  // 3) Planejamento de projeções -> hikari-public-read (sem colunas proibidas!)
  // ---------------------------------------------------------------------------
  const epStatsByAnime = new Map<
    string,
    { count: number; latest: string | null }
  >();
  for (const epProj of projectedEpisodeMap.values()) {
    if (epProj.published !== 1) continue;
    const animeId = String(epProj.anime_id);
    const ts = normalizeText(epProj.published_at);
    const prev = epStatsByAnime.get(animeId) ?? { count: 0, latest: null };
    prev.count += 1;
    if (ts && (!prev.latest || ts > prev.latest)) prev.latest = ts;
    epStatsByAnime.set(animeId, prev);
  }

  const existingPubAnimeById = new Map(
    (snapshot.publicAnimeProjections ?? []).map((p) => [p.anime_id, p]),
  );
  const existingPubEpById = new Map(
    (snapshot.publicEpisodeProjections ?? []).map((p) => [p.episode_id, p]),
  );
  const existingPubAliasByOldId = new Map(
    (snapshot.publicAliasProjections ?? []).map((p) => [p.old_id, p]),
  );

  const previewAnimeRows: Array<Record<string, unknown>> = [];
  for (const [animeId, row] of projectedAnimeMap) {
    const stats = epStatsByAnime.get(animeId) ?? { count: 0, latest: null };
    const enriched: Record<string, unknown> = {
      ...row,
      published_episode_count: stats.count,
      latest_episode_published_at: stats.latest,
    };
    previewAnimeRows.push(enriched);

    const prev = existingPubAnimeById.get(animeId);
    if (!prev) {
      byDatabase["hikari-public-read"].public_anime_projection.inserts += 1;
    } else if (
      prev.title !== enriched.title ||
      prev.format !== enriched.format ||
      prev.status !== enriched.status ||
      prev.episodes_count !== enriched.episodes_count ||
      prev.year !== enriched.year ||
      prev.season !== enriched.season ||
      prev.score !== enriched.score ||
      prev.popularity !== enriched.popularity ||
      prev.published_episode_count !== enriched.published_episode_count ||
      prev.latest_episode_published_at !== enriched.latest_episode_published_at
    ) {
      byDatabase["hikari-public-read"].public_anime_projection.updates += 1;
    } else {
      byDatabase["hikari-public-read"].public_anime_projection.unchanged += 1;
    }
  }

  const previewEpisodeRows: Array<Record<string, unknown>> = [];
  for (const [epId, row] of projectedEpisodeMap) {
    previewEpisodeRows.push(row);
    const prev = existingPubEpById.get(epId);
    if (!prev) {
      byDatabase["hikari-public-read"].public_episode_projection.inserts += 1;
    } else if (
      prev.title !== row.title ||
      prev.published !== row.published ||
      prev.published_at !== row.published_at ||
      prev.source_count !== row.source_count ||
      prev.has_playable_source !== row.has_playable_source
    ) {
      byDatabase["hikari-public-read"].public_episode_projection.updates += 1;
    } else {
      byDatabase["hikari-public-read"].public_episode_projection.unchanged += 1;
    }
  }

  const previewAliasRows: Array<Record<string, unknown>> = [];
  for (const [oldId, row] of projectedAliasMap) {
    previewAliasRows.push(row);
    const prev = existingPubAliasByOldId.get(oldId);
    if (!prev) {
      byDatabase["hikari-public-read"].public_anime_alias_projection.inserts += 1;
    } else if (
      prev.current_id !== row.current_id ||
      prev.anilist_id !== row.anilist_id ||
      prev.mal_id !== row.mal_id ||
      prev.kitsu_id !== row.kitsu_id
    ) {
      byDatabase["hikari-public-read"].public_anime_alias_projection.updates += 1;
    } else {
      byDatabase["hikari-public-read"].public_anime_alias_projection.unchanged += 1;
    }
  }

  // Auditoria automática: nenhuma coluna proibida de reprodução pode vazar para `hikari-public-read`.
  const forbiddenSet = new Set<string>(PUBLIC_READ_FORBIDDEN_COLUMNS);
  const exposedForbidden = new Set<string>();
  for (const row of [...previewAnimeRows, ...previewEpisodeRows, ...previewAliasRows]) {
    for (const key of Object.keys(row)) {
      if (forbiddenSet.has(key)) exposedForbidden.add(key);
    }
  }

  // Opcional: reaproveita `planPublicReadReconcile` de `src/lib/turso-public-read.server.ts`
  // usando exclusivamente proxies somente leitura.
  let publicReadBaselineAudit: FourDbDryRunPlanReport["publicReadBaselineAudit"] = null;
  if (
    input.includeExistingPublicReadAudit &&
    roClients.catalogPrincipal &&
    roClients.episodes &&
    roClients.publicRead
  ) {
    publicReadBaselineAudit = await planPublicReadReconcile({
      catalogClientOverride: roClients.catalogPrincipal,
      episodesClientOverride: roClients.episodes,
      publicReadClientOverride: roClients.publicRead,
      bypassReadinessCache: true,
    });
  }

  const affectedDatabases: AllowedFourTursoDatabase[] = [];
  const hasAnyDiff = (diffs: TableDiffSummary[]) =>
    diffs.some(
      (d) => d.inserts > 0 || d.updates > 0 || d.conflicts > 0 || d.removalsDetected > 0,
    );
  if (
    hasAnyDiff([
      byDatabase["hikari-catalog-principal"].catalog_anime,
      byDatabase["hikari-catalog-principal"].anime_alias,
      byDatabase["hikari-catalog-principal"].catalog_anime_id_alias,
    ])
  ) {
    affectedDatabases.push("hikari-catalog-principal");
  }
  if (
    hasAnyDiff([
      byDatabase["hikari-entities"].catalog_character,
      byDatabase["hikari-entities"].catalog_person,
      byDatabase["hikari-entities"].catalog_studio,
      byDatabase["hikari-entities"].catalog_company,
      byDatabase["hikari-entities"].anime_character,
      byDatabase["hikari-entities"].character_voice_actor,
      byDatabase["hikari-entities"].anime_studio,
      byDatabase["hikari-entities"].anime_company,
      byDatabase["hikari-entities"].anime_staff,
    ])
  ) {
    affectedDatabases.push("hikari-entities");
  }
  if (
    hasAnyDiff([
      byDatabase["hikari-episodes"].catalog_season,
      byDatabase["hikari-episodes"].catalog_episode,
    ])
  ) {
    affectedDatabases.push("hikari-episodes");
  }
  if (
    hasAnyDiff([
      byDatabase["hikari-public-read"].public_anime_projection,
      byDatabase["hikari-public-read"].public_episode_projection,
      byDatabase["hikari-public-read"].public_anime_alias_projection,
    ])
  ) {
    affectedDatabases.push("hikari-public-read");
  }

  const sourcesIncluded: Array<"kitsu" | "taizen"> = [];
  if (kitsuRecords.length > 0) sourcesIncluded.push("kitsu");
  if (taizenRecords.length > 0) sourcesIncluded.push("taizen");

  return {
    mode: "DRY_RUN",
    writesExecuted: 0,
    generatedAt: input.nowIso ?? new Date().toISOString(),
    sourcesIncluded,
    affectedDatabases,
    byDatabase,
    preservedHikariFields,
    conflicts,
    collisionVerificationComplete,
    collisionAudit,
    unmatchedReferences,
    removedFromSchedule,
    anomalies,
    projectionPreview: {
      publicAnimeProjection: previewAnimeRows,
      publicEpisodeProjection: previewEpisodeRows,
      publicAnimeAliasProjection: previewAliasRows,
      forbiddenColumnsExposed: Array.from(exposedForbidden),
    },
    publicReadBaselineAudit,
  };
}

/**
 * Writer proibido imposto na implementação DRY-RUN: qualquer tentativa de escrita
 * dispara `DryRunMutationBlockedError`.
 */
function createForbiddenDryRunWriter<TRecord>(): CatalogSyncWriter<TRecord> {
  return {
    async applyBatch(): Promise<void> {
      throw new DryRunMutationBlockedError("DRY_RUN_WRITER_FORBIDDEN");
    },
  };
}

export interface RunKitsuIncrementalDryRunOptions
  extends KitsuIncrementalAdapterOptions {
  clients?: FourDbReadOnlyClients;
  snapshot?: FourDbSnapshot;
  initialCursor?: CatalogSyncCursor | null;
  pageSize?: number;
  maxPages?: number;
  includeExistingPublicReadAudit?: boolean;
}

export interface KitsuIncrementalDryRunResult {
  mode: "DRY_RUN";
  writesExecuted: 0;
  checkpointsSaved: 0;
  locksMutated: 0;
  apiCapabilities: typeof KITSU_INCREMENTAL_API_CAPABILITIES;
  cycleReport: CatalogSyncRunReport;
  adapterStats: KitsuIncrementalAdapterStats;
  plan: FourDbDryRunPlanReport;
}

/**
 * Executa um ciclo incremental Kitsu EXCLUSIVAMENTE em DRY-RUN.
 * Não aceita `mode: "execute"` nem variável de ambiente para habilitar escrita.
 */
export async function runKitsuIncrementalDryRun(
  options: RunKitsuIncrementalDryRunOptions = {},
): Promise<KitsuIncrementalDryRunResult> {
  const roClients = wrapReadOnlyClients(options.clients);
  const { adapter, getStats } = createKitsuIncrementalAdapter(options);
  const collectedRecords: KitsuIncrementalPreparedRecord[] = [];

  const capturingAdapter = {
    source: adapter.source,
    entity: adapter.entity,
    fetchPage: adapter.fetchPage.bind(adapter),
    async prepare(items: Parameters<typeof adapter.prepare>[0]) {
      const prepared = await adapter.prepare(items);
      collectedRecords.push(...prepared.records);
      return prepared;
    },
  };

  const dryStores = createDryRunSyncStores({
    client: roClients.catalogPrincipal,
    initialCursorOverride: options.initialCursor,
  });

  const cycleReport = await runCatalogSyncCycle({
    adapter: capturingAdapter,
    checkpoints: dryStores.checkpoints,
    writer: createForbiddenDryRunWriter<KitsuIncrementalPreparedRecord>(),
    lock: dryStores.lock,
    mode: "dry-run", // Hardcoded: nunca permite "execute"
    pageSize: options.pageSize ?? 20,
    maxPages: options.maxPages ?? 1,
  });

  const adapterStats = getStats();
  const plan = await buildFourDbDryRunPlan({
    kitsuRecords: collectedRecords,
    clients: roClients,
    snapshot: options.snapshot,
    includeExistingPublicReadAudit: options.includeExistingPublicReadAudit,
    extraAnomalies: adapterStats.anomalies.map((a) => `[kitsu:${a.code}] ${a.message}`),
  });

  return {
    mode: "DRY_RUN",
    writesExecuted: 0,
    checkpointsSaved: 0,
    locksMutated: 0,
    apiCapabilities: KITSU_INCREMENTAL_API_CAPABILITIES,
    cycleReport,
    adapterStats,
    plan,
  };
}

export interface RunTaizenScheduleDryRunOptions
  extends TaizenScheduleAdapterOptions {
  clients?: FourDbReadOnlyClients;
  snapshot?: FourDbSnapshot;
  initialCursor?: CatalogSyncCursor | null;
  maxPages?: number;
  includeExistingPublicReadAudit?: boolean;
}

export interface TaizenScheduleDryRunResult {
  mode: "DRY_RUN";
  writesExecuted: 0;
  checkpointsSaved: 0;
  locksMutated: 0;
  existingEpisodesLoadStatus: ExistingEpisodesLoadStatus;
  windowComplete: boolean | null;
  cycleReport: CatalogSyncRunReport;
  adapterStats: TaizenScheduleAdapterStats;
  plan: FourDbDryRunPlanReport;
}

/**
 * Executa um ciclo de calendário Taizen EXCLUSIVAMENTE em DRY-RUN.
 * Nunca grava nos bancos Turso, nunca salva checkpoint e nunca mistura cursor com Kitsu.
 *
 * Carregamento explícito de episódios existentes:
 * - Se `existingEpisodesState` for informado, respeita-o diretamente.
 * - Se `existingEpisodes` for informado, usa a lista explícita.
 * - Se `snapshot` for informado SEM `episodes`, marca `snapshot_incomplete` (bloqueia remoções!).
 * - Se `clients.episodes` for informado (sem snapshot), consulta `hikari-episodes`
 *   em modo estritamente somente leitura via `loadExistingEpisodesForTaizenWindow`.
 * - Se nenhum deles for informado, marca `not_queried` (bloqueia remoções!).
 */
export async function runTaizenScheduleDryRun(
  options: RunTaizenScheduleDryRunOptions = {},
): Promise<TaizenScheduleDryRunResult> {
  const roClients = wrapReadOnlyClients(options.clients);

  let initialExistingState: ExistingEpisodesLoadState;
  let resolveExistingEpisodesFn: TaizenScheduleAdapterOptions["resolveExistingEpisodesFn"] =
    options.resolveExistingEpisodesFn;

  if (options.existingEpisodesState) {
    initialExistingState = options.existingEpisodesState;
  } else if (options.existingEpisodes !== undefined) {
    initialExistingState = {
      status: options.existingEpisodes.length > 0 ? "loaded_with_rows" : "loaded_empty",
      episodes: options.existingEpisodes,
      source: "explicit_option",
    };
  } else if (options.snapshot !== undefined) {
    if (options.snapshot.episodes === undefined) {
      initialExistingState = {
        status: "snapshot_incomplete",
        episodes: [],
        source: "snapshot",
      };
    } else {
      const mapped = options.snapshot.episodes.map((ep) => ({
        episodeId: ep.id,
        animeId: ep.animeId,
        seasonNumber: ep.seasonNumber,
        number: ep.number,
        publishedAt: ep.publishedAt ?? null,
      }));
      initialExistingState = {
        status: mapped.length > 0 ? "loaded_with_rows" : "loaded_empty",
        episodes: mapped,
        source: "snapshot",
      };
    }
  } else if (roClients.episodes) {
    initialExistingState = {
      status: "not_queried",
      episodes: [],
      source: "turso_episodes_db",
    };
    const episodesClient = roClients.episodes;
    resolveExistingEpisodesFn =
      options.resolveExistingEpisodesFn ??
      (async ({ window, canonicalEpisodeIds }) =>
        loadExistingEpisodesForTaizenWindow({
          client: episodesClient,
          window,
          canonicalEpisodeIds,
        }));
  } else {
    initialExistingState = {
      status: "not_queried",
      episodes: [],
      source: "none",
    };
  }

  const { adapter, getStats, getRemovedEpisodes } = createTaizenScheduleAdapter({
    ...options,
    existingEpisodes: undefined,
    existingEpisodesState: initialExistingState,
    resolveExistingEpisodesFn,
  });

  const collectedRecords: TaizenPreparedScheduleRecord[] = [];
  const capturingAdapter = {
    source: adapter.source,
    entity: adapter.entity,
    fetchPage: adapter.fetchPage.bind(adapter),
    async prepare(items: Parameters<typeof adapter.prepare>[0]) {
      const prepared = await adapter.prepare(items);
      collectedRecords.push(...prepared.records);
      return prepared;
    },
  };

  const dryStores = createDryRunSyncStores({
    client: roClients.episodes,
    initialCursorOverride: options.initialCursor,
  });

  const cycleReport = await runCatalogSyncCycle({
    adapter: capturingAdapter,
    checkpoints: dryStores.checkpoints,
    writer: createForbiddenDryRunWriter<TaizenPreparedScheduleRecord>(),
    lock: dryStores.lock,
    mode: "dry-run", // Hardcoded: nunca permite "execute"
    pageSize: 1,
    maxPages: options.maxPages ?? 1,
  });

  const adapterStats = getStats();
  const plan = await buildFourDbDryRunPlan({
    taizenRecords: collectedRecords,
    taizenRemovedEpisodes: getRemovedEpisodes(),
    clients: roClients,
    snapshot: options.snapshot,
    includeExistingPublicReadAudit: options.includeExistingPublicReadAudit,
    extraAnomalies: adapterStats.anomalies.map((a) => `[taizen:${a.code}] ${a.message}`),
  });

  return {
    mode: "DRY_RUN",
    writesExecuted: 0,
    checkpointsSaved: 0,
    locksMutated: 0,
    existingEpisodesLoadStatus: adapterStats.existingEpisodesLoadStatus,
    windowComplete: adapterStats.lastWindowComplete,
    cycleReport,
    adapterStats,
    plan,
  };
}
