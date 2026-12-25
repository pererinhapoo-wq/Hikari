import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import { getSql } from "@/lib/db";
import { getCommentsSql, readCommentsDatabaseUrl } from "@/lib/comments-db";
import { getProfileSql, readProfileDatabaseUrl } from "@/lib/profile-db";
import { getOperationsSql, readOperationsDatabaseUrl } from "@/lib/operations-db";
import { verifyAllDatabasesIntegrity } from "@/lib/db-registry";
import {
  loadMaintenanceSettingsFromOperations,
  saveSettingsWithInvalidation,
  invalidatePublicSettingsCacheAsync,
} from "@/lib/settings/settings.server";
import { OPERATIONS_UNAVAILABLE_MAINTENANCE_MESSAGE } from "@/lib/settings/settings-types";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import {
  invalidateServerCatalogCachesAsync,
  mergeCacheInvalidationReports,
  type CacheInvalidationReport,
} from "@/lib/api";

const updateMaintenanceSchema = z.object({
  action: z.literal("update_maintenance"),
  maintenance_mode: z.boolean(),
  maintenance_message: z.string().trim().max(1000).optional(),
  maintenance_allow_admin_bypass: z.boolean().optional(),
});

const clearCacheSchema = z.object({
  action: z.literal("clear_cache"),
  target: z.enum(["episodes", "catalog", "settings", "all"]),
});

const pingDbSchema = z.object({
  action: z.literal("ping_db"),
});

const maintenanceActionSchema = z.discriminatedUnion("action", [
  updateMaintenanceSchema,
  clearCacheSchema,
  pingDbSchema,
]);

export interface MaintenanceTableStat {
  tableName: string;
  rowCount: number;
  status: "ok" | "error";
  error?: string;
  liveTuples?: number;
  deadTuples?: number;
  lastVacuum?: string | null;
  lastAnalyze?: string | null;
}

export const MAINTENANCE_TABLE_NAMES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "catalog_airing_schedule",
  "catalog_weekly_recurrence",
  "user",
  "profile",
  "comment",
  "comment_report",
  "admin_settings",
] as const;

const MAINTENANCE_CORE_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "catalog_airing_schedule",
  "catalog_weekly_recurrence",
  "user",
] as const;

const MAINTENANCE_OPERATIONS_TABLES = [
  "admin_settings",
] as const;

const MAINTENANCE_PROFILE_TABLES = [
  "profile",
] as const;

const MAINTENANCE_COMMENT_TABLES = [
  "comment",
  "comment_report",
] as const;

type SqlClient = Awaited<ReturnType<typeof getSql>>;

