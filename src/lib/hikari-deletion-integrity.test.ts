import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildResolvedSeasons,
  mergeAdminEpisodesWithServer,
  type CatalogEpisodesResult,
} from "./catalog-episodes";
import {
  addTombstone,
  isEpisodeTombstoned,
  readTombstoneRecords,
} from "./catalog-storage";
import {
  dismissOutboxOperation,
  enqueue,
  flushOutbox,
  persistEpisodeDelete,
  readOutbox,
  writeOutbox,
} from "./episode-writer";
import { resolvePublicEpisodes } from "./published-episodes";
import type { LocalAnime } from "./types";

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

describe("Hikari Principal — Integridade de Exclusões, Tombstones, Outbox e Sub/Dub", () => {
  it("1. persistEpisodeDelete() com res.ok remove upsert pendente do mesmo episódio (mantendo tombstone e sem recriar no flushOutbox)", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    const calledOps: Array<{ method: string; url: string; body: string }> = [];

    globalThis.fetch = (async (input, init) => {
      calledOps.push({
        method: init?.method || "GET",
        url: String(input),
        body: String(init?.body || ""),
      });
      return new Response(JSON.stringify({ ok: true, found: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      enqueue({
        type: "upsert",
        animeId: "anime-1",
        episodeId: "ep-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-1",
          animeId: "anime-1",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 pendente",
          audio: "sub",
        },
      });
      assert.equal(readOutbox().length, 1);

      const delRes = await persistEpisodeDelete("anime-1", 1, "ep-1", 1, "sub");
      assert.equal(delRes.confirmed, true);
      assert.equal(delRes.status, "synced");
      assert.equal(readOutbox().length, 0);
      assert.ok(
        readTombstoneRecords().some(
          (t) => t.id === "ep-1" && t.animeId === "anime-1" && t.audio === "sub",
        ),
      );

      calledOps.length = 0;
      const flushed = await flushOutbox();
      assert.equal(flushed.processed, 0);
      assert.equal(calledOps.length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("2. persistEpisodeDelete() com res.ok e found: false também limpa upsert anterior no Outbox", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, found: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      enqueue({
        type: "upsert",
        animeId: "anime-idemp",
        episodeId: "ep-idemp-1",
        seasonNumber: 1,
        episodeNumber: 3,
        audio: "sub",
        payload: {
          id: "ep-idemp-1",
          animeId: "anime-idemp",
          seasonNumber: 1,
          number: 3,
          title: "Ep 3 nunca criado no DB",
          audio: "sub",
        },
      });
      assert.equal(readOutbox().length, 1);

      const delRes = await persistEpisodeDelete(
        "anime-idemp",
        1,
        "ep-idemp-1",
        3,
        "sub",
      );
      assert.equal(delRes.confirmed, true);
      assert.equal(readOutbox().length, 0);
      assert.ok(readTombstoneRecords().some((t) => t.id === "ep-idemp-1"));
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("3. Excluir episódio sub não remove upsert pendente de dub no mesmo (animeId, seasonNumber, episodeNumber)", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, found: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      enqueue({
        type: "upsert",
        animeId: "anime-dual",
        episodeId: "ep-dual-sub",
        seasonNumber: 1,
        episodeNumber: 2,
        audio: "sub",
        payload: {
          id: "ep-dual-sub",
          animeId: "anime-dual",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2 Sub",
          audio: "sub",
        },
      });
      enqueue({
        type: "upsert",
        animeId: "anime-dual",
        episodeId: "ep-dual-dub",
        seasonNumber: 1,
        episodeNumber: 2,
        audio: "dub",
        payload: {
          id: "ep-dual-dub",
          animeId: "anime-dual",
          seasonNumber: 1,
          number: 2,
          title: "Ep 2 Dub",
          audio: "dub",
        },
      });
      assert.equal(readOutbox().length, 2);

      const delRes = await persistEpisodeDelete(
        "anime-dual",
        1,
        "ep-dual-sub",
        2,
        "sub",
      );
      assert.equal(delRes.confirmed, true);

      const remaining = readOutbox();
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0]?.episodeId, "ep-dual-dub");
      assert.equal(remaining[0]?.audio, "dub");
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("4. Tombstone de episódio sub não oculta episódio dub (e vice-versa)", () => {
    const env = installMemoryWindowStorage();
    try {
      addTombstone("ep-shared-slot-sub", {
        animeId: "anime-tomb",
        seasonNumber: 1,
        episodeNumber: 4,
        audio: "sub",
      });
      const records = readTombstoneRecords();
      assert.equal(
        isEpisodeTombstoned(records, "anime-tomb", "ep-shared-slot-sub", 1, 4, "sub"),
        true,
      );
      assert.equal(
        isEpisodeTombstoned(records, "anime-tomb", "ep-shared-slot-dub", 1, 4, "dub"),
        false,
      );
      // Mesmo em cenário anômalo com ID compartilhado, Sub não oculta Dub
      assert.equal(
        isEpisodeTombstoned(records, "anime-tomb", "ep-shared-slot-sub", 1, 4, "dub"),
        false,
      );

      // Vice-versa: tombstone Dub não oculta Sub
      addTombstone("ep-slot5-dub", {
        animeId: "anime-tomb",
        seasonNumber: 1,
        episodeNumber: 5,
        audio: "dub",
      });
      const updatedRecords = readTombstoneRecords();
      assert.equal(
        isEpisodeTombstoned(updatedRecords, "anime-tomb", "ep-slot5-dub", 1, 5, "dub"),
        true,
      );
      assert.equal(
        isEpisodeTombstoned(updatedRecords, "anime-tomb", "ep-slot5-sub", 1, 5, "sub"),
        false,
      );
      assert.equal(
        isEpisodeTombstoned(updatedRecords, "anime-tomb", "ep-slot5-dub", 1, 5, "sub"),
        false,
      );
    } finally {
      env.restore();
    }
  });

  it("5. DELETE com fila cheia (enqueue() retornando null) não deixa tombstone órfão recém-criado", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Sessão expirada" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      const fullQueue = Array.from({ length: 40 }, (_, i) => ({
        id: `op-full-${i}`,
        type: "upsert" as const,
        animeId: `other-anime-${i}`,
        episodeId: `other-ep-${i}`,
        seasonNumber: 1,
        episodeNumber: i + 1,
        createdAt: Date.now(),
        attempts: 0,
        status: "pending" as const,
      }));
      writeOutbox(fullQueue);

      const res = await persistEpisodeDelete(
        "anime-overflow",
        1,
        "ep-overflow-1",
        1,
        "sub",
      );
      assert.equal(res.confirmed, false);
      assert.equal(res.queued, false);
      assert.equal(
        readTombstoneRecords().some((t) => t.id === "ep-overflow-1"),
        false,
      );
      assert.equal(readOutbox().length, 40);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("6. DELETE com erro não recuperável (400/422) não deixa tombstone órfão", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "ID inválido" }), {
        status: 422,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      const res = await persistEpisodeDelete(
        "anime-unrec",
        1,
        "ep-unrec-1",
        1,
        "sub",
      );
      assert.equal(res.confirmed, false);
      assert.equal(res.status, "conflict");
      assert.equal(
        readTombstoneRecords().some((t) => t.id === "ep-unrec-1"),
        false,
      );

      // Também se ocorrer durante flushOutbox() (ex.: pendente que vira 404/409/422)
      writeOutbox([
        {
          id: "del-pending-turn-conflict",
          type: "delete",
          animeId: "anime-unrec",
          episodeId: "ep-unrec-2",
          seasonNumber: 1,
          episodeNumber: 2,
          audio: "sub",
          createdAt: Date.now(),
          attempts: 0,
          status: "pending",
        },
      ]);
      addTombstone("ep-unrec-2", {
        animeId: "anime-unrec",
        seasonNumber: 1,
        episodeNumber: 2,
        audio: "sub",
      });

      await flushOutbox();
      assert.equal(readOutbox()[0]?.status, "conflict");
      assert.equal(
        readTombstoneRecords().some((t) => t.id === "ep-unrec-2"),
        false,
      );
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("7. Descartar manualmente operação type: delete em conflito/pendente remove o tombstone correspondente", () => {
    const env = installMemoryWindowStorage();
    try {
      writeOutbox([
        {
          id: "op-del-dismiss",
          type: "delete",
          animeId: "anime-dismiss",
          episodeId: "ep-dismiss-1",
          seasonNumber: 1,
          episodeNumber: 3,
          audio: "dub",
          createdAt: Date.now(),
          attempts: 1,
          status: "conflict",
        },
      ]);
      addTombstone("ep-dismiss-1", {
        animeId: "anime-dismiss",
        seasonNumber: 1,
        episodeNumber: 3,
        audio: "dub",
      });
      addTombstone("ep-dismiss-sub-keep", {
        animeId: "anime-dismiss",
        seasonNumber: 1,
        episodeNumber: 3,
        audio: "sub",
      });

      dismissOutboxOperation("op-del-dismiss");
      assert.equal(readOutbox().length, 0);
      assert.equal(
        readTombstoneRecords().some((t) => t.id === "ep-dismiss-1"),
        false,
      );
      assert.equal(
        readTombstoneRecords().some((t) => t.id === "ep-dismiss-sub-keep"),
        true,
      );
    } finally {
      env.restore();
    }
  });

  it("8. Descartar manualmente operação type: upsert em conflito NÃO remove tombstones válidos", () => {
    const env = installMemoryWindowStorage();
    try {
      writeOutbox([
        {
          id: "op-upsert-conflict",
          type: "upsert",
          animeId: "anime-keep-tomb",
          episodeId: "ep-upsert-conflict",
          seasonNumber: 1,
          episodeNumber: 7,
          audio: "sub",
          createdAt: Date.now(),
          attempts: 1,
          status: "conflict",
          payload: {
            id: "ep-upsert-conflict",
            animeId: "anime-keep-tomb",
            seasonNumber: 1,
            number: 7,
            title: "Conflito",
          },
        },
      ]);
      addTombstone("ep-valid-tomb-other", {
        animeId: "anime-keep-tomb",
        seasonNumber: 1,
        episodeNumber: 2,
        audio: "sub",
      });
      addTombstone("ep-upsert-conflict", {
        animeId: "anime-keep-tomb",
        seasonNumber: 1,
        episodeNumber: 7,
        audio: "sub",
      });

      dismissOutboxOperation("op-upsert-conflict");
      assert.equal(readOutbox().length, 0);
      assert.equal(readTombstoneRecords().length, 2);
    } finally {
      env.restore();
    }
  });

  it("9. Falha ao enfileirar nova tentativa não remove tombstone de outra operação delete ainda pendente para o mesmo episódio", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: "Indisponível" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      // Simula fila com 40 operações onde já existe um delete pendente sob outro animeId alias no mesmo slot
      const ops = Array.from({ length: 39 }, (_, i) => ({
        id: `filler-${i}`,
        type: "upsert" as const,
        animeId: `filler-anime-${i}`,
        episodeId: `filler-ep-${i}`,
        seasonNumber: 1,
        episodeNumber: i + 1,
        createdAt: Date.now(),
        attempts: 0,
        status: "pending" as const,
      }));
      ops.push({
        id: "existing-pending-del",
        type: "delete" as const,
        animeId: "anime-alias-old",
        episodeId: "ep-preserve-1",
        seasonNumber: 1,
        episodeNumber: 1,
        createdAt: Date.now(),
        attempts: 0,
        status: "pending" as const,
      } as unknown as (typeof ops)[number]);
      writeOutbox(ops);

      addTombstone("ep-preserve-1", {
        animeId: "anime-canonical-new",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
      });

      // Nova tentativa falha e enqueue() retorna null (fila cheia)
      const res = await persistEpisodeDelete(
        "anime-canonical-new",
        1,
        "ep-preserve-1",
        1,
        "sub",
      );
      assert.equal(res.queued, false);
      assert.equal(
        readTombstoneRecords().some(
          (t) => t.id === "ep-preserve-1" && t.animeId === "anime-canonical-new",
        ),
        true,
      );
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("10. mergeAdminEpisodesWithServer() oculta episódio com DELETE pendente no Outbox após reabertura / 401 / offline", () => {
    const serverResult: CatalogEpisodesResult = {
      animeId: "anime-merge-del",
      seasons: [{ animeId: "anime-merge-del", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-1",
          animeId: "anime-merge-del",
          seasonNumber: 1,
          number: 1,
          title: "Episódio 1",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/1.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: null,
        },
        {
          id: "ep-2",
          animeId: "anime-merge-del",
          seasonNumber: 1,
          number: 2,
          title: "Episódio 2",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/2.mp4",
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

    const merged = mergeAdminEpisodesWithServer({
      animeId: "anime-merge-del",
      aliasIds: ["local-merge-del"],
      localSeasons: [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-1",
              number: 1,
              title: "Episódio 1",
              audio: "sub",
              published: true,
            },
          ],
        },
      ],
      serverResult,
      outboxOps: [
        {
          id: "del-ep-2",
          type: "delete",
          animeId: "local-merge-del",
          episodeId: "ep-2",
          seasonNumber: 1,
          episodeNumber: 2,
          audio: "sub",
          status: "pending",
          errorCategory: "auth",
          createdAt: Date.now(),
          attempts: 0,
        },
      ],
    });

    assert.equal(merged.seasons[0]?.episodes.length, 1);
    assert.equal(merged.seasons[0]?.episodes[0]?.id, "ep-1");
  });

  it("11. mergeAdminEpisodesWithServer() com DELETE pendente de sub mantém episódio dub visível no mesmo slot (e vice-versa)", () => {
    const serverResult: CatalogEpisodesResult = {
      animeId: "anime-sub-dub-merge",
      seasons: [{ animeId: "anime-sub-dub-merge", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-1-sub",
          animeId: "anime-sub-dub-merge",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Sub",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/1-sub.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "sub",
          published: true,
          publishedAt: null,
        },
        {
          id: "ep-1-dub",
          animeId: "anime-sub-dub-merge",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Dub",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/1-dub.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "dub",
          published: true,
          publishedAt: null,
        },
      ],
    };

    const mergedAfterSubDel = mergeAdminEpisodesWithServer({
      animeId: "anime-sub-dub-merge",
      localSeasons: [],
      serverResult,
      outboxOps: [
        {
          id: "del-sub",
          type: "delete",
          animeId: "anime-sub-dub-merge",
          episodeId: "ep-1-sub",
          seasonNumber: 1,
          episodeNumber: 1,
          audio: "sub",
          status: "pending",
          createdAt: Date.now(),
          attempts: 0,
        },
      ],
    });
    assert.equal(mergedAfterSubDel.seasons[0]?.episodes.length, 1);
    assert.equal(mergedAfterSubDel.seasons[0]?.episodes[0]?.id, "ep-1-dub");
    assert.equal(mergedAfterSubDel.seasons[0]?.episodes[0]?.audio, "dub");

    const mergedAfterDubDel = mergeAdminEpisodesWithServer({
      animeId: "anime-sub-dub-merge",
      localSeasons: [],
      serverResult,
      outboxOps: [
        {
          id: "del-dub",
          type: "delete",
          animeId: "anime-sub-dub-merge",
          episodeId: "ep-1-dub",
          seasonNumber: 1,
          episodeNumber: 1,
          audio: "dub",
          status: "pending",
          createdAt: Date.now(),
          attempts: 0,
        },
      ],
    });
    assert.equal(mergedAfterDubDel.seasons[0]?.episodes.length, 1);
    assert.equal(mergedAfterDubDel.seasons[0]?.episodes[0]?.id, "ep-1-sub");
    assert.equal(mergedAfterDubDel.seasons[0]?.episodes[0]?.audio, "sub");
  });

  it("12. Operação delete legada sem audio no Outbox não oculta episódio dub", () => {
    const serverResult: CatalogEpisodesResult = {
      animeId: "anime-legacy-del",
      seasons: [{ animeId: "anime-legacy-del", number: 1, title: "Temporada 1", position: 1 }],
      episodes: [
        {
          id: "ep-dub-only",
          animeId: "anime-legacy-del",
          seasonNumber: 1,
          number: 1,
          title: "Ep 1 Dub",
          thumbnail: null,
          duration: null,
          synopsis: null,
          videoUrl: "https://cdn.example.com/dub.mp4",
          videoUrl2: null,
          videoUrl3: null,
          videoUrl4: null,
          videoUrl5: null,
          audio: "dub",
          published: true,
          publishedAt: null,
        },
      ],
    };

    const merged = mergeAdminEpisodesWithServer({
      animeId: "anime-legacy-del",
      localSeasons: [],
      serverResult,
      outboxOps: [
        {
          id: "legacy-del-no-audio",
          type: "delete",
          animeId: "anime-legacy-del",
          episodeId: "ep-old-sub",
          seasonNumber: 1,
          episodeNumber: 1,
          status: "pending",
          createdAt: Date.now(),
          attempts: 0,
        },
      ],
    });

    assert.equal(merged.seasons[0]?.episodes.length, 1);
    assert.equal(merged.seasons[0]?.episodes[0]?.id, "ep-dub-only");

    const resolved = buildResolvedSeasons(
      "anime-legacy-del",
      serverResult,
      [
        {
          id: "s1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-dub-only",
              number: 1,
              title: "Ep 1 Dub",
              audio: "dub",
              published: true,
            },
          ],
        },
      ],
      {
        outbox: [
          {
            id: "legacy-del-no-audio",
            type: "delete",
            animeId: "anime-legacy-del",
            episodeId: "ep-dub-only",
            seasonNumber: 1,
            episodeNumber: 1,
            status: "pending",
            createdAt: Date.now(),
            attempts: 0,
          },
        ],
        tombstones: [],
      },
    );
    assert.equal(resolved[0]?.episodes.length, 1);
    assert.equal(resolved[0]?.episodes[0]?.id, "ep-dub-only");
  });

  it("13. published-episodes com DELETE pendente de sub não oculta episódio dub (fallback local e árvore remota/mista)", () => {
    const localAnimes: LocalAnime[] = [
      {
        id: "anime-pub-dual",
        title: "Anime Dual",
        cover: "https://cdn.example.com/cover.jpg",
        banner: "https://cdn.example.com/banner.jpg",
        genres: [],
        status: "Em lançamento",
        type: "TV",
        rating: 8,
        year: 2025,
        synopsis: "",
        seasons: [
          {
            id: "s1",
            number: 1,
            title: "Temporada 1",
            episodes: [
              {
                id: "pub-ep1-sub",
                number: 1,
                title: "Ep 1 Sub",
                videoUrl: "https://cdn.example.com/sub.mp4",
                audio: "sub",
                published: true,
                publishedAt: "2026-01-01T00:00:00.000Z",
              },
              {
                id: "pub-ep1-dub",
                number: 1,
                title: "Ep 1 Dub",
                videoUrl: "https://cdn.example.com/dub.mp4",
                audio: "dub",
                published: true,
                publishedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
        ],
      },
    ];

    const outbox = [
      {
        id: "del-pub-sub",
        type: "delete" as const,
        animeId: "anime-pub-dual",
        episodeId: "pub-ep1-sub",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub" as const,
        status: "pending" as const,
        createdAt: Date.now(),
        attempts: 0,
      },
    ];

    const fallbackResult = resolvePublicEpisodes(null, localAnimes, {
      outbox,
      tombstones: [],
    });
    assert.equal(fallbackResult.length, 1);
    assert.equal(fallbackResult[0]?.episodeId, "pub-ep1-dub");

    const mixedResult = resolvePublicEpisodes(
      {
        status: "success",
        episodes: [
          {
            id: "pub-ep1-sub",
            animeId: "anime-pub-dual",
            animeTitle: "Anime Dual",
            animeCover: "https://cdn.example.com/cover.jpg",
            seasonNumber: 1,
            seasonTitle: "Temporada 1",
            number: 1,
            title: "Ep 1 Sub",
            videoUrl: "https://cdn.example.com/sub.mp4",
            audio: "sub",
            published: true,
            publishedAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      localAnimes,
      { outbox, tombstones: [] },
    );
    assert.equal(mixedResult.length, 1);
    assert.equal(mixedResult[0]?.episodeId, "pub-ep1-dub");
  });

  it("14. Consolidação do Outbox respeita aliases (animeId canônico/legado e payload.animeId) sem ressuscitar episódio excluído", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;
    const postCalls: string[] = [];

    globalThis.fetch = (async (_input, init) => {
      if ((init?.method || "GET") === "POST") {
        postCalls.push(String(init?.body || ""));
      }
      return new Response(JSON.stringify({ ok: true, found: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const baseTime = Date.now() - 2000;
      // Caso A: Outbox contém delete sob animeId canônico + payload.animeId legado, seguido de upsert antigo sob o alias legado
      writeOutbox([
        {
          id: "delete-new-canonical",
          type: "delete",
          animeId: "canonical-alias-id",
          episodeId: "ep-alias-1",
          seasonNumber: 1,
          episodeNumber: 1,
          audio: "sub",
          status: "pending",
          createdAt: baseTime + 500,
          attempts: 0,
          payload: {
            id: "ep-alias-1",
            animeId: "legacy-alias-id",
            seasonNumber: 1,
            number: 1,
            title: "",
            audio: "sub",
          },
        },
        {
          id: "upsert-old-alias",
          type: "upsert",
          animeId: "legacy-alias-id",
          episodeId: "ep-alias-1",
          seasonNumber: 1,
          episodeNumber: 1,
          audio: "sub",
          status: "pending",
          createdAt: baseTime,
          attempts: 0,
          payload: {
            id: "ep-alias-1",
            animeId: "canonical-alias-id",
            seasonNumber: 1,
            number: 1,
            title: "Upsert antigo sob alias",
            audio: "sub",
          },
        },
      ]);

      const flushed = await flushOutbox();
      assert.equal(flushed.processed, 1);
      assert.equal(postCalls.length, 0);
      assert.equal(readOutbox().length, 0);

      // Caso B: Upsert antigo sob alias (animeId canônico + payload.animeId legado) é removido por persistEpisodeDelete pelo alias legado
      writeOutbox([
        {
          id: "upsert-alias-b",
          type: "upsert",
          animeId: "canonical-alias-b",
          episodeId: "ep-alias-b",
          seasonNumber: 1,
          episodeNumber: 2,
          audio: "sub",
          status: "pending",
          createdAt: baseTime,
          attempts: 0,
          payload: {
            id: "ep-alias-b",
            animeId: "legacy-alias-b",
            seasonNumber: 1,
            number: 2,
            title: "Upsert B",
            audio: "sub",
          },
        },
      ]);

      const delRes = await persistEpisodeDelete(
        "legacy-alias-b",
        1,
        "ep-alias-b",
        2,
        "sub",
      );
      assert.equal(delRes.confirmed, true);
      assert.equal(readOutbox().length, 0);
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });

  it("15. Outro anime não é afetado por tombstones, DELETE pendente ou limpeza do Outbox do anime alvo", async () => {
    const env = installMemoryWindowStorage();
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, found: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    try {
      enqueue({
        type: "upsert",
        animeId: "anime-A",
        episodeId: "ep-A-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-A-1",
          animeId: "anime-A",
          seasonNumber: 1,
          number: 1,
          title: "Anime A Ep 1",
          audio: "sub",
        },
      });
      enqueue({
        type: "upsert",
        animeId: "anime-B",
        episodeId: "ep-B-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-B-1",
          animeId: "anime-B",
          seasonNumber: 1,
          number: 1,
          title: "Anime B Ep 1",
          audio: "sub",
        },
      });

      await persistEpisodeDelete("anime-A", 1, "ep-A-1", 1, "sub");
      const opsAfterDeleteA = readOutbox();
      assert.equal(opsAfterDeleteA.length, 1);
      assert.equal(opsAfterDeleteA[0]?.animeId, "anime-B");
      assert.equal(opsAfterDeleteA[0]?.episodeId, "ep-B-1");

      const tombstones = readTombstoneRecords();
      assert.equal(
        isEpisodeTombstoned(tombstones, "anime-B", "ep-B-1", 1, 1, "sub"),
        false,
      );

      const mergedB = mergeAdminEpisodesWithServer({
        animeId: "anime-B",
        localSeasons: [],
        serverResult: {
          animeId: "anime-B",
          seasons: [{ animeId: "anime-B", number: 1, title: "T1", position: 1 }],
          episodes: [
            {
              id: "ep-B-1",
              animeId: "anime-B",
              seasonNumber: 1,
              number: 1,
              title: "Anime B Ep 1",
              thumbnail: null,
              duration: null,
              synopsis: null,
              videoUrl: "https://cdn.example.com/b1.mp4",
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
        outboxOps: [
          {
            id: "del-A",
            type: "delete",
            animeId: "anime-A",
            episodeId: "ep-A-1",
            seasonNumber: 1,
            episodeNumber: 1,
            audio: "sub",
            status: "pending",
            createdAt: Date.now(),
            attempts: 0,
          },
        ],
      });
      assert.equal(mergedB.seasons[0]?.episodes.length, 1);
      assert.equal(mergedB.seasons[0]?.episodes[0]?.id, "ep-B-1");
    } finally {
      globalThis.fetch = originalFetch;
      env.restore();
    }
  });
});
