import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "./db";
import {
  EPISODES_DATABASE_SPEC,
  getDatabaseIdForModule,
  getDatabaseSpec,
} from "./db-registry";
import {
  getEpisodeSql,
  isEpisodeDatabaseConfigured,
  readEpisodeDatabaseUrl,
} from "./episode-db";
import {
  applyAuthoritativeEpisodeOverlay,
  applyAuthoritativeShowInRecent,
  deleteEpisodeMetadataFromEpisodeDb,
  EpisodeMetadataConflictError,
  getAnimeShowInRecentFromEpisodeDb,
  getAnimesShowInRecentMapFromEpisodeDb,
  getEpisodesMetadataForAnimeFromEpisodeDb,
  upsertAnimeShowInRecentInEpisodeDb,
  upsertEpisodeMetadataInEpisodeDb,
} from "./episode-persistence.server";
import {
  handleDeleteCatalogEpisode,
  handlePostCatalogEpisode,
} from "../routes/api/admin/catalog-episode";
import { handlePostCatalogAnime } from "../routes/api/admin/catalog-anime";
import {
  enqueue,
  flushOutbox,
  OUTBOX_STORAGE_KEY,
  persistEpisode,
  persistEpisodeDelete,
  readOutbox,
  writeOutbox,
} from "./episode-writer";
import { mergeAdminEpisodesWithServer } from "./catalog-episodes";

