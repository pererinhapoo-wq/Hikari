import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client, InStatement, ResultSet } from "@libsql/client/web";
import {
  invalidateLocalCatalogSearchCache,
  searchLocalCatalogAnime,
} from "@/lib/catalog-server-overlay.server";
import { BLOCKED_ANILIST_IDS } from "@/lib/public-visibility";
import { invalidatePublicVisibilityCache } from "@/lib/public-visibility-server";
import {
  CATALOG_INDEX_GEN_KEY,
  PUBLIC_VISIBILITY_GEN_KEY,
  catalogSearchRedisCooldownState,
  getActiveRedisCatalogSearchMode,
  getRedisCatalogSearchWithFence,
  invalidateRedisCatalogSearch,
  resolveCatalogScopedRedisKey,
  setRedisCatalogSearchWithFence,
  visibilityRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import type { Sql } from "@/lib/db";
import {
  TursoError,
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import {
  TURSO_EXPECTED_SEARCH_TRIGGERS,
  TURSO_FTS5_MIN_SCHEMA_VERSION,
  TURSO_LEGACY_MIN_SCHEMA_VERSION,
  TURSO_SEARCH_INDEX_TABLES,
  getConfiguredTursoSearchMode,
  getRequiredTursoSchemaVersion,
  resetTursoCatalogReadinessCacheForTests,
  verifyTursoCatalogReadiness,
} from "@/lib/turso-catalog-config";
import {
  listTursoPublicCatalogAnimes,
  quoteTursoFts5Phrase,
  searchTursoCatalogAnimes,
} from "@/lib/turso-catalog-read.server";
import {
  TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY,
  TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY,
  backfillTursoCatalogSearchFts5,
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
  verifyTursoCatalogSearchFts5Integrity,
} from "@/lib/turso-schema.server";
import {
  syncCatalogNeonToTurso,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

const openClients: Client[] = [];

const ORIGINAL_ENV = {
  HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
  HIKARI_TURSO_SEARCH_MODE: process.env.HIKARI_TURSO_SEARCH_MODE,
  TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
  TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
};

function restoreEnv(): void {
  const keys = Object.keys(ORIGINAL_ENV) as Array<keyof typeof ORIGINAL_ENV>;
  for (const key of keys) {
    const val = ORIGINAL_ENV[key];
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
}

function createMemoryClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openClients.push(client);
  return client;
}

function installGlobalTursoMemoryClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-token-not-real";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder, "Expected placeholder Turso catalog singleton entry");
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

function wrapCountingClient(inner: Client): {
  client: Client;
  executedSqls: string[];
} {
  const executedSqls: string[] = [];
  const client: Client = {
    execute: async (stmt: InStatement): Promise<ResultSet> => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      executedSqls.push(sql);
      return inner.execute(stmt);
    },
    batch: async (stmts: InStatement[]): Promise<ResultSet[]> => {
      for (const s of stmts) {
        executedSqls.push(typeof s === "string" ? s : s.sql);
      }
      return inner.batch(stmts);
    },
    close: () => inner.close(),
  } as unknown as Client;
  return { client, executedSqls };
}

class MockSearchRedis implements RedisEvalClient {
  store = new Map<string, string>();
  deletedKeys: string[] = [];
  evalCalls = 0;

  private bumpGen(key: string): number {
    const next = (Number(this.store.get(key) ?? "0") || 0) + 1;
    this.store.set(key, String(next));
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    let count = 0;
    for (const key of keys) {
      this.deletedKeys.push(key);
      if (this.store.delete(key)) count += 1;
    }
    return count;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCalls += 1;
    const strArgs = (args ?? []).map((a) => String(a));

    // READ_WITH_FENCES_SCRIPT / GET envelope with multi-generation fences
    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      const v = this.store.get(keys[0]) ?? null;
      const out: string[] = [v ? `:${v}` : ""];
      for (let i = 1; i < keys.length; i += 1) {
        out.push(`:${this.store.get(keys[i]) ?? "0"}`);
      }
      return out as TData;
    }

    // SET_WITH_FENCES_SCRIPT
    if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
      for (let i = 1; i < keys.length; i += 1) {
        const curGen = this.store.get(keys[i]) ?? "0";
        if (curGen !== strArgs[i + 1]) return ["fenced"] as TData;
      }
      this.store.set(keys[0], strArgs[0]);
      return ["inserted"] as TData;
    }

    // BUMP_SEARCH_GENS_SCRIPT / multi-key bump
    if (script.includes('redis.call("INCR"')) {
      const results: number[] = [];
      for (const k of keys) {
        results.push(this.bumpGen(k));
      }
      return results as TData;
    }

    if (
      script.includes("local newGen = redis.call") &&
      script.includes('redis.call("DEL", KEYS[2])')
    ) {
      const newGen = this.bumpGen(keys[0]);
      this.store.delete(keys[1]);
      return `:${newGen}` as TData;
    }

    if (script.includes('"NX", "EX"')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.has(lockKey)) {
        const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
        return ["busy", ...gens] as TData;
      }
      this.store.set(lockKey, ownerToken);
      const gens = keys.slice(1).map((k) => `:${this.store.get(k) ?? "0"}`);
      return ["acquired", ...gens] as TData;
    }

    if (script.includes('return {"not_owner"}')) {
      const lockKey = keys[0];
      const ownerToken = strArgs[0];
      if (this.store.get(lockKey) === ownerToken) {
        this.store.delete(lockKey);
        return ["released"] as TData;
      }
      return ["not_owner"] as TData;
    }

    // Fallback: single-gen GET
    if (keys.length === 1 && script.includes('redis.call("GET"')) {
      return (this.store.get(keys[0]) ?? "0") as TData;
    }

    throw new Error(`Unhandled Lua script in MockSearchRedis: ${script.slice(0, 120)}`);
  }
}

