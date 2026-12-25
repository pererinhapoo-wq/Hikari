/**
 * Sincronizador controlado e idempotente do Calendário (Neon -> Supabase)
 * Garante:
 * 1. Leitura somente da origem (Neon) e gravação em lote no destino (Supabase).
 * 2. Upsert idempotente em lote preservando IDs, datas, horários e chaves naturais.
 * 3. Paginação determinística por keyset cursor ("airingAt" DESC, "id" DESC).
 * 4. Proteção contra execuções simultâneas (Singleflight in-flight e lock distribuído atômico via Lua).
 * 5. Reconciliação de exclusões em modo exclusivamente de diagnóstico (zero DELETE automático de órfãos).
 */
import type { Sql } from "@/lib/db";
import { getCore2Sql, isCore2FeatureEnabled, readCore2DatabaseUrl } from "@/lib/core2-db";
import {
  getSupabaseSql,
  getSupabaseConfigStatus,
  sanitizeSupabaseErrorMessage,
} from "@/lib/supabase.server";
import { ensureSupabaseCalendarSchema } from "@/lib/supabase-schema.server";
import {
  getRedisInternalClient,
  getRedisInternalConfigStatus,
  sanitizeRedisErrorMessage,
} from "@/lib/redis";

export interface CalendarOrphanDiagnostics {
  mode: "diagnostic_only";
  deletedCount: 0;
  scheduleOrphansDetected: number;
  recurrenceOrphansDetected: number;
  scheduleOrphanIdsSample: string[];
  recurrenceOrphanIdsSample: string[];
}

export interface CalendarMirrorResult {
  ok: boolean;
  sourceConnected: boolean;
  destinationConnected: boolean;
  scheduleSyncedCount: number;
  recurrencesSyncedCount: number;
  orphanDiagnostics?: CalendarOrphanDiagnostics;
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
const ORPHAN_SAMPLE_LIMIT = 20;

export const SUPABASE_LOCK_RELEASE_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

type MirrorScheduleRow = {
  id: string;
  anilistId: number;
  animeId: string;
  episode: number;
  airingAt: string | Date;
  timeUntilAiring?: number | null;
  createdAt: string | Date;
  updatedAt: string | Date;
};

type MirrorRecurrenceRow = {
  id: string;
  animeId: string;
  dayOfWeek: number;
  timezone: string;
  active: boolean;
  createdAt: string | Date;
  updatedAt: string | Date;
};

type RedisLockLike = {
  set?: (k: string, v: string, opts?: unknown) => Promise<unknown>;
  get?: (k: string) => Promise<unknown>;
  del?: (k: string) => Promise<unknown>;
  eval?: <TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ) => Promise<TData>;
};

export type ReleaseRedisLockResult = {
  released: boolean;
  reason:
    | "released"
    | "not_owner_or_missing"
    | "eval_unsupported"
    | "eval_error"
    | "invalid_args";
};

export async function releaseRedisLockAtomically(
  redis: unknown,
  key: string,
  token: string,
): Promise<ReleaseRedisLockResult> {
  if (!redis || !key || !token) {
    return { released: false, reason: "invalid_args" };
  }
  const r = redis as RedisLockLike;
  if (typeof r.eval !== "function") {
    console.warn(
      "[supabase-sync] Cliente Redis sem suporte a eval(); liberação não atômica (GET+DEL) recusada; lock permanecerá protegido até expiração do TTL.",
      { key },
    );
    return { released: false, reason: "eval_unsupported" };
  }

  try {
    const res = await r.eval(SUPABASE_LOCK_RELEASE_LUA, [key], [token]);
    if (Number(res) === 1) {
      return { released: true, reason: "released" };
    }
    return { released: false, reason: "not_owner_or_missing" };
  } catch (err) {
    console.warn(
      "[supabase-sync] Falha ao liberar lock distribuído no Redis via Lua (TTL expirará naturalmente):",
      sanitizeSupabaseErrorMessage(err),
    );
    return { released: false, reason: "eval_error" };
  }
}

function toTimestampValue(val: string | Date): string {
  return val instanceof Date ? val.toISOString() : String(val);
}

