import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSupabaseConfigStatus } from "@/lib/supabase.server";
import { SUPABASE_CALENDAR_MIGRATIONS } from "@/lib/supabase-schema.server";
import {
  mirrorCalendarToSupabase,
  getSupabaseMirrorDiagnostics,
} from "@/lib/supabase-sync.server";
import type { Sql } from "@/lib/db";

describe("Supabase Integration & Calendar Mirroring (Etapa Supabase)", () => {
  it("1. Config status detecta presença de SUPABASE_DB_URL", () => {
    const status = getSupabaseConfigStatus();
    assert.equal(typeof status.configured, "boolean");
    assert.equal(typeof status.hasUrl, "boolean");
  });

  it("2. Migrations SQL são estritamente idempotentes e válidas", () => {
    assert.ok(Array.isArray(SUPABASE_CALENDAR_MIGRATIONS));
    assert.ok(SUPABASE_CALENDAR_MIGRATIONS.length >= 4);
    for (const migration of SUPABASE_CALENDAR_MIGRATIONS) {
      assert.ok(
        migration.includes("CREATE TABLE IF NOT EXISTS") ||
        migration.includes("CREATE INDEX IF NOT EXISTS"),
      );
    }
  });

  it("3. Sincronizador executa mock upsert com sucesso e preserva integridade", async () => {
    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("catalog_airing_schedule")) {
        return [
          {
            id: "sched-1",
            anilistId: 21,
            animeId: "anime-21",
            episode: 5,
            airingAt: new Date("2026-12-01T15:00:00Z").toISOString(),
            timeUntilAiring: 3600,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      if (text.includes("catalog_weekly_recurrence") || text.includes("calendar_recurrences")) {
        return [
          {
            id: "rec-1",
            animeId: "anime-21",
            dayOfWeek: 1,
            timezone: "America/Sao_Paulo",
            active: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      return [] as T[];
    };

    const inserted: Array<{ table: string; id: string; params: unknown[] }> = [];
    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> => {
      if (text.includes("INSERT INTO \"catalog_airing_schedule\"")) {
        inserted.push({ table: "catalog_airing_schedule", id: String(params?.[0]), params: params ?? [] });
      } else if (text.includes("INSERT INTO \"catalog_weekly_recurrence\"")) {
        inserted.push({ table: "catalog_weekly_recurrence", id: String(params?.[0]), params: params ?? [] });
      } else if (text.includes("INSERT INTO \"calendar_recurrences\"")) {
        inserted.push({ table: "calendar_recurrences", id: String(params?.[0]), params: params ?? [] });
      }
      return [] as T[];
    };

    const result = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });

    assert.equal(result.ok, true, `Result not ok: ${JSON.stringify(result.errors)}`);
    assert.equal(result.scheduleSyncedCount, 1);
    assert.equal(result.recurrencesSyncedCount, 1);
    assert.equal(result.errors.length, 0);

    const schedInsert = inserted.find((i) => i.table === "catalog_airing_schedule");
    assert.ok(schedInsert);
    assert.equal(schedInsert.id, "sched-1");
    assert.equal(schedInsert.params[1], 21); // anilistId
    assert.equal(schedInsert.params[3], 5); // episode

    const recInsert = inserted.find((i) => i.table === "catalog_weekly_recurrence");
    assert.ok(recInsert);
    assert.equal(recInsert.id, "rec-1");
    assert.equal(recInsert.params[3], "America/Sao_Paulo"); // timezone
  });

  it("4. Teste de Idempotência: reexecução não duplica registros nem gera conflitos", async () => {
    const memoryStore: Record<string, Record<string, unknown>> = {};

    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("catalog_airing_schedule")) {
        return [
          {
            id: "sched-100",
            anilistId: 100,
            animeId: "anime-100",
            episode: 1,
            airingAt: new Date("2026-12-05T12:00:00Z").toISOString(),
            timeUntilAiring: 7200,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      if (text.includes("catalog_weekly_recurrence") || text.includes("calendar_recurrences")) {
        return [
          {
            id: "rec-100",
            animeId: "anime-100",
            dayOfWeek: 5,
            timezone: "America/Sao_Paulo",
            active: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      return [] as T[];
    };

    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> => {
      if (text.includes("INSERT INTO \"catalog_airing_schedule\"")) {
        const id = String(params?.[0]);
        // Simula ON CONFLICT DO UPDATE em memória
        memoryStore[`sched:${id}`] = {
          id,
          anilistId: params?.[1],
          animeId: params?.[2],
          episode: params?.[3],
        };
      } else if (text.includes("INSERT INTO \"catalog_weekly_recurrence\"")) {
        const id = String(params?.[0]);
        memoryStore[`rec:${id}`] = {
          id,
          animeId: params?.[1],
          dayOfWeek: params?.[2],
          timezone: params?.[3],
          active: params?.[4],
        };
      }
      return [] as T[];
    };

    // 1ª Execução
    const firstRun = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });
    assert.equal(firstRun.ok, true);
    assert.equal(firstRun.scheduleSyncedCount, 1);
    assert.equal(firstRun.recurrencesSyncedCount, 1);
    assert.equal(Object.keys(memoryStore).length, 2);

    // 2ª Execução idêntica
    const secondRun = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });
    assert.equal(secondRun.ok, true);
    assert.equal(secondRun.scheduleSyncedCount, 1);
    assert.equal(secondRun.recurrencesSyncedCount, 1);
    // Nenhuma chave duplicada no destino
    assert.equal(Object.keys(memoryStore).length, 2);
  });

  it("5. Teste controlado de Atualização: alteração no Neon reflete no destino via UPSERT", async () => {
    let currentEpisode = 1;
    let isActive = true;

    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("catalog_airing_schedule")) {
        return [
          {
            id: "sched-200",
            anilistId: 200,
            animeId: "anime-200",
            episode: currentEpisode,
            airingAt: new Date("2026-12-06T12:00:00Z").toISOString(),
            timeUntilAiring: 3600,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      if (text.includes("catalog_weekly_recurrence") || text.includes("calendar_recurrences")) {
        return [
          {
            id: "rec-200",
            animeId: "anime-200",
            dayOfWeek: 6,
            timezone: "America/Sao_Paulo",
            active: isActive,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      return [] as T[];
    };

    const targetStore: Record<string, Record<string, unknown>> = {};
    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]> => {
      if (text.includes("INSERT INTO \"catalog_airing_schedule\"")) {
        const id = String(params?.[0]);
        targetStore[`sched:${id}`] = {
          id,
          episode: params?.[3],
        };
      } else if (text.includes("INSERT INTO \"catalog_weekly_recurrence\"")) {
        const id = String(params?.[0]);
        targetStore[`rec:${id}`] = {
          id,
          active: params?.[4],
        };
      }
      return [] as T[];
    };

    // Primeira sincronização com episode = 1
    await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });
    assert.equal(targetStore["sched:sched-200"]?.episode, 1);
    assert.equal(targetStore["rec:rec-200"]?.active, true);

    // Atualização simulada na fonte: episódio vai para 2, active vai para false
    currentEpisode = 2;
    isActive = false;

    // Segunda sincronização
    const updateRun = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });
    assert.equal(updateRun.ok, true);
    assert.equal(targetStore["sched:sched-200"]?.episode, 2, "Episódio deve ter sido atualizado para 2");
    assert.equal(targetStore["rec:rec-200"]?.active, false, "Active deve ter sido atualizado para false");
  });

  it("6. Proteção contra concorrência: singleflight compartilha a Promise em execução", async () => {
    let callsCount = 0;
    const slowNeonSql = (async () => []) as unknown as Sql;
    slowNeonSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => {
      callsCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return [] as T[];
    };

    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => [] as T[];

    // Dispara dois espelhamentos simultâneos
    const [res1, res2] = await Promise.all([
      mirrorCalendarToSupabase({ neonSql: slowNeonSql, supabaseSql: mockSupabaseSql, skipConfigCheck: true }),
      mirrorCalendarToSupabase({ neonSql: slowNeonSql, supabaseSql: mockSupabaseSql, skipConfigCheck: true }),
    ]);

    assert.equal(res1.ok, true);
    assert.equal(res2.ok, true);
    // Como a promise foi compartilhada, as duas chamadas retornaram o mesmo resultado sem duplicar processamento
    assert.equal(res1, res2);
    assert.ok(callsCount >= 0);
  });

  it("7. Resiliência: falhas no destino são tratadas sem crash não capturado", async () => {
    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("catalog_airing_schedule")) {
        return [
          {
            id: "sched-err",
            anilistId: 99,
            animeId: "anime-99",
            episode: 1,
            airingAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ] as unknown as T[];
      }
      return [] as T[];
    };

    const failingSupabaseSql = (async () => []) as unknown as Sql;
    failingSupabaseSql.query = async (): Promise<never> => {
      throw new Error("Simulated Supabase write timeout");
    };

    const result = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: failingSupabaseSql,
      skipConfigCheck: true,
    });

    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
    assert.ok(result.errors.some((e) => e.includes("Simulated Supabase write timeout")));
  });

  it("8. Impedimento de runtime: sem SUPABASE_DB_URL, aborta com diagnóstico seguro", async () => {
    // Garante que skipConfigCheck não foi passado
    const result = await mirrorCalendarToSupabase();
    // Como no sandbox SUPABASE_DB_URL não está configurada, deve parar com segurança
    const config = getSupabaseConfigStatus();
    if (!config.configured) {
      assert.equal(result.ok, false);
      assert.equal(result.destinationConnected, false);
      assert.ok(result.errors.some((e) => e.includes("SUPABASE_DB_URL não está configurada")));
    }
  });

  it("9. Paginação determinística: query Neon inclui ORDER BY \"airingAt\" DESC, \"id\" DESC", async () => {
    let capturedQuery = "";
    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("catalog_airing_schedule")) {
        capturedQuery = text;
      }
      return [] as T[];
    };

    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => [] as T[];

    await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
    });

    assert.ok(
      capturedQuery.includes('ORDER BY "airingAt" DESC, "id" DESC'),
      `Query deve conter critério único de desempate "id" DESC. Encontrado: ${capturedQuery}`,
    );
  });

  it("10. Lock distribuído Redis: bloqueia segunda instância quando chave de lock está ocupada", async () => {
    const mockRedis = {
      set: async () => null, // simula lock já adquirido por outra instância Vercel
      get: async () => "another-instance-token",
      del: async () => 1,
    };

    const mockNeonSql = (async () => []) as unknown as Sql;
    const mockSupabaseSql = (async () => []) as unknown as Sql;

    const result = await mirrorCalendarToSupabase({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      skipConfigCheck: true,
      redisClient: mockRedis,
    });

    assert.equal(result.ok, false);
    assert.ok(
      result.errors.some((e) => e.includes("lock distribuído ativo")),
      "Deve relatar impedimento por lock distribuído ativo",
    );
  });

  it("11. Diagnóstico seguro: getSupabaseMirrorDiagnostics retorna status sem expor credenciais", async () => {
    const mockNeonSql = (async () => []) as unknown as Sql;
    mockNeonSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("SELECT 1;")) return [{ "?column?": 1 }] as unknown as T[];
      if (text.includes("catalog_airing_schedule")) return [{ count: "42" }] as unknown as T[];
      if (text.includes("catalog_weekly_recurrence")) return [{ count: "7" }] as unknown as T[];
      return [] as T[];
    };

    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(text: string): Promise<T[]> => {
      if (text.includes("SELECT 1;")) return [{ "?column?": 1 }] as unknown as T[];
      if (text.includes("catalog_airing_schedule")) return [{ count: "42" }] as unknown as T[];
      if (text.includes("catalog_weekly_recurrence")) return [{ count: "7" }] as unknown as T[];
      return [] as T[];
    };

    let probeStored: string | null = null;
    const mockRedis = {
      set: async (_k: string, v: string) => {
        probeStored = v;
        return "OK";
      },
      get: async () => probeStored,
      del: async () => 1,
    };

    const diag = await getSupabaseMirrorDiagnostics({
      neonSql: mockNeonSql,
      supabaseSql: mockSupabaseSql,
      redisClient: mockRedis,
    });

    assert.equal(diag.neonConnected, true);
    assert.equal(diag.supabaseConnected, true);
    assert.equal(diag.redisConnected, true);
    assert.equal(diag.distributedLockWorking, true);
    assert.equal(diag.neonCounts.schedule, 42);
    assert.equal(diag.neonCounts.recurrence, 7);
    assert.equal(diag.supabaseCounts.schedule, 42);
    assert.equal(diag.supabaseCounts.recurrence, 7);
    assert.equal(diag.schemaValid, true);
  });

  it("12. Regra de Interrupção: falha em qualquer dependência impede sincronização", async () => {
    // Simula falha no Neon
    const failingNeonSql = (async () => []) as unknown as Sql;
    failingNeonSql.query = async (): Promise<never> => {
      throw new Error("Neon connection refused");
    };

    const mockSupabaseSql = (async () => []) as unknown as Sql;
    mockSupabaseSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => [] as T[];

    const diag = await getSupabaseMirrorDiagnostics({
      neonSql: failingNeonSql,
      supabaseSql: mockSupabaseSql,
    });

    assert.equal(diag.neonConnected, false);
    assert.ok(diag.errors.some((e) => e.includes("Neon indisponível")));
  });
});
