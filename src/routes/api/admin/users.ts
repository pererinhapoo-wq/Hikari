import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import {
  requireAdminUser,
  resolveAdminSession,
  getEnvAdminUserIds,
  invalidateAdminRoleCache,
  AdminGuardError,
} from "@/lib/auth/admin-guard";
import { isHikariAdmin } from "@/lib/auth/admin";
import { getSql, type Sql } from "@/lib/db";
import { PERERINHA_USER_ID } from "@/lib/identity/pererinha";
import {
  BlueVerifiedError,
  executeSetBlueVerified,
  isMissingVerifiedBlueColumnError,
} from "@/lib/verified-badge.server";
import { listActiveBansMap } from "@/lib/moderation-bans.server";
import type { ActiveUserBan } from "@/lib/moderation-ban-types";

export interface AdminUserListItem {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string;
  updatedAt: string;
  nick: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bannerUrl: string | null;
  accountType: string;
  role: "admin" | "user";
  bio: string | null;
  isVerified: boolean;
  verifiedBlue: boolean;
  isSystemAdmin: boolean;
  isCurrentAdmin: boolean;
  activeBan?: ActiveUserBan | null;
}

export interface AdminUsersQueryResult {
  users: AdminUserListItem[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  stats: {
    totalUsers: number;
    totalAdmins: number;
    totalVerified: number;
    activeBansCount: number;
  };
}

export async function queryAdminUsersFromDb(
  sql: Sql,
  options: {
    search?: string;
    roleFilter?: string;
    page?: number;
    limit?: number;
    callerAdminId?: string;
    envAdminIds?: string[];
  } = {},
): Promise<AdminUsersQueryResult> {
  const search = (options.search || "").trim();
  const roleFilter = (options.roleFilter || "all").trim().toLowerCase();
  const page = Math.max(1, options.page ?? 1);
  const limit = Math.min(100, Math.max(1, options.limit ?? 20));
  const offset = (page - 1) * limit;
  const callerAdminId = options.callerAdminId ?? "";
  const envAdminIds = options.envAdminIds ?? getEnvAdminUserIds();

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (search) {
    params.push(`%${search}%`);
    const pIdx = params.length;
    conditions.push(`(
      u."name" ILIKE $${pIdx} OR
      u."email" ILIKE $${pIdx} OR
      p."nick" ILIKE $${pIdx} OR
      p."displayName" ILIKE $${pIdx}
    )`);
  }

  if (roleFilter === "admin") {
    conditions.push(`p."role" = 'admin'`);
  } else if (roleFilter === "user") {
    conditions.push(`(p."role" IS NULL OR p."role" != 'admin')`);
  }

  const hasFilters = conditions.length > 0;
  const whereClause = hasFilters ? `WHERE ${conditions.join(" AND ")}` : "";

  const queryParams = [...params, limit, offset];
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const [activeBansMap, statsRows, rows] = await Promise.all([
    listActiveBansMap(sql),
    sql
      .query<{
        total_users: string;
        total_admins: string;
        total_verified: string;
      }>(
        `SELECT
           COUNT(u."id")::text as total_users,
           COUNT(CASE WHEN p."role" = 'admin' THEN 1 END)::text as total_admins,
           COUNT(CASE WHEN u."id" = $1 OR COALESCE(p."verifiedBlue", false) = true THEN 1 END)::text as total_verified
         FROM "user" u
         LEFT JOIN "profile" p ON p."userId" = u."id";`,
        [PERERINHA_USER_ID],
      )
      .catch((err) => {
        if (!isMissingVerifiedBlueColumnError(err)) throw err;
        return sql.query<{
          total_users: string;
          total_admins: string;
          total_verified: string;
        }>(
          `SELECT
             COUNT(u."id")::text as total_users,
             COUNT(CASE WHEN p."role" = 'admin' THEN 1 END)::text as total_admins,
             COUNT(CASE WHEN u."id" = $1 THEN 1 END)::text as total_verified
           FROM "user" u
           LEFT JOIN "profile" p ON p."userId" = u."id";`,
          [PERERINHA_USER_ID],
        );
      }),
    sql
      .query<{
        id: string;
        name: string;
        email: string;
        emailVerified: boolean;
        image: string | null;
        createdAt: string;
        updatedAt: string;
        nick: string | null;
        displayName: string | null;
        avatarUrl: string | null;
        bannerUrl: string | null;
        accountType: string | null;
        role: string | null;
        bio: string | null;
        isVerified: boolean | null;
        verifiedBlue: boolean | null;
        total_filtered?: string;
      }>(
        `SELECT
           u."id",
           u."name",
           u."email",
           u."emailVerified",
           u."image",
           u."createdAt"::text as "createdAt",
           u."updatedAt"::text as "updatedAt",
           p."nick",
           p."displayName",
           p."avatarUrl",
           p."bannerUrl",
           COALESCE(p."accountType", 'public') as "accountType",
           COALESCE(p."role", 'user') as "role",
           p."bio",
           COALESCE(p."isVerified", false) as "isVerified",
           COALESCE(p."verifiedBlue", false) as "verifiedBlue"
           ${hasFilters ? `, COUNT(*) OVER()::text as total_filtered` : ""}
         FROM "user" u
         LEFT JOIN "profile" p ON p."userId" = u."id"
         ${whereClause}
         ORDER BY u."createdAt" DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx};`,
        queryParams,
      )
      .catch((err) => {
        if (!isMissingVerifiedBlueColumnError(err)) throw err;
        return sql.query<{
          id: string;
          name: string;
          email: string;
          emailVerified: boolean;
          image: string | null;
          createdAt: string;
          updatedAt: string;
          nick: string | null;
          displayName: string | null;
          avatarUrl: string | null;
          bannerUrl: string | null;
          accountType: string | null;
          role: string | null;
          bio: string | null;
          isVerified: boolean | null;
          verifiedBlue: boolean | null;
          total_filtered?: string;
        }>(
          `SELECT
             u."id",
             u."name",
             u."email",
             u."emailVerified",
             u."image",
             u."createdAt"::text as "createdAt",
             u."updatedAt"::text as "updatedAt",
             p."nick",
             p."displayName",
             p."avatarUrl",
             p."bannerUrl",
             COALESCE(p."accountType", 'public') as "accountType",
             COALESCE(p."role", 'user') as "role",
             p."bio",
             COALESCE(p."isVerified", false) as "isVerified",
             false as "verifiedBlue"
             ${hasFilters ? `, COUNT(*) OVER()::text as total_filtered` : ""}
           FROM "user" u
           LEFT JOIN "profile" p ON p."userId" = u."id"
           ${whereClause}
           ORDER BY u."createdAt" DESC
           LIMIT $${limitIdx} OFFSET $${offsetIdx};`,
          queryParams,
        );
      }),
  ]);

  const statsRow = statsRows[0];
  const totalUsers = parseInt(statsRow?.total_users || "0", 10);
  const totalAdmins = parseInt(statsRow?.total_admins || "0", 10);
  const totalVerified = parseInt(statsRow?.total_verified || "0", 10);

  let totalFiltered: number;
  if (!hasFilters) {
    totalFiltered = totalUsers;
  } else if (rows.length > 0) {
    totalFiltered = parseInt(rows[0].total_filtered || "0", 10);
  } else if (offset === 0) {
    totalFiltered = 0;
  } else if (!search && roleFilter === "admin") {
    totalFiltered = totalAdmins;
  } else if (!search && roleFilter === "user") {
    totalFiltered = Math.max(0, totalUsers - totalAdmins);
  } else {
    const [countResult] = await sql.query<{ total: string }>(
      `SELECT COUNT(u."id")::text as total
       FROM "user" u
       LEFT JOIN "profile" p ON p."userId" = u."id"
       ${whereClause};`,
      params,
    );
    totalFiltered = parseInt(countResult?.total || "0", 10);
  }

  const users: AdminUserListItem[] = rows.map((r) => {
    const isSysAdmin =
      envAdminIds.includes(r.id) || isHikariAdmin(r.email);

    return {
      id: r.id,
      name: r.name,
      email: r.email,
      emailVerified: Boolean(r.emailVerified),
      image: r.image,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      nick: r.nick,
      displayName: r.displayName,
      avatarUrl: r.avatarUrl,
      bannerUrl: r.bannerUrl,
      accountType: r.accountType || "public",
      role: (r.role === "admin" || isSysAdmin ? "admin" : "user") as "admin" | "user",
      bio: r.bio,
      isVerified: Boolean(r.isVerified),
      verifiedBlue: Boolean(r.verifiedBlue),
      isSystemAdmin: isSysAdmin,
      isCurrentAdmin: r.id === callerAdminId,
      activeBan: activeBansMap.get(r.id) ?? null,
    };
  });

  return {
    users,
    pagination: {
      total: totalFiltered,
      page,
      limit,
      totalPages: Math.ceil(totalFiltered / limit) || 1,
    },
    stats: {
      totalUsers,
      totalAdmins,
      totalVerified,
      activeBansCount: activeBansMap.size,
    },
  };
}

const updateRoleSchema = z.object({
  userId: z.string().trim().min(1, "ID do usuário é obrigatório"),
  role: z.enum(["admin", "user"], {
    message: "O papel deve ser 'admin' ou 'user'",
  }),
});

const updateVerifiedBlueSchema = z.object({
  userId: z.string().trim().min(1, "ID do usuário é obrigatório"),
  verifiedBlue: z.boolean(),
});

export async function handleAdminUsersPatch(
  request: Request,
  deps?: { assertSameSite?: () => void },
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    const adminSession = await resolveAdminSession(request);
    const callerAdminId = adminSession.id;

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return Response.json({ error: "JSON inválido." }, { status: 400 });
    }

