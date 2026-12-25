import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import type { Sql } from "@/lib/db";
import { getCore2Sql, isCore2FeatureEnabled } from "@/lib/core2-db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { resolveProfileSql } from "@/lib/profile-db";

export type ImageType = "cover" | "banner" | "thumbnail" | "avatar";

export interface AdminImageItem {
  id: string;
  type: ImageType;
  url: string;
  entityId: string;
  entityTitle: string;
  subTitle?: string | null;
  format?: string | null;
  updatedAt: string;
  provider: "anilist" | "hikari" | "external";
  isBlobOrInvalid: boolean;
}

export interface AdminImagesStats {
  totalAll: number;
  totalCovers: number;
  totalBanners: number;
  totalThumbnails: number;
  totalAvatars: number;
}

export interface AdminImagesQueryResult {
  images: AdminImageItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  stats: AdminImagesStats;
}

function detectImageProvider(url: string): "anilist" | "hikari" | "external" {
  if (url.includes("anilist.co")) return "anilist";
  if (url.startsWith("/") || url.includes("hikari")) return "hikari";
  return "external";
}

function formatUpdatedAtIso(value: string | Date | null | undefined): string {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

/**
 * Executa a consulta otimizada da Central de Imagens:
 * - Preserva "updatedAt" como timestamptz nativo (sem ::text) na ordenação ORDER BY.
 * - Sem busca: reutiliza a contagem exata das estatísticas globais, eliminando o countSql separado.
 * - Com busca: combina contagem e paginação em uma única CTE com COUNT(*) OVER().
 */
export async function queryAdminImagesFromDb(
  sql: Sql,
  options: {
    typeParam: string;
    search: string;
    page: number;
    limit: number;
  },
  profileSqlOverride?: Sql,
  coreSqlOverride?: Sql,
): Promise<AdminImagesQueryResult> {
  const profileSql = await resolveProfileSql(profileSqlOverride);
  const coreSql =
    coreSqlOverride ??
    (isCore2FeatureEnabled("auth") ? await getCore2Sql() : null);
  const typeParam = (options.typeParam || "all").trim().toLowerCase();
  const search = (options.search || "").trim().toLowerCase();
  const page = Math.max(1, options.page || 1);
  const limit = Math.min(96, Math.max(1, options.limit || 24));
  const offset = (page - 1) * limit;

  const includeAvatars = typeParam === "all" || typeParam === "avatar";

  const profileRows = await profileSql.query<{
    userId: string;
    avatarUrl: string | null;
    displayName: string | null;
    nick: string | null;
  }>(
    includeAvatars
      ? `SELECT
           "userId",
           NULLIF(btrim("avatarUrl"), '') AS "avatarUrl",
           NULLIF(btrim("displayName"), '') AS "displayName",
           NULLIF(btrim("nick"), '') AS "nick"
         FROM "profile"
         WHERE NULLIF(btrim("avatarUrl"), '') IS NOT NULL
            OR NULLIF(btrim("displayName"), '') IS NOT NULL
            OR NULLIF(btrim("nick"), '') IS NOT NULL;`
      : `SELECT
           "userId",
           NULLIF(btrim("avatarUrl"), '') AS "avatarUrl",
           NULL::text AS "displayName",
           NULL::text AS "nick"
         FROM "profile"
         WHERE NULLIF(btrim("avatarUrl"), '') IS NOT NULL;`,
  );

  const profileAvatarUserIds = Array.from(
    new Set(
      profileRows
        .filter((row) => Boolean(row.avatarUrl))
        .map((row) => row.userId)
        .filter(Boolean),
    ),
  );

  // 1. Estatísticas globais de imagens
  const [catalogStatsRow] = await sql.query<{
    covers_count: number;
    banners_count: number;
    thumbnails_count: number;
  }>(
    `SELECT
       (SELECT COUNT(*)::int FROM "catalog_anime" WHERE "archived_at" IS NULL AND "cover" IS NOT NULL AND "cover" != '') AS covers_count,
       (SELECT COUNT(*)::int FROM "catalog_anime" WHERE "archived_at" IS NULL AND "banner" IS NOT NULL AND "banner" != '') AS banners_count,
       (SELECT COUNT(*)::int FROM "catalog_episode" e INNER JOIN "catalog_anime" a ON a."id" = e."animeId" WHERE a."archived_at" IS NULL AND e."thumbnail" IS NOT NULL AND e."thumbnail" != '') AS thumbnails_count;`,
  );
  const [avatarStatsRow] = coreSql
    ? await coreSql.query<{ avatars_count: number }>(
        `SELECT COUNT(*)::int AS avatars_count
         FROM "user" u
         WHERE (u."image" IS NOT NULL AND u."image" != '') OR u."id" = ANY($1::text[]);`,
        [profileAvatarUserIds],
      )
    : [{ avatars_count: profileAvatarUserIds.length }];

  const totalCovers = Number(catalogStatsRow?.covers_count || 0);
  const totalBanners = Number(catalogStatsRow?.banners_count || 0);
  const totalThumbnails = Number(catalogStatsRow?.thumbnails_count || 0);
  const totalAvatars = Number(avatarStatsRow?.avatars_count || 0);
  const totalAll = totalCovers + totalBanners + totalThumbnails + totalAvatars;

  const stats: AdminImagesStats = {
    totalAll,
    totalCovers,
    totalBanners,
    totalThumbnails,
    totalAvatars,
  };

  // 2. Montagem de query unificada mantendo "updatedAt" nativo (timestamptz)
  const queries: string[] = [];
  const baseParams: unknown[] = [];

  if (typeParam === "all" || typeParam === "cover") {
    queries.push(`
      SELECT
        ('cover_' || "id") AS "id",
        'cover' AS "type",
        "cover" AS "url",
        "id" AS "entityId",
        "title" AS "entityTitle",
        "format" AS "subTitle",
        "updatedAt" AS "updatedAt"
      FROM "catalog_anime"
      WHERE "archived_at" IS NULL AND "cover" IS NOT NULL AND "cover" != ''
    `);
  }

  if (typeParam === "all" || typeParam === "banner") {
    queries.push(`
      SELECT
        ('banner_' || "id") AS "id",
        'banner' AS "type",
        "banner" AS "url",
        "id" AS "entityId",
        "title" AS "entityTitle",
        "format" AS "subTitle",
        "updatedAt" AS "updatedAt"
      FROM "catalog_anime"
      WHERE "archived_at" IS NULL AND "banner" IS NOT NULL AND "banner" != ''
    `);
  }

  if (typeParam === "all" || typeParam === "thumbnail") {
    queries.push(`
      SELECT
        ('thumb_' || e."id") AS "id",
        'thumbnail' AS "type",
        e."thumbnail" AS "url",
        e."animeId" AS "entityId",
        COALESCE(a."title", e."animeId") AS "entityTitle",
        ('T' || e."seasonNumber" || 'E' || e."number" || ' - ' || COALESCE(e."title", '')) AS "subTitle",
        e."updatedAt" AS "updatedAt"
      FROM "catalog_episode" e
      INNER JOIN "catalog_anime" a ON a."id" = e."animeId"
      WHERE a."archived_at" IS NULL AND e."thumbnail" IS NOT NULL AND e."thumbnail" != ''
    `);
  }

  const combinedSql = queries.join(" UNION ALL ");
  let totalFiltered = 0;
  let rows: Array<{
    id: string;
    type: string;
    url: string;
    entityId: string;
    entityTitle: string;
    subTitle: string | null;
    updatedAt: string | Date;
    totalCount?: number;
  }> = [];

  if (queries.length > 0 && search) {
    const searchLike = `%${search}%`;
    const fetchLimit = offset + limit;
    const searchParams = [...baseParams, searchLike, fetchLimit];
    const searchIdx = baseParams.length + 1;
    const limitIdx = baseParams.length + 2;
    rows = await sql.query<{
      id: string;
      type: string;
      url: string;
      entityId: string;
      entityTitle: string;
      subTitle: string | null;
      updatedAt: string | Date;
      totalCount: number;
    }>(
      `WITH filtered AS (
         SELECT *
         FROM (${combinedSql}) sub
         WHERE LOWER(sub."entityTitle") LIKE $${searchIdx}
            OR LOWER(COALESCE(sub."subTitle", '')) LIKE $${searchIdx}
            OR LOWER(sub."url") LIKE $${searchIdx}
       )
       SELECT
         "id",
         "type",
         "url",
         "entityId",
         "entityTitle",
         "subTitle",
         "updatedAt",
         COUNT(*) OVER()::int AS "totalCount"
       FROM filtered
       ORDER BY "updatedAt" DESC NULLS LAST, "id" ASC
       LIMIT $${limitIdx};`,
      searchParams,
    );

    if (rows.length > 0) {
      totalFiltered = Number(rows[0].totalCount || 0);
    } else if (page > 1) {
      const [fallbackCount] = await sql.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM (${combinedSql}) sub
         WHERE LOWER(sub."entityTitle") LIKE $${searchIdx}
            OR LOWER(COALESCE(sub."subTitle", '')) LIKE $${searchIdx}
            OR LOWER(sub."url") LIKE $${searchIdx};`,
        [...baseParams, searchLike],
      );
      totalFiltered = Number(fallbackCount?.total || 0);
    } else if (queries.length > 0) {
      totalFiltered = 0;
    }
  } else {
    if (typeParam === "cover") totalFiltered = totalCovers;
    else if (typeParam === "banner") totalFiltered = totalBanners;
    else if (typeParam === "thumbnail") totalFiltered = totalThumbnails;
    else if (typeParam === "avatar") totalFiltered = totalAvatars;
    else totalFiltered = totalAll;

    const fetchLimit = offset + limit;
    const listParams = [...baseParams, fetchLimit];
    const limitIdx = baseParams.length + 1;

    rows =
      totalFiltered === 0
        ? []
        : await sql.query<{
            id: string;
            type: string;
            url: string;
            entityId: string;
            entityTitle: string;
            subTitle: string | null;
            updatedAt: string | Date;
          }>(
            `SELECT
               sub."id",
               sub."type",
               sub."url",
               sub."entityId",
               sub."entityTitle",
               sub."subTitle",
               sub."updatedAt"
             FROM (${combinedSql}) sub
             ORDER BY sub."updatedAt" DESC NULLS LAST, sub."id" ASC
             LIMIT $${limitIdx};`,
            listParams,
          );
  }

  if (includeAvatars && coreSql) {
    const avatarSourceSql = `SELECT
         ('avatar_' || u."id") AS "id",
         'avatar' AS "type",
         COALESCE(p."avatarUrl", u."image") AS "url",
         u."id" AS "entityId",
         COALESCE(p."displayName", u."name") AS "entityTitle",
         COALESCE(p."nick", u."email") AS "subTitle",
         u."updatedAt" AS "updatedAt"
       FROM "user" u
       LEFT JOIN jsonb_to_recordset($1::jsonb) AS p(
         "userId" text,
         "avatarUrl" text,
         "displayName" text,
         "nick" text
       ) ON p."userId" = u."id"
       WHERE (p."avatarUrl" IS NOT NULL AND p."avatarUrl" != '')
          OR (u."image" IS NOT NULL AND u."image" != '')`;
    const avatarFilter = search
      ? `WHERE LOWER(sub."entityTitle") LIKE $2
          OR LOWER(COALESCE(sub."subTitle", '')) LIKE $2
          OR LOWER(sub."url") LIKE $2`
      : "";
    const avatarParams = search
      ? [JSON.stringify(profileRows), `%${search}%`]
      : [JSON.stringify(profileRows)];
    const [avatarCountRow] = await coreSql.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total
       FROM (${avatarSourceSql}) sub
       ${avatarFilter};`,
      avatarParams,
    );
    const avatarRows = await coreSql.query<{
      id: string;
      type: string;
      url: string;
      entityId: string;
      entityTitle: string;
      subTitle: string | null;
      updatedAt: string | Date;
    }>(
      `SELECT sub.*
       FROM (${avatarSourceSql}) sub
       ${avatarFilter}
       ORDER BY sub."updatedAt" DESC NULLS LAST, sub."id" ASC
       LIMIT $${avatarParams.length + 1};`,
      [...avatarParams, offset + limit],
    );
    totalFiltered += Number(avatarCountRow?.total || 0);
    rows.push(...avatarRows);
  }

  rows.sort((left, right) => {
    const leftDate = new Date(left.updatedAt).getTime();
    const rightDate = new Date(right.updatedAt).getTime();
    const dateOrder =
      (Number.isNaN(rightDate) ? -Infinity : rightDate) -
      (Number.isNaN(leftDate) ? -Infinity : leftDate);
    return dateOrder || left.id.localeCompare(right.id);
  });
  rows = rows.slice(offset, offset + limit);

  const images: AdminImageItem[] = rows.map((r) => {
    const cleanUrl = r.url?.trim() || "";
    const isBlob = cleanUrl.startsWith("blob:");

    return {
      id: r.id,
      type: r.type as ImageType,
      url: cleanUrl,
      entityId: r.entityId,
      entityTitle: r.entityTitle,
      subTitle: r.subTitle,
      updatedAt: formatUpdatedAtIso(r.updatedAt),
      provider: detectImageProvider(cleanUrl),
      isBlobOrInvalid: isBlob,
    };
  });

  return {
    images,
    pagination: {
      total: totalFiltered,
      page,
      limit,
      totalPages: Math.ceil(totalFiltered / limit) || 1,
    },
    stats,
  };
}

export const Route = createFileRoute("/api/admin/images")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          const url = new URL(request.url);
          const typeParam = (url.searchParams.get("type") || "all").trim().toLowerCase();
          const search = (url.searchParams.get("search") || "").trim().toLowerCase();
          const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
          const limit = Math.min(
            96,
            Math.max(1, parseInt(url.searchParams.get("limit") || "24", 10) || 24),
          );

          const sql = await getHikariAdminSql();
          const result = await queryAdminImagesFromDb(sql, {
            typeParam,
            search,
            page,
            limit,
          });

          return Response.json({
            ok: true,
            images: result.images,
            pagination: result.pagination,
            stats: result.stats,
            adminId,
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/images] Erro:", err);
          return Response.json({ error: "Erro interno ao consultar imagens." }, { status: 500 });
        }
      },
    },
  },
});