function createTestSql(pg: PGlite): Sql {
  const run = async <T>(text: string, params: unknown[]) => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1]}`;
    }
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  sql.transaction = async <T>(fn: (tx: Sql) => Promise<T>) =>
    pg.transaction(async (tx) => {
      const txSql = (async <R = Record<string, unknown>>(
        strings: TemplateStringsArray,
        ...values: unknown[]
      ): Promise<R[]> => {
        let text = strings[0];
        for (let i = 0; i < values.length; i += 1) {
          text += `$${i + 1}${strings[i + 1]}`;
        }
        const res = await tx.query<R>(text, values);
        return res.rows;
      }) as unknown as Sql;
      txSql.query = async <R = Record<string, unknown>>(
        text: string,
        params: unknown[] = [],
      ) => {
        const res = await tx.query<R>(text, params);
        return res.rows;
      };
      return fn(txSql);
    });
  return sql;
}

function installMockLocalStorage() {
  const map = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => {
      map.clear();
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  };
  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
  (globalThis as Record<string, unknown>).window = {
    localStorage: mockStorage,
  };
  (globalThis as Record<string, unknown>).localStorage = mockStorage;
  return {
    map,
    restore() {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
      if (prevLocalStorage === undefined) {
        delete (globalThis as Record<string, unknown>).localStorage;
      } else {
        (globalThis as Record<string, unknown>).localStorage = prevLocalStorage;
      }
    },
  };
}

describe("Migração para o novo Neon (HIKARI_EPISODE_DATABASE_URL)", () => {
  let pg: PGlite;
  let epSql: Sql;

  before(async () => {
    pg = new PGlite();
    await pg.waitReady;
    // Schema mínimo compatível com migrations/0019, 0027, 0042, 0051 e 0057
    await pg.exec(`
      CREATE TABLE "catalog_anime" (
        "id" text NOT NULL PRIMARY KEY,
        "title" text NOT NULL,
        "show_in_recent" boolean NOT NULL DEFAULT true,
        "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
        "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp
      );

      CREATE TABLE "catalog_episode" (
        "id" text NOT NULL PRIMARY KEY,
        "animeId" text NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "seasonNumber" integer NOT NULL DEFAULT 1,
        "number" integer NOT NULL,
        "title" text,
        "thumbnail" text,
        "hikari_player_episode_id" text,
        "audio" text,
        "published" boolean NOT NULL DEFAULT false,
        "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
        "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp,
        CONSTRAINT "catalog_episode_audio_check"
          CHECK ("audio" IS NULL OR "audio" IN ('sub', 'dub'))
      );

      -- Mirrors CORE 1 production: one canonical row per anime/season/episode slot.
      CREATE UNIQUE INDEX "catalog_episode_anime_season_number_key"
        ON "catalog_episode" ("animeId", "seasonNumber", "number");
    `);
    epSql = createTestSql(pg);
  });

  after(async () => {
    await pg.close();
  });

  beforeEach(async () => {
    await pg.exec(`DELETE FROM "catalog_episode"; DELETE FROM "catalog_anime";`);
  });

  it("0. EPISODES_DATABASE_SPEC usa exclusivamente HIKARI_EPISODE_DATABASE_URL sem fallback para CORE/PGLite", () => {
    assert.equal(EPISODES_DATABASE_SPEC.id, "episodes");
    assert.equal(EPISODES_DATABASE_SPEC.envVar, "HIKARI_EPISODE_DATABASE_URL");
    assert.equal(EPISODES_DATABASE_SPEC.allowPgliteFallbackInDev, false);
    assert.deepEqual(getDatabaseSpec("episodes"), EPISODES_DATABASE_SPEC);
    assert.equal(getDatabaseIdForModule("episodes"), "episodes");
    assert.equal(readEpisodeDatabaseUrl({ DATABASE_URL: "postgres://old-core" }), undefined);
    assert.equal(isEpisodeDatabaseConfigured({ DATABASE_URL: "postgres://old-core" }), false);
    const hyperdriveEnv = {
      HYPERDRIVE: { connectionString: "postgres://core1.hyperdrive/db" },
    };
    assert.equal(readEpisodeDatabaseUrl(hyperdriveEnv), "postgres://core1.hyperdrive/db");
    assert.equal(isEpisodeDatabaseConfigured(hyperdriveEnv), true);
  });

  it("1. Gravação e leitura de hikariPlayerEpisodeId no novo Neon", async () => {
    const res = await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      audio: "sub",
      hikariPlayerEpisodeId: "hp_ep_12345",
    });

    assert.equal(res.created, true);
    assert.equal(res.row.hikariPlayerEpisodeId, "hp_ep_12345");

    const rows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-a"]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hikariPlayerEpisodeId, "hp_ep_12345");
    assert.equal(rows[0].animeId, "anime-a");
    assert.equal(rows[0].seasonNumber, 1);
    assert.equal(rows[0].number, 1);
    assert.equal(rows[0].audio, "sub");
  });

  it("2. Gravação e leitura de thumbnails (URLs somente)", async () => {
    const thumbUrl = "https://cdn.hikari.example/thumbs/anime-a-ep1.webp";
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      thumbnail: thumbUrl,
    });

    const rows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-a"]);
    assert.equal(rows[0].thumbnail, thumbUrl);
  });

  it("3. Preservação de valores quando campos são omitidos ou null sem limpeza explícita", async () => {
    const thumbUrl = "https://cdn.hikari.example/thumbs/keep-me.webp";
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      audio: "sub",
      hikariPlayerEpisodeId: "hp_keep_99",
      thumbnail: thumbUrl,
    });

    // Campos omitidos (undefined)
    const afterOmit = await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
    });
    assert.equal(afterOmit.row.hikariPlayerEpisodeId, "hp_keep_99");
    assert.equal(afterOmit.row.thumbnail, thumbUrl);
    assert.equal(afterOmit.row.audio, "sub");

    // null e "" SEM flag explícita de limpeza
    const afterImplicitNull = await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: null,
      thumbnail: "",
    });
    assert.equal(afterImplicitNull.row.hikariPlayerEpisodeId, "hp_keep_99");
    assert.equal(afterImplicitNull.row.thumbnail, thumbUrl);
    assert.ok(afterImplicitNull.warnings.length >= 2);
  });

  it("4. Limpeza somente mediante solicitação explícita", async () => {
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: "hp_clear_1",
      thumbnail: "https://cdn.hikari.example/thumbs/clear-me.webp",
    });

    const cleared = await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-a-1",
      animeId: "anime-a",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: null,
      explicitClearHikariPlayerEpisodeId: true,
      thumbnail: null,
      explicitClearThumbnail: true,
    });

    assert.equal(cleared.row.hikariPlayerEpisodeId, null);
    assert.equal(cleared.row.thumbnail, null);
  });

  it("5. Coexistência Sub, Dub e NULL no mesmo anime, temporada e episódio com isolamento total", async () => {
    // 1. Inserir Sub e Dub no mesmo anime X, temporada 1, episódio 10
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-sub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "sub",
      hikariPlayerEpisodeId: "abc123",
      thumbnail: "https://cdn.hikari.example/thumbs/x-10-sub.webp",
    });
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-dub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "dub",
      hikariPlayerEpisodeId: "xyz789",
      thumbnail: "https://cdn.hikari.example/thumbs/x-10-dub.webp",
    });
    // Registro sem áudio (NULL) também coexiste sem conflito
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-null",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: null,
      hikariPlayerEpisodeId: "null000",
      thumbnail: "https://cdn.hikari.example/thumbs/x-10-null.webp",
    });

    let allRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-x"]);
    assert.equal(allRows.length, 3);

    const byAudio = () =>
      new Map(allRows.map((row) => [row.audio ?? "", row]));

    let map = byAudio();
    assert.equal(map.get("sub")?.hikariPlayerEpisodeId, "abc123");
    assert.equal(map.get("sub")?.thumbnail, "https://cdn.hikari.example/thumbs/x-10-sub.webp");
    assert.equal(map.get("dub")?.hikariPlayerEpisodeId, "xyz789");
    assert.equal(map.get("dub")?.thumbnail, "https://cdn.hikari.example/thumbs/x-10-dub.webp");
    assert.equal(map.get("")?.hikariPlayerEpisodeId, "null000");
    assert.equal(map.get("")?.thumbnail, "https://cdn.hikari.example/thumbs/x-10-null.webp");

    // 4 & 7. Repetir UPSERT e atualizar Sub NÃO modifica Dub nem NULL
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-sub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "sub",
      hikariPlayerEpisodeId: "abc123_v2",
      thumbnail: "https://cdn.hikari.example/thumbs/x-10-sub-v2.webp",
    });
    // Omitir audio atualizando pelo ID preserva "sub"
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-sub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      hikariPlayerEpisodeId: "abc123_v3",
    });
    // Repetir UPSERT sem áudio atualiza somente a linha NULL
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-null",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: null,
      hikariPlayerEpisodeId: "null001",
    });

    // 5. Atualizar Dub NÃO modifica Sub nem NULL
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-x-s1-e10-dub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "dub",
      hikariPlayerEpisodeId: "xyz789_v2",
    });

    allRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-x"]);
    assert.equal(allRows.length, 3);
    map = byAudio();
    assert.equal(map.get("sub")?.hikariPlayerEpisodeId, "abc123_v3");
    assert.equal(map.get("sub")?.thumbnail, "https://cdn.hikari.example/thumbs/x-10-sub-v2.webp");
    assert.equal(map.get("dub")?.hikariPlayerEpisodeId, "xyz789_v2");
    assert.equal(map.get("dub")?.thumbnail, "https://cdn.hikari.example/thumbs/x-10-dub.webp");
    assert.equal(map.get("")?.hikariPlayerEpisodeId, "null001");

    // 8. Áudio inválido é rejeitado (HTTP 400)
    await assert.rejects(
      () =>
        upsertEpisodeMetadataInEpisodeDb(epSql, {
          id: "ep-x-s1-e10-bad",
          animeId: "anime-x",
          seasonNumber: 1,
          number: 10,
          audio: "jp" as unknown as "sub",
          hikariPlayerEpisodeId: "bad_001",
        }),
      (err: unknown) =>
        err instanceof EpisodeMetadataConflictError &&
        err.code === "INVALID_AUDIO" &&
        err.status === 400,
    );

    // Tentar converter ID de sub em dub continua gerando conflito 409 sem sobrescrever
    await assert.rejects(
      () =>
        upsertEpisodeMetadataInEpisodeDb(epSql, {
          id: "ep-x-s1-e10-sub",
          animeId: "anime-x",
          seasonNumber: 1,
          number: 10,
          audio: "dub",
          hikariPlayerEpisodeId: "hp_wrong",
        }),
      (err: unknown) =>
        err instanceof EpisodeMetadataConflictError && err.code === "AUDIO_SLOT_CONFLICT",
    );

    // Overlay autoritativo mantém Sub, Dub e NULL separados no mesmo slot
    const overlaid = applyAuthoritativeEpisodeOverlay(
      [
        { id: "other-sub", animeId: "anime-x", seasonNumber: 1, number: 10, audio: "sub", hikariPlayerEpisodeId: null },
        { id: "other-dub", animeId: "anime-x", seasonNumber: 1, number: 10, audio: "dub", hikariPlayerEpisodeId: null },
        { id: "other-null", animeId: "anime-x", seasonNumber: 1, number: 10, audio: null, hikariPlayerEpisodeId: null },
      ],
      allRows,
    );
    assert.equal(overlaid[0].hikariPlayerEpisodeId, "abc123_v3");
    assert.equal(overlaid[1].hikariPlayerEpisodeId, "xyz789_v2");
    assert.equal(overlaid[2].hikariPlayerEpisodeId, "null001");

    // 6. Excluir Sub informando audio: "dub" NÃO apaga Sub
    const wrongDel = await deleteEpisodeMetadataFromEpisodeDb(epSql, {
      id: "ep-x-s1-e10-sub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "dub",
    });
    assert.equal(wrongDel, null);

    // Excluir Sub informando audio: "sub" apaga somente Sub (preserva Dub e NULL)
    const delSub = await deleteEpisodeMetadataFromEpisodeDb(epSql, {
      id: "ep-x-s1-e10-sub",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "sub",
    });
    assert.equal(delSub?.id, "ep-x-s1-e10-sub");

    allRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-x"]);
    assert.equal(allRows.length, 2);
    map = byAudio();
    assert.equal(map.has("sub"), false);
    assert.equal(map.get("dub")?.hikariPlayerEpisodeId, "xyz789_v2");
    assert.equal(map.get("")?.hikariPlayerEpisodeId, "null001");

    // Excluir com audio: "sub" NÃO apaga registro NULL
    const wrongSubOnNull = await deleteEpisodeMetadataFromEpisodeDb(epSql, {
      id: "ep-x-s1-e10-null",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: "sub",
    });
    assert.equal(wrongSubOnNull, null);

    // Excluir com audio: null apaga somente o registro NULL
    const delNull = await deleteEpisodeMetadataFromEpisodeDb(epSql, {
      id: "ep-x-s1-e10-null",
      animeId: "anime-x",
      seasonNumber: 1,
      number: 10,
      audio: null,
    });
    assert.equal(delNull?.id, "ep-x-s1-e10-null");

    allRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-x"]);
    assert.equal(allRows.length, 1);
    assert.equal(allRows[0].id, "ep-x-s1-e10-dub");
    assert.equal(allRows[0].hikariPlayerEpisodeId, "xyz789_v2");
  });

  it("6. Isolamento entre animes, temporadas e episódios", async () => {
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "a1-s1-e1",
      animeId: "anime-1",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: "hp_a1_s1_e1",
    });
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "a1-s2-e1",
      animeId: "anime-1",
      seasonNumber: 2,
      number: 1,
      hikariPlayerEpisodeId: "hp_a1_s2_e1",
    });
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "a2-s1-e1",
      animeId: "anime-2",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: "hp_a2_s1_e1",
    });

    // Atualizar a1-s1-e1 não afeta a1-s2-e1 nem a2-s1-e1
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "a1-s1-e1",
      animeId: "anime-1",
      seasonNumber: 1,
      number: 1,
      thumbnail: "https://cdn.hikari.example/a1-s1-e1.webp",
    });

    const a1Rows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-1"]);
    const a2Rows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-2"]);
    assert.equal(a1Rows.length, 2);
    assert.equal(a1Rows[0].hikariPlayerEpisodeId, "hp_a1_s1_e1");
    assert.equal(a1Rows[1].hikariPlayerEpisodeId, "hp_a1_s2_e1");
    assert.equal(a1Rows[1].thumbnail, null);
    assert.equal(a2Rows.length, 1);
    assert.equal(a2Rows[0].hikariPlayerEpisodeId, "hp_a2_s1_e1");
  });

  it("7. Exclusão sem recriação por operações antigas do Outbox e proteção contra respostas atrasadas", async () => {
    const storage = installMockLocalStorage();
    const prevFetch = globalThis.fetch;
    try {
      // Enfileira upsert antigo e depois delete -> coalescência substitui por delete
      const up = enqueue({
        type: "upsert",
        episodeId: "ep-del-1",
        animeId: "anime-del",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-del-1",
          animeId: "anime-del",
          seasonNumber: 1,
          number: 1,
          hikariPlayerEpisodeId: "hp_old",
          published: false,
        },
      });
      assert.ok(up);
      const del = enqueue({
        type: "delete",
        episodeId: "ep-del-1",
        animeId: "anime-del",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
      });
      assert.ok(del);
      assert.equal(readOutbox().length, 1);
      assert.equal(readOutbox()[0].type, "delete");

      // Simular persistEpisode com resposta atrasada enquanto nova edição entra na fila
      let resolveDelayed!: (res: Response) => void;
      globalThis.fetch = () =>
        new Promise<Response>((resolve) => {
          resolveDelayed = resolve;
        });

      const inFlight = persistEpisode("anime-late", 1, {
        id: "ep-late-1",
        number: 1,
        title: "Ep 1",
        hikariPlayerEpisodeId: "hp_first",
        audio: "sub",
        published: false,
      });

      // Enfileira edição MAIS RECENTE enquanto a requisição anterior ainda está em voo
      await new Promise((r) => setTimeout(r, 15));
      enqueue({
        type: "upsert",
        episodeId: "ep-late-1",
        animeId: "anime-late",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-late-1",
          animeId: "anime-late",
          seasonNumber: 1,
          number: 1,
          hikariPlayerEpisodeId: "hp_newer",
          published: false,
        },
      });

      resolveDelayed(
        new Response(
          JSON.stringify({
            ok: true,
            episodeId: "ep-late-1",
            hikariPlayerEpisodeId: "hp_first",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await inFlight;

      const remaining = readOutbox().filter((o) => o.episodeId === "ep-late-1");
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].payload?.hikariPlayerEpisodeId, "hp_newer");
    } finally {
      globalThis.fetch = prevFetch;
      storage.restore();
    }
  });

  it("8. Recuperação após logout/login: overlay autoritativo do novo Neon vence CORE/Turso vazios", async () => {
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-rec-1",
      animeId: "anime-rec",
      seasonNumber: 1,
      number: 1,
      audio: "sub",
      hikariPlayerEpisodeId: "hp_auth_neon_01",
      thumbnail: "https://cdn.hikari.example/thumbs/auth-neon-01.webp",
    });

    const authRows = await getEpisodesMetadataForAnimeFromEpisodeDb(epSql, ["anime-rec"]);
    const overlaid = applyAuthoritativeEpisodeOverlay(
      [
        {
          id: "ep-rec-1",
          animeId: "anime-rec",
          seasonNumber: 1,
          number: 1,
          audio: "sub",
          hikariPlayerEpisodeId: null, // stale/empty from CORE/Turso
          thumbnail: "",
        },
      ],
      authRows,
    );

    assert.equal(overlaid[0].hikariPlayerEpisodeId, "hp_auth_neon_01");
    assert.equal(overlaid[0].thumbnail, "https://cdn.hikari.example/thumbs/auth-neon-01.webp");

    // mergeAdminEpisodesWithServer também preserva hikariPlayerEpisodeId local quando servidor omite
    const merged = mergeAdminEpisodesWithServer({
      animeId: "anime-rec",
      localSeasons: [
        {
          id: "s-anime-rec-1",
          number: 1,
          title: "Temporada 1",
          episodes: [
            {
              id: "ep-rec-1",
              number: 1,
              title: "Ep 1",
              hikariPlayerEpisodeId: "hp_local_keep",
              thumbnail: "https://cdn.hikari.example/local.webp",
              published: false,
            },
          ],
        },
      ],
      serverResult: {
        animeId: "anime-rec",
        seasons: [
          {
            animeId: "anime-rec",
            number: 1,
            title: "Temporada 1",
            position: 1,
          },
        ],
        episodes: [
          {
            id: "ep-rec-1",
            animeId: "anime-rec",
            seasonNumber: 1,
            number: 1,
            title: "Ep 1",
            thumbnail: null,
            duration: null,
            synopsis: null,
            videoUrl: null,
            videoUrl2: null,
            videoUrl3: null,
            videoUrl4: null,
            videoUrl5: null,
            hikariPlayerEpisodeId: null,
            published: false,
            publishedAt: null,
          },
        ],
      },
    });
    assert.equal(merged.seasons[0].episodes[0].hikariPlayerEpisodeId, "hp_local_keep");
    assert.equal(merged.seasons[0].episodes[0].thumbnail, "https://cdn.hikari.example/local.webp");
  });

  it("9 & 10. Persistência de showInRecent=false e atualização de episódio sem reativar Recém-adicionado", async () => {
    await upsertAnimeShowInRecentInEpisodeDb(epSql, "anime-hidden-recent", false, "Anime Oculto");
    assert.equal(await getAnimeShowInRecentFromEpisodeDb(epSql, "anime-hidden-recent"), false);

    // Atualizar episódio do mesmo anime NÃO pode reativar show_in_recent
    await upsertEpisodeMetadataInEpisodeDb(epSql, {
      id: "ep-hr-1",
      animeId: "anime-hidden-recent",
      seasonNumber: 1,
      number: 1,
      hikariPlayerEpisodeId: "hp_hr_1",
      thumbnail: "https://cdn.hikari.example/hr-1.webp",
    });

    const recentMap = await getAnimesShowInRecentMapFromEpisodeDb(epSql, [
      "anime-hidden-recent",
      "anime-missing",
    ]);
    assert.equal(recentMap.get("anime-hidden-recent"), false);
    assert.equal(recentMap.has("anime-missing"), false);
    assert.equal(
      applyAuthoritativeShowInRecent("anime-hidden-recent", true, recentMap),
      false,
    );
  });

  it("11. Falha de conexão e resposta HTTP 2xx inválida preservam operações pendentes no Outbox", async () => {
    const storage = installMockLocalStorage();
    const prevFetch = globalThis.fetch;
    try {
      enqueue({
        type: "upsert",
        episodeId: "ep-net-1",
        animeId: "anime-net",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "ep-net-1",
          animeId: "anime-net",
          seasonNumber: 1,
          number: 1,
          hikariPlayerEpisodeId: "hp_pending_1",
          published: false,
        },
      });

      // Resposta HTTP 200 com HTML inválido (sem JSON { ok: true })
      globalThis.fetch = async () =>
        new Response("<html>Proxy Error</html>", {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });

      const flushRes = await flushOutbox();
      assert.equal(flushRes.processed, 0);
      assert.equal(flushRes.remaining, 1);
      assert.equal(flushRes.errorCategory, "server");
      assert.equal(readOutbox()[0].payload?.hikariPlayerEpisodeId, "hp_pending_1");

      // Falha de rede preserva operação com errorCategory: "network"
      globalThis.fetch = async () => {
        throw new TypeError("Failed to fetch");
      };
      const netRes = await flushOutbox();
      assert.equal(netRes.processed, 0);
      assert.equal(netRes.remaining, 1);
      assert.equal(netRes.errorCategory, "network");

      // Exclusão com HTTP 200 inválido também mantém pendência
      const delRes = await persistEpisodeDelete("anime-net", 1, "ep-net-1", 1, "sub");
      assert.equal(delRes.confirmed, false);
      assert.equal(delRes.queued, true);
      assert.equal(readOutbox()[0].type, "delete");
      assert.ok(storage.map.has(OUTBOX_STORAGE_KEY));
      writeOutbox([]);
    } finally {
      globalThis.fetch = prevFetch;
      storage.restore();
    }
  });

  it("12. Ausência de HIKARI_EPISODE_DATABASE_URL falha fechado (HTTP 503) sem fallback silencioso para DATABASE_URL", async () => {
    const prevNewUrl = process.env.HIKARI_EPISODE_DATABASE_URL;
    const prevCoreUrl = process.env.DATABASE_URL;
    delete process.env.HIKARI_EPISODE_DATABASE_URL;
    process.env.DATABASE_URL = "postgres://should-never-be-used@localhost/old_core";

    try {
      await assert.rejects(() => getEpisodeSql(), /HIKARI_EPISODE_DATABASE_URL/);

      const postEpRes = await handlePostCatalogEpisode(
        {
          request: new Request("https://hikari.local/api/admin/catalog-episode", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: "ep-nofallback-1",
              animeId: "anime-nf",
              seasonNumber: 1,
              number: 1,
              hikariPlayerEpisodeId: "hp_nf_1",
            }),
          }),
        },
        {
          assertSameSite: () => {},
          requireAdmin: async () => "admin-test",
        },
      );
      assert.equal(postEpRes.status, 503);
      const postEpJson = (await postEpRes.json()) as { code?: string };
      assert.equal(postEpJson.code, "EPISODE_DB_UNCONFIGURED");

      const delEpRes = await handleDeleteCatalogEpisode(
        {
          request: new Request("https://hikari.local/api/admin/catalog-episode", {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: "ep-nofallback-1", animeId: "anime-nf" }),
          }),
        },
        {
          assertSameSite: () => {},
          requireAdmin: async () => "admin-test",
        },
      );
      assert.equal(delEpRes.status, 503);

      const postAnimeRes = await handlePostCatalogAnime(
        {
          request: new Request("https://hikari.local/api/admin/catalog-anime", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              id: "anime-nf",
              showInRecent: false,
            }),
          }),
        },
        {
          assertSameSite: () => {},
          requireAdmin: async () => "admin-test",
        },
      );
      assert.equal(postAnimeRes.status, 503);
      const postAnimeJson = (await postAnimeRes.json()) as { code?: string };
      assert.equal(postAnimeJson.code, "EPISODE_DB_UNCONFIGURED");
    } finally {
      if (prevNewUrl === undefined) delete process.env.HIKARI_EPISODE_DATABASE_URL;
      else process.env.HIKARI_EPISODE_DATABASE_URL = prevNewUrl;
      if (prevCoreUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevCoreUrl;
    }
  });

  it("13. HIKARI_EPISODE_DATABASE_URL nunca usa prefixo VITE_ nem aparece em componentes de cliente", () => {
    const violations: string[] = [];
    const scanDir = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(full);
          continue;
        }
        if (!/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) continue;
        if (entry.name.endsWith(".test.ts")) continue;
        const content = readFileSync(full, "utf8");
        if (/VITE_HIKARI_EPISODE_DATABASE_URL/.test(content)) {
          violations.push(`Prefixo VITE_ proibido em ${full}`);
        }
        if (
          full.includes(`${join("src", "components")}`) &&
          /HIKARI_EPISODE_DATABASE_URL/.test(content)
        ) {
          violations.push(`Referência server-only em componente cliente: ${full}`);
        }
      }
    };
    scanDir(join(process.cwd(), "src"));
    assert.deepEqual(violations, []);

    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    assert.ok(/^HIKARI_EPISODE_DATABASE_URL=$/m.test(envExample));

    // Se existir build cliente em dist/client, garante ausência no bundle do navegador
    const clientDist = join(process.cwd(), "dist", "client");
    if (existsSync(clientDist)) {
      const scanDist = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) scanDist(full);
          else if (/\.(js|mjs|html|css)$/.test(entry.name)) {
            const content = readFileSync(full, "utf8");
            assert.ok(
              !content.includes("HIKARI_EPISODE_DATABASE_URL"),
              `HIKARI_EPISODE_DATABASE_URL exposta no bundle cliente: ${full}`,
            );
          }
        }
      };
      scanDist(clientDist);
    }
  });
});
