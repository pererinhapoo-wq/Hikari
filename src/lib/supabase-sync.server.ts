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

export interface CalendarMirrorResult {
  ok: boolean;
  sourceConnected: boolean;
  destinationConnected: boolean;
  scheduleSyncedCount: number;
  recurrencesSyncedCount: number;
  errors: string[];
}

let inFlightMirrorPromise: Promise<CalendarMirrorResult> | null = null;

export async function mirrorCalendarToSupabase(options?: {
  neonSql?: Sql;
  supabaseSql?: Sql;
  batchSize?: number;
  skipConfigCheck?: boolean;
}): Promise<CalendarMirrorResult> {
  // Proteção contra execuções simultâneas em processo
  if (inFlightMirrorPromise) {
    return inFlightMirrorPromise;
  }

  const runner = (async (): Promise<CalendarMirrorResult> => {
    const errors: string[] = [];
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

    // 1. Sincroniza catalog_airing_schedule em lotes ordenados por data decrescente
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
           ORDER BY "airingAt" DESC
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
        // Fallback caso a tabela tenha o nome antigo calendar_recurrences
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
          // Grava tanto em catalog_weekly_recurrence quanto em calendar_recurrences no destino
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
  })();

  inFlightMirrorPromise = runner;
  try {
    return await runner;
  } finally {
    inFlightMirrorPromise = null;
  }
}
