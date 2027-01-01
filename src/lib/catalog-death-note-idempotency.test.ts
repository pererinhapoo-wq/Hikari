import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  CatalogAnimeIdentityConflictError,
  executeAdminUpsertCatalogAnime,
  inferCatalogExternalIdentityIds,
} from "@/lib/catalog-admin-ops.server";
import { enqueue, readOutbox } from "@/lib/episode-writer";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function wrapPGliteAsSql(db: PGlite): Sql {
  const query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await db.query<T>(text, params);
    return res.rows;
  };
  const tag = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = "";
    for (let i = 0; i < strings.length; i++) {
      text += strings[i];
      if (i < values.length) text += `$${i + 1}`;
    }
    return query<T>(text, values);
  }) as Sql;
  tag.query = query;
  return tag;
}

describe("Death Note idempotency & duplicate prevention", () => {
  let db: PGlite;
  let sql: Sql;
  let txChain = Promise.resolve();

  const withTx = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
    const prev = txChain;
    let release!: () => void;
    txChain = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      await db.exec("BEGIN");
      const out = await fn(sql);
      await db.exec("COMMIT");
      return out;
    } catch (err) {
      await db.exec("ROLLBACK");
      throw err;
    } finally {
      release();
    }
  };

  before(async () => {
    db = new PGlite();
    await db.exec(`
      CREATE TABLE "catalog_anime" (
        "id" text NOT NULL PRIMARY KEY,
        "title" text NOT NULL,
        "anilistId" integer UNIQUE,
        "malId" integer UNIQUE,
        "kitsuId" integer UNIQUE,
        "titleRomaji" text,
        "titleEnglish" text,
        "titleNative" text,
        "cover" text,
        "banner" text,
        "synopsis" text,
        "format" text,
        "status" text,
        "episodesCount" integer,
        "year" integer,
        "season" text,
        "genres" text[] NOT NULL DEFAULT '{}',
        "trailerId" text,
        "title_norm" text,
        "search_blob" text,
        "hidden" boolean NOT NULL DEFAULT false,
        "score" integer,
        "manual_fields" text[] NOT NULL DEFAULT '{}',
        "archived_at" timestamptz,
        "episode_history" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "country_of_origin" text,
        "duplicate_of_id" text,
        "show_in_recent" boolean NOT NULL DEFAULT true,
        "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
        "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp
      );

      CREATE TABLE "catalog_anime_id_alias" (
        "old_id" text NOT NULL PRIMARY KEY,
        "current_id" text,
        "anilist_id" integer,
        "mal_id" integer,
        "kitsu_id" integer,
        "title_norm" text,
        "format" text,
        "year" integer,
        "is_dubbed" boolean NOT NULL DEFAULT false,
        "episode_history" jsonb NOT NULL DEFAULT '[]'::jsonb,
        "archived_at" timestamptz,
        "created_at" timestamptz NOT NULL DEFAULT current_timestamp,
        "updated_at" timestamptz NOT NULL DEFAULT current_timestamp
      );

      CREATE TABLE "catalog_season" (
        "animeId" text NOT NULL,
        "number" integer NOT NULL,
        "title" text,
        "position" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
        PRIMARY KEY ("animeId", "number")
      );

      CREATE TABLE "catalog_episode" (
        "id" text NOT NULL PRIMARY KEY,
        "animeId" text NOT NULL,
        "seasonNumber" integer NOT NULL,
        "number" integer NOT NULL,
        "title" text,
        "thumbnail" text,
        "duration" integer,
        "synopsis" text,
        "videoUrl" text,
        "videoUrl2" text,
        "videoUrl3" text,
        "videoUrl4" text,
        "videoUrl5" text,
        "hikari_player_episode_id" text,
        "audio" text,
        "badge_lancamento" boolean NOT NULL DEFAULT false,
        "badge_novo" boolean NOT NULL DEFAULT false,
        "badge_final" boolean NOT NULL DEFAULT false,
        "published" boolean NOT NULL DEFAULT false,
        "publishedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT current_timestamp,
        "updatedAt" timestamptz NOT NULL DEFAULT current_timestamp,
        UNIQUE ("animeId", "seasonNumber", "number")
      );
      CREATE TABLE "anime_alias" (
        "anime_id" text NOT NULL REFERENCES "catalog_anime" ("id") ON DELETE CASCADE,
        "alias" text NOT NULL,
        "alias_norm" text NOT NULL,
        PRIMARY KEY ("anime_id", "alias_norm")
      );
    `);
    sql = wrapPGliteAsSql(db);
  });

  after(async () => {
    await db.close();
  });

  it("infers external IDs and sorted lock keys from canonical ID formats", () => {
    const anilist = inferCatalogExternalIdentityIds({ id: "1535" });
    assert.equal(anilist.inferredAnilistId, 1535);
    assert.deepEqual(anilist.lockKeys, ["anilist:1535", "id:1535"]);

    const mal = inferCatalogExternalIdentityIds({ id: "mal-1535" });
    assert.equal(mal.inferredMalId, 1535);
    assert.deepEqual(mal.lockKeys, ["id:mal-1535", "mal:1535"]);

    const kitsu = inferCatalogExternalIdentityIds({ id: "kitsu-1376" });
    assert.equal(kitsu.inferredKitsuId, 1376);
    assert.deepEqual(kitsu.lockKeys, ["id:kitsu-1376", "kitsu:1376"]);

    const kitsuNumeric = inferCatalogExternalIdentityIds({
      id: "1376",
      kitsuCatalogImport: true,
    });
    assert.equal(kitsuNumeric.inferredAnilistId, null);
    assert.equal(kitsuNumeric.inferredKitsuId, 1376);
  });

  it("keeps saving Death Note idempotent across repeated and concurrent requests", async () => {
    const first = await executeAdminUpsertCatalogAnime(
      {
        id: "1535",
        title: "Death Note",
        anilistId: 1535,
        malId: 1535,
        kitsuId: 1376,
        format: "TV",
        status: undefined,
        year: 2006,
      },
      { withTransactionOverride: withTx },
    );

    const second = await executeAdminUpsertCatalogAnime(
      {
        id: "local-dn-retry-1",
        title: "Death Note",
        anilistId: 1535,
        malId: 1535,
        kitsuId: 1376,
        format: "TV",
        status: undefined,
        year: 2006,
      },
      { withTransactionOverride: withTx },
    );

    const concurrent = await Promise.all([
      executeAdminUpsertCatalogAnime(
        {
          id: "mal-1535",
          title: "Death Note",
          malId: 1535,
          format: "TV",
          status: undefined,
          year: 2006,
        },
        { withTransactionOverride: withTx },
      ),
      executeAdminUpsertCatalogAnime(
        {
          id: "kitsu-1376",
          title: "Death Note",
          kitsuId: 1376,
          format: "TV",
          status: undefined,
          year: 2006,
        },
        { withTransactionOverride: withTx },
      ),
    ]);

    assert.equal(second.animeId, first.animeId);
    assert.equal(concurrent[0].animeId, first.animeId);
    assert.equal(concurrent[1].animeId, first.animeId);

    const rows = await sql.query<{ id: string }>(
      `SELECT "id" FROM "catalog_anime" WHERE "archived_at" IS NULL;`,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, first.animeId);
  });

  it("blocks same-dubbing duplicate row with HTTP 409 instead of stripping external IDs to NULL", async () => {
    // Simula um duplicado legado pré-existente com anilistId = NULL
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "title_norm", "format", "year")
       VALUES ('local-legacy-dup', 'Death Note', 'death note', 'TV', 2006);`,
    );

    await assert.rejects(
      async () => {
        await executeAdminUpsertCatalogAnime(
          {
            id: "local-legacy-dup",
            title: "Death Note",
            anilistId: 1535,
            format: "TV",
            status: undefined,
            year: 2006,
          },
          { withTransactionOverride: withTx },
        );
      },
      (err: unknown) => {
        assert.ok(err instanceof CatalogAnimeIdentityConflictError);
        assert.equal(err.status, 409);
        assert.equal(err.code, "ANIME_IDENTITY_CONFLICT");
        assert.deepEqual(err.details.conflictingCandidateIds, ["1535"]);
        assert.ok(err.details.conflictingFields?.includes("anilistId"));
        return true;
      },
    );
  });

  it("still allows Sub and Dub variants to coexist with the same anilistId", async () => {
    const dub = await executeAdminUpsertCatalogAnime(
      {
        id: "death-note-dub",
        title: "Death Note (Dublado)",
        anilistId: 1535,
        format: "TV",
        status: undefined,
        year: 2006,
      },
      { withTransactionOverride: withTx },
    );

    assert.equal(dub.animeId, "death-note-dub");
    const row = await sql.query<{ id: string; anilistId: number | null }>(
      `SELECT "id", "anilistId" FROM "catalog_anime" WHERE "id" = 'death-note-dub';`,
    );
    assert.equal(row.length, 1);
    assert.equal(row[0].anilistId, null);
  });

  it("collapses pre-existing duplicate outbox entries on enqueue", () => {
    const origLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const origWindow = (globalThis as { window?: unknown }).window;
    const storage = createMemoryStorage();
    (globalThis as { localStorage?: Storage }).localStorage = storage;
    (globalThis as { window?: unknown }).window = {
      localStorage: storage,
      dispatchEvent: () => true,
    };

    try {
      storage.setItem(
        "hikari-episode-outbox-v1",
        JSON.stringify([
          {
            id: "op-1",
            type: "upsert",
            animeId: "1535",
            episodeId: "dn-ep-1",
            seasonNumber: 1,
            episodeNumber: 1,
            audio: "sub",
            payload: { id: "dn-ep-1", animeId: "1535", seasonNumber: 1, number: 1, thumbnail: "https://img/thumb.jpg" },
            createdAt: 1,
            attempts: 2,
            status: "pending",
          },
          {
            id: "op-2",
            type: "upsert",
            animeId: "1535",
            episodeId: "dn-ep-1",
            seasonNumber: 1,
            episodeNumber: 1,
            audio: "sub",
            payload: { id: "dn-ep-1", animeId: "1535", seasonNumber: 1, number: 1, hikariPlayerEpisodeId: "hp-1" },
            createdAt: 2,
            attempts: 3,
            status: "pending",
          },
        ]),
      );

      enqueue({
        type: "upsert",
        animeId: "1535",
        episodeId: "dn-ep-1",
        seasonNumber: 1,
        episodeNumber: 1,
        audio: "sub",
        payload: {
          id: "dn-ep-1",
          animeId: "1535",
          seasonNumber: 1,
          number: 1,
          title: "Episódio 1",
        },
      });

      const ops = readOutbox();
      assert.equal(ops.length, 1);
      assert.equal(ops[0].payload?.thumbnail, "https://img/thumb.jpg");
      assert.equal(ops[0].payload?.hikariPlayerEpisodeId, "hp-1");
      assert.equal(ops[0].payload?.title, "Episódio 1");
    } finally {
      if (origLocalStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage;
      }
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }
  });
});
