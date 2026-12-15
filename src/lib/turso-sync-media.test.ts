import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Sql } from "@/lib/db";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import type { RedisEvalClient } from "@/lib/redis";
import { resetTursoCatalogClientForTests } from "@/lib/turso-catalog";
import { resetTursoCatalogReadinessCacheForTests } from "@/lib/turso-catalog-config";
import { buildTursoLocalAnimeById } from "@/lib/turso-catalog-read.server";
import {
  TURSO_SYNC_LOCK_KEY,
  normalizeManualFieldsSet,
  resolveSyncedCatalogMediaField,
  runTursoCatalogRecoverySync,
  syncCatalogNeonToTurso,
  triggerReliableTursoCatalogSync,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

const openTursoClients: Client[] = [];
const openPgInstances: PGlite[] = [];

function createMemoryTursoClient(): Client {
  const client = createClient({ url: ":memory:" }) as unknown as Client;
  openTursoClients.push(client);
  return client;
}

async function createMemoryNeonPg(): Promise<{
  pg: PGlite;
  sql: Sql;
  withTx: <T>(cb: (tx: Sql) => Promise<T>) => Promise<T>;
}> {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  openPgInstances.push(pg);

  const migrationsDir = path.resolve(process.cwd(), "migrations");
  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort();

  for (const file of sqlFiles) {
    const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await pg.exec(content);
  }

  const wrapExec = (exec: {
    query: <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => Promise<{ rows: T[] }>;
  }): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      const text = strings.reduce(
        (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ""),
        "",
      );
      const res = await exec.query<T>(text, values);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ): Promise<T[]> => {
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  const sql = wrapExec(pg);
  const withTx = <T>(cb: (tx: Sql) => Promise<T>) =>
    pg.transaction((tx) => cb(wrapExec(tx)));

  return { pg, sql, withTx };
}

function createMediaTestRedisMock(): {
  redis: TursoSyncRedisLike & RedisEvalClient;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const bumpGen = (key: string): number => {
    const next = (Number(store.get(key) ?? "0") || 0) + 1;
    store.set(key, String(next));
    return next;
  };

  const redis: TursoSyncRedisLike & RedisEvalClient = {
    async set(key, value, opts) {
      if (opts?.nx && store.has(key)) return null;
      store.set(key, value);
      return "OK";
    },
    async get(key) {
      return store.get(key) ?? null;
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
    async eval<TArgs extends unknown[], TData = unknown>(
      script: string,
      keys: string[],
      args: TArgs,
    ): Promise<TData> {
      const strArgs = (args ?? []).map((a) => String(a));
      if (keys.length === 1 && keys[0] === TURSO_SYNC_LOCK_KEY && script.includes("EXPIRE")) {
        return (store.get(keys[0]) === strArgs[0] ? 1 : 0) as TData;
      }
      if (keys.length === 1 && keys[0] === TURSO_SYNC_LOCK_KEY && script.includes('redis.call("DEL"')) {
        if (store.get(keys[0]) === strArgs[0]) {
          store.delete(keys[0]);
          return 1 as TData;
        }
        return 0 as TData;
      }
      if (script.includes("tonumber(ARGV[1])") && script.includes('redis.call("DEL"')) {
        const n = Number(strArgs[0] ?? "0") || 0;
        for (let i = 0; i < Math.min(n, keys.length); i += 1) bumpGen(keys[i]);
        for (let i = n; i < keys.length; i += 1) store.delete(keys[i]);
        return n as TData;
      }
      if (script.includes('redis.call("INCR", KEYS[1])') && script.includes('redis.call("DEL", KEYS[2])')) {
        const next = bumpGen(keys[0]);
        if (keys[1]) store.delete(keys[1]);
        return `:${next}` as TData;
      }
      if (script.includes('redis.call("INCR", KEYS[1])')) {
        return `:${bumpGen(keys[0])}` as TData;
      }
      return 0 as TData;
    },
  };

  return { redis, store };
}

async function seedAnimeInPg(
  sql: Sql,
  params: {
    id: string;
    anilistId?: number | null;
    title: string;
    cover: string | null;
    banner: string | null;
    manualFields?: string[];
    updatedAt?: string;
    archivedAt?: string | null;
    hidden?: boolean;
  },
) {
  const ts = params.updatedAt ?? "2026-06-01T10:00:00.000Z";
  await sql.query(
    `INSERT INTO "catalog_anime" (
      "id", "title", "anilistId", "titleRomaji", "titleEnglish", "cover", "banner",
      "synopsis", "format", "status", "episodesCount", "year", "season", "genres",
      "title_norm", "search_blob", "hidden", "archived_at", "country_of_origin",
      "manual_fields", "createdAt", "updatedAt"
    ) VALUES (
      $1, $2, $3, $2, $2, $4, $5,
      'Sinopse', 'TV', 'RELEASING', 12, 2026, 'SPRING', ARRAY['Action']::text[],
      $6, $6, $7, $8::timestamptz, 'JP',
      $9::text[], $10::timestamptz, $10::timestamptz
    );`,
    [
      params.id,
      params.title,
      params.anilistId ?? null,
      params.cover,
      params.banner,
      params.title.toLowerCase(),
      Boolean(params.hidden),
      params.archivedAt ?? null,
      params.manualFields ?? [],
      ts,
    ],
  );
}

afterEach(async () => {
  resetTursoCatalogClientForTests();
  resetTursoCatalogReadinessCacheForTests();
  while (openTursoClients.length > 0) {
    const c = openTursoClients.pop();
    try {
      c?.close();
    } catch {
      // ignore
    }
  }
  while (openPgInstances.length > 0) {
    const pg = openPgInstances.pop();
    try {
      await pg?.close();
    } catch {
      // ignore
    }
  }
});

describe("Sincronização de mídia Neon -> Turso (banner, cover e manual_fields)", () => {
  it("1. normalizeManualFieldsSet e resolveSyncedCatalogMediaField aplicam regras corretas para manual_fields e proteção contra externos", () => {
    assert.deepEqual(
      Array.from(normalizeManualFieldsSet(["banner", "cover"])),
      ["banner", "cover"],
    );
    assert.deepEqual(
      Array.from(normalizeManualFieldsSet("{banner,title}")),
      ["banner", "title"],
    );
    assert.deepEqual(
      Array.from(normalizeManualFieldsSet('["cover","banner"]')),
      ["cover", "banner"],
    );
    assert.deepEqual(Array.from(normalizeManualFieldsSet(undefined)), []);

    const tmdbBanner = "https://image.tmdb.org/t/p/original/tmdb-banner.jpg";
    const anilistBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/209502.jpg";
    const anilistBannerV2 = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/209502-v2.jpg";
    const blobCover = "https://public.blob.vercel-storage.com/custom-cover.webp";
    const malCover = "https://cdn.myanimelist.net/images/anime/1/1000.jpg";

    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "banner",
        neonValue: tmdbBanner,
        tursoValue: anilistBanner,
        manualFields: new Set(["banner"]),
      }),
      tmdbBanner,
    );

    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "banner",
        neonValue: anilistBanner,
        tursoValue: tmdbBanner,
        manualFields: new Set(),
      }),
      tmdbBanner,
    );
    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "cover",
        neonValue: null,
        tursoValue: blobCover,
        manualFields: new Set(),
      }),
      blobCover,
    );

    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "banner",
        neonValue: anilistBannerV2,
        tursoValue: anilistBanner,
        manualFields: new Set(),
      }),
      anilistBannerV2,
    );
    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "cover",
        neonValue: malCover,
        tursoValue: null,
        manualFields: new Set(),
      }),
      malCover,
    );

    assert.equal(
      resolveSyncedCatalogMediaField({
        field: "banner",
        neonValue: null,
        tursoValue: tmdbBanner,
        manualFields: new Set(["banner"]),
      }),
      null,
    );
  });

  it("2. Caso real anilist-209502 + outros animes: banner TMDB e cover personalizado com manual_fields sincronizam ao Turso no save e via recovery", async () => {
    const { sql, withTx } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createMediaTestRedisMock();

    const oldAnilistBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/209502-old.jpg";
    const oldAnilistCover = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/209502-old.jpg";
    const tmdbBanner = "https://image.tmdb.org/t/p/original/209502-tmdb-banner.jpg";
    const customCover = "https://public.blob.vercel-storage.com/animes/custom-999-cover.jpg";

    await seedAnimeInPg(sql, {
      id: "anilist-209502",
      anilistId: 209502,
      title: "Anime 209502",
      cover: oldAnilistCover,
      banner: oldAnilistBanner,
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    await seedAnimeInPg(sql, {
      id: "anilist-999001",
      anilistId: 999001,
      title: "Outro Anime",
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/999001.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/999001.jpg",
      updatedAt: "2026-06-02T10:00:00.000Z",
    });

    const initial = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(initial.ok, true);

    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-209502",
        title: "Anime 209502",
        status: "RELEASING",
        anilistId: 209502,
        banner: tmdbBanner,
        bannerExplicitlyEdited: true,
      },
      { redisOverride: redis, withTransactionOverride: withTx },
    );
    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-999001",
        title: "Outro Anime",
        status: "RELEASING",
        anilistId: 999001,
        cover: customCover,
        coverExplicitlyEdited: true,
      },
      { redisOverride: redis, withTransactionOverride: withTx },
    );

    const outcome = await triggerReliableTursoCatalogSync({
      trigger: "admin_anime_post",
      animeIds: ["anilist-209502", "anilist-999001"],
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
      },
    });
    assert.equal(outcome.synced, true);

    const anime209502 = await buildTursoLocalAnimeById("anilist-209502", {
      clientOverride: tursoClient,
    });
    assert.equal(anime209502?.banner, tmdbBanner);
    assert.equal(anime209502?.cover, oldAnilistCover);

    const anime999001 = await buildTursoLocalAnimeById("anilist-999001", {
      clientOverride: tursoClient,
    });
    assert.equal(anime999001?.cover, customCover);

    const cols = await tursoClient.execute(`PRAGMA table_info("catalog_anime")`);
    assert.equal(
      cols.rows.some((r) => (r as Record<string, unknown>).name === "manual_fields"),
      false,
    );

    const rerun = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(rerun.ok, true);
    assert.equal(rerun.inserted, 0);
    assert.equal(rerun.updated, 0);
  });

  it("3. Sincroniza anilist-209502 via animeIds direcionado E via reconciliação mesmo quando o cursor incremental já está adiantado", async () => {
    const { sql } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createMediaTestRedisMock();

    const oldBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/209502-old.jpg";
    const tmdbBanner = "https://image.tmdb.org/t/p/original/209502-tmdb.jpg";

    await seedAnimeInPg(sql, {
      id: "anilist-209502",
      anilistId: 209502,
      title: "Anime 209502",
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/209502.jpg",
      banner: oldBanner,
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    await seedAnimeInPg(sql, {
      id: "anilist-later",
      anilistId: 300001,
      title: "Anime Posterior",
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/300001.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/300001.jpg",
      updatedAt: "2026-06-10T10:00:00.000Z",
    });

    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    await sql.query(
      `UPDATE "catalog_anime"
       SET "banner" = $2,
           "manual_fields" = $3::text[]
       WHERE "id" = $1;`,
      ["anilist-209502", tmdbBanner, ["banner"]],
    );

    const targetedRes = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
      reconcileUpdates: false,
      reconcileDeletes: false,
      deleteHints: { animeIds: ["anilist-209502"] },
    });
    assert.equal(targetedRes.ok, true);
    assert.equal(targetedRes.updated, 1);

    const afterTargeted = await buildTursoLocalAnimeById("anilist-209502", {
      clientOverride: tursoClient,
    });
    assert.equal(afterTargeted?.banner, tmdbBanner);

    await tursoClient.execute({
      sql: `UPDATE "catalog_anime" SET "banner" = ? WHERE "id" = ?`,
      args: [oldBanner, "anilist-209502"],
    });

    const reconciledRes = await runTursoCatalogRecoverySync({
      force: true,
      syncOptions: {
        allowExecutionForTest: true,
        clientOverride: tursoClient,
        neonSql: sql,
        redisClient: redis,
        cacheInvalidationRedisOverride: redis,
      },
    });
    assert.equal(reconciledRes.ok, true);
    assert.equal(reconciledRes.result?.entities.catalog_anime.updated, 1);

    const afterReconcile = await buildTursoLocalAnimeById("anilist-209502", {
      clientOverride: tursoClient,
    });
    assert.equal(afterReconcile?.banner, tmdbBanner);
  });

  it("4. Preserva banner e cover personalizados no Turso contra sobrescrita externa e permite atualização normal de mídia não personalizada", async () => {
    const { sql } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createMediaTestRedisMock();

    const customBanner = "https://image.tmdb.org/t/p/original/custom-hero.jpg";
    const customCover = "https://public.blob.vercel-storage.com/custom-poster.jpg";
    const externalAnilistBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/111.jpg";
    const externalAnilistCoverV1 = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/111-v1.jpg";
    const externalAnilistCoverV2 = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/111-v2.jpg";

    await seedAnimeInPg(sql, {
      id: "anime-protected",
      anilistId: 111001,
      title: "Protected Media",
      cover: customCover,
      banner: customBanner,
      manualFields: ["cover", "banner"],
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    await seedAnimeInPg(sql, {
      id: "anime-regular",
      anilistId: 111002,
      title: "Regular Media",
      cover: externalAnilistCoverV1,
      banner: externalAnilistBanner,
      manualFields: [],
      updatedAt: "2026-06-01T11:00:00.000Z",
    });

    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    await sql.query(
      `UPDATE "catalog_anime"
       SET "cover" = $2,
           "banner" = $3,
           "manual_fields" = '{}'::text[],
           "score" = 94,
           "updatedAt" = '2026-06-02T10:00:00.000Z'::timestamptz
       WHERE "id" = $1;`,
      ["anime-protected", externalAnilistCoverV2, externalAnilistBanner],
    );
    await sql.query(
      `UPDATE "catalog_anime"
       SET "cover" = $2,
           "updatedAt" = '2026-06-02T11:00:00.000Z'::timestamptz
       WHERE "id" = $1;`,
      ["anime-regular", externalAnilistCoverV2],
    );

    const delta = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });
    assert.equal(delta.ok, true);

    const protectedAfter = await buildTursoLocalAnimeById("anime-protected", {
      clientOverride: tursoClient,
    });
    assert.equal(protectedAfter?.cover, customCover);
    assert.equal(protectedAfter?.banner, customBanner);
    assert.equal(protectedAfter?.score, 94);

    const regularAfter = await buildTursoLocalAnimeById("anime-regular", {
      clientOverride: tursoClient,
    });
    assert.equal(regularAfter?.cover, externalAnilistCoverV2);
    assert.equal(regularAfter?.banner, externalAnilistBanner);
  });

  it("5. Colisão de anilistId entre registro arquivado no Turso e anilist-209502 não bloqueia sincronização do banner personalizado", async () => {
    const { sql } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createMediaTestRedisMock();

    const tmdbBanner = "https://image.tmdb.org/t/p/original/209502-conflict-free.jpg";

    await seedAnimeInPg(sql, {
      id: "legacy-archived-209502",
      anilistId: 209502,
      title: "Archived Clone",
      cover: null,
      banner: null,
      archivedAt: "2026-06-01T09:00:00.000Z",
      hidden: true,
      updatedAt: "2026-06-01T10:00:00.000Z",
    });

    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
    });

    await sql.query(
      `UPDATE "catalog_anime" SET "anilistId" = NULL WHERE "id" = 'legacy-archived-209502';`,
    );
    await seedAnimeInPg(sql, {
      id: "anilist-209502",
      anilistId: 209502,
      title: "Anime 209502 Ativo",
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/209502.jpg",
      banner: tmdbBanner,
      manualFields: ["banner"],
      updatedAt: "2026-06-02T10:00:00.000Z",
    });

    const syncRes = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
      deleteHints: { animeIds: ["anilist-209502"] },
    });
    assert.equal(syncRes.ok, true);

    const activeAfter = await buildTursoLocalAnimeById("anilist-209502", {
      clientOverride: tursoClient,
    });
    assert.equal(activeAfter?.banner, tmdbBanner);
    assert.equal(activeAfter?.anilistId, 209502);
  });

  it("6. Cursor incremental preserva precisão de microssegundos em lote com timestamps sub-milissegundo idênticos", async () => {
    const { sql } = await createMemoryNeonPg();
    const tursoClient = createMemoryTursoClient();
    const { redis } = createMediaTestRedisMock();

    const sharedMicrosTs = "2026-06-01T10:00:00.654321Z";
    await seedAnimeInPg(sql, {
      id: "micro-1",
      anilistId: 800001,
      title: "Micro 1",
      cover: null,
      banner: "https://image.tmdb.org/t/p/original/m1.jpg",
      manualFields: ["banner"],
      updatedAt: sharedMicrosTs,
    });
    await seedAnimeInPg(sql, {
      id: "micro-2",
      anilistId: 800002,
      title: "Micro 2",
      cover: null,
      banner: "https://image.tmdb.org/t/p/original/m2.jpg",
      manualFields: ["banner"],
      updatedAt: sharedMicrosTs,
    });
    await seedAnimeInPg(sql, {
      id: "micro-3",
      anilistId: 800003,
      title: "Micro 3",
      cover: null,
      banner: "https://image.tmdb.org/t/p/original/m3.jpg",
      manualFields: ["banner"],
      updatedAt: sharedMicrosTs,
    });

    const res = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql,
      redisClient: redis,
      cacheInvalidationRedisOverride: redis,
      entities: ["catalog_anime"],
      batchSize: 1,
      maxBatches: 10,
      reconcileDeletes: false,
    });

    assert.equal(res.ok, true);
    assert.equal(res.inserted, 3);
    assert.equal(res.skipped, 0);
    assert.equal(res.hasMorePending, false);
    assert.equal(res.entities.catalog_anime.batchesProcessed, 3);

    for (const [id, expectedBanner] of [
      ["micro-1", "https://image.tmdb.org/t/p/original/m1.jpg"],
      ["micro-2", "https://image.tmdb.org/t/p/original/m2.jpg"],
      ["micro-3", "https://image.tmdb.org/t/p/original/m3.jpg"],
    ]) {
      const item = await buildTursoLocalAnimeById(id, {
        clientOverride: tursoClient,
      });
      assert.equal(item?.banner, expectedBanner);
    }
  });
});