async function seedCatalogDataset(client: Client): Promise<void> {
  await ensureTursoCatalogSchema({ clientOverride: client });

  await client.batch([
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Adventure","Fantasy"]', ?)`,
      args: [
        "anime-frieren",
        "Sousou no Frieren",
        154587,
        "Sousou no Frieren",
        "Frieren: Beyond Journey's End",
        "葬送のフリーレン",
        "sousou no frieren",
        "sousou no frieren frieren beyond journeys end 葬送のフリーレン",
        "2026-03-01T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Action"]', ?)`,
      args: [
        "anime-solo",
        "Solo Leveling",
        151807,
        "Ore dake Level Up na Ken",
        "Solo Leveling",
        "俺だけレベルアップな件",
        "solo leveling",
        "solo leveling ore dake level up na ken cacador lendario",
        "2026-03-03T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Drama","Sci-Fi"]', ?)`,
      args: [
        "anime-rezero",
        "Re:Zero kara Hajimeru Isekai Seikatsu",
        21355,
        "Re:Zero kara Hajimeru Isekai Seikatsu",
        "Re:ZERO -Starting Life in Another World-",
        "Re：ゼロから始める異世界生活",
        "re:zero kara hajimeru isekai seikatsu",
        "re:zero re zero",
        "2026-03-02T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Sci-Fi"]', ?)`,
      args: [
        "anime-steins",
        "Steins;Gate",
        9253,
        "Steins;Gate",
        "Steins;Gate",
        "シュタインズ・ゲート",
        "steins;gate",
        "steins;gate steins gate",
        "2026-03-02T09:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Comedy"]', ?)`,
      args: [
        "anime-100pct",
        "The 100% Girlfriend Who Really Loves You",
        161001,
        "Hyakkano 100%",
        "100% Girlfriend",
        "100% 彼女",
        "100% girlfriend",
        "100% girlfriend hyakkano",
        "2026-02-28T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Fantasy"]', ?)`,
      args: [
        "anime-1000",
        "1000 Nights of Adventure",
        161002,
        "1000 Nights",
        "1000 Nights",
        "千夜",
        "1000 nights",
        "1000 nights",
        "2026-02-27T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Adventure"]', ?)`,
      args: [
        "anime-onepiece",
        "One Piece",
        21,
        "One Piece",
        "One Piece",
        "ワンピース",
        "one piece",
        "one piece op",
        "2026-03-04T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Action"]', ?)`,
      args: [
        "anime-titan",
        "Shingeki no Kyojin",
        16498,
        "Shingeki no Kyojin",
        "Attack on Titan",
        "進撃の巨人",
        "shingeki no kyojin",
        "shingeki no kyojin attack on titan op",
        "2026-02-20T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Slice of Life"]', ?)`,
      args: [
        "anime-suppl",
        "Yoshinoya Tales",
        161003,
        "Yoshinoya",
        "Yoshinoya",
        "𠮷野家物語",
        "yoshinoya",
        "yoshinoya",
        "2026-02-25T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Fantasy"]', ?)`,
      args: [
        "anime-accented",
        "A Lenda Lendária do Caçador",
        161004,
        "Lenda Lendária",
        "Pokémon: História Lendária",
        "伝説",
        "a lenda lendaria do cacador",
        "a lenda lendaria do cacador",
        "2026-02-26T10:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Action"]', ?)`,
      args: [
        "anime-older-solo",
        "Older Solo Fighter",
        161005,
        "Older Solo Fighter",
        "Solo Fighter",
        null,
        "older solo fighter",
        "older solo fighter",
        "2026-01-01T00:00:00.000Z",
      ],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 'JP', '["Action"]', ?)`,
      args: [
        "anime-aa-solo-tie",
        "Tie Solo Fighter",
        161010,
        "Tie Solo Fighter",
        "Solo Tie Fighter",
        null,
        "tie solo fighter",
        "tie solo fighter",
        "2026-01-01T00:00:00.000Z",
      ],
    },
    // Registros NÃO públicos (devem ser sempre filtrados)
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES ('anime-hidden', 'Frieren Hidden', 161006, 'frieren hidden', 'frieren hidden', 1, 'JP', '[]')`,
      args: [],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "archived_at", "country_of_origin", "genres"
      ) VALUES ('anime-archived', 'Frieren Archived', 161007, 'frieren archived', 'frieren archived', 0, '2026-01-01T00:00:00.000Z', 'JP', '[]')`,
      args: [],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES ('anime-cn', 'Frieren Donghua', 161008, 'frieren donghua', 'frieren donghua', 0, 'CN', '[]')`,
      args: [],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES (?, 'Frieren Blocked Anilist', ?, 'frieren blocked anilist', 'frieren blocked anilist', 0, 'JP', '[]')`,
      args: ["anime-blocked-ani", Array.from(BLOCKED_ANILIST_IDS)[0] ?? 100001],
    },
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "title_norm", "search_blob", "hidden", "country_of_origin", "duplicate_of_id", "genres"
      ) VALUES ('anime-dup-cn', 'Frieren Dup CN', 161009, 'frieren dup cn', 'frieren dup cn', 0, 'JP', 'anime-cn', '[]')`,
      args: [],
    },
    // Aliases (incluindo múltiplos aliases no mesmo anime)
    {
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
        ('anime-frieren', 'A Maga Elfa Viajante', 'a maga elfa viajante'),
        ('anime-frieren', 'Frieren no Além', 'frieren no alem'),
        ('anime-solo', 'Eu Sozinho Subo de Nível', 'eu sozinho subo de nivel')`,
      args: [],
    },
    // Episódios para validar hasEpisode DESC, isDubbed e empate sem data
    {
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published") VALUES
        ('ep-frieren-1', 'anime-frieren', 1, 1, 'Ep 1', 'sub', 1),
        ('ep-rezero-1', 'anime-rezero', 1, 1, 'Ep 1', 'dub', 1),
        ('ep-onepiece-1', 'anime-onepiece', 1, 1, 'Ep 1', 'sub', 1),
        ('ep-solo-draft', 'anime-solo', 1, 1, 'Draft Ep', 'sub', 0)`,
      args: [],
    },
  ]);
}

beforeEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  invalidatePublicVisibilityCache();
  invalidateLocalCatalogSearchCache();
  visibilityRedisCooldownState.cooldownUntil = 0;
  catalogSearchRedisCooldownState.cooldownUntil = 0;
});

afterEach(() => {
  restoreEnv();
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  invalidatePublicVisibilityCache();
  invalidateLocalCatalogSearchCache();
  while (openClients.length > 0) {
    const c = openClients.pop();
    c?.close();
  }
});

test("1. Feature flag HIKARI_TURSO_SEARCH_MODE defaults strictly to legacy and parses fts5_hybrid explicitly", () => {
  assert.equal(getConfiguredTursoSearchMode({}), "legacy");
  assert.equal(
    getConfiguredTursoSearchMode({ HIKARI_TURSO_SEARCH_MODE: "" }),
    "legacy",
  );
  assert.equal(
    getConfiguredTursoSearchMode({ HIKARI_TURSO_SEARCH_MODE: "unknown_mode" }),
    "legacy",
  );
  assert.equal(
    getConfiguredTursoSearchMode({ HIKARI_TURSO_SEARCH_MODE: "legacy" }),
    "legacy",
  );
  assert.equal(
    getConfiguredTursoSearchMode({ HIKARI_TURSO_SEARCH_MODE: "fts5_hybrid" }),
    "fts5_hybrid",
  );
  assert.equal(
    getConfiguredTursoSearchMode({ HIKARI_TURSO_SEARCH_MODE: " FTS5_HYBRID " }),
    "fts5_hybrid",
  );
});

test("2. Migration v4 creates catalog_anime_fts (trigram remove_diacritics 1) + 6 triggers and enforces readiness", async () => {
  const client = createMemoryClient();

  const first = await ensureTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(first.appliedVersions, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(first.currentVersion, 7);

  const second = await ensureTursoCatalogSchema({ clientOverride: client });
  assert.deepEqual(second.appliedVersions, []);
  assert.equal(second.alreadyUpToDate, true);

  const inspect = await inspectTursoCatalogSchema({ clientOverride: client });
  assert.equal(inspect.schemaValid, true);
  assert.deepEqual(inspect.missingSearchTables, []);
  assert.deepEqual(inspect.missingTriggers, []);
  for (const trg of TURSO_EXPECTED_SEARCH_TRIGGERS) {
    assert.ok(inspect.existingTriggers.includes(trg), `Missing trigger ${trg}`);
  }
  for (const tbl of TURSO_SEARCH_INDEX_TABLES) {
    assert.ok(inspect.existingTables.includes(tbl), `Missing search table ${tbl}`);
  }
  // Shadow tables não poluem existingTables
  assert.ok(!inspect.existingTables.some((t) => t.startsWith("catalog_anime_fts_")));

  const readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    bypassCache: true,
  });
  assert.equal(readiness.ready, true);
  assert.equal(readiness.schemaValid, true);
  assert.deepEqual(readiness.missingSearchTables, []);
  assert.deepEqual(readiness.missingTriggers, []);

  // Dropar 1 trigger deve manter legacy pronto (reportando missingTriggers), mas reprovar fts5_hybrid
  await client.execute(`DROP TRIGGER "anime_alias_fts_au"`);
  const legacyMissingTriggerInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    searchModeOverride: "legacy",
  });
  assert.equal(legacyMissingTriggerInspect.schemaValid, true);
  assert.deepEqual(legacyMissingTriggerInspect.missingTriggers, ["anime_alias_fts_au"]);

  const missingTriggerInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.equal(missingTriggerInspect.schemaValid, false);
  assert.deepEqual(missingTriggerInspect.missingTriggers, ["anime_alias_fts_au"]);

  const missingTriggerReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
  });
  assert.equal(missingTriggerReadiness.ready, false);
  assert.equal(missingTriggerReadiness.schemaValid, false);
  assert.deepEqual(missingTriggerReadiness.missingTriggers, ["anime_alias_fts_au"]);

  // Dropar virtual table deve reprovar fts5_hybrid, mantendo legacy aprovado
  await client.execute(`DROP TABLE "catalog_anime_fts"`);
  const legacyMissingFtsReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    searchModeOverride: "legacy",
    bypassCache: true,
  });
  assert.equal(legacyMissingFtsReadiness.ready, true);
  assert.deepEqual(legacyMissingFtsReadiness.missingSearchTables, ["catalog_anime_fts"]);

  const missingFtsReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
  });
  assert.equal(missingFtsReadiness.ready, false);
  assert.equal(missingFtsReadiness.schemaValid, false);
  assert.deepEqual(missingFtsReadiness.missingSearchTables, ["catalog_anime_fts"]);
});

