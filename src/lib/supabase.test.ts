import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  getSupabaseConfigStatus,
  sanitizeSupabaseErrorMessage,
} from "@/lib/supabase.server";
import {
  SUPABASE_CALENDAR_MIGRATIONS,
  ensureSupabaseCalendarSchema,
} from "@/lib/supabase-schema.server";
import {
  SUPABASE_LOCK_RELEASE_LUA,
  mirrorCalendarToSupabase,
  getSupabaseMirrorDiagnostics,
  releaseRedisLockAtomically,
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
      eval: async (_script: string, _keys: string[], args: unknown[]) => {
        if (probeStored === String(args[0])) {
          probeStored = null;
          return 1;
        }
        return 0;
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

  it("13. Integração real PGLite: paginação keyset multi-página, batch upsert sem N+1 e resolução segura de chave natural", async () => {
    const neonPg = new PGlite();
    const supaPg = new PGlite();

    const wrapPg = (pg: PGlite): Sql => {
      const makeSql = (runner: <T>(text: string, params: unknown[]) => Promise<T[]>): Sql => {
        const sql = (async <T = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<T[]> => {
          let text = strings[0];
          for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
          return runner<T>(text, values);
        }) as unknown as Sql;
        sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
          runner<T>(text, params);
        return sql;
      };
      const sql = makeSql(async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
        const res = await pg.query<T>(text, params);
        return res.rows;
      });
      sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
        pg.transaction(async (tx) =>
          fn(
            makeSql(async <R>(text: string, params: unknown[] = []): Promise<R[]> => {
              const res = await tx.query<R>(text, params);
              return res.rows;
            }),
          ),
        );
      return sql;
    };

    try {
      const neonSql = wrapPg(neonPg);
      const supaSql = wrapPg(supaPg);
      await ensureSupabaseCalendarSchema(neonSql);

      // Popula 25 linhas no Neon (para forçar 3 páginas com batchSize=10 via keyset cursor)
      for (let i = 1; i <= 25; i++) {
        const airingIso = new Date(Date.UTC(2026, 11, 1, i, 0, 0)).toISOString();
        await neonSql`
          INSERT INTO "catalog_airing_schedule" (
            "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring", "createdAt", "updatedAt"
          ) VALUES (
            ${`sched-k-${i}`},
            ${1000 + i},
            ${`anime-${i}`},
            ${i},
            ${airingIso}::timestamptz,
            ${i * 60},
            ${airingIso}::timestamptz,
            ${airingIso}::timestamptz
          )
        `;
      }

      // 3 recorrências
      for (let i = 1; i <= 3; i++) {
        await neonSql`
          INSERT INTO "catalog_weekly_recurrence" (
            "id", "animeId", "dayOfWeek", "timezone", "active"
          ) VALUES (
            ${`rec-k-${i}`},
            ${`anime-${i}`},
            ${i},
            'America/Sao_Paulo',
            true
          )
        `;
      }

      // Simula registro pré-existente no Supabase com ID antigo para o mesmo (anilistId, episode)
      await ensureSupabaseCalendarSchema(supaSql);
      await supaSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring"
        ) VALUES (
          'legacy-id-conflict', 1001, 'anime-1', 1, '2026-12-01T00:00:00Z'::timestamptz, 10
        )
      `;

      // Conta queries INSERT no destino para comprovar batching (não N+1)
      let scheduleInsertQueries = 0;
      const origQuery = supaSql.query;
      supaSql.query = async <T = Record<string, unknown>>(
        text: string,
        params?: unknown[],
      ): Promise<T[]> => {
        if (text.includes('INSERT INTO "catalog_airing_schedule"')) {
          scheduleInsertQueries += 1;
        }
        return origQuery<T>(text, params);
      };
      const origTx = supaSql.transaction!;
      supaSql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
        origTx(async (tx) => {
          const txOrigQuery = tx.query;
          tx.query = async <R = Record<string, unknown>>(
            text: string,
            params?: unknown[],
          ): Promise<R[]> => {
            if (text.includes('INSERT INTO "catalog_airing_schedule"')) {
              scheduleInsertQueries += 1;
            }
            return txOrigQuery<R>(text, params);
          };
          return fn(tx);
        });

      const res = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: supaSql,
        batchSize: 10,
        skipConfigCheck: true,
      });

      assert.equal(res.ok, true, `Erros inesperados: ${JSON.stringify(res.errors)}`);
      assert.equal(res.scheduleSyncedCount, 25);
      assert.equal(res.recurrencesSyncedCount, 3);
      // 25 registros em páginas de 10 -> exatamente 3 INSERTs em lote (não 25)
      assert.equal(scheduleInsertQueries, 3);

      const destSched = await supaSql<{ count: number }>`
        SELECT COUNT(*)::int AS count FROM "catalog_airing_schedule"
      `;
      assert.equal(destSched[0]?.count, 25);

      const replacedRow = await supaSql<{ id: string }>`
        SELECT "id" FROM "catalog_airing_schedule" WHERE "anilistId" = 1001 AND "episode" = 1
      `;
      assert.deepEqual(replacedRow, [{ id: "sched-k-1" }]);
    } finally {
      await neonPg.close();
      await supaPg.close();
    }
  });

  it("14. Lock distribuído atômico via Lua (eval) e falha explícita quando Redis de lock lança erro", async () => {
    const evalCalls: Array<{ script: string; keys: string[]; args: unknown[] }> = [];
    const mockRedisEval = {
      set: async () => "OK",
      eval: async <TArgs extends unknown[], TData = unknown>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TData> => {
        evalCalls.push({ script, keys, args });
        return 1 as TData;
      },
    };

    const emptyNeonSql = (async () => []) as unknown as Sql;
    emptyNeonSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => [] as T[];
    const emptySupaSql = (async () => []) as unknown as Sql;
    emptySupaSql.query = async <T = Record<string, unknown>>(): Promise<T[]> => [] as T[];

    const okRes = await mirrorCalendarToSupabase({
      neonSql: emptyNeonSql,
      supabaseSql: emptySupaSql,
      skipConfigCheck: true,
      redisClient: mockRedisEval,
    });
    assert.equal(okRes.ok, true);
    assert.equal(evalCalls.length, 1);
    assert.equal(evalCalls[0]?.script, SUPABASE_LOCK_RELEASE_LUA);

    // Se Redis lançar erro ao tentar adquirir o lock, deve falhar fechado (não prosseguir sem lock)
    const failingRedis = {
      set: async () => {
        throw new Error("ECONNREFUSED https://user:secret@redis.internal");
      },
    };
    const failRes = await mirrorCalendarToSupabase({
      neonSql: emptyNeonSql,
      supabaseSql: emptySupaSql,
      skipConfigCheck: true,
      redisClient: failingRedis,
    });
    assert.equal(failRes.ok, false);
    assert.ok(failRes.errors.some((e) => e.includes("[REDACTED_URL]")));
  });

  it("15. Reconciliação de exclusões roda em modo somente diagnóstico sem apagar órfãos no Supabase", async () => {
    const neonPg = new PGlite();
    const supaPg = new PGlite();

    const wrapPg = (pg: PGlite): Sql => {
      const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
        const res = await pg.query<T>(text, params);
        return res.rows;
      };
      const sql = (async <T = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<T[]> => {
        let text = strings[0];
        for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
        return run<T>(text, values);
      }) as unknown as Sql;
      sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
        run<T>(text, params);
      return sql;
    };

    try {
      const neonSql = wrapPg(neonPg);
      const supaSql = wrapPg(supaPg);
      await ensureSupabaseCalendarSchema(neonSql);
      await ensureSupabaseCalendarSchema(supaSql);

      await neonSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt"
        ) VALUES ('sched-active', 77, 'anime-77', 1, '2026-12-01T10:00:00Z'::timestamptz)
      `;

      // Órfãos presentes apenas no Supabase (removidos do Neon)
      await supaSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt"
        ) VALUES ('sched-orphan-1', 88, 'anime-88', 2, '2026-11-01T10:00:00Z'::timestamptz)
      `;
      await supaSql`
        INSERT INTO "catalog_weekly_recurrence" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-orphan-1', 'anime-88', 2, 'America/Sao_Paulo', true)
      `;

      const res = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: supaSql,
        skipConfigCheck: true,
      });

      assert.equal(res.ok, true);
      assert.equal(res.orphanDiagnostics?.mode, "diagnostic_only");
      assert.equal(res.orphanDiagnostics?.deletedCount, 0);
      assert.equal(res.orphanDiagnostics?.scheduleOrphansDetected, 1);
      assert.equal(res.orphanDiagnostics?.recurrenceOrphansDetected, 1);
      assert.deepEqual(res.orphanDiagnostics?.scheduleOrphanIdsSample, ["sched-orphan-1"]);
      assert.deepEqual(res.orphanDiagnostics?.recurrenceOrphanIdsSample, ["rec-orphan-1"]);

      // Garante que nenhum órfão foi apagado automaticamente no Supabase
      const orphanStillThere = await supaSql<{ id: string }>`
        SELECT "id" FROM "catalog_airing_schedule" WHERE "id" = 'sched-orphan-1'
      `;
      assert.deepEqual(orphanStillThere, [{ id: "sched-orphan-1" }]);
    } finally {
      await neonPg.close();
      await supaPg.close();
    }
  });

  it("16. sanitizeSupabaseErrorMessage mascara URIs postgres/https, senhas e tokens Bearer", () => {
    const raw =
      'connect ECONNREFUSED postgresql://postgres:supersecret@db.host:5432/postgres password=my-pass Authorization: Bearer tok123';
    const clean = sanitizeSupabaseErrorMessage(new Error(raw));
    assert.equal(clean.includes("supersecret"), false);
    assert.equal(clean.includes("my-pass"), false);
    assert.equal(clean.includes("tok123"), false);
    assert.ok(clean.includes("[REDACTED_URL]"));
    assert.ok(clean.includes("password=[REDACTED]"));
    assert.ok(clean.includes("Bearer [REDACTED]"));
  });

  it("17. Segurança transacional no Supabase: rollback em falha de INSERT preserva registros anteriores de schedule e recorrência", async () => {
    const neonPg = new PGlite();
    const supaPg = new PGlite();

    const makePgSql = (pg: PGlite, opts?: { failInsertTables?: string[] }): Sql => {
      const makeSql = (runner: <T>(text: string, params: unknown[]) => Promise<T[]>): Sql => {
        const sql = (async <T = Record<string, unknown>>(
          strings: TemplateStringsArray,
          ...values: unknown[]
        ): Promise<T[]> => {
          let text = strings[0];
          for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
          return runner<T>(text, values);
        }) as unknown as Sql;
        sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
          runner<T>(text, params);
        return sql;
      };

      const runChecked = async <T>(
        executor: { query: <R>(text: string, params?: unknown[]) => Promise<{ rows: R[] }> },
        text: string,
        params: unknown[] = [],
      ): Promise<T[]> => {
        const failedTable = opts?.failInsertTables?.find((tbl) =>
          text.includes(`INSERT INTO "${tbl}"`),
        );
        if (failedTable) {
          throw new Error(`Simulated failure inserting into ${failedTable}`);
        }
        const res = await executor.query<T>(text, params);
        return res.rows;
      };

      const sql = makeSql((text, params) => runChecked(pg, text, params));
      sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
        pg.transaction(async (tx) => fn(makeSql((text, params) => runChecked(tx, text, params))));
      return sql;
    };

    try {
      const neonSql = makePgSql(neonPg);
      await ensureSupabaseCalendarSchema(neonSql);

      await neonSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring"
        ) VALUES ('sched-new-id', 501, 'anime-501', 1, '2026-12-10T10:00:00Z'::timestamptz, 120)
      `;
      await neonSql`
        INSERT INTO "catalog_weekly_recurrence" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-new-id', 'anime-501', 4, 'America/Sao_Paulo', true)
      `;

      const baseSupaSql = makePgSql(supaPg);
      await ensureSupabaseCalendarSchema(baseSupaSql);

      // Dados anteriores com ID antigo para a mesma chave natural
      await baseSupaSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring"
        ) VALUES ('sched-old-id', 501, 'anime-501', 1, '2026-12-09T10:00:00Z'::timestamptz, 60)
      `;
      await baseSupaSql`
        INSERT INTO "catalog_weekly_recurrence" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-old-id', 'anime-501', 4, 'America/Sao_Paulo', true)
      `;
      await baseSupaSql`
        INSERT INTO "calendar_recurrences" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-old-id', 'anime-501', 4, 'America/Sao_Paulo', true)
      `;

      // A. Falha durante INSERT de schedule E falha durante INSERT de calendar_recurrences (após DELETE + INSERT em catalog_weekly_recurrence):
      // ambas as transações devem sofrer ROLLBACK preservando todos os registros antigos!
      const failingBothSql = makePgSql(supaPg, {
        failInsertTables: ["catalog_airing_schedule", "calendar_recurrences"],
      });
      const failRes = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: failingBothSql,
        skipConfigCheck: true,
      });
      assert.equal(failRes.ok, false);
      assert.ok(failRes.errors.some((e) => e.includes("catalog_airing_schedule")));
      assert.ok(failRes.errors.some((e) => e.includes("catalog_weekly_recurrence")));

      const schedAfterFail = await baseSupaSql<{ id: string }>`
        SELECT "id" FROM "catalog_airing_schedule" WHERE "anilistId" = 501 AND "episode" = 1
      `;
      const weeklyAfterFail = await baseSupaSql<{ id: string }>`
        SELECT "id" FROM "catalog_weekly_recurrence" WHERE "animeId" = 'anime-501' AND "dayOfWeek" = 4
      `;
      const calRecAfterFail = await baseSupaSql<{ id: string }>`
        SELECT "id" FROM "calendar_recurrences" WHERE "animeId" = 'anime-501' AND "dayOfWeek" = 4
      `;
      assert.deepEqual(schedAfterFail, [{ id: "sched-old-id" }]);
      assert.deepEqual(weeklyAfterFail, [{ id: "rec-old-id" }]);
      assert.deepEqual(calRecAfterFail, [{ id: "rec-old-id" }]);

      // B. Sem falhas, UPSERT transacional substitui conflitos com sucesso
      const okRes = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: baseSupaSql,
        skipConfigCheck: true,
      });
      assert.equal(okRes.ok, true, `Erros inesperados: ${JSON.stringify(okRes.errors)}`);
      assert.deepEqual(
        await baseSupaSql<{ id: string }>`SELECT "id" FROM "catalog_airing_schedule"`,
        [{ id: "sched-new-id" }],
      );
      assert.deepEqual(
        await baseSupaSql<{ id: string }>`SELECT "id" FROM "catalog_weekly_recurrence"`,
        [{ id: "rec-new-id" }],
      );
      assert.deepEqual(
        await baseSupaSql<{ id: string }>`SELECT "id" FROM "calendar_recurrences"`,
        [{ id: "rec-new-id" }],
      );
    } finally {
      await neonPg.close();
      await supaPg.close();
    }
  });

  it("18. Fallback sem transaction no Supabase nunca executa DELETE antes de INSERT e resolve conflito 23505 in-place", async () => {
    const neonPg = new PGlite();
    const supaPg = new PGlite();

    const makeNoTxSql = (pg: PGlite, opts?: { failInsertTable?: string; queryLog?: string[] }): Sql => {
      const run = async <T>(text: string, params: unknown[] = []): Promise<T[]> => {
        opts?.queryLog?.push(text);
        if (opts?.failInsertTable && text.includes(`INSERT INTO "${opts.failInsertTable}"`)) {
          throw new Error(`Simulated non-tx insert error on ${opts.failInsertTable}`);
        }
        const res = await pg.query<T>(text, params);
        return res.rows;
      };
      const sql = (async <T = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<T[]> => {
        let text = strings[0];
        for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
        return run<T>(text, values);
      }) as unknown as Sql;
      sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
        run<T>(text, params);
      return sql;
    };

    try {
      const neonSql = makeNoTxSql(neonPg);
      await ensureSupabaseCalendarSchema(neonSql);

      await neonSql`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring"
        ) VALUES ('sched-no-tx-new', 701, 'anime-701', 3, '2026-12-12T18:00:00Z'::timestamptz, 900)
      `;
      await neonSql`
        INSERT INTO "catalog_weekly_recurrence" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-no-tx-new', 'anime-701', 6, 'Asia/Tokyo', true)
      `;

      const queryLog: string[] = [];
      const baseSupaNoTx = makeNoTxSql(supaPg, { queryLog });
      await ensureSupabaseCalendarSchema(baseSupaNoTx);

      await baseSupaNoTx`
        INSERT INTO "catalog_airing_schedule" (
          "id", "anilistId", "animeId", "episode", "airingAt", "timeUntilAiring"
        ) VALUES ('sched-no-tx-old', 701, 'anime-701', 3, '2026-12-11T18:00:00Z'::timestamptz, 300)
      `;
      await baseSupaNoTx`
        INSERT INTO "catalog_weekly_recurrence" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-no-tx-old', 'anime-701', 6, 'America/Sao_Paulo', false)
      `;
      await baseSupaNoTx`
        INSERT INTO "calendar_recurrences" (
          "id", "animeId", "dayOfWeek", "timezone", "active"
        ) VALUES ('rec-no-tx-old', 'anime-701', 6, 'America/Sao_Paulo', false)
      `;

      // A. Falha no INSERT sem transação: ZERO DELETE executado, dados anteriores intactos
      const failingNoTxLog: string[] = [];
      const failingNoTx = makeNoTxSql(supaPg, {
        failInsertTable: "catalog_airing_schedule",
        queryLog: failingNoTxLog,
      });
      const failRes = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: failingNoTx,
        skipConfigCheck: true,
      });
      assert.equal(failRes.ok, false);
      assert.equal(
        failingNoTxLog.some((q) => q.trimStart().startsWith('DELETE FROM "catalog_airing_schedule"')),
        false,
        "Não pode executar DELETE prévio antes do INSERT em modo sem transação",
      );
      assert.deepEqual(
        await baseSupaNoTx<{ id: string }>`SELECT "id" FROM "catalog_airing_schedule"`,
        [{ id: "sched-no-tx-old" }],
      );

      // B. Sucesso em modo sem transação com conflito de chave natural (23505)
      queryLog.length = 0;
      const okRes = await mirrorCalendarToSupabase({
        neonSql,
        supabaseSql: baseSupaNoTx,
        skipConfigCheck: true,
      });
      assert.equal(okRes.ok, true, `Erros inesperados: ${JSON.stringify(okRes.errors)}`);
      assert.equal(
        queryLog.some((q) => q.trimStart().startsWith('DELETE FROM "catalog_airing_schedule"')),
        false,
        "Schedule deve ser atualizado in-place sem DELETE prévio",
      );
      assert.equal(
        queryLog.some((q) => q.trimStart().startsWith('DELETE FROM "catalog_weekly_recurrence"')),
        false,
        "Recorrência semanal deve ser atualizada in-place sem DELETE prévio",
      );

      const schedRows = await baseSupaNoTx<{ id: string; timeUntilAiring: number }>`
        SELECT "id", "timeUntilAiring" FROM "catalog_airing_schedule" WHERE "anilistId" = 701 AND "episode" = 3
      `;
      const weeklyRows = await baseSupaNoTx<{ id: string; timezone: string; active: boolean }>`
        SELECT "id", "timezone", "active" FROM "catalog_weekly_recurrence" WHERE "animeId" = 'anime-701' AND "dayOfWeek" = 6
      `;
      const calRows = await baseSupaNoTx<{ id: string; timezone: string; active: boolean }>`
        SELECT "id", "timezone", "active" FROM "calendar_recurrences" WHERE "animeId" = 'anime-701' AND "dayOfWeek" = 6
      `;

      assert.deepEqual(schedRows, [{ id: "sched-no-tx-new", timeUntilAiring: 900 }]);
      assert.deepEqual(weeklyRows, [{ id: "rec-no-tx-new", timezone: "Asia/Tokyo", active: true }]);
      assert.deepEqual(calRows, [{ id: "rec-no-tx-new", timezone: "Asia/Tokyo", active: true }]);
    } finally {
      await neonPg.close();
      await supaPg.close();
    }
  });

  it("19. releaseRedisLockAtomically exige eval Lua atômico (sem GET+DEL), protege contra token incorreto e registra falha com sanitização", async () => {
    const lockStore = new Map<string, string>();
    const createLuaRedis = () => ({
      eval: async (_script: string, keys: string[], args: unknown[]) => {
        const key = keys[0];
        const token = String(args[0]);
        if (lockStore.get(key) === token) {
          lockStore.delete(key);
          return 1;
        }
        return 0;
      },
    });

    // 1. Token correto libera lock
    lockStore.set("hikari:lock:test", "token-owner-1");
    const ok = await releaseRedisLockAtomically(
      createLuaRedis(),
      "hikari:lock:test",
      "token-owner-1",
    );
    assert.deepEqual(ok, { released: true, reason: "released" });
    assert.equal(lockStore.has("hikari:lock:test"), false);

    // 2. Token errado NÃO remove lock de outra instância
    lockStore.set("hikari:lock:test", "token-owner-2");
    const wrongToken = await releaseRedisLockAtomically(
      createLuaRedis(),
      "hikari:lock:test",
      "token-attacker",
    );
    assert.deepEqual(wrongToken, { released: false, reason: "not_owner_or_missing" });
    assert.equal(lockStore.get("hikari:lock:test"), "token-owner-2");

    // 3. Lock inexistente retorna not_owner_or_missing
    const missing = await releaseRedisLockAtomically(
      createLuaRedis(),
      "hikari:lock:nonexistent",
      "token-any",
    );
    assert.deepEqual(missing, { released: false, reason: "not_owner_or_missing" });

    // 4. Cliente sem suporte a eval() NÃO executa fallback GET+DEL
    let getCalled = false;
    let delCalled = false;
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((a) => String(a)).join(" "));
    };

    try {
      const noEvalRedis = {
        get: async () => {
          getCalled = true;
          return "token-owner-2";
        },
        del: async () => {
          delCalled = true;
          return 1;
        },
      };
      const noEvalRes = await releaseRedisLockAtomically(
        noEvalRedis,
        "hikari:lock:test",
        "token-owner-2",
      );
      assert.deepEqual(noEvalRes, { released: false, reason: "eval_unsupported" });
      assert.equal(getCalled, false, "Não deve executar fallback GET");
      assert.equal(delCalled, false, "Não deve executar fallback DEL");
      assert.equal(lockStore.get("hikari:lock:test"), "token-owner-2");
      assert.ok(warnings.some((w) => w.includes("eval()")));

      // 5. Falha na execução Lua registra aviso sanitizado sem vazar segredos
      warnings.length = 0;
      const failingLuaRedis = {
        eval: async () => {
          throw new Error("ERR eval failed at https://user:topsecret@upstash.io password=abc");
        },
      };
      const errRes = await releaseRedisLockAtomically(
        failingLuaRedis,
        "hikari:lock:test",
        "token-owner-2",
      );
      assert.deepEqual(errRes, { released: false, reason: "eval_error" });
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].includes("topsecret"), false);
      assert.equal(warnings[0].includes("abc"), false);
      assert.ok(warnings[0].includes("[REDACTED_URL]"));
    } finally {
      console.warn = origWarn;
    }
  });
});
