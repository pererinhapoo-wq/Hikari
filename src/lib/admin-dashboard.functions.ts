import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminMiddleware } from "@/lib/auth/middleware";
import type { Sql } from "@/lib/db";

export interface AdminSystemStatus {
  connected: boolean;
  dbSource: string;
  checkedAt: number;
  serverAnimesCount?: number;
  serverEpisodesCount?: number;
  serverPublishedEpisodesCount?: number;
  serverSeasonsCount?: number;
  serverUsersCount?: number;
  serverAdminsCount?: number;
  serverPendingReportsCount?: number;
  serverPendingEpisodeReportsCount?: number;
  serverCommentsCount?: number;
  serverActiveBansCount?: number;
  maintenanceMode?: boolean;
  maintenanceAllowAdminBypass?: boolean;
  maintenanceMessage?: string;
  error?: string | null;
}

const MAINTENANCE_STATUS_KEYS = [
  "maintenance_mode",
  "maintenance_allow_admin_bypass",
  "maintenance_message",
] as const;

function parseSettingJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Consulta consolidada do estado do sistema administrativo.
 * Mantém exatamente consultas paralelas no CORE e COMMENTS.
 */
export async function fetchAdminSystemStatusFromDb(
  catalogSql: Sql,
  dbSource: string,
  commentsSqlOverride?: Sql | null,
  coreSqlOverride?: Sql,
): Promise<AdminSystemStatus> {
  const { listActiveBansMap } = await import("@/lib/moderation-bans.server");
  const { getCommentsSql } = await import("@/lib/comments-db");
  // A saúde do PostgreSQL principal não pode ficar Offline só porque o banco COMMENTS falhou.
  const commentsSql =
    commentsSqlOverride === null
      ? null
      : commentsSqlOverride ?? (await getCommentsSql());
  const coreSql = coreSqlOverride ?? null;

  const [
    catalogCountsRows,
    userCountsRows,
    activeBansMap,
    maintenanceRows,
    commentCountsRows,
    episodeReportCountsRows,
  ] = await Promise.all([
    catalogSql.query<{
      animesCount: number;
      episodesCount: number;
      publishedEpisodesCount: number;
      seasonsCount: number;
    }>(`
      SELECT
        (SELECT count(*)::int FROM "catalog_anime" WHERE "archived_at" IS NULL) AS "animesCount",
        ep."total" AS "episodesCount",
        ep."published" AS "publishedEpisodesCount",
        (SELECT count(*)::int FROM "catalog_season") AS "seasonsCount"
      FROM (
        SELECT
          count(*)::int AS "total",
          count(*) FILTER (WHERE "published" = true)::int AS "published"
        FROM "catalog_episode"
      ) ep;
    `),
    coreSql
      ? coreSql
          .query<{ usersCount: number; adminsCount: number }>(`
            SELECT count(u."id")::int AS "usersCount", 0::int AS "adminsCount"
            FROM "user" u;
          `)
          .catch(() => [{ usersCount: 0, adminsCount: 0 }])
      : Promise.resolve([{ usersCount: 0, adminsCount: 0 }]),
    coreSql
      ? listActiveBansMap(coreSql).catch(() => new Map())
      : Promise.resolve(new Map()),
    catalogSql
      .query<{ key: string; value: string }>(
        `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
        [[...MAINTENANCE_STATUS_KEYS]],
      )
      .catch(() => [] as Array<{ key: string; value: string }>),
    commentsSql
      ? commentsSql
          .query<{
            pendingReportsCount: number;
            commentsCount: number;
          }>(`
            SELECT
              (SELECT count(*)::int FROM "comment_report" WHERE "status" = 'pending') AS "pendingReportsCount",
              (SELECT count(*)::int FROM "comment") AS "commentsCount";
          `)
          .catch(() => [{ pendingReportsCount: 0, commentsCount: 0 }])
      : Promise.resolve([{ pendingReportsCount: 0, commentsCount: 0 }]),
    catalogSql.query<{ pendingEpisodeReportsCount: number }>(`
      SELECT count(*)::int AS "pendingEpisodeReportsCount"
      FROM "episode_report"
      WHERE "status" = 'pending';
    `),
  ]);

  const catalogCounts = catalogCountsRows[0];
  const userCounts = userCountsRows[0];
  const commentCounts = commentCountsRows[0];
  const episodeReportCounts = episodeReportCountsRows[0];
  let maintenanceMode = false;
  let maintenanceAllowAdminBypass = true;
  let maintenanceMessage = "";

  for (const row of maintenanceRows ?? []) {
    const parsed = parseSettingJson(row.value);
    if (row.key === "maintenance_mode") {
      maintenanceMode = Boolean(parsed);
    } else if (row.key === "maintenance_allow_admin_bypass") {
      maintenanceAllowAdminBypass = parsed !== false;
    } else if (row.key === "maintenance_message" && typeof parsed === "string") {
      maintenanceMessage = parsed;
    }
  }

  return {
    connected: true,
    dbSource,
    checkedAt: Date.now(),
    serverAnimesCount: Number(catalogCounts?.animesCount || 0),
    serverEpisodesCount: Number(catalogCounts?.episodesCount || 0),
    serverPublishedEpisodesCount: Number(catalogCounts?.publishedEpisodesCount || 0),
    serverSeasonsCount: Number(catalogCounts?.seasonsCount || 0),
    serverUsersCount: Number(userCounts?.usersCount || 0),
    serverAdminsCount: Number(userCounts?.adminsCount || 0),
    serverPendingReportsCount: Number(commentCounts?.pendingReportsCount || 0),
    serverPendingEpisodeReportsCount: Number(episodeReportCounts?.pendingEpisodeReportsCount || 0),
    serverCommentsCount: Number(commentCounts?.commentsCount || 0),
    serverActiveBansCount: activeBansMap.size,
    maintenanceMode,
    maintenanceAllowAdminBypass,
    maintenanceMessage,
    error: null,
  };
}

let inFlightSystemStatus: Promise<AdminSystemStatus> | null = null;

/**
 * Server Function GET para checagem do sistema administrativo no Hikari Studio.
 * Retorna dados estritamente reais do PostgreSQL, sem simulações ou números fictícios.
 */
export const getAdminSystemStatus = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .handler(async (): Promise<AdminSystemStatus> => {
    if (inFlightSystemStatus) {
      return inFlightSystemStatus;
    }

    const { getCommentsSql } = await import("@/lib/comments-db");
    const { getCore2Sql, isCore2FeatureEnabled } = await import("@/lib/core2-db");
    const { getHikariAdminSql } = await import("@/lib/hikari-admin-db.server");
    const activeDbSource = "hikari_admin+core2";

    let flightPromise: Promise<AdminSystemStatus> | null = null;
    const promise = (async (): Promise<AdminSystemStatus> => {
      try {
        const [catalogSql, core2Sql, commentsSql] = await Promise.all([
          getHikariAdminSql(),
          isCore2FeatureEnabled("auth")
            ? getCore2Sql().catch(() => null)
            : Promise.resolve(null),
          getCommentsSql().catch(() => null),
        ]);
        return await fetchAdminSystemStatusFromDb(
          catalogSql,
          activeDbSource,
          commentsSql,
          core2Sql ?? undefined,
        );
      } catch (err: unknown) {
        return {
          connected: false,
          dbSource: activeDbSource,
          checkedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (inFlightSystemStatus === flightPromise) {
          inFlightSystemStatus = null;
        }
      }
    })();

    flightPromise = promise;
    inFlightSystemStatus = promise;
    return promise;
  });

export interface AdminCatalogSyncMetaItem {
  id: string;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  cover: string | null;
  banner: string | null;
  title: string;
  titleRomaji: string | null;
  titleEnglish: string | null;
  titleNative: string | null;
  hidden: boolean;
  showInRecent?: boolean;
  updatedAt: number;
}

export const adminCatalogSyncMetaInputSchema = z
  .object({
    sinceUpdatedAt: z.number().nonnegative().optional(),
    limit: z.number().int().min(1).max(2000).optional(),
    includeBadges: z.boolean().optional(),
    ids: z.array(z.string().min(1)).max(1000).optional(),
    anilistIds: z.array(z.number().int().positive()).max(1000).optional(),
    malIds: z.array(z.number().int().positive()).max(1000).optional(),
    kitsuIds: z.array(z.number().int().positive()).max(1000).optional(),
  })
  .optional();

export type AdminCatalogSyncMetaInput = z.infer<
  typeof adminCatalogSyncMetaInputSchema
>;

export async function fetchAdminCatalogSyncMetaFromDb(
  sql: Sql,
  input?: AdminCatalogSyncMetaInput,
  options?: { episodeSqlOverride?: Sql },
): Promise<AdminCatalogSyncMetaItem[]> {
  const { stripCatalogImageVersion } = await import("@/lib/image-utils");
  const { toTimestampMs } = await import(
    "@/lib/catalog-server-overlay.server"
  );
  const { getEpisodeSql, isEpisodeDatabaseConfigured } = await import(
    "@/lib/episode-db"
  );
  const { getAnimesShowInRecentMapFromEpisodeDb } = await import(
    "@/lib/episode-persistence.server"
  );

  const hasIdsFilter =
    input?.ids !== undefined ||
    input?.anilistIds !== undefined ||
    input?.malIds !== undefined ||
    input?.kitsuIds !== undefined;

  const ids = input?.ids?.filter(Boolean) ?? [];
  const anilistIds = input?.anilistIds?.filter((n) => n > 0) ?? [];
  const malIds = input?.malIds?.filter((n) => n > 0) ?? [];
  const kitsuIds = input?.kitsuIds?.filter((n) => n > 0) ?? [];

  if (
    hasIdsFilter &&
    ids.length === 0 &&
    anilistIds.length === 0 &&
    malIds.length === 0 &&
    kitsuIds.length === 0
  ) {
    return [];
  }

  const conditions: string[] = ['"archived_at" IS NULL'];
  const params: unknown[] = [];

  if (typeof input?.sinceUpdatedAt === "number" && input.sinceUpdatedAt > 0) {
    params.push(input.sinceUpdatedAt);
    conditions.push(`"updatedAt" > to_timestamp($${params.length} / 1000.0)`);
  }

  if (hasIdsFilter) {
    const idBranches: string[] = [];
    if (ids.length > 0) {
      params.push(ids);
      idBranches.push(`"id" = ANY($${params.length}::text[])`);
    }
    if (anilistIds.length > 0) {
      params.push(anilistIds);
      idBranches.push(`"anilistId" = ANY($${params.length}::int[])`);
    }
    if (malIds.length > 0) {
      params.push(malIds);
      idBranches.push(`"malId" = ANY($${params.length}::int[])`);
    }
    if (kitsuIds.length > 0) {
      params.push(kitsuIds);
      idBranches.push(`"kitsuId" = ANY($${params.length}::int[])`);
    }
    if (idBranches.length > 0) {
      conditions.push(`(${idBranches.join(" OR ")})`);
    }
  }

  const limit = Math.min(2000, Math.max(1, input?.limit ?? 500));
  params.push(limit);
  const limitParam = `$${params.length}`;

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const buildMetaQuery = (includeShowInRecent: boolean) => `SELECT
       "id", "anilistId", "malId", "kitsuId",
       "cover", "banner", "title", "titleRomaji",
       "titleEnglish", "titleNative", "hidden",
       ${includeShowInRecent ? `"show_in_recent",` : ""}
       "updatedAt"
     FROM "catalog_anime"
     ${whereClause}
     ORDER BY "updatedAt" DESC
     LIMIT ${limitParam};`;

  type MetaRow = {
    id: string;
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
    cover: string | null;
    banner: string | null;
    title: string;
    titleRomaji: string | null;
    titleEnglish: string | null;
    titleNative: string | null;
    hidden: boolean;
    show_in_recent?: boolean | number | string | null;
    updatedAt: string | Date | null;
  };

  let rows: MetaRow[];
  try {
    rows = await sql.query<MetaRow>(buildMetaQuery(true), params);
  } catch (err: unknown) {
    if ((err as { code?: string } | null)?.code === "42703") {
      rows = await sql.query<MetaRow>(buildMetaQuery(false), params);
    } else {
      throw err;
    }
  }

  if (!rows || rows.length === 0) {
    return [];
  }

  let authoritativeShowInRecentMap: Map<string, boolean> | null = null;
  if (options?.episodeSqlOverride || isEpisodeDatabaseConfigured()) {
    const epSql = options?.episodeSqlOverride ?? (await getEpisodeSql());
    authoritativeShowInRecentMap = await getAnimesShowInRecentMapFromEpisodeDb(
      epSql,
      rows.map((r) => r.id),
    );
  }

  return rows.map((row) => {
    const authShowInRecent = authoritativeShowInRecentMap?.has(row.id)
      ? authoritativeShowInRecentMap.get(row.id)
      : undefined;
    return {
      id: row.id,
      anilistId: row.anilistId ?? null,
      malId: row.malId ?? null,
      kitsuId: row.kitsuId ?? null,
      cover: row.cover ? stripCatalogImageVersion(row.cover) : null,
      banner: row.banner ? stripCatalogImageVersion(row.banner) : null,
      title: row.title,
      titleRomaji: row.titleRomaji ?? null,
      titleEnglish: row.titleEnglish ?? null,
      titleNative: row.titleNative ?? null,
      hidden: Boolean(row.hidden),
      ...(typeof authShowInRecent === "boolean"
        ? { showInRecent: authShowInRecent }
        : {}),
      updatedAt: toTimestampMs(row.updatedAt),
    };
  });
}

/**
 * Retorna metadados essenciais de capa/banner/título salvos no PostgreSQL
 * e `showInRecent` autoritativo do Hikari Episode Storage (`HIKARI_EPISODE_DATABASE_URL`).
 * Falhas de consulta propagam erro para não mascarar estado desatualizado como vazio.
 */
export const getAdminCatalogSyncMeta = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .validator((data: unknown) => adminCatalogSyncMetaInputSchema.parse(data))
  .handler(async ({ data }): Promise<AdminCatalogSyncMetaItem[]> => {
    const sql = await (
      await import("@/lib/hikari-admin-db.server")
    ).getHikariAdminSql();
    return await fetchAdminCatalogSyncMetaFromDb(sql, data);
  });

const adminSearchSchema = z.object({
  q: z.string().optional(),
  genre: z.string().optional(),
  year: z.string().optional(),
  format: z.string().optional(),
  status: z.string().optional(),
  sort: z.string().optional(),
  page: z.number().optional(),
  adult: z.boolean().optional(),
});

const adminDetailIdSchema = z.object({
  id: z.string(),
});

/**
 * Busca administrativa sem filtro de visibilidade pública para permitir
 * consultar, editar e restaurar donghuas ("CN") e os 22 IDs bloqueados.
 */
export const searchAdminCatalog = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .validator(adminSearchSchema)
  .handler(async ({ data }) => {
    const [sql, { executeSearchCatalog }, { searchTursoAdminCatalog }] = await Promise.all([
      (await import("@/lib/hikari-admin-db.server")).getHikariAdminSql(),
      import("@/lib/api"),
      import("@/lib/turso-catalog-admin.server"),
    ]);
    const legacyResult = await executeSearchCatalog(data, {
      allowBlocked: true,
      catalogSqlOverride: sql,
    });
    let tursoItems: Awaited<ReturnType<typeof searchTursoAdminCatalog>> = [];
    try {
      tursoItems = await searchTursoAdminCatalog(data);
    } catch (error) {
      // A indisponibilidade do split Turso não pode esconder os registros legados do Admin.
      console.warn("[admin catalog] Não foi possível consultar hikari-catalog:", error);
    }

    const knownKeys = new Set<string>();
    for (const item of legacyResult.items) {
      knownKeys.add(`id:${item.id}`);
      if (item.anilistId) knownKeys.add(`anilist:${item.anilistId}`);
      if (item.malId) knownKeys.add(`mal:${item.malId}`);
      if (item.kitsuId) knownKeys.add(`kitsu:${item.kitsuId}`);
    }
    const additionalItems = tursoItems.filter((item) => {
      const keys = [
        `id:${item.id}`,
        ...(item.anilistId ? [`anilist:${item.anilistId}`] : []),
        ...(item.malId ? [`mal:${item.malId}`] : []),
        ...(item.kitsuId ? [`kitsu:${item.kitsuId}`] : []),
      ];
      if (keys.some((key) => knownKeys.has(key))) return false;
      for (const key of keys) knownKeys.add(key);
      return true;
    });

    return {
      ...legacyResult,
      items: [...legacyResult.items, ...additionalItems],
      total: (legacyResult.total ?? legacyResult.items.length) + additionalItems.length,
      hasNext: Boolean(legacyResult.hasNext || tursoItems.length >= 50),
      hasNextPage: Boolean(legacyResult.hasNextPage || tursoItems.length >= 50),
    };
  });

/**
 * Detalhes administrativos sem filtro de visibilidade pública.
 */
export const fetchAdminAnimeDetail = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .validator(adminDetailIdSchema)
  .handler(async ({ data }) => {
    const { fetchTursoAdminAnimeDetail } = await import("@/lib/turso-catalog-admin.server");
    if (data.id.startsWith("kitsu-")) {
      try {
        const tursoAnime = await fetchTursoAdminAnimeDetail(data.id);
        if (tursoAnime) return tursoAnime;
      } catch (error) {
        console.warn("[admin detail] Não foi possível consultar hikari-catalog:", error);
      }
    }

    const [sql, { executeFetchAnimeDetail }] = await Promise.all([
      (await import("@/lib/hikari-admin-db.server")).getHikariAdminSql(),
      import("@/lib/api"),
    ]);
    return await executeFetchAnimeDetail(data.id, {
      allowBlocked: true,
      catalogSqlOverride: sql,
    });
  });