test("3. Triggers keep catalog_anime_fts synchronized across all INSERT/UPDATE/DELETE/UPSERT/CASCADE/alias-rebind operations without duplicates", async () => {
  const client = createMemoryClient();
  await client.execute(`PRAGMA foreign_keys = ON`);
  await ensureTursoCatalogSchema({ clientOverride: client });

  // 3.1 Inserção de anime
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "titleEnglish", "titleNative", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('a1', 'Titulo Inicial', 'Romaji Inicial', 'English Inicial', 'ネイティブ', 'titulo inicial', 'blob inicial', 0, 'JP', '[]')`,
    args: [],
  });
  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('a2', 'Segundo Anime', 'segundo anime', 'blob segundo', 0, 'JP', '[]')`,
    args: [],
  });

  let integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.animeCount, 2);
  assert.equal(integrity.ftsCount, 2);

  // 3.2 Atualização de título e search_blob
  await client.execute({
    sql: `UPDATE "catalog_anime"
          SET "title" = 'Titulo Editado',
              "titleRomaji" = 'Romaji Editado',
              "titleEnglish" = 'English Editado',
              "titleNative" = '編集済み',
              "title_norm" = 'titulo editado',
              "search_blob" = 'blob alterado agora'
          WHERE "id" = 'a1'`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.duplicateCount, 0);

  const foundOld = await searchTursoCatalogAnimes("blob inicial", 10, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.equal(foundOld.length, 0);
  const foundNew = await searchTursoCatalogAnimes("blob alterado agora", 10, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.deepEqual(
    foundNew.map((a) => a.id),
    ["a1"],
  );

  // 3.3 Inserção de múltiplos aliases no mesmo anime (1 documento consolidado)
  await client.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
      ('a1', 'Alias Alfa', 'alias alfa'),
      ('a1', 'Alias Beta', 'alias beta'),
      ('a1', 'Alias Gama', 'alias gama')`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.animeCount, 2);
  assert.equal(integrity.ftsCount, 2);
  assert.equal(integrity.duplicateCount, 0);

  for (const term of ["alias alfa", "alias beta", "alias gama"]) {
    const res = await searchTursoCatalogAnimes(term, 10, {
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    });
    assert.deepEqual(
      res.map((a) => a.id),
      ["a1"],
    );
  }

  // 3.4 Atualização de alias (texto + norm)
  await client.execute({
    sql: `UPDATE "anime_alias"
          SET "alias" = 'Alias Beta Renovado',
              "alias_norm" = 'alias beta renovado'
          WHERE "anime_id" = 'a1' AND "alias_norm" = 'alias beta'`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("beta renovado", 10, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["a1"],
  );

  // 3.5 Mudança de anime_id em UPDATE de anime_alias deve atualizar BOTH OLD.anime_id e NEW.anime_id
  await client.execute({
    sql: `UPDATE "anime_alias"
          SET "anime_id" = 'a2'
          WHERE "anime_id" = 'a1' AND "alias_norm" = 'alias gama'`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.ftsCount, 2);

  const gamaMatches = await searchTursoCatalogAnimes("alias gama", 10, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.deepEqual(
    gamaMatches.map((a) => a.id),
    ["a2"],
  );

  // 3.6 Exclusão de alias remove apenas aquele alias do documento consolidado
  await client.execute({
    sql: `DELETE FROM "anime_alias" WHERE "anime_id" = 'a1' AND "alias_norm" = 'alias alfa'`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(
    (
      await searchTursoCatalogAnimes("alias alfa", 10, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).length,
    0,
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("beta renovado", 10, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["a1"],
  );

  // 3.7 UPSERT em catalog_anime + UPSERT em anime_alias + reconciliação em batch
  await client.batch([
    {
      sql: `INSERT INTO "catalog_anime" (
              "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
            ) VALUES ('a1', 'Titulo Upsertado', 'titulo upsertado', 'blob upsertado', 0, 'JP', '[]')
            ON CONFLICT("id") DO UPDATE SET
              "title" = excluded."title",
              "title_norm" = excluded."title_norm",
              "search_blob" = excluded."search_blob"`,
      args: [],
    },
    {
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
            VALUES ('a2', 'Alias Gama Novo', 'alias gama')
            ON CONFLICT("anime_id", "alias_norm") DO UPDATE SET
              "alias" = excluded."alias"`,
      args: [],
    },
  ]);
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.duplicateCount, 0);
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("blob upsertado", 10, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["a1"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("Gama Novo", 10, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["a2"],
  );

  // 3.8 Exclusão de anime com ON DELETE CASCADE em anime_alias ativo
  await client.execute({
    sql: `DELETE FROM "catalog_anime" WHERE "id" = 'a1'`,
    args: [],
  });
  integrity = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(integrity.ok, true);
  assert.equal(integrity.animeCount, 1);
  assert.equal(integrity.ftsCount, 1);
  assert.equal(integrity.orphanCount, 0);
});

test("4. Backfill is batched, idempotent, cleans orphans, and resumes cleanly after interruption", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });

  // Popula 7 animes e limpa manualmente a FTS + injeta 2 órfãos e 1 registro stale
  for (let i = 1; i <= 7; i += 1) {
    const id = `anime-${String(i).padStart(2, "0")}`;
    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES (?, ?, ?, ?, 0, 'JP', '[]')`,
      args: [id, `Catalog Entry ${id}`, `catalog entry ${id}`, `catalog entry ${id} secret-${i}`],
    });
    await client.execute({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES (?, ?, ?)`,
      args: [id, `Alias Extra ${i}`, `alias extra ${i}`],
    });
  }

  await client.batch([
    { sql: `DELETE FROM "catalog_anime_fts"`, args: [] },
    {
      sql: `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text") VALUES
            ('anime-01', 'stale text only'),
            ('orphan-98', 'fantasma 98'),
            ('orphan-99', 'fantasma 99')`,
      args: [],
    },
  ]);

  const broken = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: client });
  assert.equal(broken.ok, false);
  assert.equal(broken.missingCount, 6);
  assert.equal(broken.orphanCount, 2);
  assert.equal(broken.staleCount, 1);

  // Simula falha após o primeiro lote (batchSize=2 -> processa anime-01, anime-02 e salva cursor='anime-02')
  let capturedBatches = 0;
  await assert.rejects(
    () =>
      backfillTursoCatalogSearchFts5({
        clientOverride: client,
        batchSize: 2,
        onBatchCommitted: () => {
          capturedBatches += 1;
          if (capturedBatches === 1) {
            throw new Error("Simulated mid-backfill interruption");
          }
        },
      }),
    /Simulated mid-backfill interruption/,
  );

  const cursorRowRes = await client.execute({
    sql: `SELECT "cursor_id", "status" FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY],
  });
  assert.equal((cursorRowRes.rows[0] as Record<string, unknown>).cursor_id, "anime-02");
  assert.equal((cursorRowRes.rows[0] as Record<string, unknown>).status, "partial");

  // Retoma parcialmente com maxBatches=1 (lê a partir de anime-02 -> processa anime-03, anime-04)
  const partial = await backfillTursoCatalogSearchFts5({
    clientOverride: client,
    batchSize: 2,
    maxBatches: 1,
  });
  assert.equal(partial.status, "partial");
  assert.equal(partial.resumedFromSavedCursor, true);
  assert.equal(partial.startCursorId, "anime-02");
  assert.equal(partial.nextCursorId, "anime-04");
  assert.equal(partial.processedAnimes, 2);

  // Retoma até concluir os restantes (anime-05, anime-06, anime-07):
  // sem cleanupOrphans: true os 2 órfãos permanecem e reporta status = 'integrity_failed'
  const resumedNoCleanup = await backfillTursoCatalogSearchFts5({
    clientOverride: client,
    batchSize: 2,
  });
  assert.equal(resumedNoCleanup.status, "integrity_failed");
  assert.equal(resumedNoCleanup.resumedFromSavedCursor, true);
  assert.equal(resumedNoCleanup.startCursorId, "anime-04");
  assert.equal(resumedNoCleanup.processedAnimes, 3);
  assert.equal(resumedNoCleanup.deletedOrphans, 0);
  assert.equal(resumedNoCleanup.integrity?.ok, false);
  assert.equal(resumedNoCleanup.integrity?.orphanCount, 2);

  const failedStateRes = await client.execute({
    sql: `SELECT "status", "cursor_id" FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY],
  });
  assert.equal((failedStateRes.rows[0] as Record<string, unknown>).status, "integrity_failed");
  assert.equal((failedStateRes.rows[0] as Record<string, unknown>).cursor_id, null);

  // Com cleanupOrphans: true explícito limpa os 2 órfãos e aprova integridade
  const resumedWithCleanup = await backfillTursoCatalogSearchFts5({
    clientOverride: client,
    batchSize: 2,
    resetCursor: true,
    cleanupOrphans: true,
  });
  assert.equal(resumedWithCleanup.status, "completed");
  assert.equal(resumedWithCleanup.processedAnimes, 7);
  assert.equal(resumedWithCleanup.deletedOrphans, 2);
  assert.equal(resumedWithCleanup.integrity?.ok, true);
  assert.equal(resumedWithCleanup.integrity?.animeCount, 7);
  assert.equal(resumedWithCleanup.integrity?.ftsCount, 7);
  assert.equal(resumedWithCleanup.integrity?.duplicateCount, 0);
  assert.equal(resumedWithCleanup.integrity?.orphanCount, 0);
  assert.equal(resumedWithCleanup.integrity?.staleCount, 0);

  // Nova execução idempotente (resetCursor: true) preserva contagem exata 1:1
  const idempotent = await backfillTursoCatalogSearchFts5({
    clientOverride: client,
    batchSize: 3,
    resetCursor: true,
  });
  assert.equal(idempotent.status, "completed");
  assert.equal(idempotent.deletedOrphans, 0);
  assert.equal(idempotent.integrity?.ok, true);
  assert.equal(idempotent.integrity?.ftsCount, 7);
});

