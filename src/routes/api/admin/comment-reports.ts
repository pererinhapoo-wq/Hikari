import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { getCommentsSql } from "@/lib/comments-db";
import { getOperationsSql } from "@/lib/operations-db";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  assertAdminResponse,
  verifyAdminRequest,
  AdminAuthError,
} from "@/lib/auth/admin.server";
import {
  assertCommentsWritesAllowed,
  buildCommentsMaintenanceResponse,
  CommentsMaintenanceBlockedError,
} from "@/lib/settings/comments-maintenance.server";

type _ReportAction =
  | "resolve"
  | "delete";

const REPORT_REASON_LABELS: Record<string, string> = {
  spam: "Spam",
  hate: "Ódio ou discurso de ódio",
  spoiler: "Spoiler não marcado",
  sexual: "Conteúdo sexual",
  harassment: "Assédio",
  other: "Outro",
};

export const Route = createFileRoute(
  "/api/admin/comment-reports",
)({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const authError = await assertAdminResponse(request);
          if (authError) return authError;

          const commentsSql = await getCommentsSql();

          const result = await commentsSql.query<{
            commentId: string;
            animeId: string;
            episodeId: string;
            content: string;
            parentId: string | null;
            isSpoiler: boolean;
            createdAt: string | Date;
            updatedAt: string | Date;
            userId: string;
            reportCount: number;
            firstReportedAt: string | Date;
            reasons: unknown;
          }>(
            `
              select
                c."id" as "commentId",
                c."animeId",
                c."episodeId",
                c."content",
                c."parentId",
                c."isSpoiler",
                c."createdAt",
                c."updatedAt",
                c."userId" as "userId",
                count(cr."id")::int as "reportCount",
                min(cr."createdAt") as "firstReportedAt",
                array_agg(
                  distinct cr."reason"
                ) as "reasons"
              from "comment_report" cr
              inner join "comment" c
                on c."id" = cr."commentId"
              where cr."status" = 'pending'
              group by
                c."id",
                c."animeId",
                c."episodeId",
                c."content",
                c."parentId",
                c."isSpoiler",
                c."createdAt",
                c."updatedAt",
                c."userId"
              order by
                min(cr."createdAt") desc
            `,
          );

          const rows: any[] = Array.isArray(result)
            ? result
            : (result as any)?.rows ?? [];

          const userIds = Array.from(
            new Set(rows.map((r) => String(r.userId ?? "")).filter(Boolean)),
          );
          const userMap = new Map<
            string,
            { name: string; email: string | null; image: string | null }
          >();

          if (userIds.length > 0) {
            const sql = await getSql();
            const userRows = await sql.query<{
              id: string;
              name: string | null;
              email: string | null;
              image: string | null;
            }>(
              `SELECT "id", COALESCE(NULLIF(TRIM("name"), ''), 'Usuário') AS "name", "email", "image"
               FROM "user"
               WHERE "id" = ANY($1::text[]);`,
              [userIds],
            );
            for (const u of userRows ?? []) {
              userMap.set(String(u.id), {
                name: u.name || "Usuário",
                email: u.email ?? null,
                image: u.image ?? null,
              });
            }
          }

          const reports = rows.map((row: any) => {
            const user = userMap.get(String(row.userId));
            return {
              commentId: row.commentId,
              animeId: row.animeId,
              episodeId: row.episodeId,
              content: row.content,
              parentId: row.parentId,
              isSpoiler: Boolean(row.isSpoiler),
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
              userId: row.userId,
              userName: user?.name || "Usuário",
              userEmail: user?.email ?? null,
              userImage: user?.image ?? null,
              reportCount: Number(row.reportCount ?? 0) || 0,
              firstReportedAt: row.firstReportedAt,
              reasons: Array.isArray(row.reasons)
                ? row.reasons.map((reason: unknown) => ({
                    value: String(reason),
                    label:
                      REPORT_REASON_LABELS[String(reason)] ?? String(reason),
                  }))
                : [],
            };
          });

          return Response.json({
            reports,
          });
        } catch (error) {
          if (error instanceof CrossSiteRequestError) {
            return Response.json({ error: error.message }, { status: error.status });
          }
          console.error(
            "ERRO REAL AO LISTAR DENÚNCIAS:",
            error,
          );

          return Response.json(
            {
              error:
                "Não foi possível carregar as denúncias.",
            },
            { status: 500 },
          );
        }
      },

      POST: ({ request }) => handlePostAdminCommentReports(request),
    },
  },
});

