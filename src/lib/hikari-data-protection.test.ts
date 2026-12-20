import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildResolvedSeasons,
  consolidateCatalogEpisodesResults,
  mergeAdminEpisodesWithServer,
  type CatalogEpisodesResult,
} from "./catalog-episodes";
import {
  enqueue,
  episodePostSchema,
  flushOutbox,
  persistEpisode,
  persistEpisodeDelete,
  readOutbox,
  writeOutbox,
  type OutboxOperation,
  type PersistEpisodeResult,
} from "./episode-writer";
import {
  readTombstoneRecords,
} from "./catalog-storage";
import {
  createHikariPlayerThumbnailManager,
  type HikariPlayerThumbStatusEntry,
} from "./hikari-player-thumbnail";
import {
  reconcileDirtyEpisodeIdsAfterFormPopulation,
  type ServerEpisodeSnapshot,
} from "./opening-admin-state";
import { mergeSeasonsWithRemoteForAdmin } from "./overlay";
import { saveQuickPlayerEpisodeUpdate } from "../components/admin/QuickPlayerUpdate";
import type { LocalAnime, Season } from "./types";

function installMemoryWindowStorage() {
  const data = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    localStorage: storage,
    sessionStorage: storage,
    dispatchEvent: () => true,
  };
  return {
    storage,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

describe("Hikari Principal — Proteção de Episódios, Hikari Player IDs e Thumbnails", () => {
  it("1. Bloqueia hikariPlayerEpisodeId inválido mesmo com URL válida em Player 1–5", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await persistEpisode("anime-invalid-id", 1, {
        id: "ep-invalid-1",
        number: 1,
        title: "Ep 1",
        videoUrl: "https://cdn.example.com/ep1.mp4",
        hikariPlayerEpisodeId: "https://player.hikari.invalid/watch/123",
        published: true,
      });

      assert.equal(res.confirmed, false);
      assert.equal(res.queued, false);
      assert.equal(res.status, "conflict");
      assert.equal(res.errorCategory, "validation");
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("2. Diferencia campo omitido, preenchido e limpeza explícita de hikariPlayerEpisodeId", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    const captured: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/catalog-anime")) {
        return new Response(JSON.stringify({ animeId: "anime-hp-matrix" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.body) {
        captured.push(JSON.parse(String(init.body)));
      }
      return new Response(
        JSON.stringify({
          ok: true,
          id: "ep-hp-1",
          published: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      // Omitido
      await persistEpisode("anime-hp-matrix", 1, {
        id: "ep-hp-1",
        number: 1,
        title: "Ep 1",
        videoUrl: "https://cdn.example.com/ep1.mp4",
        published: true,
      });
      assert.equal(
        Object.prototype.hasOwnProperty.call(captured[0] ?? {}, "hikariPlayerEpisodeId"),
        false,
      );

      // Preenchido
      await persistEpisode("anime-hp-matrix", 1, {
        id: "ep-hp-1",
        number: 1,
        title: "Ep 1",
        videoUrl: "https://cdn.example.com/ep1.mp4",
        hikariPlayerEpisodeId: "9Z5APS7J8yJCrXLt064GB",
        published: true,
      });
      assert.equal(captured[1]?.hikariPlayerEpisodeId, "9Z5APS7J8yJCrXLt064GB");

      // Limpeza explícita
      await persistEpisode(
        "anime-hp-matrix",
        1,
        {
          id: "ep-hp-1",
          number: 1,
          title: "Ep 1",
          videoUrl: "https://cdn.example.com/ep1.mp4",
          published: true,
        },
        undefined,
        { clearHikariPlayerEpisodeId: true },
      );
      assert.equal(captured[2]?.hikariPlayerEpisodeId, null);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("3. Protege thumbnails: omite quando não alterada e preserva remota ao reabrir episódio publicado", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    const captured: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/catalog-anime")) {
        return new Response(JSON.stringify({ animeId: "anime-thumb-protect" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (init?.body) {
        captured.push(JSON.parse(String(init.body)));
      }
      return new Response(JSON.stringify({ ok: true, id: "ep-t1", published: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await persistEpisode(
        "anime-thumb-protect",
        1,
        {
          id: "ep-t1",
          number: 1,
          title: "Ep 1",
          thumbnail: undefined,
          videoUrl: "https://cdn.example.com/ep1.mp4",
          published: true,
        },
        undefined,
        { replaceThumbnail: false },
      );

      assert.equal(
        Object.prototype.hasOwnProperty.call(captured[0] ?? {}, "thumbnail"),
        false,
      );
      assert.equal(captured[0]?.replaceThumbnail, false);

      const localSeasons: Season[] = [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-t1",
              number: 1,
              title: "Ep 1",
              videoUrl: "https://cdn.example.com/ep1.mp4",
              published: true,
            },
          ],
        },
      ];
      const remoteSeasons: Season[] = [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-t1",
              number: 1,
              title: "Ep 1",
              thumbnail: "https://cdn.example.com/remote-thumb.jpg",
              videoUrl: "https://cdn.example.com/ep1.mp4",
              published: true,
            },
          ],
        },
      ];
      const merged = mergeSeasonsWithRemoteForAdmin(localSeasons, remoteSeasons);
      assert.equal(
        merged[0]?.episodes[0]?.thumbnail,
        "https://cdn.example.com/remote-thumb.jpg",
      );
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("4. Aguarda busca automática pendente de thumbnail e preserva URL anterior em falha", async () => {
    let currentThumb: string | undefined = "https://cdn.example.com/previous-thumb.jpg";
    const statuses: Array<HikariPlayerThumbStatusEntry | undefined> = [];
    let shouldFail = false;

    const manager = createHikariPlayerThumbnailManager({
      getCurrentEpisodeId: () => "9Z5APS7J8yJCrXLt064GB",
      getCurrentThumbnailState: () => ({ thumbnail: currentThumb, origin: "manual" }),
      onStatusChange: (_key, status) => {
        statuses.push(status);
      },
      onApplyPoster: (_key, posterUrl) => {
        currentThumb = posterUrl;
      },
      fetchImpl: (async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        if (shouldFail) {
          return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
        }
        return new Response(
          JSON.stringify({
            poster_url: "https://cdn.hikariplayer.test/posters/new-thumb.jpg",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch,
      allowReplacePendingId: true,
    });

    try {
      shouldFail = true;
      const lookupPromise = manager.lookup("ep-1", "9Z5APS7J8yJCrXLt064GB");
      assert.equal(manager.hasPending("ep-1"), true);
      await manager.waitForPending();
      await lookupPromise;
      assert.equal(manager.hasPending("ep-1"), false);
      assert.equal(currentThumb, "https://cdn.example.com/previous-thumb.jpg");
      assert.equal(statuses.at(-1)?.status, "error");
    } finally {
      manager.dispose();
    }
  });

  it("5. buildResolvedSeasons preserva episódios locais não sincronizados mesmo com episódios remotos e mantém precedência de Player 2", () => {
    const remote: CatalogEpisodesResult = {
      animeId: "anime-ao-no-haku",
      seasons: [{ animeId: "anime-ao-no-haku", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-1",
          animeId: "anime-ao-no-haku",
          seasonNumber: 1,
          number: 1,
          title: "Episódio 1",
          thumbnail: "https://cdn.example.com/ep1.jpg",
          duration: "24:00",
          synopsis: null,
          videoUrl: null,
          videoUrl2: "https://cdn.example.com/ep1-p2-canonical.mp4",
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };

    const localSeasons: Season[] = [
      {
        id: "s1",
        number: 1,
        title: "Temporada 1",
        episodes: [
          {
            id: "ep-1",
            number: 1,
            title: "Episódio 1",
            videoUrl: "https://cdn.example.com/ep1-p1-stale.mp4",
            audio: "sub",
            published: true,
          },
          {
            id: "ep-11-local",
            number: 11,
            title: "Episódio 11 Local",
            thumbnail: "https://cdn.example.com/ep11.jpg",
            hikariPlayerEpisodeId: "9Z5APS7J8yJCrXLt064GB",
            audio: "sub",
            published: false,
          },
        ],
      },
    ];

    const resolved = buildResolvedSeasons("anime-ao-no-haku", remote, localSeasons, {
      outbox: [],
      tombstones: [],
    });

    assert.equal(resolved[0]?.episodes.length, 2);
    const ep1 = resolved[0]?.episodes.find((e) => e.number === 1);
    const ep11 = resolved[0]?.episodes.find((e) => e.number === 11);
    assert.equal(ep1?.videoUrl, undefined);
    assert.equal(ep1?.videoUrl2, "https://cdn.example.com/ep1-p2-canonical.mp4");
    assert.equal(ep11?.id, "ep-11-local");
    assert.equal(ep11?.hikariPlayerEpisodeId, "9Z5APS7J8yJCrXLt064GB");
    assert.equal(ep11?.thumbnail, "https://cdn.example.com/ep11.jpg");
  });

  it("6. Preserva episódios Sub e Dub de mesmo número separadamente em todas as camadas de merge e dirty check", () => {
    const remote: CatalogEpisodesResult = {
      animeId: "anime-dual",
      seasons: [{ animeId: "anime-dual", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-1-sub",
          animeId: "anime-dual",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Legendado",
          thumbnail: "https://cdn.example.com/sub.jpg",
          duration: "24:00",
          synopsis: null,
          videoUrl: "https://cdn.example.com/sub.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "ep-1-dub",
          animeId: "anime-dual",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Dublado",
          thumbnail: "https://cdn.example.com/dub.jpg",
          duration: "24:00",
          synopsis: null,
          videoUrl: "https://cdn.example.com/dub.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "dub",
          published: true,
          publishedAt: "2026-01-02T00:00:00.000Z",
        },
      ],
    };

    const localSeasons: Season[] = [
      {
        id: "s1",
        number: 1,
        title: "Temporada 1",
        episodes: [
          {
            id: "ep-1-sub",
            number: 1,
            title: "Ep 1 Legendado",
            thumbnail: "https://cdn.example.com/sub.jpg",
            duration: "24:00",
            videoUrl: "https://cdn.example.com/sub.mp4",
            audio: "sub",
            published: true,
          },
          {
            id: "ep-1-dub",
            number: 1,
            title: "Ep 1 Dublado Editado",
            videoUrl: "https://cdn.example.com/dub.mp4",
            hikariPlayerEpisodeId: "hp_dub_1",
            audio: "dub",
            published: true,
          },
        ],
      },
    ];

    const resolved = buildResolvedSeasons("anime-dual", remote, localSeasons, {
      outbox: [],
      tombstones: [],
    });
    assert.equal(resolved[0]?.episodes.length, 2);
    assert.equal(resolved[0]?.episodes[0]?.id, "ep-1-sub");
    assert.equal(resolved[0]?.episodes[1]?.id, "ep-1-dub");

    const dirty = reconcileDirtyEpisodeIdsAfterFormPopulation(
      new Set(),
      localSeasons,
      remote.episodes,
    );
    assert.equal(dirty.has("ep-1-sub"), false);
    assert.equal(dirty.has("ep-1-dub"), true);

    const adminMerged = mergeAdminEpisodesWithServer({
      animeId: "anime-dual",
      localSeasons,
      serverResult: remote,
      outboxOps: [],
      dirtyEpisodeIds: dirty,
    });
    assert.equal(adminMerged.seasons[0]?.episodes.length, 2);
    assert.equal(
      adminMerged.seasons[0]?.episodes.find((e) => e.id === "ep-1-dub")?.hikariPlayerEpisodeId,
      "hp_dub_1",
    );

    const overlayMerged = mergeSeasonsWithRemoteForAdmin(localSeasons, resolved);
    assert.equal(overlayMerged[0]?.episodes.length, 2);
    assert.equal(overlayMerged[0]?.episodes[0]?.id, "ep-1-sub");
    assert.equal(overlayMerged[0]?.episodes[1]?.id, "ep-1-dub");
  });

  it("7. Outbox com aliasIds, preservação em erro 401/403 e detecção de sujeira em todos os campos editáveis", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/admin/catalog-anime")) {
        return new Response(JSON.stringify({ animeId: "canonical-anime-id" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: "Sessão expirada" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const authRes = await persistEpisode("local-alias-id", 1, {
        id: "ep-auth-1",
        number: 1,
        title: "Ep Auth",
        videoUrl: "https://cdn.example.com/auth.mp4",
        hikariPlayerEpisodeId: "hp_auth_1",
        published: true,
      });
      assert.equal(authRes.confirmed, false);
      assert.equal(authRes.queued, true);
      assert.equal(authRes.errorCategory, "auth");

      const ops = readOutbox();
      assert.equal(ops.length, 1);
      assert.equal(ops[0]?.status, "pending");
      assert.equal(ops[0]?.errorCategory, "auth");

      // aliasIds reconhece operação gravada sob ID antigo
      const aliasOps: OutboxOperation[] = [
        {
          id: "op-alias-1",
          type: "upsert",
          animeId: "legacy-anime-id",
          episodeId: "ep-alias-1",
          seasonNumber: 1,
          episodeNumber: 1,
          payload: {
            id: "ep-alias-1",
            animeId: "legacy-anime-id",
            seasonNumber: 1,
            number: 1,
            title: "Ep Local Alias",
            hikariPlayerEpisodeId: "hp_unsynced_alias",
          },
          createdAt: Date.now(),
          attempts: 1,
          status: "pending",
        },
      ];
      writeOutbox(aliasOps);

      const mergedWithAlias = mergeAdminEpisodesWithServer({
        animeId: "canonical-anime-id",
        aliasIds: ["legacy-anime-id"],
        localSeasons: [
          {
            id: "s1",
            number: 1,
            title: "Temporada 1",
            episodes: [
              {
                id: "ep-alias-1",
                number: 1,
                title: "Ep Local Alias",
                hikariPlayerEpisodeId: "hp_unsynced_alias",
                published: true,
              },
            ],
          },
        ],
        serverResult: {
          animeId: "canonical-anime-id",
          seasons: [{ animeId: "canonical-anime-id", number: 1, title: "Temporada 1", position: 1 }],
          episodes: [
            {
              id: "ep-alias-1",
              animeId: "canonical-anime-id",
              seasonNumber: 1,
              number: 1,
              title: "Ep Remoto Antigo",
              thumbnail: null,
              duration: null,
              synopsis: null,
              videoUrl: null,
              videoUrl2: null,
              videoUrl3: null,
              videoUrl4: null,
              videoUrl5: null,
              hikariPlayerEpisodeId: null,
              audio: "sub",
              published: true,
              publishedAt: null,
            },
          ],
        },
        outboxOps: aliasOps,
      });

      assert.equal(
        mergedWithAlias.seasons[0]?.episodes[0]?.hikariPlayerEpisodeId,
        "hp_unsynced_alias",
      );
      assert.equal(mergedWithAlias.preservedPendingCount, 1);

      const serverSnapshot: ServerEpisodeSnapshot[] = [
        {
          id: "ep-dirty-check",
          seasonNumber: 1,
          number: 1,
          title: "Título Original",
          synopsis: "Sinopse",
          duration: "24:00",
          thumbnail: "https://cdn.example.com/t.jpg",
          videoUrl: "https://cdn.example.com/1.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          hikariPlayerEpisodeId: "hp_1",
          audio: "sub",
          published: true,
        },
      ];

      const dirtyAfterTitleChange = reconcileDirtyEpisodeIdsAfterFormPopulation(
        new Set(),
        [
          {
            id: "s1",
            number: 1,
            title: "T1",
            episodes: [
              {
                id: "ep-dirty-check",
                number: 1,
                title: "Título Editado",
                synopsis: "Sinopse",
                duration: "24:00",
                thumbnail: "https://cdn.example.com/t.jpg",
                videoUrl: "https://cdn.example.com/1.mp4",
                hikariPlayerEpisodeId: "hp_1",
                audio: "sub",
                published: true,
              },
            ],
          },
        ],
        serverSnapshot,
      );
      assert.equal(dirtyAfterTitleChange.has("ep-dirty-check"), true);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("8. QuickPlayerUpdate envia animeTitle string válido no Zod e não altera estado local em erro de validação", async () => {
    const anime: LocalAnime = {
      id: "anime-quick",
      titleRomaji: "Quick Test",
      titleEnglish: "Quick Test",
      titleNative: "",
      synopsis: "",
      cover: "",
      banner: "",
      genres: [],
      status: "RELEASING",
      format: "TV",
      year: 2026,
      season: "SPRING",
      episodesCount: 1,
      hidden: false,
      score: null,
      trailerId: null,
      seasons: [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-q1",
              number: 1,
              title: "Ep 1",
              videoUrl: "https://cdn.example.com/old.mp4",
              published: true,
            },
          ],
        },
      ],
      updatedAt: Date.now(),
    };

    const upsertCalls: LocalAnime[] = [];
    let capturedAnimeTitle: unknown = undefined;
    let parsedPayloadOk = false;
    const synced = await saveQuickPlayerEpisodeUpdate(
      {
        currentAnime: anime,
        selectedSeasonId: "s1",
        selectedEpisodeId: "ep-q1",
        playerConfig: { id: 2, key: "videoUrl2", label: "Player 2" },
        safeDurableUrl: "https://cdn.example.com/new-p2.mp4",
      },
      {
        upsertAnime: (a) => upsertCalls.push(a),
        persistEpisodeImpl: async (
          animeId,
          seasonNumber,
          episode,
          animeTitle,
        ): Promise<PersistEpisodeResult> => {
          capturedAnimeTitle = animeTitle;
          const parsed = episodePostSchema.safeParse({
            id: episode.id,
            animeId,
            seasonNumber,
            number: episode.number,
            title: episode.title,
            videoUrl: episode.videoUrl,
            videoUrl2: episode.videoUrl2,
            published: Boolean(episode.published),
            animeTitle,
          });
          parsedPayloadOk = parsed.success;
          return {
            confirmed: true,
            queued: false,
            status: "synced",
          };
        },
      },
    );
    assert.equal(typeof capturedAnimeTitle, "string");
    assert.equal(capturedAnimeTitle, "Quick Test");
    assert.equal(parsedPayloadOk, true);
    assert.equal(synced.ok, true);
    assert.equal(synced.syncStatus.state, "synced");
    assert.equal(upsertCalls.length, 1);
    assert.equal(
      upsertCalls[0]?.seasons[0]?.episodes[0]?.videoUrl2,
      "https://cdn.example.com/new-p2.mp4",
    );

    const pendingUpserts: LocalAnime[] = [];
    const pendingAuth = await saveQuickPlayerEpisodeUpdate(
      {
        currentAnime: anime,
        selectedSeasonId: "s1",
        selectedEpisodeId: "ep-q1",
        playerConfig: { id: 2, key: "videoUrl2", label: "Player 2" },
        safeDurableUrl: "https://cdn.example.com/new-p2.mp4",
      },
      {
        upsertAnime: (a) => pendingUpserts.push(a),
        persistEpisodeImpl: async (): Promise<PersistEpisodeResult> => ({
          confirmed: false,
          queued: true,
          status: "pending",
          errorCategory: "auth",
          error: "Sessão expirada",
        }),
      },
    );
    assert.equal(pendingAuth.ok, false);
    assert.equal(pendingAuth.syncStatus.state, "pending");
    assert.equal(pendingUpserts.length, 1);
    assert.match(pendingAuth.syncStatus.message, /401\/403/);

    const errUpserts: LocalAnime[] = [];
    const err = await saveQuickPlayerEpisodeUpdate(
      {
        currentAnime: anime,
        selectedSeasonId: "s1",
        selectedEpisodeId: "ep-q1",
        playerConfig: { id: 2, key: "videoUrl2", label: "Player 2" },
        safeDurableUrl: "https://cdn.example.com/new-p2.mp4",
      },
      {
        upsertAnime: (a) => errUpserts.push(a),
        persistEpisodeImpl: async (): Promise<PersistEpisodeResult> => ({
          confirmed: false,
          queued: false,
          status: "conflict",
          errorCategory: "validation",
          error: "URL inválida",
        }),
      },
    );
    assert.equal(err.ok, false);
    assert.equal(err.syncStatus.state, "error");
    assert.equal(err.syncStatus.message, "URL inválida");
    assert.equal(errUpserts.length, 0);
  });

  it("9. consolidateCatalogEpisodesResults consolida todos os candidateIds sem parar no primeiro nem descartar conflitos", () => {
    const resPrimary: CatalogEpisodesResult = {
      animeId: "canonical-id",
      seasons: [{ animeId: "canonical-id", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-canon-1",
          animeId: "canonical-id",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Canônico",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: null,
        },
      ],
    };
    const resLegacy: CatalogEpisodesResult = {
      animeId: "legacy-id",
      seasons: [{ animeId: "legacy-id", number: 1, title: "T1 Legacy", position: 1 }],
      episodes: [
        {
          id: "ep-legacy-1-conflict",
          animeId: "legacy-id",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Legacy",
          thumbnail: "https://cdn.example.com/legacy-1.jpg",
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: null,
        },
        {
          id: "ep-legacy-2",
          animeId: "legacy-id",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2 Legacy",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: null,
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: null,
        },
      ],
    };

    const consolidated = consolidateCatalogEpisodesResults("canonical-id", [
      resPrimary,
      resLegacy,
    ]);
    assert.equal(consolidated.animeId, "canonical-id");
    assert.equal(consolidated.episodes.length, 3);
    assert.ok(consolidated.episodes.some((e) => e.id === "ep-canon-1"));
    assert.ok(consolidated.episodes.some((e) => e.id === "ep-legacy-1-conflict"));
    assert.ok(consolidated.episodes.some((e) => e.id === "ep-legacy-2"));
  });

  it("10. Outbox recupera 401/403 automaticamente via flushOutbox() sem reenviar conflito real ou validação", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    try {
      let mode: "401" | "403" | "409" | "400" | "200" = "401";
      const fetchedIds: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body?.id) fetchedIds.push(body.id);
        if (mode === "401") {
          return new Response(JSON.stringify({ error: "Não autenticado" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (mode === "403") {
          return new Response(JSON.stringify({ error: "Sem permissão" }), {
            status: 403,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (mode === "409") {
          return new Response(JSON.stringify({ error: "Conflito de slot" }), {
            status: 409,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (mode === "400") {
          return new Response(JSON.stringify({ error: "Payload inválido" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ok: true,
            episodeId: body?.id || "ep-auth",
            published: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      // 401 -> pending (auth) -> novo login -> flush -> confirmado
      mode = "401";
      const r401 = await persistEpisode("anime-auth", 1, {
        id: "ep-auth-401",
        number: 1,
        title: "Ep 1",
        videoUrl: "https://cdn.example.com/1.mp4",
        published: true,
      });
      assert.equal(r401.queued, true);
      assert.equal(r401.status, "pending");
      assert.equal(r401.errorCategory, "auth");

      // 403 -> pending (auth)
      mode = "403";
      const r403 = await persistEpisode("anime-auth", 1, {
        id: "ep-auth-403",
        number: 2,
        title: "Ep 2",
        videoUrl: "https://cdn.example.com/2.mp4",
        published: true,
      });
      assert.equal(r403.queued, true);
      assert.equal(r403.status, "pending");
      assert.equal(r403.errorCategory, "auth");

      // Conflito real (409) e validação (400) -> status conflict (não reenviados automaticamente)
      mode = "409";
      const r409 = await persistEpisode("anime-auth", 1, {
        id: "ep-conflict-409",
        number: 3,
        title: "Ep 3",
        videoUrl: "https://cdn.example.com/3.mp4",
        published: true,
      });
      assert.equal(r409.status, "conflict");

      mode = "400";
      const r400 = await persistEpisode("anime-auth", 1, {
        id: "ep-val-400",
        number: 4,
        title: "Ep 4",
        videoUrl: "https://cdn.example.com/4.mp4",
        published: true,
      });
      assert.equal(r400.status, "conflict");

      // Após novo login (200), flushOutbox() sem forceConflicts confirma apenas 401 e 403
      mode = "200";
      fetchedIds.length = 0;
      const flushed = await flushOutbox();
      assert.equal(flushed.processed, 2);
      assert.deepEqual(fetchedIds.sort(), ["ep-auth-401", "ep-auth-403"]);
      const remainingIds = readOutbox().map((o) => o.episodeId).sort();
      assert.deepEqual(remainingIds, ["ep-conflict-409", "ep-val-400"]);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("11. persistEpisodeDelete enfileira 401/403 sem duplicar DELETE, mantém tombstone e recupera no flushOutbox", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    try {
      let status = 401;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify(status === 200 ? { ok: true } : { error: "Sessão expirada" }), {
          status,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      const d1 = await persistEpisodeDelete("anime-del", 1, "ep-del-1", 5, "sub");
      const d2 = await persistEpisodeDelete("anime-del", 1, "ep-del-1", 5, "sub");
      assert.equal(d1.queued, true);
      assert.equal(d1.status, "pending");
      assert.equal(d1.errorCategory, "auth");
      assert.equal(d2.queued, true);
      assert.equal(readOutbox().filter((o) => o.type === "delete").length, 1);
      assert.ok(readTombstoneRecords().some((t) => t.id === "ep-del-1"));

      status = 403;
      const d3 = await persistEpisodeDelete("anime-del", 1, "ep-del-2", 6, "dub");
      assert.equal(d3.queued, true);
      assert.equal(d3.status, "pending");
      assert.equal(d3.errorCategory, "auth");
      assert.equal(readOutbox().filter((o) => o.type === "delete").length, 2);

      status = 200;
      const flushed = await flushOutbox();
      assert.equal(flushed.processed, 2);
      assert.equal(readOutbox().length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("12. Sub e Dub do mesmo número coexistem no outbox, confirmação é isolada por áudio e mantém compatibilidade legada", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    try {
      writeOutbox([
        {
          id: "legacy-sub-op",
          type: "upsert",
          animeId: "anime-audio",
          episodeId: "ep-legacy-sub",
          seasonNumber: 1,
          episodeNumber: 1,
          createdAt: Date.now() - 1000,
          attempts: 0,
          status: "pending",
          payload: {
            id: "ep-legacy-sub",
            animeId: "anime-audio",
            seasonNumber: 1,
            number: 1,
            title: "Legado sem áudio",
          },
        },
      ]);

      // Enfileirar Dub no mesmo número NÃO deve sobrescrever a operação legada (Sub)
      enqueue({
        type: "upsert",
        animeId: "anime-audio",
        episodeId: "ep-dub-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "dub",
        payload: {
          id: "ep-dub-1",
          animeId: "anime-audio",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Dub",
          audio: "dub",
        },
      });
      assert.equal(readOutbox().length, 2);

      // Enfileirar Sub explícito no mesmo número coalesçe com o registro legado sem áudio (não toca no Dub)
      enqueue({
        type: "upsert",
        animeId: "anime-audio",
        episodeId: "ep-sub-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-sub-1",
          animeId: "anime-audio",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Sub",
          audio: "sub",
        },
      });
      assert.equal(readOutbox().length, 2);
      assert.ok(readOutbox().some((o) => o.episodeId === "ep-dub-1" && o.audio === "dub"));
      assert.ok(readOutbox().some((o) => o.episodeId === "ep-sub-1" && o.audio === "sub"));

      // Confirmar Sub remove apenas Sub, preservando Dub
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ ok: true, episodeId: "ep-sub-1", audio: "sub", published: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      const subOk = await persistEpisode("anime-audio", 1, {
        id: "ep-sub-1",
        number: 1,
        title: "Ep 1 Sub",
        audio: "sub",
        videoUrl: "https://cdn.example.com/sub.mp4",
        published: true,
      });
      assert.equal(subOk.confirmed, true);
      assert.deepEqual(
        readOutbox().map((o) => o.episodeId),
        ["ep-dub-1"],
      );

      // Re-enfileirar Sub e confirmar Dub remove apenas Dub, preservando Sub
      enqueue({
        type: "upsert",
        animeId: "anime-audio",
        episodeId: "ep-sub-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-sub-1",
          animeId: "anime-audio",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Sub novo",
          audio: "sub",
        },
      });
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ ok: true, episodeId: "ep-dub-1", audio: "dub", published: true }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        )) as typeof fetch;
      const dubOk = await persistEpisode("anime-audio", 1, {
        id: "ep-dub-1",
        number: 1,
        title: "Ep 1 Dub",
        audio: "dub",
        videoUrl: "https://cdn.example.com/dub.mp4",
        published: true,
      });
      assert.equal(dubOk.confirmed, true);
      assert.deepEqual(
        readOutbox().map((o) => o.episodeId),
        ["ep-sub-1"],
      );
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("13. buildResolvedSeasons reconhece op.payload.animeId e overlay copia openingStartSeconds sem depender de openingEndSeconds", () => {
    const outbox: OutboxOperation[] = [
      {
        id: "alias-payload-op",
        type: "upsert",
        animeId: "legacy-alias-id",
        episodeId: "ep-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        status: "pending",
        createdAt: Date.now(),
        attempts: 0,
        payload: {
          id: "ep-1",
          animeId: "canonical-anime-id",
          seasonNumber: 1,
          number: 1,
          title: "Local Pendente",
          audio: "sub",
        },
      },
      {
        id: "other-anime-op",
        type: "upsert",
        animeId: "unrelated-anime",
        episodeId: "ep-other-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        status: "pending",
        createdAt: Date.now(),
        attempts: 0,
      },
    ];

    const resolved = buildResolvedSeasons(
      "canonical-anime-id",
      {
        animeId: "canonical-anime-id",
        seasons: [{ animeId: "canonical-anime-id", number: 1, title: "T1", position: 1 }],
        episodes: [
          {
            id: "ep-1",
            animeId: "canonical-anime-id",
            seasonNumber: 1,
            number: 1,
            title: "Remoto Antigo",
            thumbnail: null,
            duration: null,
            synopsis: null,
            videoUrl: null,
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            audio: "sub",
            published: true,
            publishedAt: null,
          },
        ],
      },
      [
        {
          id: "s1",
          number: 1,
          title: "T1",
          episodes: [
            {
              id: "ep-1",
              number: 1,
              title: "Local Pendente",
              audio: "sub",
              hikariPlayerEpisodeId: "hp_alias_keep",
              published: true,
            },
          ],
        },
      ],
      { outbox, tombstones: [] },
    );
    assert.equal(resolved[0]?.episodes[0]?.title, "Local Pendente");
    assert.equal(resolved[0]?.episodes[0]?.hikariPlayerEpisodeId, "hp_alias_keep");

    const mergedOverlay = mergeSeasonsWithRemoteForAdmin(
      [
        {
          id: "s1",
          number: 1,
          title: "T1",
          episodes: [
            {
              id: "ep-op-1",
              number: 1,
              title: "Ep 1",
              published: true,
            },
          ],
        },
      ],
      [
        {
          id: "s1",
          number: 1,
          title: "T1",
          episodes: [
            {
              id: "ep-op-1",
              number: 1,
              title: "Ep 1",
              openingStartSeconds: 85,
              openingEndSeconds: undefined,
              published: true,
            },
          ],
        },
      ],
    );
    assert.equal(mergedOverlay[0]?.episodes[0]?.openingStartSeconds, 85);
    assert.equal(mergedOverlay[0]?.episodes[0]?.openingEndSeconds, undefined);
  });

  it("14. Lookup de thumbnail ignora resposta antiga quando ID mais recente é informado e preserva thumbnail em falha", async () => {
    let liveId = "hp_old";
    const applied: Array<{ url: string; id: string }> = [];
    const statuses: Array<HikariPlayerThumbStatusEntry | undefined> = [];
    const resolvers = new Map<string, (res: Response) => void>();

    const mgr = createHikariPlayerThumbnailManager({
      allowReplacePendingId: true,
      getCurrentEpisodeId: () => liveId,
      getCurrentThumbnailState: () => ({
        thumbnail: "https://cdn.example.com/original.jpg",
        origin: "manual",
      }),
      onStatusChange: (_epId, status) => {
        statuses.push(status);
      },
      onApplyPoster: (_epId, posterUrl, appliedId) => {
        applied.push({ url: posterUrl, id: appliedId });
      },
      fetchImpl: (url) =>
        new Promise<Response>((resolve) => {
          resolvers.set(String(url), resolve);
        }),
    });

    const pOld = mgr.lookup("ep-race", "hp_old");
    liveId = "hp_new";
    const pNew = mgr.lookup("ep-race", "hp_new");

    resolvers.get("/api/admin/hikari-player-episode/hp_old")?.(
      new Response(JSON.stringify({ poster_url: "https://cdn.example.com/old.jpg" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    resolvers.get("/api/admin/hikari-player-episode/hp_new")?.(
      new Response(JSON.stringify({ error: "erro interno" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await Promise.all([pOld, pNew]);
    assert.equal(applied.length, 0);
    assert.equal(statuses[statuses.length - 1]?.status, "error");
    assert.equal(statuses[statuses.length - 1]?.episodeIdRequested, "hp_new");
  });
});