test("5. Hybrid search handles <2, 2-char LIKE fallback, >=3 Unicode supplementary chars, CJK, accents, infixes, punctuation, FTS5 injection, visibility, and EXPLAIN QUERY PLAN", async () => {
  const inner = createMemoryClient();
  await seedCatalogDataset(inner);
  const { client, executedSqls } = wrapCountingClient(inner);

  // < 2 Unicode chars (incluindo "𠮷" cujo .length UTF-16 é 2 mas Array.from("𠮷").length === 1)
  for (const shortQ of ["", " ", "a", "𠮷"]) {
    const before = executedSqls.length;
    const res = await searchTursoCatalogAnimes(shortQ, 12, {
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    });
    assert.deepEqual(res, []);
    // Não deve disparar a query principal de busca (readiness/visibility não importa se executou antes, mas query LIKE/FTS5 não deve rodar)
    const searchQueries = executedSqls
      .slice(before)
      .filter((s) => s.includes("catalog_anime_fts") || s.includes("LIKE ?"));
    assert.equal(searchQueries.length, 0);
  }

  // Exatamente 2 chars Unicode -> no modo fts5_hybrid usa LIKE legado, nunca FTS5 MATCH
  executedSqls.length = 0;
  const twoCharLegacy = await searchTursoCatalogAnimes("op", 12, {
    clientOverride: client,
    searchModeOverride: "legacy",
  });
  const twoCharHybrid = await searchTursoCatalogAnimes("op", 12, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.deepEqual(
    twoCharHybrid.map((a) => a.id),
    twoCharLegacy.map((a) => a.id),
  );
  assert.deepEqual(
    twoCharHybrid.map((a) => a.id),
    ["anime-onepiece", "anime-titan"],
  );
  assert.ok(
    executedSqls.some((s) => s.includes("LIKE ? ESCAPE '\\'")),
    "2-char query in fts5_hybrid must use legacy LIKE",
  );
  assert.ok(
    !executedSqls.some((s) => s.includes("MATCH ?")),
    "2-char query in fts5_hybrid must NOT hit FTS5 MATCH",
  );

  // Exatamente 3 chars Unicode suplementares ("𠮷野家": UTF-16 .length === 4, Array.from.length === 3) -> usa FTS5
  executedSqls.length = 0;
  const supplRes = await searchTursoCatalogAnimes("𠮷野家", 12, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.equal(Array.from("𠮷野家").length, 3);
  assert.deepEqual(
    supplRes.map((a) => a.id),
    ["anime-suppl"],
  );
  assert.ok(executedSqls.some((s) => s.includes(`"catalog_anime_fts" MATCH ?`)));

  // Busca parcial interna / infixo
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("veling", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-solo"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("e:ze", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-rezero"],
  );

  // Títulos japoneses e CJK (completo e substring)
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("フリーレン", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-frieren"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("リーレン", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-frieren"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("進撃の", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-titan"],
  );

  // Acentos e busca sem acentos (FTS5 trigram remove_diacritics 1 encontra título English acentuado "Pokémon" mesmo sem title_norm!)
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("Lendária", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-accented"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("lendaria", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-accented"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("cacador", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-solo", "anime-accented"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("pokemon", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-accented"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("pokémon", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-accented"],
  );

  // Pontuação: "100%", "Re:Zero", "Steins;Gate"
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("100%", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-100pct"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("Re:Zero", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-rezero"],
  );
  assert.deepEqual(
    (
      await searchTursoCatalogAnimes("Steins;Gate", 12, {
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      })
    ).map((a) => a.id),
    ["anime-steins"],
  );

  // Tentativas de injeção FTS5 / SQLi devem ser tratadas literalmente via quoteTursoFts5Phrase
  assert.equal(quoteTursoFts5Phrase('a"b'), '"a""b"');
  for (const injection of [
    "' OR 1=1 --",
    "frieren OR naruto",
    "frieren NOT solo",
    "frieren NEAR solo",
    "title:frieren",
    "*100%*",
    "-hidden",
    '"quoted"',
  ]) {
    const res = await searchTursoCatalogAnimes(injection, 12, {
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    });
    assert.deepEqual(res, [], `Injection query should return []: ${injection}`);
  }

  // Visibilidade: registros ocultos, arquivados, CN, BLOCKED_ANILIST_IDS e duplicate_of_id->CN jamais retornam
  const frierenOnly = await searchTursoCatalogAnimes("frieren", 12, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.deepEqual(
    frierenOnly.map((a) => a.id),
    ["anime-frieren"],
  );

  // EXPLAIN QUERY PLAN: confirma uso do índice virtual FTS5 + lookup por PK sem full scan em catalog_anime
  const eqpRes = await inner.execute({
    sql: `EXPLAIN QUERY PLAN
          SELECT a."id"
          FROM "catalog_anime_fts" f
          INNER JOIN "catalog_anime" a ON a."id" = f."anime_id"
          WHERE "catalog_anime_fts" MATCH ?
            AND COALESCE(a."hidden", 0) = 0
            AND UPPER(TRIM(COALESCE(a."country_of_origin", ''))) <> 'CN'
            AND a."archived_at" IS NULL
          ORDER BY (
            CASE WHEN EXISTS (
              SELECT 1 FROM "catalog_episode" e
              WHERE e."animeId" = a."id" AND e."published" = 1
            ) THEN 1 ELSE 0 END
          ) DESC,
          CASE WHEN a."updatedAt" IS NULL THEN 1 ELSE 0 END ASC,
          a."updatedAt" DESC,
          a."id" ASC
          LIMIT 24`,
    args: [quoteTursoFts5Phrase("frieren")],
  });
  const eqpDetails = eqpRes.rows
    .map((r) => String((r as Record<string, unknown>).detail ?? ""))
    .join(" | ");
  assert.match(eqpDetails, /VIRTUAL TABLE INDEX/i);
  assert.doesNotMatch(eqpDetails, /SCAN a\b/i);
});

test("6. Full parity between legacy LIKE and fts5_hybrid: exact IDs, ordering, flags, limits, and final SlimAnime output", async () => {
  const client = createMemoryClient();
  await seedCatalogDataset(client);

  // Cria vários itens adicionais para testar empate, paginação/limit e filtro pós-fetch (safeLimit * 2)
  for (let i = 1; i <= 15; i += 1) {
    const id = `anime-par-${String(i).padStart(2, "0")}`;
    const isHidden = i <= 4 ? 1 : 0; // força safeLimit * 2 trabalhar para devolver limit completo
    await client.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, 'JP', '[]', ?)`,
      args: [
        id,
        `Parity Saga ${i}`,
        `Parity Saga ${i}`,
        `parity saga ${i}`,
        `parity saga ${i}`,
        isHidden,
        `2026-01-${String(20 - i).padStart(2, "0")}T12:00:00.000Z`,
      ],
    });
  }
  await client.execute({
    sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published")
          VALUES ('ep-par-12', 'anime-par-12', 1, 1, 'Ep 1', 'dub', 1)`,
    args: [],
  });

  const parityQueries: Array<{ q: string; limit: number }> = [
    { q: "op", limit: 12 },
    { q: "frieren", limit: 12 },
    { q: "solo", limit: 12 }, // inclui anime com episodio, anime sem episodio publicado, e anime com updatedAt NULL
    { q: "maga elfa", limit: 12 },
    { q: "sozinho subo", limit: 12 },
    { q: "ore dake", limit: 12 },
    { q: "re:zero", limit: 12 },
    { q: "steins;gate", limit: 12 },
    { q: "100%", limit: 12 },
    { q: "veling", limit: 12 },
    { q: "parity saga", limit: 6 },
    { q: "parity saga", limit: 99 },
  ];

  for (const { q, limit } of parityQueries) {
    const legacyResults = await searchTursoCatalogAnimes(q, limit, {
      clientOverride: client,
      searchModeOverride: "legacy",
    });
    const hybridResults = await searchTursoCatalogAnimes(q, limit, {
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    });

    assert.deepEqual(
      hybridResults.map((a) => a.id),
      legacyResults.map((a) => a.id),
      `IDs/order mismatch for query="${q}" limit=${limit}`,
    );
    assert.deepEqual(
      hybridResults,
      legacyResults,
      `Full SlimAnime payload mismatch for query="${q}" limit=${limit}`,
    );
  }

  // Verifica ordenação determinística em "solo": anime-solo (03-03) -> anime-aa-solo-tie (01-01, id ASC) -> anime-older-solo (01-01, id ASC)
  const soloRes = await searchTursoCatalogAnimes("solo", 12, {
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.deepEqual(
    soloRes.map((a) => a.id),
    ["anime-solo", "anime-aa-solo-tie", "anime-older-solo"],
  );
});

test("7. L1 RAM, singleflight, and Redis L2 caches strictly isolate legacy vs fts5_hybrid and invalidate atomically", async () => {
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";

  const inner = createMemoryClient();
  await seedCatalogDataset(inner);
  const { client, executedSqls } = wrapCountingClient(inner);
  installGlobalTursoMemoryClient(client);
  const redis = new MockSearchRedis();

  // Confirma isolamento direto de chaves Redis por modo sob sourceScope=turso
  assert.equal(getActiveRedisCatalogSearchMode(), "legacy");
  assert.equal(getActiveRedisCatalogSearchMode("fts5_hybrid"), "fts5_hybrid");

  await setRedisCatalogSearchWithFence(
    "pokemon",
    12,
    [
      {
        id: "only-legacy-stub",
        titles: { romaji: "Legacy Stub", english: "", native: "" },
        cover: "",
        banner: "",
        synopsis: "",
        score: null,
        genres: [],
        format: "TV",
        status: "FINISHED",
        episodesCount: null,
        season: null,
        year: null,
        trailerId: null,
        source: "local",
        hasEpisode: false,
        isDubbed: false,
      },
    ],
    ["0", "0", "0"],
    { redisOverride: redis, sourceScope: "turso", searchMode: "legacy" },
  );

  const hybridBeforeWrite = await getRedisCatalogSearchWithFence("pokemon", 12, {
    redisOverride: redis,
    sourceScope: "turso",
    searchMode: "fts5_hybrid",
  });
  assert.equal(hybridBeforeWrite.status, "miss");

  const legacyRead = await getRedisCatalogSearchWithFence("pokemon", 12, {
    redisOverride: redis,
    sourceScope: "turso",
    searchMode: "legacy",
  });
  assert.equal(legacyRead.status, "hit");
  assert.equal(legacyRead.data?.[0]?.id, "only-legacy-stub");

  // Limpa Redis e testa searchLocalCatalogAnime com L1 + L2 + singleflight
  redis.store.clear();
  invalidateLocalCatalogSearchCache();

  // Consulta "frieren" no modo legacy -> MISS em L1/L2, popula :mode:legacy
  executedSqls.length = 0;
  const legacyRes1 = await searchLocalCatalogAnime("frieren", 12, {
    redisOverride: redis,
    clientOverride: client,
    searchModeOverride: "legacy",
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(
    legacyRes1.map((a) => a.id),
    ["anime-frieren"],
  );
  assert.ok(executedSqls.some((s) => s.includes("LIKE ? ESCAPE '\\'")));
  assert.ok(
    Array.from(redis.store.keys()).some((k) => k.endsWith(":mode:legacy:src:turso")),
    "Redis L2 should store legacy entry with :mode:legacy:src:turso suffix",
  );
  assert.ok(
    !Array.from(redis.store.keys()).some((k) =>
      k.endsWith(":mode:fts5_hybrid:src:turso"),
    ),
    "Redis L2 should NOT have fts5_hybrid entry yet",
  );

  // Hit no L1 em legacy não consulta Turso
  executedSqls.length = 0;
  const legacyResL1 = await searchLocalCatalogAnime("frieren", 12, {
    redisOverride: redis,
    clientOverride: client,
    searchModeOverride: "legacy",
  });
  assert.deepEqual(legacyResL1, legacyRes1);
  assert.equal(executedSqls.length, 0);

  // Mesma query "frieren" em fts5_hybrid NÃO pode reutilizar L1 nem L2 de legacy -> deve consultar FTS5
  executedSqls.length = 0;
  const hybridRes1 = await searchLocalCatalogAnime("frieren", 12, {
    redisOverride: redis,
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(
    hybridRes1.map((a) => a.id),
    ["anime-frieren"],
  );
  assert.ok(executedSqls.some((s) => s.includes(`"catalog_anime_fts" MATCH ?`)));
  assert.ok(
    Array.from(redis.store.keys()).some((k) =>
      k.endsWith(":mode:fts5_hybrid:src:turso"),
    ),
  );

  // Limpa somente L1 RAM (via nova query key? ou via invalidateLocalCatalogSearchCache):
  // Verifica L2 HIT direto via getRedisCatalogSearchWithFence em fts5_hybrid
  const hybridL2Check = await getRedisCatalogSearchWithFence("frieren", 12, {
    redisOverride: redis,
    sourceScope: "turso",
    searchMode: "fts5_hybrid",
  });
  assert.equal(hybridL2Check.status, "hit");
  assert.deepEqual(
    hybridL2Check.data?.map((a) => a.id),
    ["anime-frieren"],
  );

  // Invalidação limpa L1 dos dois modos e incrementa geração compartilhada no Redis (invalidando ambos modos no L2)
  invalidateLocalCatalogSearchCache("frieren");
  await invalidateRedisCatalogSearch("frieren", redis, "turso");
  const legacyAfterInv = await getRedisCatalogSearchWithFence("frieren", 12, {
    redisOverride: redis,
    sourceScope: "turso",
    searchMode: "legacy",
  });
  const hybridAfterInv = await getRedisCatalogSearchWithFence("frieren", 12, {
    redisOverride: redis,
    sourceScope: "turso",
    searchMode: "fts5_hybrid",
  });
  assert.equal(legacyAfterInv.status, "miss");
  assert.equal(hybridAfterInv.status, "miss");

  // Singleflight concorrente para os dois modos simultaneamente não mistura resultados
  redis.store.clear();
  executedSqls.length = 0;
  const [cLegacy1, cLegacy2, cHybrid1, cHybrid2] = await Promise.all([
    searchLocalCatalogAnime("pokemon", 12, {
      redisOverride: redis,
      clientOverride: client,
      searchModeOverride: "legacy",
    }),
    searchLocalCatalogAnime("pokemon", 12, {
      redisOverride: redis,
      clientOverride: client,
      searchModeOverride: "legacy",
    }),
    searchLocalCatalogAnime("pokemon", 12, {
      redisOverride: redis,
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    }),
    searchLocalCatalogAnime("pokemon", 12, {
      redisOverride: redis,
      clientOverride: client,
      searchModeOverride: "fts5_hybrid",
    }),
  ]);

  // "pokemon" (sem title_norm sem acento) encontra anime-accented no FTS5 (remove_diacritics 1), mas NÃO no LIKE legado
  assert.deepEqual(
    cLegacy1.map((a) => a.id),
    [],
  );
  assert.deepEqual(cLegacy2, cLegacy1);
  assert.deepEqual(
    cHybrid1.map((a) => a.id),
    ["anime-accented"],
  );
  assert.deepEqual(cHybrid2, cHybrid1);

  // Confirma que singleflight deduplicou cada modo para apenas 1 query ao Turso por modo
  const likeQueries = executedSqls.filter((s) => s.includes("LIKE ? ESCAPE '\\'"));
  const ftsQueries = executedSqls.filter((s) => s.includes(`"catalog_anime_fts" MATCH ?`));
  assert.equal(likeQueries.length, 1);
  assert.equal(ftsQueries.length, 1);

  // Confirma que chaves de geração continuam sob escopo :src:turso sem afetar Neon
  assert.equal(
    resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, "neon"),
    CATALOG_INDEX_GEN_KEY,
  );
  assert.equal(
    resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, "turso"),
    `${PUBLIC_VISIBILITY_GEN_KEY}:src:turso`,
  );
});

async function seedSchemaV3Catalog(client: Client): Promise<void> {
  const ensureV3 = await ensureTursoCatalogSchema({
    clientOverride: client,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  assert.deepEqual(ensureV3.appliedVersions, [1, 2, 3]);
  assert.equal(ensureV3.currentVersion, 3);

  await client.batch([
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "titleRomaji", "titleEnglish", "titleNative",
        "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
      ) VALUES
        ('anime-frieren', 'Sousou no Frieren', 154587, 'Sousou no Frieren', 'Frieren: Beyond Journey''s End', '葬送のフリーレン', 'sousou no frieren', 'sousou no frieren frieren', 0, 'JP', '["Adventure"]', '2026-03-01T10:00:00.000Z'),
        ('anime-pct', '100% Girlfriend', 161001, 'Hyakkano 100%', '100% Girlfriend', NULL, '100% girlfriend', '100% girlfriend hyakkano', 0, 'JP', '["Comedy"]', '2026-03-02T10:00:00.000Z'),
        ('anime-1000', '1000 Nights', 161002, '1000 Nights', '1000 Nights', NULL, '1000 nights', '1000 nights', 0, 'JP', '["Fantasy"]', '2026-02-20T10:00:00.000Z'),
        ('anime-hidden', 'Frieren Hidden', 161006, 'Frieren Hidden', 'Frieren Hidden', NULL, 'frieren hidden', 'frieren hidden', 1, 'JP', '[]', '2026-03-03T10:00:00.000Z')`,
      args: [],
    },
    {
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
        ('anime-frieren', 'A Maga Elfa Viajante', 'a maga elfa viajante')`,
      args: [],
    },
    {
      sql: `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "audio", "published") VALUES
        ('ep-frieren-1', 'anime-frieren', 1, 1, 'Ep 1', 'sub', 1)`,
      args: [],
    },
  ]);
}

test("8. Phase 1.1: LEGACY mode works seamlessly with schema v3 (no FTS5 table/triggers) and FTS5_HYBRID fails explicitly", async () => {
  assert.equal(getRequiredTursoSchemaVersion("legacy"), TURSO_LEGACY_MIN_SCHEMA_VERSION);
  assert.equal(getRequiredTursoSchemaVersion("fts5_hybrid"), TURSO_FTS5_MIN_SCHEMA_VERSION);

  const inner = createMemoryClient();
  await seedSchemaV3Catalog(inner);
  const { client, executedSqls } = wrapCountingClient(inner);

  // Confirma que banco está estritamente na v3 sem catalog_anime_fts nem triggers FTS5
  const sqliteMaster = await inner.execute(
    `SELECT "type", "name" FROM "sqlite_master" WHERE "name" LIKE 'catalog_anime_fts%' OR "name" LIKE '%_fts_%'`,
  );
  assert.equal(sqliteMaster.rows.length, 0);

  // 1) Schema v3 + modo LEGACY = readiness e inspeção aprovados (reportando v4 pendente apenas em diagnóstico)
  const legacyReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
    bypassCache: true,
  });
  assert.equal(legacyReadiness.ready, true);
  assert.equal(legacyReadiness.schemaValid, true);
  assert.equal(legacyReadiness.searchMode, "legacy");
  assert.equal(legacyReadiness.currentVersion, 3);
  assert.equal(legacyReadiness.expectedVersion, 3);
  assert.equal(legacyReadiness.latestVersion, 7);
  assert.deepEqual(legacyReadiness.missingSearchTables, ["catalog_anime_fts"]);
  assert.equal(legacyReadiness.missingTriggers.length, 6);
  assert.deepEqual(legacyReadiness.pendingMigrations, [
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 7, name: "0007_turso_catalog_metadata" },
  ]);

  const legacyInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.equal(legacyInspect.schemaValid, true);
  assert.equal(legacyInspect.currentVersion, 3);
  assert.equal(legacyInspect.expectedVersion, 3);
  assert.deepEqual(legacyInspect.missingSearchTables, ["catalog_anime_fts"]);
  assert.equal(legacyInspect.missingTriggers.length, 6);

  // 2 & 3) Schema v3 + modo LEGACY = busca LIKE e leituras funcionam com ZERO queries a catalog_anime_fts ou MATCH
  executedSqls.length = 0;
  const byTitle = await searchTursoCatalogAnimes("frieren", 12, {
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.deepEqual(
    byTitle.map((a) => a.id),
    ["anime-frieren"],
  );
  assert.equal(byTitle[0]?.hasEpisode, true);

  const byAlias = await searchTursoCatalogAnimes("maga elfa", 12, {
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.deepEqual(
    byAlias.map((a) => a.id),
    ["anime-frieren"],
  );

  const byPct = await searchTursoCatalogAnimes("100%", 12, {
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.deepEqual(
    byPct.map((a) => a.id),
    ["anime-pct"],
  );

  const listed = await listTursoPublicCatalogAnimes({}, { clientOverride: client });
  assert.equal(listed.totalCount, 3);

  assert.ok(executedSqls.some((s) => s.includes("LIKE ? ESCAPE '\\'")));
  assert.ok(
    !executedSqls.some(
      (s) => s.includes("catalog_anime_fts") || /\bMATCH\b/i.test(s),
    ),
    "LEGACY mode must NEVER touch catalog_anime_fts or run MATCH",
  );

  // 4) Schema v3 + modo FTS5_HYBRID = erro explícito (sem fallback silencioso para LEGACY ou Neon)
  const hybridV3Readiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "fts5_hybrid" },
    bypassCache: true,
  });
  assert.equal(hybridV3Readiness.ready, false);
  assert.equal(hybridV3Readiness.schemaValid, false);
  assert.equal(hybridV3Readiness.searchMode, "fts5_hybrid");
  assert.equal(hybridV3Readiness.expectedVersion, 4);
  assert.equal(hybridV3Readiness.errorCode, "SCHEMA_NOT_READY");

  const hybridV3Inspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "fts5_hybrid" },
  });
  assert.equal(hybridV3Inspect.schemaValid, false);
  assert.equal(hybridV3Inspect.expectedVersion, 4);

  await assert.rejects(
    () =>
      searchTursoCatalogAnimes("frieren", 12, {
        clientOverride: client,
        envOverride: { HIKARI_TURSO_SEARCH_MODE: "fts5_hybrid" },
      }),
    (err: unknown) =>
      err instanceof TursoError && err.detailCode === "SCHEMA_NOT_READY",
  );

  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  process.env.HIKARI_TURSO_SEARCH_MODE = "fts5_hybrid";
  installGlobalTursoMemoryClient(client);
  const redis = new MockSearchRedis();

  await assert.rejects(
    () =>
      searchLocalCatalogAnime("frieren", 12, {
        redisOverride: redis,
        clientOverride: client,
      }),
    (err: unknown) =>
      err instanceof TursoError && err.detailCode === "SCHEMA_NOT_READY",
  );

  // 8) Cache de readiness e caches de busca L1/L2 isolam LEGACY vs FTS5_HYBRID ao alternar flag
  resetTursoCatalogReadinessCacheForTests();
  process.env.HIKARI_TURSO_SEARCH_MODE = "legacy";
  const cachedLegacy = await verifyTursoCatalogReadiness();
  assert.equal(cachedLegacy.ready, true);
  assert.equal(cachedLegacy.searchMode, "legacy");

  process.env.HIKARI_TURSO_SEARCH_MODE = "fts5_hybrid";
  const cachedHybridAfterLegacy = await verifyTursoCatalogReadiness();
  assert.equal(cachedHybridAfterLegacy.ready, false);
  assert.equal(cachedHybridAfterLegacy.searchMode, "fts5_hybrid");
  assert.equal(cachedHybridAfterLegacy.errorCode, "SCHEMA_NOT_READY");

  // Revalida que :legacy continua em cache separada e retorna ready: true ao voltar a flag
  process.env.HIKARI_TURSO_SEARCH_MODE = "legacy";
  const cachedLegacyAgain = await verifyTursoCatalogReadiness();
  assert.equal(cachedLegacyAgain.ready, true);

  // Busca em LEGACY popula L1/L2 apenas para :mode:legacy; alternar para FTS5_HYBRID em v3 não reutiliza cache LEGACY e falha explicitamente
  const localLegacyRes = await searchLocalCatalogAnime("frieren", 12, {
    redisOverride: redis,
    clientOverride: client,
    searchModeOverride: "legacy",
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(
    localLegacyRes.map((a) => a.id),
    ["anime-frieren"],
  );
  await assert.rejects(
    () =>
      searchLocalCatalogAnime("frieren", 12, {
        redisOverride: redis,
        clientOverride: client,
        searchModeOverride: "fts5_hybrid",
      }),
    (err: unknown) =>
      err instanceof TursoError && err.detailCode === "SCHEMA_NOT_READY",
  );

  // Regressão controlada: remover tabela essencial continua reprovando até mesmo em LEGACY
  await inner.execute(`DROP TABLE "catalog_episode"`);
  const brokenCoreLegacy = await verifyTursoCatalogReadiness({
    clientOverride: inner,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
    bypassCache: true,
  });
  assert.equal(brokenCoreLegacy.ready, false);
  assert.equal(brokenCoreLegacy.schemaValid, false);
  assert.ok(brokenCoreLegacy.missingTables.includes("catalog_episode"));
});

test("9. Phase 1.1: LEGACY works without backfill even on v4, and normal sync under LEGACY never applies migration 0004 or backfill", async () => {
  // Parte A: LEGACY funcionando normalmente sem backfill em banco v4 com FTS5 vazia
  const v4Client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: v4Client });
  await v4Client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('a-nobackfill', 'Anime Sem Backfill', 'Anime Sem Backfill', 'anime sem backfill', 'anime sem backfill', 0, 'JP', '[]')`,
    args: [],
  });
  // Simula cenário pré-backfill apagando manualmente a tabela FTS5
  await v4Client.execute(`DELETE FROM "catalog_anime_fts"`);
  const ftsEmptyCheck = await v4Client.execute(
    `SELECT COUNT(*) AS total FROM "catalog_anime_fts"`,
  );
  assert.equal(Number((ftsEmptyCheck.rows[0] as Record<string, unknown>).total), 0);

  const legacyWithoutBackfill = await searchTursoCatalogAnimes("sem backfill", 12, {
    clientOverride: v4Client,
    searchModeOverride: "legacy",
  });
  assert.deepEqual(
    legacyWithoutBackfill.map((a) => a.id),
    ["a-nobackfill"],
  );

  // Parte B: syncCatalogNeonToTurso com HIKARI_TURSO_SEARCH_MODE=legacy não aplica migration 0004 nem backfill
  const syncClient = createMemoryClient();
  await ensureTursoCatalogSchema({
    clientOverride: syncClient,
    maxVersion: TURSO_LEGACY_MIN_SCHEMA_VERSION,
  });
  const lockStore = new Map<string, string>();
  const mockSyncRedis: TursoSyncRedisLike = {
    async set(key, value, opts) {
      if (opts?.nx && lockStore.has(key)) return null;
      lockStore.set(key, value);
      return "OK";
    },
    async get(key) {
      return lockStore.get(key) ?? null;
    },
    async del(key) {
      return lockStore.delete(key) ? 1 : 0;
    },
    async eval(script, keys, args) {
      const key = keys[0] ?? "";
      const token = String(args[0] ?? "");
      if (script.includes("EXPIRE")) {
        return (lockStore.get(key) === token ? 1 : 0) as never;
      }
      if (script.includes("DEL")) {
        if (lockStore.get(key) === token) {
          lockStore.delete(key);
          return 1 as never;
        }
        return 0 as never;
      }
      return 0 as never;
    },
  };
  const noopNeonSql = (async () => []) as unknown as Sql;
  const mockNeonSql = Object.assign(noopNeonSql, {
    query: async (sqlText: string) => {
      if (sqlText.includes("SELECT") && sqlText.includes("COUNT(*)")) {
        return [{ total: 0 }];
      }
      return [];
    },
  }) as unknown as Sql;

  const syncRes = await syncCatalogNeonToTurso({
    allowExecutionForTest: true,
    clientOverride: syncClient,
    neonSql: mockNeonSql,
    redisClient: mockSyncRedis,
    envOverride: {
      TURSO_CATALOG_SYNC_ENABLED: "true",
      HIKARI_TURSO_SEARCH_MODE: "legacy",
    },
  });
  assert.equal(syncRes.ok, true, `Expected syncRes.ok === true, got: ${JSON.stringify(syncRes.errors)}`);

  const afterSyncInspect = await inspectTursoCatalogSchema({
    clientOverride: syncClient,
    envOverride: { HIKARI_TURSO_SEARCH_MODE: "legacy" },
  });
  assert.equal(afterSyncInspect.schemaValid, true);
  assert.equal(afterSyncInspect.currentVersion, 3);
  assert.deepEqual(afterSyncInspect.pendingMigrations, [
    { version: 4, name: "0004_turso_catalog_search_fts5" },
    { version: 5, name: "0005_turso_catalog_fts5_trigger_repair" },
    { version: 6, name: "0006_turso_catalog_show_in_recent" },
    { version: 7, name: "0007_turso_catalog_metadata" },
  ]);
  assert.deepEqual(afterSyncInspect.missingSearchTables, ["catalog_anime_fts"]);
  assert.equal(afterSyncInspect.missingTriggers.length, 6);

  // E nenhum registro de backfill FTS5 foi gravado em turso_sync_state
  const backfillStateCheck = await syncClient.execute({
    sql: `SELECT COUNT(*) AS total FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_STATE_ENTITY],
  });
  assert.equal(
    Number((backfillStateCheck.rows[0] as Record<string, unknown>).total),
    0,
  );
});

