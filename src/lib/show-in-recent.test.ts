import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { getSql } from "@/lib/db";
import {
  executeGetHomeRecentlyAdded,
  invalidateHomeRecentlyAddedCacheAsync,
  resetHomeRecentlyAddedTestState,
} from "@/lib/home-recently-added.server";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import { HOME_RECENTLY_ADDED_REDIS_KEY, type RedisEvalClient } from "@/lib/redis";

class MockShowInRecentRedis implements RedisEvalClient {
  store = new Map<string, string>();
  genStore = new Map<string, number>();

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    const valKey = keys[0];
    const genKey = keys[1];
    const curGen = String(this.genStore.get(genKey) ?? 0);
    const strArgs = (args ?? []).map((a) => String(a));

    if (script.includes("SET") || strArgs.length > 0) {
      this.store.set(valKey, strArgs[0] ?? "");
      return ["updated"] as TData;
    }
    const val = this.store.get(valKey);
    if (val) {
      return ["hit", `v1|${curGen}|0|${val}`] as TData;
    }
    return ["miss", `:${curGen}`] as TData;
  }

  async keys(pattern: string): Promise<string[]> {
    const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
    return Array.from(this.store.keys()).filter((k) =>
      pattern.endsWith("*") ? k.startsWith(prefix) : k === pattern,
    );
  }

  async del(...keys: string[]): Promise<number> {
    let removed = 0;
    for (const k of keys) {
      if (this.store.delete(k)) removed += 1;
    }
    return removed;
  }
}

