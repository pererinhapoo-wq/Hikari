/**
 * Sincronizador controlado e idempotente do Calendário (Neon -> Supabase)
 * Garante:
 * 1. Leitura somente da origem (Neon) e gravação no destino (Supabase).
 * 2. Upsert idempotente preservando IDs, datas, horários e relações.
 * 3. Processamento em lotes (batching) com controle de offset.
 * 4. Proteção contra execuções simultâneas (Singleflight in-flight e lock distribuído).
 * 5. Registro detalhado de inserções, atualizações e falhas sem expor credenciais.
 */
import { getSql, type Sql } from "@/lib/db";
import { getSupabaseSql, getSupabaseConfigStatus } from "@/lib/supabase.server";
import { ensureSupabaseCalendarSchema } from "@/lib/supabase-schema.server";
import { getRedisClient } from "@/lib/redis";

export interface CalendarMirrorResult {
  ok: boolean;
  sourceConnected: boolean;
  destinationConnected: boolean;
  scheduleSyncedCount: number;
  recurrencesSyncedCount: number;
  errors: string[];
}

export interface SupabaseCalendarDiagnostics {
  databaseUrlConfigured: boolean;
  supabaseUrlConfigured: boolean;
  redisConfigured: boolean;
  neonConnected: boolean;
  supabaseConnected: boolean;
  redisConnected: boolean;
  distributedLockWorking: boolean;
  neonCounts: {
    schedule: number;
    recurrence: number;
  };
  supabaseCounts: {
    schedule: number;
    recurrence: number;
  };
  schemaValid: boolean;
  errors: string[];
}

const DISTRIBUTED_LOCK_KEY = "hikari:lock:supabase-mirror:v1";
const DISTRIBUTED_LOCK_TTL_SEC = 180;

let inFlightMirrorPromise: Promise<CalendarMirrorResult> | null = null;