test("10. FTS5 integrity detects internal FTS5 corruption, NULL combined_text stale rows, deterministic alias order, and WHEN update guard", async () => {
  // 1) Ordem determinística de aliases em combined_text independente da ordem de inserção
  const clientA = createMemoryClient();
  const clientB = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: clientA });
  await ensureTursoCatalogSchema({ clientOverride: clientB });

  for (const c of [clientA, clientB]) {
    await c.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
      ) VALUES ('det-1', 'Deterministic Show', 'Deterministic Show', 'deterministic show', 'deterministic show', 0, 'JP', '[]')`,
      args: [],
    });
  }

  // Insere em ordem inversa nos dois bancos
  await clientA.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
          ('det-1', 'Alpha Alias', 'alpha alias'),
          ('det-1', 'Zulu Alias', 'zulu alias')`,
    args: [],
  });
  await clientB.execute({
    sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm") VALUES
          ('det-1', 'Zulu Alias', 'zulu alias'),
          ('det-1', 'Alpha Alias', 'alpha alias')`,
    args: [],
  });

  const textARes = await clientA.execute(
    `SELECT "combined_text" FROM "catalog_anime_fts" WHERE "anime_id" = 'det-1'`,
  );
  const textBRes = await clientB.execute(
    `SELECT "combined_text" FROM "catalog_anime_fts" WHERE "anime_id" = 'det-1'`,
  );
  assert.equal(
    (textARes.rows[0] as Record<string, unknown>).combined_text,
    (textBRes.rows[0] as Record<string, unknown>).combined_text,
  );

  // 2) WHEN guard em catalog_anime_fts_au não reescreve FTS quando apenas popularity muda,
  //    mas atualiza (deletando e reinserindo com novo rowid > det-2) quando title_norm muda
  await clientA.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('det-2', 'Anchor Show', 'Anchor Show', 'anchor show', 'anchor show', 0, 'JP', '[]')`,
    args: [],
  });
  const docsizeBeforeRes = await clientA.execute(
    `SELECT d."id", hex(d."sz") AS szHex
     FROM "catalog_anime_fts_docsize" d
     INNER JOIN "catalog_anime_fts" f ON f."rowid" = d."id"
     WHERE f."anime_id" = 'det-1'`,
  );
  const rowidBefore = Number((docsizeBeforeRes.rows[0] as Record<string, unknown>).id);
  const szBefore = String((docsizeBeforeRes.rows[0] as Record<string, unknown>).szHex);

  await clientA.execute({
    sql: `UPDATE "catalog_anime" SET "popularity" = 9999 WHERE "id" = 'det-1'`,
    args: [],
  });
  const docsizeAfterPopRes = await clientA.execute(
    `SELECT d."id", hex(d."sz") AS szHex
     FROM "catalog_anime_fts_docsize" d
     INNER JOIN "catalog_anime_fts" f ON f."rowid" = d."id"
     WHERE f."anime_id" = 'det-1'`,
  );
  assert.equal(
    Number((docsizeAfterPopRes.rows[0] as Record<string, unknown>).id),
    rowidBefore,
    "Updating non-indexed column popularity must not rewrite catalog_anime_fts row",
  );
  assert.equal(
    String((docsizeAfterPopRes.rows[0] as Record<string, unknown>).szHex),
    szBefore,
  );

  await clientA.execute({
    sql: `UPDATE "catalog_anime" SET "title" = 'Updated Det Show Extended', "title_norm" = 'updated det show extended' WHERE "id" = 'det-1'`,
    args: [],
  });
  const docsizeAfterTitleRes = await clientA.execute(
    `SELECT d."id", hex(d."sz") AS szHex
     FROM "catalog_anime_fts_docsize" d
     INNER JOIN "catalog_anime_fts" f ON f."rowid" = d."id"
     WHERE f."anime_id" = 'det-1'`,
  );
  assert.ok(
    Number((docsizeAfterTitleRes.rows[0] as Record<string, unknown>).id) > rowidBefore,
    "Updating indexed title_norm must reindex catalog_anime_fts row with a new rowid",
  );

  // 3) Detecção NULL-safe (IS NOT) quando combined_text é NULL
  await clientA.execute(`DELETE FROM "catalog_anime_fts" WHERE "anime_id" = 'det-1'`);
  await clientA.execute({
    sql: `INSERT INTO "catalog_anime_fts" ("anime_id", "combined_text") VALUES ('det-1', NULL)`,
    args: [],
  });
  const nullStaleIntegrity = await verifyTursoCatalogSearchFts5Integrity({
    clientOverride: clientA,
  });
  assert.equal(nullStaleIntegrity.ok, false);
  assert.equal(nullStaleIntegrity.staleCount, 1);
  assert.deepEqual(nullStaleIntegrity.staleSampleIds, ["det-1"]);

  // Restaura via backfill e depois corrompe shadow table catalog_anime_fts_docsize
  await backfillTursoCatalogSearchFts5({ clientOverride: clientA, resetCursor: true });
  const healthy = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: clientA });
  assert.equal(healthy.ok, true);
  assert.equal(healthy.internalIntegrityOk, true);

  await clientA.execute(`DELETE FROM "catalog_anime_fts_docsize"`);
  const corrupted = await verifyTursoCatalogSearchFts5Integrity({ clientOverride: clientA });
  assert.equal(corrupted.ok, false);
  assert.equal(corrupted.internalIntegrityOk, false);
  assert.ok(corrupted.internalIntegrityError && corrupted.internalIntegrityError.length > 0);
});

