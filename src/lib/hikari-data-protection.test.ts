import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildResolvedSeasons,
  consolidateCatalogEpisodesResults,
  mergeAdminEpisodesWithServer,
  type CatalogEpisodesResult,
} from "./catalog-episodes";
import {
  persistEpisode,
  readOutbox,
  writeOutbox,
  type OutboxOperation,
  type PersistEpisodeResult,
} from "./episode-writer";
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
      assert.equal(ops[0]?.status, "conflict");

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

  it("8. QuickPlayerUpdate persiste no servidor e reporta estados synced, pending e error", async () => {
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
        persistEpisodeImpl: async (): Promise<PersistEpisodeResult> => ({
          confirmed: true,
          queued: false,
          status: "synced",
        }),
      },
    );
    assert.equal(synced.ok, true);
    assert.equal(synced.syncStatus.state, "synced");
    assert.equal(
      upsertCalls[0]?.seasons[0]?.episodes[0]?.videoUrl2,
      "https://cdn.example.com/new-p2.mp4",
    );

    const pendingAuth = await saveQuickPlayerEpisodeUpdate(
      {
        currentAnime: anime,
        selectedSeasonId: "s1",
        selectedEpisodeId: "ep-q1",
        playerConfig: { id: 2, key: "videoUrl2", label: "Player 2" },
        safeDurableUrl: "https://cdn.example.com/new-p2.mp4",
      },
      {
        upsertAnime: () => {},
        persistEpisodeImpl: async (): Promise<PersistEpisodeResult> => ({
          confirmed: false,
          queued: true,
          status: "conflict",
          errorCategory: "auth",
          error: "Sessão expirada",
        }),
      },
    );
    assert.equal(pendingAuth.ok, false);
    assert.equal(pendingAuth.syncStatus.state, "pending");
    assert.match(pendingAuth.syncStatus.message, /401\/403/);

    const err = await saveQuickPlayerEpisodeUpdate(
      {
        currentAnime: anime,
        selectedSeasonId: "s1",
        selectedEpisodeId: "ep-q1",
        playerConfig: { id: 2, key: "videoUrl2", label: "Player 2" },
        safeDurableUrl: "https://cdn.example.com/new-p2.mp4",
      },
      {
        upsertAnime: () => {},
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
});
