import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { getSql } from "@/lib/db";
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

export const updateEpisodeReportStatusSchema = z.object({
  id: z.string().min(1),
  status: episodeReportStatusSchema,
  adminNotes: z.string().max(1000).optional().nullable(),
});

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
    const sql = await getSql();
    const statusFilter =
      data.status && data.status !== "all" ? data.status : null;
    const searchRaw = data.search?.trim() || "";
    const searchPattern = searchRaw ? `%${searchRaw}%` : null;

    const [rows, countRows, statsRows] = await Promise.all([
      sql.query<EpisodeReportAdminItem & { createdAt: any; updatedAt: any }>(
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
          r."updatedAt",
          u."name" AS "reporterName",
          u."email" AS "reporterEmail"
        FROM "episode_report" r
        LEFT JOIN "user" u ON u."id" = r."reporterUserId"
        WHERE ($1::text IS NULL OR r."status" = $1)
          AND ($2::text IS NULL OR r."animeTitle" ILIKE $2 OR r."description" ILIKE $2 OR r."animeId" = $2)
        ORDER BY r."createdAt" DESC
        LIMIT $3 OFFSET $4;
      `,
        [statusFilter, searchPattern, data.limit, data.offset],
      ),
      sql.query<{ total: number }>(
        `
        SELECT count(*)::int AS "total"
        FROM "episode_report" r
        WHERE ($1::text IS NULL OR r."status" = $1)
          AND ($2::text IS NULL OR r."animeTitle" ILIKE $2 OR r."description" ILIKE $2 OR r."animeId" = $2);
      `,
        [statusFilter, searchPattern],
      ),
      sql.query<{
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

    const reports = (rows ?? []).map((r) => ({
      ...r,
      createdAt:
        typeof r.createdAt === "string"
          ? r.createdAt
          : new Date(r.createdAt).toISOString(),
      updatedAt:
        typeof r.updatedAt === "string"
          ? r.updatedAt
          : new Date(r.updatedAt).toISOString(),
      reporterName: r.reporterName || "Usuário",
    }));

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
  });

export const updateEpisodeReportStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((data: unknown) => updateEpisodeReportStatusSchema.parse(data))
  .handler(async ({ data, context }) => {
    const sql = await getSql();
    const adminId = context.adminSession.id;

    await sql.query(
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
  });

export const getPendingEpisodeReportsCount = createServerFn({ method: "GET" })
  .middleware([adminMiddleware])
  .handler(async () => {
    const sql = await getSql();
    const rows = await sql.query<{ count: number }>(`
      SELECT count(*)::int AS "count"
      FROM "episode_report"
      WHERE "status" = 'pending';
    `);
    return Number(rows?.[0]?.count ?? 0);
  });