test("11. backfillTursoCatalogSearchFts5 acquires lease lock, rejects concurrent backfill with 409, and releases lock on success or failure", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });

  await client.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "title_norm", "search_blob", "hidden", "country_of_origin", "genres"
    ) VALUES ('lock-1', 'Lock Anime 1', 'lock anime 1', 'lock anime 1', 0, 'JP', '[]'),
             ('lock-2', 'Lock Anime 2', 'lock anime 2', 'lock anime 2', 0, 'JP', '[]')`,
    args: [],
  });

  let sawConcurrentRejection = false;
  await backfillTursoCatalogSearchFts5({
    clientOverride: client,
    batchSize: 1,
    resetCursor: true,
    onBatchCommitted: async ({ batchIndex }) => {
      if (batchIndex === 1) {
        // Verifica lock ativo em turso_sync_state e rejeição concorrente com 409 BACKFILL_LOCKED
        const lockRow = await client.execute({
          sql: `SELECT "status", "cursor_ts" FROM "turso_sync_state" WHERE "entity" = ?`,
          args: [TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY],
        });
        assert.equal((lockRow.rows[0] as Record<string, unknown>).status, "locked");

        await assert.rejects(
          () =>
            backfillTursoCatalogSearchFts5({
              clientOverride: client,
              batchSize: 1,
            }),
          (err: unknown) =>
            err instanceof TursoError &&
            err.code === "BACKFILL_LOCKED" &&
            err.statusCode === 409,
        );
        sawConcurrentRejection = true;
      }
    },
  });
  assert.equal(sawConcurrentRejection, true);

  // Após conclusão, lock volta a idle
  const lockAfterOk = await client.execute({
    sql: `SELECT "status", "cursor_id" FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY],
  });
  assert.equal((lockAfterOk.rows[0] as Record<string, unknown>).status, "idle");
  assert.equal((lockAfterOk.rows[0] as Record<string, unknown>).cursor_id, null);

  // Simula falha no meio e verifica que lock ainda é liberado no finally
  await assert.rejects(
    () =>
      backfillTursoCatalogSearchFts5({
        clientOverride: client,
        batchSize: 1,
        resetCursor: true,
        onBatchCommitted: () => {
          throw new Error("Simulated failure during backfill");
        },
      }),
    /Simulated failure during backfill/,
  );

  const lockAfterFail = await client.execute({
    sql: `SELECT "status", "cursor_id" FROM "turso_sync_state" WHERE "entity" = ?`,
    args: [TURSO_CATALOG_FTS_BACKFILL_LOCK_ENTITY],
  });
  assert.equal((lockAfterFail.rows[0] as Record<string, unknown>).status, "idle");
  assert.equal((lockAfterFail.rows[0] as Record<string, unknown>).cursor_id, null);
});