async function collectTableGroupStats(
  client: SqlClient,
  tableNames: readonly string[],
): Promise<Map<string, MaintenanceTableStat>> {
  const result = new Map<string, MaintenanceTableStat>();
  if (tableNames.length === 0) return result;

  const selectClauses = tableNames
    .map((name) => `(SELECT COUNT(*)::text FROM "${name}") AS "${name}"`)
    .join(", ");

  const statMapPromise = client
    .query<{
      relname: string;
      n_live_tup: string;
      n_dead_tup: string;
      last_vacuum: string | null;
      last_analyze: string | null;
    }>(`
      SELECT
        relname,
        n_live_tup::text,
        n_dead_tup::text,
        COALESCE(last_vacuum, last_autovacuum)::text as last_vacuum,
        COALESCE(last_analyze, last_autoanalyze)::text as last_analyze
      FROM pg_stat_user_tables;
    `)
    .then((statRows) => {
      const map = new Map<
        string,
        { live: number; dead: number; lastVacuum: string | null; lastAnalyze: string | null }
      >();
      for (const r of statRows) {
        map.set(r.relname, {
          live: parseInt(r.n_live_tup || "0", 10),
          dead: parseInt(r.n_dead_tup || "0", 10),
          lastVacuum: r.last_vacuum,
          lastAnalyze: r.last_analyze,
        });
      }
      return map;
    })
    .catch(() => new Map());

  const countsPromise = (async () => {
    try {
      const [combined] = await client.query<Record<string, string>>(
        `SELECT ${selectClauses};`,
      );
      if (combined) {
        return tableNames.map((name) => ({
          name,
          rowCount: parseInt(combined[name] || "0", 10),
          status: "ok" as const,
          error: undefined as string | undefined,
        }));
      }
    } catch (batchErr) {
      console.error("[maintenance] Erro na contagem consolidada de tabelas:", batchErr);
    }

    return Promise.all(
      tableNames.map(async (name) => {
        try {
          const [row] = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text as count FROM "${name}";`,
          );
          return {
            name,
            rowCount: parseInt(row?.count || "0", 10),
            status: "ok" as const,
            error: undefined as string | undefined,
          };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : "Erro ao contar tabela";
          console.error(`[maintenance] Falha na tabela "${name}":`, err);
          return {
            name,
            rowCount: 0,
            status: "error" as const,
            error: errMsg,
          };
        }
      }),
    );
  })();

  const [statMap, countEntries] = await Promise.all([statMapPromise, countsPromise]);
  for (const entry of countEntries) {
    const st = statMap.get(entry.name);
    result.set(entry.name, {
      tableName: entry.name,
      rowCount: entry.rowCount,
      status: entry.status,
      ...(entry.error ? { error: entry.error } : {}),
      liveTuples: st?.live,
      deadTuples: st?.dead,
      lastVacuum: st?.lastVacuum || null,
      lastAnalyze: st?.lastAnalyze || null,
    });
  }
  return result;
}

async function collectMaintenanceTableStats(
  sql: SqlClient,
  commentsSqlOverride?: SqlClient | null,
  profileSqlOverride?: SqlClient | null,
  operationsSqlOverride?: SqlClient | null,
): Promise<{
  tables: MaintenanceTableStat[];
  hasTableError: boolean;
}> {
  const corePromise = collectTableGroupStats(sql, MAINTENANCE_CORE_TABLES);
  const operationsPromise = (async () => {
    let resolvedOperationsSql: SqlClient | null = operationsSqlOverride ?? null;
    let operationsError: string | undefined;

    if (operationsSqlOverride === undefined) {
      if (!readOperationsDatabaseUrl()) {
        operationsError = "DATABASE_URL_OPERATIONS não configurada (zero fallback para o CORE).";
      } else {
        try {
          resolvedOperationsSql = await getOperationsSql();
        } catch (err) {
          operationsError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (!resolvedOperationsSql) {
      const errorMap = new Map<string, MaintenanceTableStat>();
      for (const name of MAINTENANCE_OPERATIONS_TABLES) {
        errorMap.set(name, {
          tableName: name,
          rowCount: 0,
          status: "error",
          error: operationsError || "Banco OPERATIONS indisponível.",
        });
      }
      return errorMap;
    }

    return collectTableGroupStats(resolvedOperationsSql, MAINTENANCE_OPERATIONS_TABLES);
  })();

  const commentsPromise = (async () => {
    let resolvedCommentsSql: SqlClient | null = commentsSqlOverride ?? null;
    let commentsError: string | undefined;

    if (commentsSqlOverride === undefined) {
      if (!readCommentsDatabaseUrl()) {
        commentsError = "DATABASE_URL_COMMENTS não configurada (zero fallback para o CORE).";
      } else {
        try {
          resolvedCommentsSql = await getCommentsSql();
        } catch (err) {
          commentsError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (!resolvedCommentsSql) {
      const errorMap = new Map<string, MaintenanceTableStat>();
      for (const name of MAINTENANCE_COMMENT_TABLES) {
        errorMap.set(name, {
          tableName: name,
          rowCount: 0,
          status: "error",
          error: commentsError || "Banco COMMENTS indisponível.",
        });
      }
      return errorMap;
    }

    return collectTableGroupStats(resolvedCommentsSql, MAINTENANCE_COMMENT_TABLES);
  })();

  const profilePromise = (async () => {
    let resolvedProfileSql: SqlClient | null = profileSqlOverride ?? null;
    let profileError: string | undefined;

    if (profileSqlOverride === undefined) {
      if (!readProfileDatabaseUrl()) {
        profileError = "DATABASE_URL_PROFILE não configurada (zero fallback para o CORE).";
      } else {
        try {
          resolvedProfileSql = await getProfileSql();
        } catch (err) {
          profileError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    if (!resolvedProfileSql) {
      const errorMap = new Map<string, MaintenanceTableStat>();
      for (const name of MAINTENANCE_PROFILE_TABLES) {
        errorMap.set(name, {
          tableName: name,
          rowCount: 0,
          status: "error",
          error: profileError || "Banco PROFILE indisponível.",
        });
      }
      return errorMap;
    }

    return collectTableGroupStats(resolvedProfileSql, MAINTENANCE_PROFILE_TABLES);
  })();

  const [coreMap, operationsMap, commentsMap, profileMap] = await Promise.all([
    corePromise,
    operationsPromise,
    commentsPromise,
    profilePromise,
  ]);

  let hasTableError = false;
  const tables: MaintenanceTableStat[] = MAINTENANCE_TABLE_NAMES.map((name) => {
    const stat =
      coreMap.get(name) ??
      operationsMap.get(name) ??
      commentsMap.get(name) ??
      profileMap.get(name) ?? {
        tableName: name,
        rowCount: 0,
        status: "error" as const,
        error: "Tabela não verificada.",
      };
    if (stat.status === "error") {
      hasTableError = true;
    }
    return stat;
  });

  return { tables, hasTableError };
}

export async function collectMaintenanceDiagnostics(
  sql: SqlClient,
  commentsSqlOverride?: SqlClient | null,
  profileSqlOverride?: SqlClient | null,
  operationsSqlOverride?: SqlClient | null,
) {
  let pingLatencyMs = 0;
  let dbPingStatus = "online" as "online" | "offline";
  let dbError: string | undefined;

  const pingPromise = (async () => {
    const pingStart = performance.now();
    await sql.query("SELECT 1;");
    pingLatencyMs = Math.round(performance.now() - pingStart);
  })().catch((err) => {
    dbPingStatus = "offline";
    dbError = err instanceof Error ? err.message : "Falha ao executar SELECT 1";
    console.error("[maintenance] Erro no ping do banco:", err);
  });

  let maintenanceError: string | undefined;
  let maintenanceUnavailable = false;
  const settingsPromise = loadMaintenanceSettingsFromOperations(
    operationsSqlOverride ?? undefined,
  ).catch((err) => {
    maintenanceUnavailable = true;
    maintenanceError =
      err instanceof Error ? err.message : "Falha ao consultar manutenção no OPERATIONS.";
    console.error("[maintenance] Erro ao consultar manutenção no OPERATIONS:", err);
    return {
      maintenance_mode: true,
      maintenance_message: OPERATIONS_UNAVAILABLE_MAINTENANCE_MESSAGE,
      maintenance_allow_admin_bypass: true,
    };
  });

  const sizePromise = sql
    .query<{
      size_bytes: string;
      size_pretty: string;
    }>(`
      SELECT
        pg_database_size(current_database())::text as size_bytes,
        pg_size_pretty(pg_database_size(current_database())) as size_pretty;
    `)
    .then(([sizeRow]) => ({
      dbSizeBytes: sizeRow ? parseInt(sizeRow.size_bytes || "0", 10) : 0,
      dbSizePretty: sizeRow?.size_pretty || "0 MB",
    }))
    .catch((sizeErr) => {
      console.warn("[maintenance] Não foi possível consultar tamanho do banco:", sizeErr);
      return { dbSizeBytes: 0, dbSizePretty: "Indisponível" };
    });

  const tablesPromise = collectMaintenanceTableStats(
    sql,
    commentsSqlOverride,
    profileSqlOverride,
    operationsSqlOverride,
  );
  const integrityPromise =
    commentsSqlOverride === undefined &&
    profileSqlOverride === undefined &&
    operationsSqlOverride === undefined
      ? verifyAllDatabasesIntegrity().catch(() => ({ ok: false, checkedAt: new Date().toISOString(), databases: [] }))
      : Promise.resolve({ ok: true, checkedAt: new Date().toISOString(), databases: [] });

  const [, settings, sizeInfo, tableResult, integrity] = await Promise.all([
    pingPromise,
    settingsPromise,
    sizePromise,
    tablesPromise,
    integrityPromise,
  ]);

  const status =
    dbPingStatus === "offline"
      ? "offline"
      : tableResult.hasTableError || maintenanceError
        ? "degraded"
        : "online";

  if (!dbError && tableResult.hasTableError) {
    const failed = tableResult.tables
      .filter((t) => t.status === "error")
      .map((t) => t.tableName);
    dbError = `Falha ao consultar tabela(s): ${failed.join(", ")}`;
  }
  if (!dbError && maintenanceError) {
    dbError = maintenanceError;
  }

  return {
    maintenance: {
      mode: Boolean(settings.maintenance_mode),
      message: settings.maintenance_message || "",
      allowAdminBypass: settings.maintenance_allow_admin_bypass !== false,
      unavailable: maintenanceUnavailable,
    },
    database: {
      status,
      latencyMs: pingLatencyMs,
      sizeBytes: sizeInfo.dbSizeBytes,
      sizePretty: sizeInfo.dbSizePretty,
      tables: tableResult.tables,
      ...(dbError ? { error: dbError } : {}),
    },
    databases: integrity.databases,
  };
}

export const Route = createFileRoute("/api/admin/maintenance")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          const sql = await getSql();
          const diagnostics = await collectMaintenanceDiagnostics(sql);

          return Response.json({
            ok: true,
            adminId,
            ...diagnostics,
            serverTime: new Date().toISOString(),
          });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/maintenance] Erro:", err);
          return Response.json({ error: "Erro interno ao consultar manutenção." }, { status: 500 });
        }
      },

      POST: async ({ request }) => {
        try {
          assertSameSiteRequest();
          const adminId = await requireAdminUser(request);

          let rawBody: unknown;
          try {
            rawBody = await request.json();
          } catch {
            return Response.json({ error: "JSON inválido." }, { status: 400 });
          }

          const parsed = maintenanceActionSchema.safeParse(rawBody);
          if (!parsed.success) {
            return Response.json(
              { error: parsed.error.issues[0]?.message || "Ação inválida." },
              { status: 400 },
            );
          }

          const payload = parsed.data;

          if (payload.action === "update_maintenance") {
            const { settings: updated, cacheInvalidation } =
              await saveSettingsWithInvalidation({
                maintenance_mode: payload.maintenance_mode,
                ...(payload.maintenance_message !== undefined
                  ? { maintenance_message: payload.maintenance_message }
                  : {}),
                ...(payload.maintenance_allow_admin_bypass !== undefined
                  ? { maintenance_allow_admin_bypass: payload.maintenance_allow_admin_bypass }
                  : {}),
              });

            return Response.json({
              ok: true,
              adminId,
              message: payload.maintenance_mode
                ? "Modo de manutenção ativado com sucesso!"
                : "Modo de manutenção desativado. Plataforma liberada ao público.",
              settings: updated,
              cacheInvalidation: {
                ok: cacheInvalidation.ok,
                clearedLocal: true,
                ...(!cacheInvalidation.ok && cacheInvalidation.error
                  ? { failedDomains: ["public_settings"], warnings: [cacheInvalidation.error] }
                  : {}),
              },
              maintenance: {
                mode: updated.maintenance_mode,
                message: updated.maintenance_message,
                allowAdminBypass: updated.maintenance_allow_admin_bypass,
              },
            });
          }

          if (payload.action === "clear_cache") {
            const cleared: string[] = [];
            const extraResults: Array<{
              domain: string;
              result?: { ok: boolean; error?: string } | CacheInvalidationReport | null;
            }> = [];

            let baseInvalidation: CacheInvalidationReport | undefined;
            if (payload.target === "episodes" || payload.target === "all") {
              const epRes = await invalidateCatalogEpisodesCacheAsync();
              const homeEpRes = await invalidateHomePublicEpisodesCacheAsync({
                skipHeroAndTrending: payload.target === "all",
              });
              const recentRes = await invalidateHomeRecentlyAddedCacheAsync();
              extraResults.push(
                { domain: "catalog_episodes", result: epRes },
                { domain: "home_episodes", result: homeEpRes },
                { domain: "home_recently_added", result: recentRes },
              );
              cleared.push("Cache de Episódios em Memória");
            }

            if (payload.target === "catalog" || payload.target === "all") {
              const { invalidateSitemapCacheAsync } = await import("@/lib/seo");
              const sitemapRes = await invalidateSitemapCacheAsync();
              baseInvalidation = await invalidateServerCatalogCachesAsync();
              extraResults.push({ domain: "sitemap", result: sitemapRes });
              cleared.push("Cache de Catálogo de Animes e Sitemap");
            }

            if (payload.target === "settings" || payload.target === "all") {
              const settingsRes = await invalidatePublicSettingsCacheAsync();
              extraResults.push({ domain: "public_settings", result: settingsRes });
              cleared.push("Cache de Configurações Públicas");
            }

            const cacheInvalidation = mergeCacheInvalidationReports(
              baseInvalidation,
              extraResults,
            );

            return Response.json({
              ok: cacheInvalidation.ok,
              adminId,
              target: payload.target,
              cleared,
              cacheInvalidation,
              message: cacheInvalidation.ok
                ? `Caches limpos com sucesso: ${cleared.join(", ")}.`
                : `Limpeza concluída com falha parcial no Redis: ${cacheInvalidation.failedDomains?.join(", ") || "desconhecido"}.`,
            });
          }

          if (payload.action === "ping_db") {
            const sql = await getSql();
            const start = performance.now();
            await sql.query("SELECT 1;");
            const latencyMs = Math.round(performance.now() - start);

            return Response.json({
              ok: true,
              latencyMs,
              status: "online",
              timestamp: new Date().toISOString(),
            });
          }

          return Response.json({ error: "Ação não suportada." }, { status: 400 });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/maintenance] Erro de ação:", err);
          return Response.json({ error: "Erro interno ao processar operação." }, { status: 500 });
        }
      },
    },
  },
});