export interface AdminCommentReportsPostDeps {
  assertSameSite?: () => void;
  verifyAdmin?: typeof verifyAdminRequest;
  getSql?: typeof getSql;
  getCommentsSql?: typeof getCommentsSql;
  getOperationsSql?: typeof getOperationsSql;
  deleteCommentTree?: (
    sql: Awaited<ReturnType<typeof getCommentsSql>>,
    commentId: string,
    options?: {
      coreSql?: Awaited<ReturnType<typeof getSql>>;
      operationsSql?: Awaited<ReturnType<typeof getOperationsSql>>;
      del?: (urlOrPathname: string | string[], options?: { token?: string }) => Promise<void>;
      token?: string;
    },
  ) => Promise<unknown>;
  del?: (urlOrPathname: string | string[], options?: { token?: string }) => Promise<void>;
  token?: string;
}

export async function handlePostAdminCommentReports(
  request: Request,
  deps?: AdminCommentReportsPostDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    let adminSession: { id: string; email: string };
    try {
      adminSession = await (deps?.verifyAdmin ?? verifyAdminRequest)(request);
    } catch (err) {
      if (err instanceof AdminAuthError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      return Response.json(
        { error: "Acesso não autorizado." },
        { status: 403 },
      );
    }

    let body: Record<string, unknown>;

    try {
      body = await request.json();
    } catch {
      return Response.json(
        { error: "JSON inválido." },
        { status: 400 },
      );
    }

    const commentId =
      typeof body.commentId === "string"
        ? body.commentId.trim()
        : "";

    const action =
      typeof body.action === "string"
        ? body.action.trim()
        : "";

    if (!commentId) {
      return Response.json(
        { error: "commentId é obrigatório." },
        { status: 400 },
      );
    }

    if (action !== "resolve" && action !== "delete") {
      return Response.json(
        { error: "Ação inválida." },
        { status: 400 },
      );
    }

    const commentsSql = await (deps?.getCommentsSql ?? getCommentsSql)();

    const commentResult = await commentsSql.query(
      `
        select "id"
        from "comment"
        where "id" = $1
        limit 1
      `,
      [commentId],
    );

    const commentRows: any[] = Array.isArray(commentResult)
      ? commentResult
      : (commentResult as any)?.rows ?? [];

    if (commentRows.length === 0) {
      return Response.json(
        { error: "Comentário não encontrado." },
        { status: 404 },
      );
    }

    const operationsSqlLoader = deps?.getOperationsSql ?? getOperationsSql;
    const maintenancePermit = await assertCommentsWritesAllowed(operationsSqlLoader);

    if (action === "resolve") {
      await commentsSql.query(
        `
          update "comment_report"
          set
            "status" = 'resolved',
            "resolvedAt" = CURRENT_TIMESTAMP,
            "resolvedBy" = $2
          where "commentId" = $1
            and "status" = 'pending'
        `,
        [commentId, adminSession.id],
      );

      return Response.json({
        success: true,
        action: "resolve",
      });
    }

    if (action === "delete") {
      const coreSql = deps?.getSql ? await deps.getSql() : undefined;
      if (deps?.deleteCommentTree) {
        await deps.deleteCommentTree(commentsSql, commentId, {
          coreSql,
          operationsSql: await operationsSqlLoader(),
          del: deps.del,
          token: deps.token,
        });
      } else {
        const { deleteCommentTreeAndCleanupBlobs } = await import(
          "@/lib/storage/blob-cleanup.server"
        );
        await deleteCommentTreeAndCleanupBlobs(commentsSql, commentId, {
          coreSql,
          operationsSql: operationsSqlLoader,
          del: deps?.del,
          token: deps?.token,
          maintenancePermit,
        });
      }

      return Response.json({
        success: true,
        action: "delete",
      });
    }

    return Response.json(
      { error: "Ação não processada." },
      { status: 400 },
    );
  } catch (error) {
    if (error instanceof CommentsMaintenanceBlockedError) {
      return buildCommentsMaintenanceResponse(error);
    }
    if (error instanceof CrossSiteRequestError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    console.error("ERRO REAL NA MODERAÇÃO ADMINISTRATIVA:", error);

    const message = error instanceof Error ? error.message : String(error);

    return Response.json(
      {
        error: "Não foi possível realizar a ação.",
        details: message,
      },
      { status: 500 },
    );
  }
}