test("12. searchLocalCatalogAnime with bypassCache: true bypasses L1 RAM, singleflight, Redis L2, and visibility caches", async () => {
  process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
  process.env.HIKARI_TURSO_SEARCH_MODE = "fts5_hybrid";

  const inner = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: inner });
  await inner.execute({
    sql: `INSERT INTO "catalog_anime" (
      "id", "title", "titleRomaji", "title_norm", "search_blob", "hidden", "country_of_origin", "genres", "updatedAt"
    ) VALUES ('bypass-1', 'Bypass Mirage', 'Bypass Mirage', 'bypass mirage', 'bypass mirage', 0, 'JP', '["Action"]', '2026-04-01T00:00:00.000Z')`,
    args: [],
  });

  const { client, executedSqls } = wrapCountingClient(inner);
  installGlobalTursoMemoryClient(client);
  const redis = new MockSearchRedis();

  // Popula L1/L2 normalmente primeiro
  const cachedWarm = await searchLocalCatalogAnime("bypass", 12, {
    redisOverride: redis,
    clientOverride: client,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.deepEqual(cachedWarm.map((a) => a.id), ["bypass-1"]);
  const cachedKeyCount = redis.store.size;
  assert.ok(cachedKeyCount >= 1);

  // Limpa Redis para comprovar que bypassCache: true NÃO grava em Redis, NÃO lê L1/L2 e NÃO faz singleflight
  redis.store.clear();
  executedSqls.length = 0;

  const [b1, b2] = await Promise.all([
    searchLocalCatalogAnime("bypass", 12, {
      bypassCache: true,
      redisOverride: redis,
      clientOverride: client,
    }),
    searchLocalCatalogAnime("bypass", 12, {
      bypassCache: true,
      redisOverride: redis,
      clientOverride: client,
    }),
  ]);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepEqual(b1.map((a) => a.id), ["bypass-1"]);
  assert.deepEqual(b2.map((a) => a.id), ["bypass-1"]);
  assert.equal(redis.store.size, 0, "bypassCache: true must write 0 keys into Redis L2");

  // Sem singleflight, as duas chamadas paralelas devem executar MATCH ? no Turso separadamente
  const ftsMatches = executedSqls.filter((s) => s.includes(`"catalog_anime_fts" MATCH ?`));
  assert.equal(ftsMatches.length, 2, "bypassCache: true must bypass L1/L2/singleflight every time");

  // Chamada subsequente normal ainda usa o cache L1 previamente populado ou novo? Como bypassCache não altera L1,
  // e já existia L1 de before, garante também que staging profile não mistura com produção
  executedSqls.length = 0;
  const stgRes = await searchLocalCatalogAnime("bypass", 12, {
    connectionProfile: "staging",
    clientOverride: client,
    redisOverride: redis,
  });
  assert.deepEqual(stgRes.map((a) => a.id), ["bypass-1"]);
  assert.equal(redis.store.size, 0, "staging profile must bypass Redis caches");
  assert.ok(executedSqls.some((s) => s.includes(`"catalog_anime_fts" MATCH ?`)));
});