function deduplicateScheduleRows(rows: MirrorScheduleRow[]): MirrorScheduleRow[] {
  const byNaturalKey = new Map<string, MirrorScheduleRow>();
  const byId = new Map<string, MirrorScheduleRow>();
  for (const row of rows) {
    if (!row.id) continue;
    const natKey = `${row.anilistId}:${row.episode}`;
    const existingById = byId.get(row.id);
    if (existingById) {
      byId.set(row.id, row);
      byNaturalKey.set(natKey, row);
      continue;
    }
    const existingByNat = byNaturalKey.get(natKey);
    if (existingByNat) {
      // Preserva a entrada mais recente em caso de duplicata no mesmo lote
      const prevTs = Date.parse(toTimestampValue(existingByNat.updatedAt)) || 0;
      const curTs = Date.parse(toTimestampValue(row.updatedAt)) || 0;
      if (curTs >= prevTs) {
        byId.delete(existingByNat.id);
        byId.set(row.id, row);
        byNaturalKey.set(natKey, row);
      }
      continue;
    }
    byId.set(row.id, row);
    byNaturalKey.set(natKey, row);
  }
  return Array.from(byId.values());
}

function deduplicateRecurrenceRows(
  rows: MirrorRecurrenceRow[],
): MirrorRecurrenceRow[] {
  const byNaturalKey = new Map<string, MirrorRecurrenceRow>();
  const byId = new Map<string, MirrorRecurrenceRow>();
  for (const row of rows) {
    if (!row.id) continue;
    const natKey = `${row.animeId}:${row.dayOfWeek}`;
    const existingById = byId.get(row.id);
    if (existingById) {
      byId.set(row.id, row);
      byNaturalKey.set(natKey, row);
      continue;
    }
    const existingByNat = byNaturalKey.get(natKey);
    if (existingByNat) {
      const prevTs = Date.parse(toTimestampValue(existingByNat.updatedAt)) || 0;
      const curTs = Date.parse(toTimestampValue(row.updatedAt)) || 0;
      if (curTs >= prevTs) {
        byId.delete(existingByNat.id);
        byId.set(row.id, row);
        byNaturalKey.set(natKey, row);
      }
      continue;
    }
    byId.set(row.id, row);
    byNaturalKey.set(natKey, row);
  }
  return Array.from(byId.values());
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (code === "23505") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /duplicate key value violates unique constraint/i.test(msg);
}

const SCHEDULE_UPSERT_CONFLICT_TAIL = `ON CONFLICT ("id") DO UPDATE SET
       "anilistId" = EXCLUDED."anilistId",
       "animeId" = EXCLUDED."animeId",
       "episode" = EXCLUDED."episode",
       "airingAt" = EXCLUDED."airingAt",
       "timeUntilAiring" = EXCLUDED."timeUntilAiring",
       "updatedAt" = EXCLUDED."updatedAt";`;

const RECURRENCE_UPSERT_CONFLICT_TAIL = `ON CONFLICT ("id") DO UPDATE SET
       "animeId" = EXCLUDED."animeId",
       "dayOfWeek" = EXCLUDED."dayOfWeek",
       "timezone" = EXCLUDED."timezone",
       "active" = EXCLUDED."active",
       "updatedAt" = EXCLUDED."updatedAt";`;