describe("Hikari show_in_recent feature validation suite", () => {
  const runId = Date.now();
  const testAnimeIds: string[] = [];
  const testEpisodeIds: string[] = [];

  after(async () => {
    const sql = await getSql();
    if (testEpisodeIds.length > 0) {
      await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = ANY($1::text[]);`, [
        testEpisodeIds,
      ]);
    }
    if (testAnimeIds.length > 0) {
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [
        testAnimeIds,
      ]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [
        testAnimeIds,
      ]);
    }
  });

  beforeEach(() => {
    resetHomeRecentlyAddedTestState();
  });

  it("1. show_in_recent = true: anime appears in recently added", async () => {
    const sql = await getSql();
    const id = `rec-true-${runId}`;
    const epId = `ep-true-${runId}`;
    testAnimeIds.push(id);
    testEpisodeIds.push(epId);

    await executeAdminUpsertCatalogAnime({
      id,
      title: `Show In Recent True ${runId}`,
      anilistId: 990001,
      countryOfOrigin: "JP",
      showInRecent: true,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', 'https://cdn.example.com/true.mp4', true, CURRENT_TIMESTAMP);`,
      [epId, id],
    );

    const res = await executeGetHomeRecentlyAdded({ sqlOverride: sql, bypassCache: true });
    assert.equal(res.status, "success");
    assert.ok(res.items.some((a) => a.id === id), "Anime com showInRecent = true deve aparecer");
  });

  it("2. show_in_recent = false: anime does not appear in recently added", async () => {
    const sql = await getSql();
    const id = `rec-false-${runId}`;
    const epId = `ep-false-${runId}`;
    testAnimeIds.push(id);
    testEpisodeIds.push(epId);

    await executeAdminUpsertCatalogAnime({
      id,
      title: `Show In Recent False ${runId}`,
      anilistId: 990002,
      countryOfOrigin: "JP",
      showInRecent: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', 'https://cdn.example.com/false.mp4', true, CURRENT_TIMESTAMP);`,
      [epId, id],
    );

    const res = await executeGetHomeRecentlyAdded({ sqlOverride: sql, bypassCache: true });
    assert.equal(res.items.some((a) => a.id === id), false, "Anime com showInRecent = false NÃO deve aparecer");
  });

  it("3 & 4. Sincronização propaga show_in_recent (false e true) corretamente", async () => {
    const sql = await getSql();
    const id = `rec-sync-${runId}`;
    const epId = `ep-sync-${runId}`;
    testAnimeIds.push(id);
    testEpisodeIds.push(epId);

    // Initial upsert with showInRecent = false
    await executeAdminUpsertCatalogAnime({
      id,
      title: `Sync Test ${runId}`,
      anilistId: 990003,
      countryOfOrigin: "JP",
      showInRecent: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', 'https://cdn.example.com/sync.mp4', true, CURRENT_TIMESTAMP);`,
      [epId, id],
    );

    const rowBefore = await sql.query<{ show_in_recent: boolean }>(
      `SELECT "show_in_recent" FROM "catalog_anime" WHERE "id" = $1;`,
      [id],
    );
    assert.equal(rowBefore[0]?.show_in_recent, false);

    // Change from false to true in Neon
    await executeAdminUpsertCatalogAnime({
      id,
      title: `Sync Test ${runId}`,
      anilistId: 990003,
      countryOfOrigin: "JP",
      showInRecent: true,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });

    const rowAfter = await sql.query<{ show_in_recent: boolean }>(
      `SELECT "show_in_recent" FROM "catalog_anime" WHERE "id" = $1;`,
      [id],
    );
    assert.equal(rowAfter[0]?.show_in_recent, true);
  });

  it("5. Cache não devolve resultado antigo após invalidação administrativa", async () => {
    const mockRedis = new MockShowInRecentRedis();
    const sql = await getSql();
    const id = `rec-cache-${runId}`;
    const epId = `ep-cache-${runId}`;
    testAnimeIds.push(id);
    testEpisodeIds.push(epId);

    await executeAdminUpsertCatalogAnime({
      id,
      title: `Cache Test ${runId}`,
      anilistId: 990004,
      countryOfOrigin: "JP",
      showInRecent: true,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep 1', 'https://cdn.example.com/cache.mp4', true, CURRENT_TIMESTAMP);`,
      [epId, id],
    );

    const first = await executeGetHomeRecentlyAdded({ sqlOverride: sql, redisOverride: mockRedis });
    assert.equal(first.status, "success");

    // Hide the anime
    await executeAdminUpsertCatalogAnime({
      id,
      title: `Cache Test ${runId}`,
      anilistId: 990004,
      countryOfOrigin: "JP",
      showInRecent: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await invalidateHomeRecentlyAddedCacheAsync({ redisOverride: mockRedis });

    const second = await executeGetHomeRecentlyAdded({ sqlOverride: sql, redisOverride: mockRedis });
    assert.equal(second.items.some((a) => a.id === id), false, "Cache invalidado não deve retornar anime ocultado");
  });

  it("6. Visitantes anônimos recebem listagem estritamente filtrada (sem animes show_in_recent = false)", async () => {
    const sql = await getSql();
    const idHidden = `rec-anon-hidden-${runId}`;
    const idVisible = `rec-anon-visible-${runId}`;
    testAnimeIds.push(idHidden, idVisible);
    const epHid = `ep-anon-hid-${runId}`;
    const epVis = `ep-anon-vis-${runId}`;
    testEpisodeIds.push(epHid, epVis);

    await executeAdminUpsertCatalogAnime({
      id: idHidden,
      title: `Anon Hidden ${runId}`,
      anilistId: 990005,
      countryOfOrigin: "JP",
      showInRecent: false,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep', 'https://cdn.example.com/hid.mp4', true, CURRENT_TIMESTAMP);`,
      [epHid, idHidden],
    );

    await executeAdminUpsertCatalogAnime({
      id: idVisible,
      title: `Anon Visible ${runId}`,
      anilistId: 990006,
      countryOfOrigin: "JP",
      showInRecent: true,
      seasons: [{ number: 1, title: "Temporada 1" }],
    });
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "publishedAt")
       VALUES ($1, $2, 1, 1, 'Ep', 'https://cdn.example.com/vis.mp4', true, CURRENT_TIMESTAMP);`,
      [epVis, idVisible],
    );

    const res = await executeGetHomeRecentlyAdded({ sqlOverride: sql, bypassCache: true });
    assert.equal(res.items.some((a) => a.id === idHidden), false, "Visitante anônimo não recebe anime oculto");
    assert.equal(res.items.some((a) => a.id === idVisible), true, "Visitante anônimo recebe anime visível");
  });
});