test("13. inspectTursoCatalogSchema and verifyTursoCatalogReadiness validate trigger & FTS5 SQL definitions (not just names)", async () => {
  const client = createMemoryClient();
  await ensureTursoCatalogSchema({ clientOverride: client });

  // Schema íntegro deve passar sem invalidTriggers/invalidSearchTables
  const cleanInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.equal(cleanInspect.schemaValid, true);
  assert.deepEqual(cleanInspect.invalidTriggers, []);
  assert.deepEqual(cleanInspect.invalidSearchTables, []);

  // Substitui catalog_anime_fts_au mantendo o mesmo nome, mas removendo o WHEN guard
  await client.execute(`DROP TRIGGER "catalog_anime_fts_au"`);
  await client.execute(`
    CREATE TRIGGER "catalog_anime_fts_au"
    AFTER UPDATE ON "catalog_anime"
    BEGIN
      DELETE FROM "catalog_anime_fts" WHERE "anime_id" = NEW."id";
    END
  `);

  const tamperedInspect = await inspectTursoCatalogSchema({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
  });
  assert.equal(tamperedInspect.schemaValid, false);
  assert.deepEqual(tamperedInspect.missingTriggers, []);
  assert.deepEqual(tamperedInspect.invalidTriggers, ["catalog_anime_fts_au"]);

  const tamperedReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    searchModeOverride: "fts5_hybrid",
    bypassCache: true,
  });
  assert.equal(tamperedReadiness.ready, false);
  assert.equal(tamperedReadiness.schemaValid, false);
  assert.equal(tamperedReadiness.errorCode, "SCHEMA_NOT_READY");
  assert.deepEqual(tamperedReadiness.missingTriggers, []);
  assert.deepEqual(tamperedReadiness.invalidTriggers, ["catalog_anime_fts_au"]);

  // Modo LEGACY continua operacional para leitura mesmo com trigger FTS5 adulterado
  const legacyReadiness = await verifyTursoCatalogReadiness({
    clientOverride: client,
    searchModeOverride: "legacy",
    bypassCache: true,
  });
  assert.equal(legacyReadiness.ready, true);
  assert.deepEqual(legacyReadiness.invalidTriggers, ["catalog_anime_fts_au"]);
});