async function upsertScheduleBatch(
  supabaseSql: Sql,
  rows: MirrorScheduleRow[],
): Promise<number> {
  const cleanRows = deduplicateScheduleRows(rows);
  if (cleanRows.length === 0) return 0;

  const conflictValues: string[] = [];
  const conflictParams: unknown[] = [];
  let cIdx = 1;
  for (const row of cleanRows) {
    conflictValues.push(`($${cIdx}, $${cIdx + 1}, $${cIdx + 2})`);
    conflictParams.push(row.id, row.anilistId, row.episode);
    cIdx += 3;
  }

  const valueClauses: string[] = [];
  const params: unknown[] = [];
  let pIdx = 1;
  for (const row of cleanRows) {
    valueClauses.push(
      `($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, $${pIdx + 5}, COALESCE($${pIdx + 6}, CURRENT_TIMESTAMP), COALESCE($${pIdx + 7}, CURRENT_TIMESTAMP))`,
    );
    params.push(
      row.id,
      row.anilistId,
      row.animeId,
      row.episode,
      row.airingAt,
      row.timeUntilAiring ?? null,
      row.createdAt,
      row.updatedAt,
    );
    pIdx += 8;
  }

  const batchInsertSql = `INSERT INTO "catalog_airing_schedule" (
       "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
     ) VALUES ${valueClauses.join(", ")}
     ${SCHEDULE_UPSERT_CONFLICT_TAIL}`;

  if (typeof supabaseSql.transaction === "function") {
    await supabaseSql.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM "catalog_airing_schedule" AS t
         USING (VALUES ${conflictValues.join(", ")}) AS v("id", "anilistId", "episode")
         WHERE t."anilistId" = v."anilistId"::integer
           AND t."episode" = v."episode"::integer
           AND t."id" <> v."id";`,
        conflictParams,
      );
      await tx.query(batchInsertSql, params);
    });
    return cleanRows.length;
  }

  // Sem suporte transacional na abstração SQL: nunca remove antes de persistir.
  // Tenta INSERT em lote diretamente e, apenas em conflito 23505 na chave natural,
  // atualiza o registro conflitante in-place via UPDATE sem DELETE prévio.
  try {
    await supabaseSql.query(batchInsertSql, params);
    return cleanRows.length;
  } catch (err) {
    if (!isPgUniqueViolation(err)) {
      throw err;
    }
  }

  const singleInsertSql = `INSERT INTO "catalog_airing_schedule" (
       "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
     ) VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, CURRENT_TIMESTAMP), COALESCE($8, CURRENT_TIMESTAMP))
     ${SCHEDULE_UPSERT_CONFLICT_TAIL}`;

  for (const row of cleanRows) {
    const singleParams = [
      row.id,
      row.anilistId,
      row.animeId,
      row.episode,
      row.airingAt,
      row.timeUntilAiring ?? null,
      row.createdAt,
      row.updatedAt,
    ];
    try {
      await supabaseSql.query(singleInsertSql, singleParams);
    } catch (rowErr) {
      if (!isPgUniqueViolation(rowErr)) {
        throw rowErr;
      }
      await supabaseSql.query(
        `UPDATE "catalog_airing_schedule"
         SET
           "id" = $1,
           "animeId" = $2,
           "airingAt" = $3,
           "timeUntilAiring" = $4,
           "updatedAt" = COALESCE($5, CURRENT_TIMESTAMP)
         WHERE "anilistId" = $6
           AND "episode" = $7;`,
        [
          row.id,
          row.animeId,
          row.airingAt,
          row.timeUntilAiring ?? null,
          row.updatedAt,
          row.anilistId,
          row.episode,
        ],
      );
    }
  }

  return cleanRows.length;
}

async function upsertRecurrenceBatch(
  supabaseSql: Sql,
  rows: MirrorRecurrenceRow[],
): Promise<number> {
  const cleanRows = deduplicateRecurrenceRows(rows);
  if (cleanRows.length === 0) return 0;

  const conflictValues: string[] = [];
  const conflictParams: unknown[] = [];
  let cIdx = 1;
  for (const row of cleanRows) {
    conflictValues.push(`($${cIdx}, $${cIdx + 1}, $${cIdx + 2})`);
    conflictParams.push(row.id, row.animeId, row.dayOfWeek);
    cIdx += 3;
  }

  const valueClauses: string[] = [];
  const params: unknown[] = [];
  let pIdx = 1;
  for (const row of cleanRows) {
    valueClauses.push(
      `($${pIdx}, $${pIdx + 1}, $${pIdx + 2}, $${pIdx + 3}, $${pIdx + 4}, COALESCE($${pIdx + 5}, CURRENT_TIMESTAMP), COALESCE($${pIdx + 6}, CURRENT_TIMESTAMP))`,
    );
    params.push(
      row.id,
      row.animeId,
      row.dayOfWeek,
      row.timezone,
      row.active,
      row.createdAt,
      row.updatedAt,
    );
    pIdx += 7;
  }

  const valuesSql = valueClauses.join(", ");
  const weeklyInsertSql = `INSERT INTO "catalog_weekly_recurrence" (
       "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
     ) VALUES ${valuesSql}
     ${RECURRENCE_UPSERT_CONFLICT_TAIL}`;
  const calendarInsertSql = `INSERT INTO "calendar_recurrences" (
       "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
     ) VALUES ${valuesSql}
     ${RECURRENCE_UPSERT_CONFLICT_TAIL}`;

  if (typeof supabaseSql.transaction === "function") {
    await supabaseSql.transaction(async (tx) => {
      await tx.query(
        `DELETE FROM "catalog_weekly_recurrence" AS t
         USING (VALUES ${conflictValues.join(", ")}) AS v("id", "animeId", "dayOfWeek")
         WHERE t."animeId" = v."animeId"
           AND t."dayOfWeek" = v."dayOfWeek"::smallint
           AND t."id" <> v."id";`,
        conflictParams,
      );
      await tx.query(
        `DELETE FROM "calendar_recurrences" AS t
         USING (VALUES ${conflictValues.join(", ")}) AS v("id", "animeId", "dayOfWeek")
         WHERE t."animeId" = v."animeId"
           AND t."dayOfWeek" = v."dayOfWeek"::smallint
           AND t."id" <> v."id";`,
        conflictParams,
      );
      await tx.query(weeklyInsertSql, params);
      await tx.query(calendarInsertSql, params);
    });
    return cleanRows.length;
  }

  // Sem suporte transacional: garante persistência sem DELETE prévio em ambas as tabelas
  try {
    await supabaseSql.query(weeklyInsertSql, params);
  } catch (err) {
    if (!isPgUniqueViolation(err)) {
      throw err;
    }
    const singleWeeklySql = `INSERT INTO "catalog_weekly_recurrence" (
         "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
       ) VALUES ($1, $2, $3, $4, $5, COALESCE($6, CURRENT_TIMESTAMP), COALESCE($7, CURRENT_TIMESTAMP))
       ${RECURRENCE_UPSERT_CONFLICT_TAIL}`;

    for (const row of cleanRows) {
      const singleParams = [
        row.id,
        row.animeId,
        row.dayOfWeek,
        row.timezone,
        row.active,
        row.createdAt,
        row.updatedAt,
      ];
      try {
        await supabaseSql.query(singleWeeklySql, singleParams);
      } catch (rowErr) {
        if (!isPgUniqueViolation(rowErr)) {
          throw rowErr;
        }
        await supabaseSql.query(
          `UPDATE "catalog_weekly_recurrence"
           SET
             "id" = $1,
             "timezone" = $2,
             "active" = $3,
             "updatedAt" = COALESCE($4, CURRENT_TIMESTAMP)
           WHERE "animeId" = $5
             AND "dayOfWeek" = $6;`,
          [
            row.id,
            row.timezone,
            row.active,
            row.updatedAt,
            row.animeId,
            row.dayOfWeek,
          ],
        );
      }
    }
  }

  // Insere/atualiza primeiro em calendar_recurrences e só remove eventuais duplicatas antigas após sucesso
  await supabaseSql.query(calendarInsertSql, params);
  await supabaseSql.query(
    `DELETE FROM "calendar_recurrences" AS t
     USING (VALUES ${conflictValues.join(", ")}) AS v("id", "animeId", "dayOfWeek")
     WHERE t."animeId" = v."animeId"
       AND t."dayOfWeek" = v."dayOfWeek"::smallint
       AND t."id" <> v."id";`,
    conflictParams,
  );

  return cleanRows.length;
}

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
    const redis =
      options?.redisClient !== undefined
        ? options.redisClient
        : getRedisInternalClient();
    let redisLockAcquired = false;
    let lockToken = "";

    // 1. Tenta adquirir lock distribuído no Upstash Redis INTERNAL
    if (redis && typeof (redis as RedisLockLike).set === "function") {
      lockToken = `mirror-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
      try {
        const lockRes = await (redis as Required<Pick<RedisLockLike, "set">>).set(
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
      } catch (err) {
        return {
          ok: false,
          sourceConnected: true,
          destinationConnected: true,
          scheduleSyncedCount: 0,
          recurrencesSyncedCount: 0,
          errors: [
            `Falha ao adquirir lock distribuído no Redis INTERNAL: ${sanitizeRedisErrorMessage(err).errorMessage}`,
          ],
        };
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
        if (!options?.neonSql && !isCore2FeatureEnabled("calendar")) {
          throw new Error("Calendário requer HIKARI CORE 2 (DATABASE_URL_CORE_2). Neon CORE legado desativado.");
        }
        neonSql = options?.neonSql ?? (await getCore2Sql());
      } catch (err) {
        return {
          ok: false,
          sourceConnected: false,
          destinationConnected: false,
          scheduleSyncedCount: 0,
          recurrencesSyncedCount: 0,
          errors: [`Falha ao conectar à origem (Neon): ${sanitizeSupabaseErrorMessage(err)}`],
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
          errors: [
            `Falha ao conectar/inicializar destino (Supabase): ${sanitizeSupabaseErrorMessage(err)}`,
          ],
        };
      }

      let scheduleSyncedCount = 0;
      let recurrencesSyncedCount = 0;
      const batchSize = Math.max(10, Math.min(options?.batchSize ?? 200, 1000));
      const neonScheduleIds = new Set<string>();
      const neonRecurrenceIds = new Set<string>();
      let scheduleReadComplete = false;
      let recurrenceReadComplete = false;

      // 1. Sincroniza catalog_airing_schedule em lotes com keyset pagination determinística
      try {
        let cursor: { airingAt: string; id: string } | null = null;
        while (true) {
          const rows: MirrorScheduleRow[] =
            cursor === null
              ? await neonSql.query<MirrorScheduleRow>(
                  `SELECT "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
                   FROM "catalog_airing_schedule"
                   ORDER BY "airingAt" DESC, "id" DESC
                   LIMIT $1;`,
                  [batchSize],
                )
              : await neonSql.query<MirrorScheduleRow>(
                  `SELECT "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
                   FROM "catalog_airing_schedule"
                   WHERE ("airingAt", "id") < ($1::timestamptz, $2)
                   ORDER BY "airingAt" DESC, "id" DESC
                   LIMIT $3;`,
                  [cursor.airingAt, cursor.id, batchSize],
                );

          if (!rows || rows.length === 0) {
            scheduleReadComplete = true;
            break;
          }

          for (const r of rows) {
            if (r.id) neonScheduleIds.add(r.id);
          }

          scheduleSyncedCount += await upsertScheduleBatch(supabaseSql, rows);

          if (rows.length < batchSize) {
            scheduleReadComplete = true;
            break;
          }

          const lastRow = rows[rows.length - 1];
          const nextAiringAt = toTimestampValue(lastRow.airingAt);
          if (
            cursor &&
            cursor.airingAt === nextAiringAt &&
            cursor.id === lastRow.id
          ) {
            scheduleReadComplete = true;
            break;
          }
          cursor = { airingAt: nextAiringAt, id: lastRow.id };
        }
      } catch (err) {
        errors.push(
          `Erro ao espelhar catalog_airing_schedule: ${sanitizeSupabaseErrorMessage(err)}`,
        );
      }

      // 2. Sincroniza catalog_weekly_recurrence (com fallback seguro para calendar_recurrences) em lotes
      try {
        let recurrences: MirrorRecurrenceRow[] = [];

        try {
          recurrences = await neonSql.query<MirrorRecurrenceRow>(
            `SELECT "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
             FROM "catalog_weekly_recurrence"
             ORDER BY "id" ASC;`,
          );
          recurrenceReadComplete = true;
        } catch {
          // Fallback caso a tabela tenha o nome legado calendar_recurrences
          try {
            recurrences = await neonSql.query<MirrorRecurrenceRow>(
              `SELECT "id", "animeId", "dayOfWeek", "timezone", "active", "createdAt", "updatedAt"
               FROM "calendar_recurrences"
               ORDER BY "id" ASC;`,
            );
            recurrenceReadComplete = true;
          } catch {
            recurrences = [];
          }
        }

        if (Array.isArray(recurrences) && recurrences.length > 0) {
          for (const rec of recurrences) {
            if (rec.id) neonRecurrenceIds.add(rec.id);
          }
          for (let i = 0; i < recurrences.length; i += batchSize) {
            const chunk = recurrences.slice(i, i + batchSize);
            recurrencesSyncedCount += await upsertRecurrenceBatch(
              supabaseSql,
              chunk,
            );
          }
        }
      } catch (err) {
        errors.push(
          `Erro ao espelhar catalog_weekly_recurrence: ${sanitizeSupabaseErrorMessage(err)}`,
        );
      }

      // 3. Reconciliação de exclusões em modo SOMENTE DIAGNÓSTICO (não apaga nada automaticamente)
      const orphanDiagnostics: CalendarOrphanDiagnostics = {
        mode: "diagnostic_only",
        deletedCount: 0,
        scheduleOrphansDetected: 0,
        recurrenceOrphansDetected: 0,
        scheduleOrphanIdsSample: [],
        recurrenceOrphanIdsSample: [],
      };

      if (scheduleReadComplete) {
        try {
          const destSchedIds = await supabaseSql.query<{ id: string }>(
            `SELECT "id" FROM "catalog_airing_schedule" ORDER BY "id" ASC;`,
          );
          for (const row of destSchedIds ?? []) {
            if (row?.id && !neonScheduleIds.has(row.id)) {
              orphanDiagnostics.scheduleOrphansDetected += 1;
              if (
                orphanDiagnostics.scheduleOrphanIdsSample.length <
                ORPHAN_SAMPLE_LIMIT
              ) {
                orphanDiagnostics.scheduleOrphanIdsSample.push(row.id);
              }
            }
          }
        } catch {
          // Diagnóstico de órfãos não deve interromper sucesso da sincronização
        }
      }

      if (recurrenceReadComplete) {
        try {
          const destRecIds = await supabaseSql.query<{ id: string }>(
            `SELECT "id" FROM "catalog_weekly_recurrence" ORDER BY "id" ASC;`,
          );
          for (const row of destRecIds ?? []) {
            if (row?.id && !neonRecurrenceIds.has(row.id)) {
              orphanDiagnostics.recurrenceOrphansDetected += 1;
              if (
                orphanDiagnostics.recurrenceOrphanIdsSample.length <
                ORPHAN_SAMPLE_LIMIT
              ) {
                orphanDiagnostics.recurrenceOrphanIdsSample.push(row.id);
              }
            }
          }
        } catch {
          // Diagnóstico de órfãos não deve interromper sucesso da sincronização
        }
      }

      return {
        ok: errors.length === 0,
        sourceConnected: true,
        destinationConnected: true,
        scheduleSyncedCount,
        recurrencesSyncedCount,
        orphanDiagnostics,
        errors,
      };
    } finally {
      // Libera lock distribuído exclusivamente de forma atômica via Lua (eval)
      if (redisLockAcquired) {
        await releaseRedisLockAtomically(redis, DISTRIBUTED_LOCK_KEY, lockToken);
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
  const dbConfigured = Boolean(readCore2DatabaseUrl()) && isCore2FeatureEnabled("calendar");
  const internalRedisStatus = getRedisInternalConfigStatus();
  const redisConfigured = internalRedisStatus.configured;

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
    diagnostics.errors.push("HIKARI CORE 2 (DATABASE_URL_CORE_2 + calendário) não está configurado no runtime.");
  }
  if (!config.configured) {
    diagnostics.errors.push("SUPABASE_DB_URL não está configurada no runtime.");
  }
  if (!redisConfigured) {
    diagnostics.errors.push(
      internalRedisStatus.errorMessage ||
        "Credenciais do Redis INTERNAL ausentes: configure UPSTASH_REDIS_REST_URL_INTERNAL e UPSTASH_REDIS_REST_TOKEN_INTERNAL.",
    );
  }

  // 1. Testa Upstash Redis INTERNAL e funcionamento do lock distribuído com liberação atômica
  const redis =
    deps?.redisClient !== undefined
      ? deps.redisClient
      : getRedisInternalClient({ silent: true });
  if (redis && typeof (redis as RedisLockLike).set === "function") {
    try {
      const probeKey = "hikari:lock:diag-probe";
      const probeToken = `probe-${Date.now()}`;
      const setRes = await (redis as Required<Pick<RedisLockLike, "set">>).set(
        probeKey,
        probeToken,
        { nx: true, ex: 10 },
      );

      if (setRes) {
        diagnostics.redisConnected = true;
        const releaseRes = await releaseRedisLockAtomically(redis, probeKey, probeToken);
        diagnostics.distributedLockWorking = releaseRes.released;
        if (!releaseRes.released) {
          diagnostics.errors.push(
            `Liberação atômica do lock de teste falhou (${releaseRes.reason}).`,
          );
        }
      } else {
        diagnostics.redisConnected = true;
        diagnostics.distributedLockWorking = false;
        diagnostics.errors.push("Lock de teste do Redis INTERNAL já se encontra ativo por outra operação.");
      }
    } catch (err) {
      diagnostics.errors.push(
        `Falha ao conectar com Upstash Redis INTERNAL: ${sanitizeRedisErrorMessage(err).errorMessage}`,
      );
    }
  }

  // 2. Testa conexão com Neon
  let neonSql: Sql | null = null;
  try {
    if (!deps?.neonSql && !isCore2FeatureEnabled("calendar")) {
      throw new Error("Neon CORE legado desativado; configure HIKARI CORE 2 para diagnóstico do calendário.");
    }
    neonSql = deps?.neonSql ?? (await getCore2Sql());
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
    diagnostics.errors.push(`Neon indisponível: ${sanitizeSupabaseErrorMessage(err)}`);
  }

  // 3. Testa conexão com Supabase e integridade do schema
  let supabaseSql: Sql | null = null;
  try {
    supabaseSql = deps?.supabaseSql ?? (await getSupabaseSql());
    await supabaseSql.query("SELECT 1;");
    diagnostics.supabaseConnected = true;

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
    diagnostics.errors.push(`Supabase indisponível: ${sanitizeSupabaseErrorMessage(err)}`);
  }

  return diagnostics;
}
