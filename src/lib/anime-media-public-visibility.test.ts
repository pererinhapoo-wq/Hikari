import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { getSql } from "@/lib/db";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import {
  applyDbCatalogOverlayToDetail,
  buildLocalAnimeFromDb,
  invalidateCatalogIndex,
} from "@/lib/catalog-server-overlay.server";
import {
  domainCaches,
  inspectCache,
  invalidateClientAnimeCaches,
  invalidateSelectiveCatalogCachesAsync,
  toCache,
} from "@/lib/api";
import {
  buildAdminCatalogAnimeSavePayload,
  mergeDetail,
  resolveAdminAnimeWithRemote,
  resolveAdminDisplayMedia,
  resolveInitialAdminDirtyMedia,
} from "@/lib/overlay";
import {
  clearSeasonBannerCache,
  hasAdminCustomBanner,
  resolveSeasonMobileBannerSync,
  selectViewportBanner,
} from "@/lib/season-banner";
import {
  BROWSE_GEN_KEY,
  CATALOG_INDEX_GEN_KEY,
  PUBLIC_VISIBILITY_GEN_KEY,
  SEARCH_PUBLIC_GEN_KEY,
  SITEMAP_GEN_KEY,
  resolveCatalogScopedRedisKey,
  type RedisEvalClient,
} from "@/lib/redis";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { buildTursoLocalAnimeById } from "@/lib/turso-catalog-read.server";
import { invalidateTursoCachesForSync } from "@/lib/turso-sync.server";
import type { Anime, LocalAnime } from "@/lib/types";

const DETAIL_ID_GEN_PREFIX = "hikari:catalog:detail:gen:id:v1:";
const SEARCH_REDIS_GEN_KEY = "hikari:catalog:search:gen:v1";

class MockDualScopeRedis implements RedisEvalClient {
  store = new Map<string, { value: string; ttlSec?: number }>();

  private getString(key: string): string | null {
    return this.store.get(key)?.value ?? null;
  }

  private bumpKey(key: string): number {
    const next = (Number(this.getString(key) ?? "0") || 0) + 1;
    this.store.set(key, { value: String(next) });
    return next;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const k of keys) {
      if (this.store.delete(k)) deleted += 1;
    }
    return deleted;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    const strArgs = (args ?? []).map((a) => String(a));

    if (script.includes("tonumber(ARGV[1])") && script.includes('redis.call("DEL"')) {
      const n = Number(strArgs[0] ?? 0) || 0;
      for (let i = 0; i < Math.min(n, keys.length); i += 1) {
        this.bumpKey(keys[i]);
      }
      for (let i = n; i < keys.length; i += 1) {
        this.store.delete(keys[i]);
      }
      return n as TData;
    }

    if (script.includes('redis.call("DEL", KEYS[2])')) {
      const next = this.bumpKey(keys[0]);
      if (keys[1]) this.store.delete(keys[1]);
      return `:${next}` as TData;
    }

    if (script.includes('redis.call("INCR", KEYS[1])')) {
      const next = this.bumpKey(keys[0]);
      return `:${next}` as TData;
    }

    if (script.includes('return {"hit", ":" .. v, ":" .. g}')) {
      const v = this.getString(keys[0]);
      const g = this.getString(keys[1]) ?? "0";
      if (v) return ["hit", `:${v}`, `:${g}`] as TData;
      return ["miss", `:${g}`, ...keys.slice(2).map((k) => `:${this.getString(k) ?? "0"}`)] as TData;
    }

    if (
      script.includes('redis.call("SET", KEYS[1], ARGV[1], "NX", "EX"') &&
      script.includes('locked and "acquired" or "busy"')
    ) {
      const lockKey = keys[0];
      if (this.store.has(lockKey)) {
        return ["busy", ...keys.slice(1).map((k) => `:${this.getString(k) ?? "0"}`)] as TData;
      }
      this.store.set(lockKey, { value: strArgs[0] ?? "1" });
      return ["acquired", ...keys.slice(1).map((k) => `:${this.getString(k) ?? "0"}`)] as TData;
    }

    if (script.includes('return {"released"}')) {
      this.store.delete(keys[0]);
      return ["released"] as TData;
    }

    return 0 as TData;
  }
}