    if (
      rawBody &&
      typeof rawBody === "object" &&
      "verifiedBlue" in rawBody
    ) {
      const parsedVerified = updateVerifiedBlueSchema.safeParse(rawBody);
      if (!parsedVerified.success) {
        const msg =
          parsedVerified.error.issues[0]?.message || "Dados inválidos.";
        return Response.json({ error: msg }, { status: 400 });
      }

      const sql = await getSql();
      const result = await executeSetBlueVerified(
        sql,
        {
          userId: adminSession.id,
          email: adminSession.email,
          name: adminSession.name,
        },
        {
          targetUserId: parsedVerified.data.userId,
          enabled: parsedVerified.data.verifiedBlue,
        },
      );

      return Response.json({
        ok: true,
        userId: result.targetUserId,
        verifiedBlue: result.verifiedBlue,
        changed: result.changed,
        message: result.message,
      });
    }

    const parsed = updateRoleSchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message || "Dados inválidos.";
      return Response.json({ error: msg }, { status: 400 });
    }

    const { userId, role } = parsed.data;

    // 1. Não permite alterar o próprio privilégio (evita auto-despromoção acidental)
    if (userId === callerAdminId) {
      return Response.json(
        { error: "Você não pode alterar seu próprio privilégio administrativo." },
        { status: 400 },
      );
    }

    const sql = await getSql();

    // 2. Consulta o usuário de destino
    const [targetUser] = await sql.query<{ id: string; email: string; name: string }>(
      `SELECT "id", "email", "name" FROM "user" WHERE "id" = $1 LIMIT 1;`,
      [userId],
    );

    if (!targetUser) {
      return Response.json({ error: "Usuário não encontrado." }, { status: 404 });
    }

    // 3. Impede rebaixamento de administradores de sistema declarados via allowlist/env
    const isSysAdmin =
      getEnvAdminUserIds().includes(userId) || isHikariAdmin(targetUser.email);

    if (isSysAdmin && role === "user") {
      return Response.json(
        {
          error:
            "Não é permitido rebaixar esta conta: ela é um administrador de sistema declarado por allowlist de infraestrutura.",
        },
        { status: 403 },
      );
    }

    // 4. Executa upsert em profile garantindo persistência do novo papel
    await sql.query(
      `INSERT INTO "profile" ("userId", "role", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("userId") DO UPDATE
       SET "role" = EXCLUDED."role", "updatedAt" = CURRENT_TIMESTAMP;`,
      [userId, role],
    );

    invalidateAdminRoleCache(userId);

    return Response.json({
      ok: true,
      userId,
      role,
      message: `Papel do usuário "${targetUser.name || targetUser.email}" atualizado com sucesso para "${role}".`,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof BlueVerifiedError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    console.error("[api/admin/users] Erro ao atualizar usuário:", err);
    return Response.json({ error: "Erro interno ao atualizar usuário." }, { status: 500 });
  }
}

export const Route = createFileRoute("/api/admin/users")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const callerAdminId = await requireAdminUser(request);

          const url = new URL(request.url);
          const search = (url.searchParams.get("search") || "").trim();
          const roleFilter = (url.searchParams.get("role") || "all").trim().toLowerCase();
          const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
          const limit = Math.min(
            100,
            Math.max(1, parseInt(url.searchParams.get("limit") || "20", 10) || 20),
          );

          const sql = await getSql();
          const result = await queryAdminUsersFromDb(sql, {
            search,
            roleFilter,
            page,
            limit,
            callerAdminId,
          });

          return Response.json({
            ok: true,
            ...result,
            callerAdminId,
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/users] Erro ao listar usuários:", err);
          return Response.json({ error: "Erro interno ao consultar usuários." }, { status: 500 });
        }
      },

      PATCH: async ({ request }) => handleAdminUsersPatch(request),
    },
  },
});