export async function mirrorCalendarToSupabase(options?: {
  neonSql?: Sql;
  supabaseSql?: Sql;
  batchSize?: number;
  skipConfigCheck?: boolean;
  redisClient?: unknown;
}): Promise<CalendarMirrorResult> {
  // Proteção contra execuções simultâneas em processo
  if (inFlightMirrorPromise) {
    return inFlightMirrorPromise;
  }

  const runner = (async (): Promise<CalendarMirrorResult> => {
    const errors: string[] = [];
    const redis = options?.redisClient !== undefined ? options.redisClient : getRedisClient();
    let redisLockAcquired = false;
    let lockToken = "";

    // 1. Tenta adquirir lock distribuído no Upstash Redis
    if (redis && typeof (redis as { set?: unknown }).set === "function") {
      lockToken = `mirror-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      try {
        const lockRes = await (redis as { set: (k: string, v: string, opts?: unknown) => Promise<unknown> }).set(
          DISTRIBUTED_LOCK_KEY,
          lockToken,
          { nx: true, ex: DISTRIBUTED_LOCK_TTL_SEC },
        );
        if (!lockRes) {
          return {
            ok: false,
            sourceConnected: true,
            destinationConnected: true,
            scheduleSyncedCount: 0,
            recurrencesSyncedCount: 0,
            errors: ["Sincronização já em andamento por outra instância do Hikari (lock distribuído ativo)."],
          };
        }
        redisLockAcquired = true;
      } catch {
        // Fallback silencioso para proteção in-flight do processo
      }
    }

    try {
      if (!options?.skipConfigCheck) {
        const config = getSupabaseConfigStatus();
        if (!config.configured && !options?.supabaseSql) {
          return {
            ok: false,
            sourceConnected: true,
            destinationConnected: false,
            scheduleSyncedCount: 0,
            recurrencesSyncedCount: 0,
            errors: ["SUPABASE_DB_URL não está configurada no runtime."],
          };
        }
      }

      let neonSql: Sql;
      let supabaseSql: Sql;

      try {
        neonSql = options?.neonSql ?? (await getSql());
      } catch (err) {
        return {
          ok: false,
          sourceConnected: false,
          destinationConnected: false,
          scheduleSyncedCount: 0,
          recurrencesSyncedCount: 0,
          errors: [`Falha ao conectar à origem (Neon): ${err instanceof Error ? err.message : String(err)}`],
        };
      }

      try {
        supabaseSql = options?.supabaseSql ?? (await getSupabaseSql());
        await ensureSupabaseCalendarSchema(supabaseSql);
      } catch (err) {
        return {
          ok: false,
          sourceConnected: true,
          destinationConnected: false,
          scheduleSyncedCount: 0,
          recurrencesSyncedCount: 0,
          errors: [`Falha ao conectar/inicializar destino (Supabase): ${err instanceof Error ? err.message : String(err)}`],
        };
      }

      let scheduleSyncedCount = 0;
      let recurrencesSyncedCount = 0;
      const batchSize = Math.max(10, Math.min(options?.batchSize ?? 200, 1000));

      // 1. Sincroniza catalog_airing_schedule em lotes ordenados deterministicamente por data e ID decrescente
      try {
        let offset = 0;
        while (true) {
          const rows = await neonSql.query<{
            id: string;
            anilistId: number;
            animeId: string;
            episode: number;
            airingAt: string | Date;
            timeUntilAiring?: number | null;
            createdAt: string | Date;
            updatedAt: string | Date;
          }>(
            `SELECT "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
             FROM "catalog_airing_schedule"
             ORDER BY "airingAt" DESC, "id" DESC
             LIMIT $1 OFFSET $2;`,
            [batchSize, offset],
          );

          if (!rows || rows.length === 0) break;

          for (const row of rows) {
            await supabaseSql.query(
              `INSERT INTO "catalog_airing_schedule" (
                 "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
               ) VALUES (
                 $1, $2, $3, $4, $5, $6, COALESCE($7, CURRENT_TIMESTAMP), COALESCE($8, CURRENT_TIMESTAMP)
               ) ON CONFLICT ("id") DO UPDATE SET
                 "anilistId" = EXCLUDED."anilistId",
                 "animeId" = EXCLUDED."animeId",
                 "episode" = EXCLUDED."episode",
                 "airingAt" = EXCLUDED."airingAt",
                 "timeUntilAiring" = EXCLUDED."timeUntilAiring",
                 "updatedAt" = EXCLUDED."updatedAt";`,
              [
                row.id,
                row.anilistId,
                row.animeId,
                row.episode,
                row.airingAt,
                row.timeUntilAiring ?? null,
                row.createdAt,
                row.updatedAt,
              ],
            );
            scheduleSyncedCount += 1;
          }

          if (rows.length < batchSize) break;
          offset += batchSize;
        }
      } catch (err) {
        errors.push(
          `Erro ao espelhar catalog_airing_schedule: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      // 2. Sincroniza catalog_weekly_recurrence (com fallback seguro para calendar_recurrences)
      try {
        let recurrences: Array<{
          id: string;
          animeId: string;
          dayOfWeek: number;
          timezone: string;
          active: boolean;
          createdAt: string | Date;
          updatedAt: string | Date;
        }> = [];

        try {
          recurrences = await neonSql.query(
            `SELECT "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
             FROM "catalog_weekly_recurrence";`,
          );
        } catch {
          // Fallback caso a tabela tenha o nome legado calendar_recurrences
          try {
            recurrences = await neonSql.query(
              `SELECT "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
               FROM "calendar_recurrences";`,
            );
          } catch {
            recurrences = [];
          }
        }

        if (Array.isArray(recurrences)) {
          for (const rec of recurrences) {
            // Grava na tabela oficial catalog_weekly_recurrence e na tabela de compatibilidade
            await supabaseSql.query(
              `INSERT INTO "catalog_weekly_recurrence" (
                 "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
               ) VALUES (
                 $1, $2, $3, $4, $5, COALESCE($6, CURRENT_TIMESTAMP), COALESCE($7, CURRENT_TIMESTAMP)
               ) ON CONFLICT ("id") DO UPDATE SET
                 "animeId" = EXCLUDED."animeId",
                 "dayOfWeek" = EXCLUDED."dayOfWeek",
                 "timezone" = EXCLUDED."timezone",
                 "active" = EXCLUDED."active",
                 "updatedAt" = EXCLUDED."updatedAt";`,
              [
                rec.id,
                rec.animeId,
                rec.dayOfWeek,
                rec.timezone,
                rec.active,
                rec.createdAt,
                rec.updatedAt,
              ],
            );

            await supabaseSql.query(
              `INSERT INTO "calendar_recurrences" (
                 "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
               ) VALUES (
                 $1, $2, $3, $4, $5, COALESCE($6, CURRENT_TIMESTAMP), COALESCE($7, CURRENT_TIMESTAMP)
               ) ON CONFLICT ("id") DO UPDATE SET
                 "animeId" = EXCLUDED."animeId",
                 "dayOfWeek" = EXCLUDED."dayOfWeek",
                 "timezone" = EXCLUDED."timezone",
                 "active" = EXCLUDED."active",
                 "updatedAt" = EXCLUDED."updatedAt";`,
              [
                rec.id,
                rec.animeId,
                rec.dayOfWeek,
                rec.timezone,
                rec.active,
                rec.createdAt,
                rec.updatedAt,
              ],
            );
            recurrencesSyncedCount += 1;
          }
        }
      } catch (err) {
        errors.push(
          `Erro ao espelhar catalog_weekly_recurrence: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      return {
        ok: errors.length === 0,
        sourceConnected: true,
        destinationConnected: true,
        scheduleSyncedCount,
        recurrencesSyncedCount,
        errors,
      };
    } finally {
      // Libera lock distribuído de forma atômica/segura
      if (redisLockAcquired && redis && typeof (redis as { get?: unknown; del?: unknown }).get === "function") {
        try {
          const current = await (redis as { get: (k: string) => Promise<unknown> }).get(DISTRIBUTED_LOCK_KEY);
          if (current === lockToken) {
            await (redis as { del: (k: string) => Promise<unknown> }).del(DISTRIBUTED_LOCK_KEY);
          }
        } catch {
          // silencia erro de liberação de lock
        }
      }
    }
  })();

  inFlightMirrorPromise = runner;
  try {
    return await runner;
  } finally {
    inFlightMirrorPromise = null;
  }
}

export async function getSupabaseMirrorDiagnostics(deps?: {
  neonSql?: Sql;
  supabaseSql?: Sql;
  redisClient?: unknown;
}): Promise<SupabaseCalendarDiagnostics> {
  const config = getSupabaseConfigStatus();
  const dbConfigured = typeof process !== "undefined" && Boolean(process.env.DATABASE_URL?.trim());
  const redisConfigured = Boolean(
    typeof process !== "undefined" &&
      process.env.UPSTASH_REDIS_REST_URL?.trim() &&
      process.env.UPSTASH_REDIS_REST_TOKEN?.trim(),
  );

  const diagnostics: SupabaseCalendarDiagnostics = {
    databaseUrlConfigured: dbConfigured,
    supabaseUrlConfigured: config.configured,
    redisConfigured,
    neonConnected: false,
    supabaseConnected: false,
    redisConnected: false,
    distributedLockWorking: false,
    neonCounts: { schedule: 0, recurrence: 0 },
    supabaseCounts: { schedule: 0, recurrence: 0 },
    schemaValid: false,
    errors: [],
  };

  if (!dbConfigured) {
    diagnostics.errors.push("DATABASE_URL não está configurada no runtime.");
  }
  if (!config.configured) {
    diagnostics.errors.push("SUPABASE_DB_URL não está configurada no runtime.");
  }
  if (!redisConfigured) {
    diagnostics.errors.push("UPSTASH_REDIS_REST_URL ou UPSTASH_REDIS_REST_TOKEN não configuradas no runtime.");
  }

  // 1. Testa Upstash Redis e funcionamento do lock distribuído
  const redis = deps?.redisClient !== undefined ? deps.redisClient : getRedisClient();
  if (redis && typeof (redis as { set?: unknown; get?: unknown; del?: unknown }).set === "function") {
    try {
      const probeKey = "hikari:lock:diag-probe";
      const probeToken = `probe-${Date.now()}`;
      const setRes = await (
        redis as { set: (k: string, v: string, opts?: unknown) => Promise<unknown> }
      ).set(probeKey, probeToken, { nx: true, ex: 10 });

      if (setRes) {
        diagnostics.redisConnected = true;
        diagnostics.distributedLockWorking = true;
        const current = await (
          redis as { get: (k: string) => Promise<unknown> }
        ).get(probeKey);
        if (current === probeToken) {
          await (redis as { del: (k: string) => Promise<unknown> }).del(probeKey);
        }
      } else {
        diagnostics.redisConnected = true;
        diagnostics.distributedLockWorking = false;
        diagnostics.errors.push("Lock de teste do Redis já se encontra ativo por outra operação.");
      }
    } catch (err) {
      diagnostics.errors.push(
        `Falha ao conectar com Upstash Redis: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // 2. Testa conexão com Neon
  let neonSql: Sql | null = null;
  try {
    neonSql = deps?.neonSql ?? (await getSql());
    await neonSql.query("SELECT 1;");
    diagnostics.neonConnected = true;

    const schedRes = await neonSql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM "catalog_airing_schedule";`,
      )
      .catch(() => [{ count: "0" }]);
    diagnostics.neonCounts.schedule = parseInt(schedRes[0]?.count || "0", 10) || 0;

    const recRes = await neonSql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM "catalog_weekly_recurrence";`,
      )
      .catch(() => [{ count: "0" }]);
    diagnostics.neonCounts.recurrence = parseInt(recRes[0]?.count || "0", 10) || 0;
  } catch (err) {
    diagnostics.errors.push(`Neon indisponível: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 3. Testa conexão com Supabase e integridade do schema
  let supabaseSql: Sql | null = null;
  try {
    supabaseSql = deps?.supabaseSql ?? (await getSupabaseSql());
    await supabaseSql.query("SELECT 1;");
    diagnostics.supabaseConnected = true;

    // Garante que o schema existe
    await ensureSupabaseCalendarSchema(supabaseSql);

    const schedRes = await supabaseSql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM "catalog_airing_schedule";`,
      )
      .catch(() => [{ count: "0" }]);
    diagnostics.supabaseCounts.schedule = parseInt(schedRes[0]?.count || "0", 10) || 0;

    const recRes = await supabaseSql
      .query<{ count: string }>(
        `SELECT COUNT(*)::text as count FROM "catalog_weekly_recurrence";`,
      )
      .catch(() => [{ count: "0" }]);
    diagnostics.supabaseCounts.recurrence = parseInt(recRes[0]?.count || "0", 10) || 0;

    diagnostics.schemaValid = true;
  } catch (err) {
    diagnostics.errors.push(`Supabase indisponível: ${err instanceof Error ? err.message : String(err)}`);
  }

  return diagnostics;
}