function makeBaseLocalAnime(overrides: Partial<LocalAnime> = {}): LocalAnime {
  return {
    id: "local-vis-test-1",
    titleRomaji: "Anime Teste Visibilidade Pública",
    titleEnglish: "Public Visibility Test Anime",
    titleNative: "公開テスト",
    cover: "https://res.cloudinary.com/hikari/image/upload/v1/covers/custom-cover.jpg",
    banner: "https://res.cloudinary.com/hikari/image/upload/v1/banners/custom-banner.jpg",
    synopsis: "Sinopse de teste para validação de capa e banner públicos.",
    score: 92,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    hidden: false,
    showInRecent: true,
    seasons: [
      {
        id: "s-1",
        number: 1,
        title: "Temporada 1",
        episodes: [],
      },
    ],
    updatedAt: 1700000001000,
    ...overrides,
  };
}

function makeRemoteAnime(overrides: Partial<Anime> = {}): Anime {
  return {
    id: "990123",
    anilistId: 990123,
    malId: 770123,
    kitsuId: 550123,
    titles: {
      romaji: "Anime Remoto Teste",
      english: "Remote Test Anime",
      native: "リモート",
    },
    cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx990123-orig.jpg",
    banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/990123-orig.jpg",
    synopsis: "Sinopse remota.",
    score: 88,
    genres: ["Drama"],
    format: "TV",
    status: "FINISHED",
    episodesCount: 12,
    season: "WINTER",
    year: 2026,
    trailerId: null,
    source: "anilist",
    studios: [],
    streamingEpisodes: [],
    seasons: [
      {
        id: "s-1",
        number: 1,
        title: "Temporada 1",
        episodes: [],
      },
    ],
    recommendations: [],
    characters: [],
    staff: [],
    ...overrides,
  };
}

