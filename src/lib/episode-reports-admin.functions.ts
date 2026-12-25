import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Sql } from "@/lib/db";
import { adminMiddleware } from "@/lib/auth/middleware";

export const episodeReportStatusSchema = z.enum([
  "pending",
  "in_review",
  "resolved",
  "closed",
]);

export interface EpisodeReportAdminItem {
  id: string;
  animeId: string;
  internalAnimeId: string | null;
  animeTitle: string | null;
  episodeId: string | null;
  episodeNumber: number;
  hikariPlayerEpisodeId: string | null;
  episodeKey: string;
  reason: string;
  description: string | null;
  reporterUserId: string | null;
  reporterKey: string;
  status: string;
  adminNotes: string | null;
  resolvedBy: string | null;
  createdAt: string;
  updatedAt: string;
  reporterName?: string | null;
  reporterEmail?: string | null;
}

export const listAdminEpisodeReportsSchema = z.object({
  status: z.string().optional(),
  search: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).default(0),
});

export type ListAdminEpisodeReportsInput = z.infer<
  typeof listAdminEpisodeReportsSchema
>;

export const updateEpisodeReportStatusSchema = z.object({
  id: z.string().min(1),
  status: episodeReportStatusSchema,
  adminNotes: z.string().max(1000).optional().nullable(),
});

export type UpdateEpisodeReportStatusInput = z.infer<
  typeof updateEpisodeReportStatusSchema
>;

