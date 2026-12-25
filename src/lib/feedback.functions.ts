import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { Sql } from "@/lib/db";
import { optionalAuthMiddleware, adminMiddleware } from "@/lib/auth/middleware";

export const feedbackCategorySchema = z.enum([
  "suggestion",
  "bug",
  "anime_request",
  "episode_issue",
]);

export const feedbackStatusSchema = z.enum([
  "pending",
  "in_review",
  "resolved",
  "archived",
]);

export const submitFeedbackSchema = z.object({
  category: feedbackCategorySchema,
  title: z.string().min(3, "Título muito curto").max(150, "Título muito longo"),
  description: z.string().min(10, "Descrição muito curta").max(2000, "Descrição muito longa"),
  animeName: z.string().max(150).optional().nullable(),
  episodeNumber: z.number().int().min(1).max(9999).optional().nullable(),
  referenceLink: z.string().url("URL inválida").max(500).optional().nullable().or(z.literal("")),
  pageUrl: z.string().max(500).optional().nullable().or(z.literal("")),
});

export type SubmitFeedbackInput = z.infer<typeof submitFeedbackSchema>;

export interface FeedbackItem {
  id: number;
  userId: string | null;
  category: string;
  title: string;
  description: string;
  animeName: string | null;
  episodeNumber: number | null;
  referenceLink: string | null;
  pageUrl: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
  userName?: string | null;
  userEmail?: string | null;
}

type FeedbackListInput = {
  category?: string;
  status?: string;
  limit: number;
  offset: number;
};

type FeedbackStatusInput = {
  id: number;
  status: z.infer<typeof feedbackStatusSchema>;
};

export async function executeSubmitFeedback(
  adminSql: Sql,
  data: SubmitFeedbackInput,
  userId: string | null,
): Promise<{ success: true; id: number }> {
  if (userId) {
    const recent = await adminSql<{ cnt: number }>`
      select count(*)::int as cnt
      from "feedback"
      where "user_id" = ${userId}
        and "created_at" > now() - interval '1 hour'
    `;
    const count = Number(recent[0]?.cnt ?? 0);
    if (count >= 5) {
      throw new Error("Você atingiu o limite de envios recentes. Tente novamente mais tarde.");
    }
  }

  const rows = await adminSql<{ id: number }>`
    insert into "feedback" (
      "user_id",
      "category",
      "title",
      "description",
      "anime_name",
      "episode_number",
      "reference_link",
      "page_url",
      "status"
    ) values (
      ${userId},
      ${data.category},
      ${data.title},
      ${data.description},
      ${data.animeName || null},
      ${data.episodeNumber || null},
      ${data.referenceLink || null},
      ${data.pageUrl || null},
      'pending'
    )
    returning "id"
  `;

  const insertedId = Number(rows[0]?.id);
  if (!Number.isSafeInteger(insertedId) || insertedId <= 0) {
    throw new Error("Não foi possível confirmar a gravação do feedback no Hikari Admin.");
  }

  return { success: true, id: insertedId };
}

export async function executeListAdminFeedbacks(
  adminSql: Sql,
  coreSql: Sql | null,
  data: FeedbackListInput,
): Promise<FeedbackItem[]> {
  const categoryFilter = data.category && data.category !== "all" ? data.category : null;
  const statusFilter = data.status && data.status !== "all" ? data.status : null;

  const rows = await adminSql<FeedbackItem & {
    userName: string | null;
    userEmail: string | null;
  }>`
    select
      f."id",
      f."user_id" as "userId",
      f."category",
      f."title",
      f."description",
      f."anime_name" as "animeName",
      f."episode_number" as "episodeNumber",
      f."reference_link" as "referenceLink",
      f."page_url" as "pageUrl",
      f."status",
      f."created_at" as "createdAt",
      f."updated_at" as "updatedAt"
    from "feedback" f
    where (${categoryFilter}::text is null or f."category" = ${categoryFilter})
      and (${statusFilter}::text is null or f."status" = ${statusFilter})
    order by f."created_at" desc
    limit ${data.limit}
    offset ${data.offset}
  `;

  const userIds = Array.from(
    new Set(rows.map((row) => row.userId).filter((id): id is string => Boolean(id))),
  );
  let users: Array<{ id: string; name: string | null; email: string | null }> = [];
  if (userIds.length && coreSql) {
    try {
      users = await coreSql.query<{ id: string; name: string | null; email: string | null }>(
        'select "id", "name", "email" from "user" where "id" = any($1::text[])',
        [userIds],
      );
    } catch {
      console.warn("[feedback] Falha ao buscar identidades no CORE 2; mantendo feedbacks sem nome/e-mail.");
    }
  }
  const usersById = new Map(users.map((user) => [user.id, user]));

  return rows.map((row) => {
    const user = row.userId ? usersById.get(row.userId) : undefined;
    return {
      ...row,
      userName: user?.name ?? null,
      userEmail: user?.email ?? null,
      createdAt: typeof row.createdAt === "string"
        ? row.createdAt
        : new Date(row.createdAt).toISOString(),
      updatedAt: typeof row.updatedAt === "string"
        ? row.updatedAt
        : new Date(row.updatedAt).toISOString(),
    };
  });
}

export async function executeUpdateFeedbackStatus(
  adminSql: Sql,
  data: FeedbackStatusInput,
): Promise<{ success: true }> {
  await adminSql`
    update "feedback"
    set "status" = ${data.status}, "updated_at" = now()
    where "id" = ${data.id}
  `;
  return { success: true };
}

export const submitFeedback = createServerFn({ method: "POST" })
  .middleware([optionalAuthMiddleware])
  .validator((data: unknown) => submitFeedbackSchema.parse(data))
  .handler(async ({ data, context }) => {
    const [{ getHikariAdminSql }] = await Promise.all([
      import("@/lib/hikari-admin-db.server"),
    ]);
    const adminSql = await getHikariAdminSql();
    return executeSubmitFeedback(adminSql, data, context.userId ?? null);
  });

export const listAdminFeedbacks = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((data: unknown) => {
    const schema = z.object({
      category: z.string().optional(),
      status: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(50),
      offset: z.number().int().min(0).default(0),
    });
    return schema.parse(data ?? {});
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
      console.warn("[feedback] CORE 2 indisponível; listando feedbacks sem nome/e-mail.");
    }
    return executeListAdminFeedbacks(adminSql, core2Sql, data);
  });

export const updateFeedbackStatus = createServerFn({ method: "POST" })
  .middleware([adminMiddleware])
  .validator((data: unknown) => {
    const schema = z.object({
      id: z.number().int().positive(),
      status: feedbackStatusSchema,
    });
    return schema.parse(data);
  })
  .handler(async ({ data }) => {
    const { getHikariAdminSql } = await import("@/lib/hikari-admin-db.server");
    const adminSql = await getHikariAdminSql();
    return executeUpdateFeedbackStatus(adminSql, data);
  });