describe("Hikari Principal — Persistência Admin e Exibição Pública de Banner e Capa", () => {
  const createdAnimeIds: string[] = [];

  beforeEach(() => {
    clearSeasonBannerCache();
    domainCaches.get("detail")?.clear();
    invalidateCatalogIndex();
  });

  afterEach(async () => {
    clearSeasonBannerCache();
    domainCaches.get("detail")?.clear();
    invalidateCatalogIndex();
    const sql = await getSql();
    for (const id of createdAnimeIds.splice(0)) {
      await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1`, [id]);
      await sql.query(`DELETE FROM "catalog_anime_id_alias" WHERE "current_id" = $1 OR "old_id" = $1`, [id]);
      await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1`, [id]);
    }
  });

  it("1. Preserva coverExplicitlyEdited e bannerExplicitlyEdited na criação inicial local/dublada e edições pendentes", () => {
    const unsyncedLocal = makeBaseLocalAnime({
      id: "local-new-media-1",
      syncedAt: undefined,
      serverCatalogId: undefined,
    });
    const dirtyLocalOnly = resolveInitialAdminDirtyMedia({
      base: unsyncedLocal,
      storedMatch: unsyncedLocal,
      remote: null,
    });
    assert.deepEqual(dirtyLocalOnly, { cover: true, banner: true });

    const payloadLocalOnly = buildAdminCatalogAnimeSavePayload(
      unsyncedLocal,
      dirtyLocalOnly,
    );
    assert.equal(payloadLocalOnly.coverExplicitlyEdited, true);
    assert.equal(payloadLocalOnly.bannerExplicitlyEdited, true);
    assert.equal(payloadLocalOnly.cover, unsyncedLocal.cover);
    assert.equal(payloadLocalOnly.banner, unsyncedLocal.banner);

    // Clone dublado criado localmente usando metadata de anime remoto antes do 1º sync
    const dubbedClone = makeBaseLocalAnime({
      id: "local-dub-990123",
      duplicateOfId: "990123",
      anilistId: undefined,
      syncedAt: undefined,
      serverCatalogId: undefined,
      titleRomaji: "Anime Remoto Teste (Dublado)",
      cover: "https://res.cloudinary.com/hikari/image/upload/dub-cover.jpg",
      banner: "https://res.cloudinary.com/hikari/image/upload/dub-banner.jpg",
    });
    const remoteOriginal = makeRemoteAnime();
    const dirtyDubClone = resolveInitialAdminDirtyMedia({
      base: dubbedClone,
      storedMatch: dubbedClone,
      remote: remoteOriginal,
    });
    assert.deepEqual(dirtyDubClone, { cover: true, banner: true });

    // Registro já sincronizado e igual ao servidor não força envio desnecessário
    const syncedMatch = makeBaseLocalAnime({
      id: "990123",
      serverCatalogId: "990123",
      cover: remoteOriginal.cover,
      banner: remoteOriginal.banner,
      updatedAt: 1700000001000,
      syncedAt: 1700000001000,
    });
    const dirtySynced = resolveInitialAdminDirtyMedia({
      base: syncedMatch,
      storedMatch: syncedMatch,
      remote: remoteOriginal,
    });
    assert.deepEqual(dirtySynced, { cover: false, banner: false });
  });

  it("2. Admin cadastra e atualiza capa e banner no DB -> visitante sem autenticação vê as mesmas imagens (desktop e mobile)", async () => {
    const animeId = "local-pub-media-9001";
    createdAnimeIds.push(animeId);
    const redis = new MockDualScopeRedis();

    const firstCover = "https://res.cloudinary.com/hikari/image/upload/v1/anime-cover-1.jpg";
    const firstBanner = "https://res.cloudinary.com/hikari/image/upload/v1/anime-banner-1.jpg";

    const upsert1 = await executeAdminUpsertCatalogAnime(
      {
        id: animeId,
        titleRomaji: "Frieren Teste Público",
        titleEnglish: "Frieren Public Test",
        titleNative: "フリーレン",
        cover: firstCover,
        banner: firstBanner,
        coverExplicitlyEdited: true,
        bannerExplicitlyEdited: true,
        synopsis: "Teste de persistência pública",
        format: "TV",
        status: "RELEASING",
        episodesCount: 28,
        year: 2026,
        season: "WINTER",
        genres: ["Adventure", "Fantasy"],
        score: 93,
        hidden: false,
        showInRecent: true,
        seasons: [{ number: 1, title: "Temporada 1" }],
      },
      { redisOverride: redis },
    );

    assert.equal(upsert1.animeId, animeId);
    assert.equal(upsert1.cover, firstCover);
    assert.equal(upsert1.banner, firstBanner);

    // Visitante sem autenticação (sem Zustand/localStorage): consulta buildLocalAnimeFromDb
    const publicDetail1 = await buildLocalAnimeFromDb(animeId, { redisOverride: redis });
    assert.ok(publicDetail1);
    assert.equal(publicDetail1.cover, firstCover);
    assert.equal(publicDetail1.banner, firstBanner);
    assert.equal(publicDetail1.resolvedMobileBanner?.source, "admin");
    assert.equal(publicDetail1.resolvedMobileBanner?.url, firstBanner);

    // Sem localRecord (visitante anônimo), hasAdminCustomBanner retorna true
    assert.equal(hasAdminCustomBanner(undefined, publicDetail1), true);
    const visitorDesktop1 = selectViewportBanner({
      animeId,
      isMobileViewport: false,
      isAdminBanner: hasAdminCustomBanner(undefined, publicDetail1),
      baseSeasonBanner: publicDetail1.banner,
      mobileBannerState: null,
    });
    const visitorMobile1 = selectViewportBanner({
      animeId,
      isMobileViewport: true,
      isAdminBanner: hasAdminCustomBanner(undefined, publicDetail1),
      baseSeasonBanner: publicDetail1.banner,
      mobileBannerState: null,
    });
    assert.equal(visitorDesktop1.effectiveBannerUrl, firstBanner);
    assert.equal(visitorMobile1.effectiveBannerUrl, firstBanner);

    // Admin local vê exatamente as mesmas imagens
    const adminLocal = makeBaseLocalAnime({
      id: animeId,
      serverCatalogId: animeId,
      cover: firstCover,
      banner: firstBanner,
      syncedAt: upsert1.updatedAt,
      updatedAt: upsert1.updatedAt,
    });
    assert.equal(hasAdminCustomBanner(adminLocal, publicDetail1), true);
    const adminMerged = mergeDetail(publicDetail1, animeId, [adminLocal]);
    assert.equal(adminMerged?.cover, firstCover);
    assert.equal(adminMerged?.banner, firstBanner);

    // Admin altera capa e banner
    const updatedCover = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx990123-new.jpg";
    const updatedBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/990123-custom-season.jpg";

    const upsert2 = await executeAdminUpsertCatalogAnime(
      {
        id: animeId,
        titleRomaji: "Frieren Teste Público",
        titleEnglish: "Frieren Public Test",
        titleNative: "フリーレン",
        cover: updatedCover,
        banner: updatedBanner,
        coverExplicitlyEdited: true,
        bannerExplicitlyEdited: true,
        synopsis: "Teste de atualização pública",
        format: "TV",
        status: "RELEASING",
        episodesCount: 28,
        year: 2026,
        season: "WINTER",
        genres: ["Adventure", "Fantasy"],
        score: 94,
        hidden: false,
        showInRecent: true,
        seasons: [{ number: 1, title: "Temporada 1" }],
      },
      { redisOverride: redis },
    );
    assert.equal(upsert2.cover, updatedCover);
    assert.equal(upsert2.banner, updatedBanner);

    const publicDetail2 = await buildLocalAnimeFromDb(animeId, { redisOverride: redis });
    assert.ok(publicDetail2);
    assert.equal(publicDetail2.cover, updatedCover);
    assert.equal(publicDetail2.banner, updatedBanner);
    assert.equal(publicDetail2.resolvedMobileBanner?.source, "admin");
    assert.equal(publicDetail2.resolvedMobileBanner?.url, updatedBanner);
    assert.equal(hasAdminCustomBanner(undefined, publicDetail2), true);

    const resolvedAdminForm = resolveAdminAnimeWithRemote(adminLocal, publicDetail2);
    assert.equal(resolvedAdminForm?.cover, updatedCover);
    assert.equal(resolvedAdminForm?.banner, updatedBanner);
    const adminDisplay = resolveAdminDisplayMedia(
      resolvedAdminForm!,
      publicDetail2,
      null,
    );
    assert.equal(adminDisplay.cover, updatedCover);
    assert.equal(adminDisplay.desktopBanner, updatedBanner);
    assert.equal(adminDisplay.hasCustomDesktopBanner, true);
  });

  it("3. Overlay sobre anime externo AniList/MAL/Kitsu preserva banner admin mesmo quando nova URL é AniList/Kitsu CDN", async () => {
    const animeId = "990555";
    createdAnimeIds.push(animeId);
    const redis = new MockDualScopeRedis();

    const adminChosenCover = "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx990555-admin.jpg";
    const adminChosenBanner = "https://s4.anilist.co/file/anilistcdn/media/anime/banner/990555-admin-alt.jpg";

    await executeAdminUpsertCatalogAnime(
      {
        id: animeId,
        anilistId: 990555,
        malId: 770555,
        titleRomaji: "Overlay AniList CDN Admin Banner",
        cover: adminChosenCover,
        banner: adminChosenBanner,
        coverExplicitlyEdited: true,
        bannerExplicitlyEdited: true,
        format: "TV",
        status: "FINISHED",
        score: 90,
        hidden: false,
        seasons: [{ number: 1, title: "Temporada 1" }],
      },
      { redisOverride: redis },
    );

    const baseRemote = makeRemoteAnime({
      id: animeId,
      anilistId: 990555,
      malId: 770555,
      cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx990555-default.jpg",
      banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/990555-default.jpg",
    });

    const overlaidForVisitor = await applyDbCatalogOverlayToDetail(baseRemote, animeId, {
      redisOverride: redis,
    });
    assert.ok(overlaidForVisitor);
    assert.equal(overlaidForVisitor.cover, adminChosenCover);
    assert.equal(overlaidForVisitor.banner, adminChosenBanner);
    assert.equal(overlaidForVisitor.resolvedMobileBanner?.source, "admin");
    assert.equal(overlaidForVisitor.resolvedMobileBanner?.url, adminChosenBanner);
    assert.equal(hasAdminCustomBanner(undefined, overlaidForVisitor), true);

    const syncBannerResult = resolveSeasonMobileBannerSync(
      {
        animeId,
        anilistId: 990555,
        malId: 770555,
        currentBanner: overlaidForVisitor.banner,
        currentCover: overlaidForVisitor.cover,
        isAdminCustomBanner: hasAdminCustomBanner(undefined, overlaidForVisitor),
      },
      { skipClientCache: true },
    );
    assert.equal(syncBannerResult?.source, "admin");
    assert.equal(syncBannerResult?.url, adminChosenBanner);

    // Sem customização Admin, visitante comum NÃO recebe flag admin
    const plainRemote = makeRemoteAnime({ id: "990556", anilistId: 990556 });
    assert.equal(hasAdminCustomBanner(undefined, plainRemote), false);
  });

  it("4. Leitura Turso (buildTursoLocalAnimeById) e invalidação de cache limpam gerações Neon/Turso e caches de cliente", async () => {
    const client = createClient({ url: ":memory:" }) as unknown as Client;
    try {
      await ensureTursoCatalogSchema({ clientOverride: client });
      const nowIso = new Date().toISOString();
      const tursoBanner = "https://res.cloudinary.com/hikari/image/upload/turso-admin-banner.jpg";
      const tursoCover = "https://res.cloudinary.com/hikari/image/upload/turso-admin-cover.jpg";

      await client.execute({
        sql: `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "malId", "titleRomaji", "cover", "banner", "format", "status", "hidden", "createdAt", "updatedAt")
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        args: [
          "turso-anime-1",
          "Turso Teste",
          881234,
          771234,
          "Turso Teste",
          tursoCover,
          tursoBanner,
          "TV",
          "FINISHED",
          nowIso,
          nowIso,
        ],
      });

      const tursoDetail = await buildTursoLocalAnimeById("turso-anime-1", {
        clientOverride: client,
      });
      assert.ok(tursoDetail);
      assert.equal(tursoDetail.cover, tursoCover);
      assert.equal(tursoDetail.banner, tursoBanner);
      assert.equal(tursoDetail.resolvedMobileBanner?.source, "admin");
      assert.equal(tursoDetail.resolvedMobileBanner?.url, tursoBanner);
      assert.equal(hasAdminCustomBanner(undefined, tursoDetail), true);

      // Invalidação seletiva "catalog" deve incrementar gerações em AMBOS escopos (neon e turso)
      const redis = new MockDualScopeRedis();
      const catalogReport = await invalidateSelectiveCatalogCachesAsync(
        "catalog",
        "turso-anime-1",
        { anilistId: 881234, malId: 771234 },
        redis,
      );
      assert.equal(catalogReport.ok, true);
      assert.equal(redis.store.get(`${DETAIL_ID_GEN_PREFIX}turso-anime-1`)?.value, "1");
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}turso-anime-1`, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}881234`, "turso"))?.value,
        "1",
      );
      assert.equal(redis.store.get(CATALOG_INDEX_GEN_KEY)?.value, "1");
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(CATALOG_INDEX_GEN_KEY, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(SEARCH_REDIS_GEN_KEY, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(BROWSE_GEN_KEY, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(SEARCH_PUBLIC_GEN_KEY, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(SITEMAP_GEN_KEY, "turso"))?.value,
        "1",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(PUBLIC_VISIBILITY_GEN_KEY, "turso"))?.value,
        "1",
      );

      // Invalidação pós-sync Turso com detailExtraIds também incrementa geração de aliases externos
      const tursoSyncReport = await invalidateTursoCachesForSync({
        animeIds: ["turso-anime-1"],
        detailExtraIds: ["881234", "mal-771234"],
        animeDomainChanged: true,
        episodeDomainChanged: false,
        allowExecutionForTest: true,
        cacheInvalidationRedisOverride: redis,
      });
      assert.equal(tursoSyncReport.ok, true);
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}881234`, "turso"))?.value,
        "2",
      );
      assert.equal(
        redis.store.get(resolveCatalogScopedRedisKey(`${DETAIL_ID_GEN_PREFIX}mal-771234`, "turso"))?.value,
        "2",
      );

      // Invalidação de cache cliente (RAM detail + sessionStorage de banner sazonal)
      const storageMap = new Map<string, string>([
        ["hikari:season-banner:v7:881234:881234:771234:na:2026:TV:old", '{"url":"old","expiresAt":9999999999999}'],
        ["hikari:season-banner:v7:other:999:na:na:2026:TV:keep", '{"url":"keep","expiresAt":9999999999999}'],
      ]);
      const originalWindow = (globalThis as Record<string, unknown>).window;
      (globalThis as Record<string, unknown>).window = {
        sessionStorage: {
          get length() {
            return storageMap.size;
          },
          key(index: number) {
            return Array.from(storageMap.keys())[index] ?? null;
          },
          removeItem(key: string) {
            storageMap.delete(key);
          },
        },
      };
      try {
        toCache("detail:v7:881234", tursoDetail);
        toCache("detail:v7:other-anime", tursoDetail);
        invalidateClientAnimeCaches(["turso-anime-1", "881234", "mal-771234"]);
        assert.equal(inspectCache("detail:v7:881234").status, "miss");
        assert.equal(inspectCache("detail:v7:other-anime").status, "fresh");
        assert.equal(
          storageMap.has("hikari:season-banner:v7:881234:881234:771234:na:2026:TV:old"),
          false,
        );
        assert.equal(
          storageMap.has("hikari:season-banner:v7:other:999:na:na:2026:TV:keep"),
          true,
        );
      } finally {
        if (originalWindow === undefined) {
          delete (globalThis as Record<string, unknown>).window;
        } else {
          (globalThis as Record<string, unknown>).window = originalWindow;
        }
      }
    } finally {
      (client as unknown as { close?: () => void }).close?.();
    }
  });
});