export async function executeListAdminEpisodeReports(
  adminSql: Sql,
  coreSql: Sql | null,
  data: ListAdminEpisodeReportsInput,
) {
  const statusFilter =
    data.status && data.status !== "all" ? data.status : null;
  const searchRaw = data.search?.trim() || "";
  const searchPattern = searchRaw ? `%${searchRaw}%` : null;

  const [rows, countRows, statsRows] = await Promise.all([
    adminSql.query<EpisodeReportAdminItem & { createdAt: any; updatedAt: any }>(
      `
      SELECT
        r."id",
        r."animeId",
        r."internalAnimeId",
        r."animeTitle",
        r."episodeId",
        r."episodeNumber",
        r."hikariPlayerEpisodeId",
        r."episodeKey",
        r."reason",
        r."description",
        r."reporterUserId",
        r."reporterKey",
        r."status",
        r."adminNotes",
        r."resolvedBy",
        r."createdAt",
        r."updatedAt"
      FROM "episode_report" r
      WHERE ($1::text IS NULL OR r."status" = $1)
        AND ($2::text IS NULL OR r."animeTitle" ILIKE $2 OR r."description" ILIKE $2 OR r."animeId" = $2)
      ORDER BY r."createdAt" DESC
      LIMIT $3 OFFSET $4;
    `,
      [statusFilter, searchPattern, data.limit, data.offset],
    ),
    adminSql.query<{ total: number }>(
      `
      SELECT count(*)::int AS "total"
      FROM "episode_report" r
      WHERE ($1::text IS NULL OR r."status" = $1)
        AND ($2::text IS NULL OR r."animeTitle" ILIKE $2 OR r."description" ILIKE $2 OR r."animeId" = $2);
    `,
      [statusFilter, searchPattern],
    ),
    adminSql.query<{
      totalCount: number;
      pendingCount: number;
      inReviewCount: number;
      resolvedCount: number;
    }>(`
      SELECT
        count(*)::int AS "totalCount",
        count(*) FILTER (WHERE r."status" = 'pending')::int AS "pendingCount",
        count(*) FILTER (WHERE r."status" = 'in_review' OR r."status" = 'review')::int AS "inReviewCount",
        count(*) FILTER (WHERE r."status" = 'resolved')::int AS "resolvedCount"
      FROM "episode_report" r;
    `),
  ]);

  const userIds = Array.from(
    new Set(
      (rows ?? [])
        .map((row) => row.reporterUserId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  let users: Array<{ id: string; name: string | null; email: string | null }> =
    [];
  if (userIds.length > 0 && coreSql) {
    try {
      users = await coreSql.query<{
        id: string;
        name: string | null;
        email: string | null;
      }>(
        `SELECT "id", "name", "email" FROM "user" WHERE "id" = ANY($1::text[]);`,
        [userIds],
      );
    } catch {
      console.warn(
        "[episode-reports] Falha ao buscar identidades no CORE 2; mantendo denúncias sem nome/e-mail.",
      );
    }
  }
  const usersById = new Map(users.map((user) => [user.id, user]));

  const reports = (rows ?? []).map((r) => {
    const user = r.reporterUserId ? usersById.get(r.reporterUserId) : undefined;
    return {
      ...r,
      createdAt:
        typeof r.createdAt === "string"
          ? r.createdAt
          : new Date(r.createdAt).toISOString(),
      updatedAt:
        typeof r.updatedAt === "string"
          ? r.updatedAt
          : new Date(r.updatedAt).toISOString(),
      reporterName: user?.name || "Usuário",
      reporterEmail: user?.email ?? null,
    };
  });

  const total = Number(countRows?.[0]?.total ?? 0);
  const stats = statsRows?.[0]
    ? {
        totalCount: Number(statsRows[0].totalCount || 0),
        pendingCount: Number(statsRows[0].pendingCount || 0),
        inReviewCount: Number(statsRows[0].inReviewCount || 0),
        resolvedCount: Number(statsRows[0].resolvedCount || 0),
      }
    : { totalCount: 0, pendingCount: 0, inReviewCount: 0, resolvedCount: 0 };

  return {
    reports,
    total,
    stats,
  };
}

export async function executeUpdateEpisodeReportStatus(
  adminSql: Sql,
  data: UpdateEpisodeReportStatusInput,
  adminId: string,
): Promise<{ success: true }> {
  await adminSql.query(
    `
    UPDATE "episode_report"
    SET
      "status" = $2,
      "adminNotes" = COALESCE($3, "adminNotes"),
      "resolvedBy" = $4,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE "id" = $1;
  `,
    [data.id, data.status, data.adminNotes ?? null, adminId],
  );

  return { success: true };
}

export async function executeGetPendingEpisodeReportsCount(
  adminSql: Sql,
): Promise<number> {
  const rows = await adminSql.query<{ count: number }>(`
    SELECT count(*)::int AS "count"
    FROM "episode_report"
    WHERE "status" = 'pending';
  `);
  return Number(rows?.[0]?.count ?? 0);
}

export const listAdminEpisodeReports = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((data: unknown) => {
    const parsed = listAdminEpisodeReportsSchema.safeParse(data);
    if (!parsed.success) {
      return { status: "all", search: "", limit: 50, offset: 0 };
    }
    return parsed.data;
  })
  .handler(async ({ data }) => {
    const [{ getHikariAdminSql }, { getCore2Sql }] = await Promise.all([
      import("@/lib/hikari-admin-db.server"),
      import("@/lib/core2-db"),
    ]);
    const adminSql = await getHikariAdminSql();
    let core2Sql: Sql | null = null;
    try {
      core2Sql = await getCore2Sql();
    } catch {
      console.warn(
        "[episode-reports] CORE 2 indisponível; listando denúncias sem nome/e-mail.",
      );
    }
    return executeListAdminEpisodeReports(adminSql, core2Sql, data);
  });

export const updateEpisodeReportStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((data: unknown) => updateEpisodeReportStatusSchema.parse(data))
  .handler(async ({ data, context }) => {
    const { getHikariAdminSql } = await import("@/lib/hikari-admin-db.server");
    const adminSql = await getHikariAdminSql();
    return executeUpdateEpisodeReportStatus(
      adminSql,
      data,
      context.adminSession.id,
    );
  });

export const getPendingEpisodeReportsCount = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .handler(async () => {
    const { getHikariAdminSql } = await import("@/lib/hikari-admin-db.server");
    const adminSql = await getHikariAdminSql();
    return executeGetPendingEpisodeReportsCount(adminSql);
  });
