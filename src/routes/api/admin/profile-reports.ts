import { createFileRoute } from "@tanstack/react-router";
import type { Sql } from "@/lib/db";
import { getCore2Sql } from "@/lib/core2-db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { fetchProfileMapByUserIds } from "@/lib/profile-db";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  assertAdminResponse,
  verifyAdminRequest,
  AdminAuthError,
} from "@/lib/auth/admin.server";

const PROFILE_REPORT_REASON_LABELS: Record<string, string> = {
  harassment: "Assédio ou perseguição",
  hate: "Ofensas ou discurso abusivo",
  spam: "Spam ou publicidade indevida",
  impersonation: "Perfil falso ou tentativa de se passar por outra pessoa",
  inappropriate: "Conteúdo impróprio",
  other: "Outro",
};

const ALLOWED_STATUS_FILTERS = new Set([
  "all",
  "pending",
  "reviewing",
  "resolved",
  "rejected",
]);

export async function queryAdminProfileReportsFromDb(
  sql: Sql,
  options: {
    statusFilter?: string;
    page?: number;
    limit?: number;
  } = {},
  profileSqlOverride?: Sql,
  coreSqlOverride?: Sql | null,
) {
  const rawStatus = (options.statusFilter || "pending").trim().toLowerCase();
  const statusFilter = ALLOWED_STATUS_FILTERS.has(rawStatus)
    ? rawStatus
    : "pending";
  const page = Math.max(1, options.page || 1);
  const limit = options.limit || 15;
  const offset = (page - 1) * limit;

  let whereClause = "";
  const filterParams: unknown[] = [];

  if (statusFilter !== "all") {
    whereClause = `where pr."status" = $1`;
    filterParams.push(statusFilter);
  }

  const [countRes, pendingRes] = await Promise.all([
    sql.query<{ count: number | string }>(
      `select count(*)::int as count from "profile_report" pr ${whereClause}`,
      filterParams,
    ),
    sql.query<{ count: number | string }>(
      `select count(*)::int as count from "profile_report" where "status" = 'pending'`,
    ),
  ]);

  const countRows = Array.isArray(countRes)
    ? countRes
    : (countRes as any)?.rows ?? [];
  const pendingRows = Array.isArray(pendingRes)
    ? pendingRes
    : (pendingRes as any)?.rows ?? [];

  const total = Number(countRows[0]?.count ?? 0);
  const pendingCount = Number(pendingRows[0]?.count ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const listParams = [...filterParams, limit, offset];
  const limitIdx = filterParams.length + 1;
  const offsetIdx = filterParams.length + 2;

  const listQuery = `
    select
      pr."id",
      pr."reporterUserId",
      pr."reportedUserId",
      pr."reason",
      pr."description",
      pr."status",
      pr."adminNotes",
      pr."resolvedBy",
      pr."createdAt",
      pr."updatedAt"
    from "profile_report" pr
    ${whereClause}
    order by pr."createdAt" desc, pr."id" desc
    limit $${limitIdx} offset $${offsetIdx}
  `;

  const result = await sql.query(listQuery, listParams);
  const rows = Array.isArray(result)
    ? result
    : (result as any)?.rows ?? [];

  const allUserIds = Array.from(
    new Set(
      rows
        .flatMap((row: any) => [
          String(row?.reportedUserId || "").trim(),
          String(row?.reporterUserId || "").trim(),
        ])
        .filter(Boolean),
    ),
  );

  const fetchCore2Users = async () => {
    if (allUserIds.length === 0) {
      return new Map<
        string,
        { id: string; name: string | null; email: string | null; image: string | null }
      >();
    }
    let coreSql: Sql | null = null;
    if (coreSqlOverride !== undefined) {
      coreSql = coreSqlOverride;
    } else {
      try {
        coreSql = await getCore2Sql();
      } catch {
        console.warn(
          "[api/admin/profile-reports] CORE 2 indisponível; listando denúncias sem identidade de conta.",
        );
      }
    }
    if (!coreSql) {
      return new Map<
        string,
        { id: string; name: string | null; email: string | null; image: string | null }
      >();
    }
    try {
      const userRows = await coreSql.query<{
        id: string;
        name: string | null;
        email: string | null;
        image: string | null;
      }>(
        `select
           "id",
           nullif(trim("name"), '') as "name",
           "email",
           nullif(trim("image"), '') as "image"
         from "user"
         where "id" = any($1::text[])`,
        [allUserIds],
      );
      return new Map((userRows ?? []).map((u) => [String(u.id), u]));
    } catch {
      console.warn(
        "[api/admin/profile-reports] Falha ao buscar identidades no CORE 2; mantendo denúncias sem dados de conta.",
      );
      return new Map<
        string,
        { id: string; name: string | null; email: string | null; image: string | null }
      >();
    }
  };

  const [profileMap, userMap] = await Promise.all([
    fetchProfileMapByUserIds(allUserIds, profileSqlOverride),
    fetchCore2Users(),
  ]);

  const reports = rows.map((row: any) => {
    const reportedId = String(row.reportedUserId || "");
    const reporterId = String(row.reporterUserId || "");
    const reportedProfile = profileMap.get(reportedId);
    const reporterProfile = profileMap.get(reporterId);
    const reportedUser = userMap.get(reportedId);
    const reporterUser = userMap.get(reporterId);
    const reportedDisplayName = reportedProfile?.displayName?.trim() || null;
    const reportedNick = reportedProfile?.nick?.trim() || null;
    const reportedAvatar = reportedProfile?.avatarUrl?.trim() || null;
    const reporterDisplayName = reporterProfile?.displayName?.trim() || null;
    const reporterNick = reporterProfile?.nick?.trim() || null;

    return {
      id: row.id,
      reporterUserId: row.reporterUserId,
      reportedUserId: row.reportedUserId,
      reason: row.reason,
      reasonLabel: PROFILE_REPORT_REASON_LABELS[row.reason] || row.reason,
      description: row.description,
      status: row.status,
      adminNotes: row.adminNotes,
      resolvedBy: row.resolvedBy,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      reportedUser: {
        id: row.reportedUserId,
        name:
          reportedDisplayName ||
          reportedUser?.name ||
          reportedNick ||
          "Usuário",
        nick: reportedNick || reportedUser?.id || row.reportedUserId,
        email: reportedUser?.email ?? null,
        image: reportedAvatar || reportedUser?.image || null,
      },
      reporterUser: {
        id: row.reporterUserId,
        name:
          reporterDisplayName ||
          reporterUser?.name ||
          reporterNick ||
          "Denunciante",
        nick: reporterNick ?? null,
        email: reporterUser?.email ?? null,
      },
    };
  });

  return {
    reports,
    pendingCount,
    pagination: {
      total,
      totalPages,
      page,
      limit,
    },
  };
}

export const Route = createFileRoute("/api/admin/profile-reports")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const authError = await assertAdminResponse(request);
          if (authError) return authError;

          const sql = await getHikariAdminSql();
          const url = new URL(request.url);
          const payload = await queryAdminProfileReportsFromDb(sql, {
            statusFilter: url.searchParams.get("status") || "pending",
            page: parseInt(url.searchParams.get("page") || "1", 10) || 1,
            limit: 15,
          });

          return Response.json(payload, {
            headers: {
              "Cache-Control": "private, no-cache, no-store, must-revalidate",
            },
          });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error(
            "[api/admin/profile-reports] Erro ao listar denúncias de perfil:",
            error,
          );
          return Response.json(
            { error: "Não foi possível carregar as denúncias de perfil." },
            { status: 500 },
          );
        }
      },

      POST: async ({ request }) => {
        try {
          assertSameSiteRequest();
          let adminSession: { id: string; email: string };
          try {
            adminSession = await verifyAdminRequest(request);
          } catch (err) {
            if (err instanceof AdminAuthError) {
              return Response.json({ error: err.message }, { status: err.status });
            }
            return Response.json({ error: "Acesso não autorizado." }, { status: 403 });
          }

          let body: any;
          try {
            body = await request.json();
          } catch {
            return Response.json({ error: "JSON inválido." }, { status: 400 });
          }

          const reportId =
            typeof body?.reportId === "string" ? body.reportId.trim() : "";
          const status =
            typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
          const adminNotes =
            typeof body?.adminNotes === "string" ? body.adminNotes.trim() : null;

          if (!reportId) {
            return Response.json(
              { error: "reportId é obrigatório." },
              { status: 400 },
            );
          }

          if (!["pending", "reviewing", "resolved", "rejected"].includes(status)) {
            return Response.json({ error: "Status inválido." }, { status: 400 });
          }

          const sql = await getHikariAdminSql();

          const updatedRes = await sql.query<{ id: string; status: string }>(
            `
              update "profile_report"
              set
                "status" = $1,
                "adminNotes" = coalesce($2, "adminNotes"),
                "resolvedBy" = $3,
                "updatedAt" = CURRENT_TIMESTAMP
              where "id" = $4
              returning "id", "status"
            `,
            [status, adminNotes, adminSession.id, reportId],
          );

          const updatedRows = Array.isArray(updatedRes)
            ? updatedRes
            : (updatedRes as any)?.rows ?? [];
          if (updatedRows.length === 0) {
            return Response.json(
              { error: "Denúncia não encontrada." },
              { status: 404 },
            );
          }

          return Response.json({
            success: true,
            reportId: updatedRows[0].id,
            status: updatedRows[0].status,
          });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error(
            "[api/admin/profile-reports] Erro ao atualizar denúncia:",
            error,
          );
          return Response.json(
            { error: "Não foi possível atualizar a denúncia." },
            { status: 500 },
          );
        }
      },
    },
  },
});
