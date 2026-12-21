import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import type { Client } from "@libsql/client";
import type { Sql } from "@/lib/db";
import {
  buildAdminCatalogAnimeSavePayload,
  resolveAdminAnimeWithRemote,
} from "@/lib/overlay";
import { buildConsolidatedAnimePayload } from "@/lib/episode-writer";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import {
  dbCatalogRowToSlim,
  mergeRowIntoSlim,
  parseOptionalBoolean,
  type DbCatalogAnimeRow,
} from "@/lib/catalog-server-overlay.server";
import { fetchAdminCatalogSyncMetaFromDb } from "@/lib/admin-dashboard.functions";
import { computeAdminCatalogMetaUpdates } from "@/lib/admin-dashboard-client-cache";
import {
  executeGetHomeRecentlyAdded,
  resetHomeRecentlyAddedTestState,
} from "@/lib/home-recently-added.server";
import {
  buildTursoLocalAnimeById,
  loadTursoCatalogIndexRows,
} from "@/lib/turso-catalog-read.server";
import {
  TURSO_CATALOG_MIGRATION_MANIFEST,
  TURSO_CATALOG_REQUIRED_TABLES,
  TURSO_EXPECTED_CATALOG_INDEXES,
} from "@/lib/turso-catalog-config";
import { slimSnapshot, useHikariStore } from "@/lib/store";
import { animeToLocal, type Anime, type LocalAnime, type SlimAnime } from "@/lib/types";

function makeLocalAnime(overrides: Partial<LocalAnime> = {}): LocalAnime {
  return {
    id: "anilist-5001",
    anilistId: 5001,
    titles: {
      romaji: "Test Anime",
      english: "Test Anime EN",
      native: "テストアニメ",
    },
    titleRomaji: "Test Anime",
    titleEnglish: "Test Anime EN",
    titleNative: "テストアニメ",
    cover: "https://cdn.example.com/cover.jpg",
    banner: "https://cdn.example.com/banner.jpg",
    synopsis: "Sinopse original",
    score: 80,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    hidden: false,
    source: "local",
    seasons: [{ id: "s-1", number: 1, title: "Temporada 1", episodes: [] }],
    updatedAt: 1000,
    createdAt: 1000,
    syncedAt: 1000,
    ...overrides,
  };
}

function makeRemoteAnime(overrides: Partial<Anime> = {}): Anime {
  return {
    id: "anilist-5001",
    serverCatalogId: "anilist-5001",
    anilistId: 5001,
    titles: {
      romaji: "Test Anime",
      english: "Test Anime EN",
      native: "テストアニメ",
    },
    cover: "https://cdn.example.com/cover.jpg",
    banner: "https://cdn.example.com/banner.jpg",
    synopsis: "Sinopse original",
    score: 80,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "SPRING",
    year: 2026,
    trailerId: null,
    studios: [],
    streamingEpisodes: [],
    seasons: [{ id: "s-1", number: 1, title: "Temporada 1", episodes: [] }],
    recommendations: [],
    characters: [],
    staff: [],
    source: "local",
    catalogUpdatedAt: 2000,
    ...overrides,
  };
}

function createMockUpsertTransaction(options: {
  existingRows?: Record<string, unknown>[];
  hasShowInRecentCol?: boolean;
}) {
  const captured: Array<{ text: string; params: unknown[] }> = [];
  const hasShowInRecentCol = options.hasShowInRecentCol ?? true;

  const mockTx = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    let text = strings[0] ?? "";
    for (let i = 0; i < values.length; i += 1) {
      text += `$${i + 1}${strings[i + 1] ?? ""}`;
    }
    return mockTx.query<T>(text, values);
  }) as unknown as Sql;

  mockTx.query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    captured.push({ text, params });
    const normalized = text.replace(/\s+/g, " ").trim();

    if (normalized.includes('FROM "information_schema"."columns"')) {
      const cols: Array<{ column_name: string }> = [
        { column_name: "country_of_origin" },
        { column_name: "duplicate_of_id" },
      ];
      if (hasShowInRecentCol) cols.push({ column_name: "show_in_recent" });
      return cols as T[];
    }

    if (normalized.startsWith('INSERT INTO "catalog_anime"')) {
      return [
        {
          id: String(params[0]),
          cover: params[8] ?? null,
          banner: params[9] ?? null,
          anilistId: params[2] ?? null,
          malId: params[3] ?? null,
          kitsuId: params[4] ?? null,
          title: String(params[1] ?? "Test Anime"),
          titleRomaji: params[5] ?? null,
          titleEnglish: params[6] ?? null,
          titleNative: params[7] ?? null,
          format: params[11] ?? null,
          status: params[12] ?? null,
          episodesCount: params[13] ?? null,
          year: params[14] ?? null,
          updatedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      ] as T[];
    }

    if (normalized.includes('FROM "catalog_anime"') && normalized.includes("WHERE")) {
      return (options.existingRows ?? []) as T[];
    }

    return [] as T[];
  };

  return {
    captured,
    withTransactionOverride: async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> =>
      fn(mockTx),
  };
}

function createMockEpisodeDbForDefinitive(
  stateMap: Record<string, boolean | null>,
): Sql {
  const mock = {
    query: async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      if (text.includes('WHERE "id" = ANY(')) {
        const ids = Array.isArray(params[0]) ? params[0].map(String) : [];
        return ids
          .filter((id) => Object.prototype.hasOwnProperty.call(stateMap, id) && stateMap[id] !== null)
          .map((id) => ({ id, showInRecent: stateMap[id] })) as T[];
      }
      if (text.includes('WHERE "show_in_recent" IS NOT NULL')) {
        return Object.entries(stateMap)
          .filter(([, v]) => v !== null)
          .map(([id, showInRecent]) => ({ id, showInRecent })) as T[];
      }
      return [] as T[];
    },
  };
  return mock as unknown as Sql;
}

function createMockTursoClient(showInRecentRaw: unknown): Client {
  const row = {
    id: "anilist-5001",
    title: "Test Anime",
    anilistId: 5001,
    malId: null,
    kitsuId: null,
    titleRomaji: "Test Anime",
    titleEnglish: "Test Anime EN",
    titleNative: "テストアニメ",
    cover: "https://cdn.example.com/cover.jpg",
    banner: "https://cdn.example.com/banner.jpg",
    synopsis: "Sinopse",
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    year: 2026,
    season: "SPRING",
    genres: '["Action"]',
    trailerId: null,
    title_norm: "test anime",
    search_blob: "test anime",
    hidden: 0,
    show_in_recent: showInRecentRaw,
    score: 80,
    popularity: 100,
    trending: 50,
    archived_at: null,
    episode_history: "[]",
    country_of_origin: "JP",
    duplicate_of_id: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    hasEpisode: 1,
    hasDubbedEpisode: 0,
  };

  const mock = {
    execute: async (stmt: string | { sql: string; args?: unknown[] }) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      if (sql.includes("sqlite_master")) {
        return {
          rows: [
            ...TURSO_CATALOG_REQUIRED_TABLES.map((name) => ({
              type: "table",
              name,
              sql: "",
            })),
            ...TURSO_EXPECTED_CATALOG_INDEXES.map((name) => ({
              type: "index",
              name,
              sql: "",
            })),
          ],
          columns: ["type", "name", "sql"],
        };
      }
      if (sql.includes("_turso_migrations")) {
        return {
          rows: TURSO_CATALOG_MIGRATION_MANIFEST.map((m) => ({
            version: m.version,
            name: m.name,
            applied_at: "2026-01-01T00:00:00.000Z",
          })),
          columns: ["version", "name", "applied_at"],
        };
      }
      if (sql.includes("PRAGMA table_info")) {
        return { rows: [{ name: "show_in_recent" }], columns: ["name"] };
      }
      if (sql.includes('FROM "catalog_season"')) {
        return { rows: [], columns: [] };
      }
      if (sql.includes('FROM "catalog_episode"')) {
        return { rows: [], columns: [] };
      }
      if (sql.includes('FROM "catalog_anime_id_alias"') || sql.includes('FROM "anime_alias"')) {
        return { rows: [], columns: [] };
      }
      if (sql.includes('FROM "catalog_anime"')) {
        return { rows: [row], columns: Object.keys(row) };
      }
      return { rows: [], columns: [] };
    },
    close: () => {},
  };

  return mock as unknown as Client;
}

describe("Correção definitiva de showInRecent (20 cenários isolados com mocks)", () => {
  beforeEach(() => {
    resetHomeRecentlyAddedTestState();
    useHikariStore.setState({ animes: [] });
  });

  // --- PAYLOAD (1–4) ---
  it("1. Payload envia showInRecent: false quando desmarcado explicitamente", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({ showInRecent: false }),
      { cover: false, banner: false },
      false,
      true,
    );
    assert.equal(payload.showInRecentExplicitlyEdited, true);
    assert.equal("showInRecent" in payload, true);
    assert.equal(payload.showInRecent, false);
  });

  it("2. Payload envia showInRecent: true quando marcado explicitamente", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({ showInRecent: true }),
      { cover: false, banner: false },
      false,
      true,
    );
    assert.equal(payload.showInRecentExplicitlyEdited, true);
    assert.equal("showInRecent" in payload, true);
    assert.equal(payload.showInRecent, true);
  });

  it("3. Payload omite showInRecent quando undefined", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({ showInRecent: undefined }),
      { cover: false, banner: false },
    );
    assert.equal("showInRecent" in payload, false);
    assert.equal(payload.showInRecent, undefined);
  });

  it("4. Payload omite showInRecent quando null (nunca converte para true)", () => {
    const animeWithNull = {
      ...makeLocalAnime(),
      showInRecent: null as unknown as boolean,
    };
    const payload = buildAdminCatalogAnimeSavePayload(animeWithNull, {
      cover: false,
      banner: false,
    });
    assert.equal("showInRecent" in payload, false);
    assert.equal(payload.showInRecent, undefined);
  });

  // --- PERSISTÊNCIA (5–9) ---
  it("5. INSERT novo sem showInRecent usa padrão seguro false e marca provided = false", async () => {
    const mock = createMockUpsertTransaction({ existingRows: [] });
    await executeAdminUpsertCatalogAnime(
      {
        id: "local-new-5",
        title: "Novo Anime Sem Campo",
        countryOfOrigin: "JP",
      },
      { withTransactionOverride: mock.withTransactionOverride },
    );
    const upsert = mock.captured.find((q) => q.text.includes('INSERT INTO "catalog_anime"'));
    assert.ok(upsert);
    const valParam = upsert.params[upsert.params.length - 2];
    const providedParam = upsert.params[upsert.params.length - 1];
    assert.equal(valParam, false);
    assert.equal(providedParam, false);
    assert.ok(
      upsert.text.includes(
        `CASE WHEN $${upsert.params.length}::boolean THEN EXCLUDED."show_in_recent" ELSE "catalog_anime"."show_in_recent" END`,
      ),
    );
  });

  it("6. UPDATE existente sem showInRecent preserva valor armazenado (provided = false)", async () => {
    const mock = createMockUpsertTransaction({
      existingRows: [{ id: "anilist-5001", title: "Test Anime", archived_at: null }],
    });
    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-5001",
        title: "Test Anime Editado",
        countryOfOrigin: "JP",
      },
      { withTransactionOverride: mock.withTransactionOverride },
    );
    const upsert = mock.captured.find((q) => q.text.includes('INSERT INTO "catalog_anime"'));
    assert.ok(upsert);
    const providedParam = upsert.params[upsert.params.length - 1];
    assert.equal(providedParam, false);
    assert.equal(upsert.text.includes('COALESCE(EXCLUDED."show_in_recent"'), false);
    assert.ok(
      upsert.text.includes(
        `CASE WHEN $${upsert.params.length}::boolean THEN EXCLUDED."show_in_recent" ELSE "catalog_anime"."show_in_recent" END`,
      ),
    );
  });

  it("7. UPDATE existente com showInRecent: null preserva valor armazenado (provided = false)", async () => {
    const mock = createMockUpsertTransaction({
      existingRows: [{ id: "anilist-5001", title: "Test Anime", archived_at: null }],
    });
    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-5001",
        title: "Test Anime Null",
        showInRecent: null,
        countryOfOrigin: "JP",
      },
      { withTransactionOverride: mock.withTransactionOverride },
    );
    const upsert = mock.captured.find((q) => q.text.includes('INSERT INTO "catalog_anime"'));
    assert.ok(upsert);
    assert.equal(upsert.params[upsert.params.length - 1], false);
  });

  it("8. UPDATE existente com showInRecent: false e flag explícita grava false (provided = true)", async () => {
    const mock = createMockUpsertTransaction({
      existingRows: [{ id: "anilist-5001", title: "Test Anime", archived_at: null }],
    });
    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-5001",
        title: "Test Anime False",
        showInRecent: false,
        showInRecentExplicitlyEdited: true,
        countryOfOrigin: "JP",
      },
      { withTransactionOverride: mock.withTransactionOverride },
    );
    const upsert = mock.captured.find((q) => q.text.includes('INSERT INTO "catalog_anime"'));
    assert.ok(upsert);
    assert.equal(upsert.params[upsert.params.length - 2], false);
    assert.equal(upsert.params[upsert.params.length - 1], true);
  });

  it("9. UPDATE existente com showInRecent: true e flag explícita grava true (provided = true)", async () => {
    const mock = createMockUpsertTransaction({
      existingRows: [{ id: "anilist-5001", title: "Test Anime", archived_at: null }],
    });
    await executeAdminUpsertCatalogAnime(
      {
        id: "anilist-5001",
        title: "Test Anime True",
        showInRecent: true,
        showInRecentExplicitlyEdited: true,
        countryOfOrigin: "JP",
      },
      { withTransactionOverride: mock.withTransactionOverride },
    );
    const upsert = mock.captured.find((q) => q.text.includes('INSERT INTO "catalog_anime"'));
    assert.ok(upsert);
    assert.equal(upsert.params[upsert.params.length - 2], true);
    assert.equal(upsert.params[upsert.params.length - 1], true);
  });

  // --- LEITURA (10–13) ---
  it("10. Mapeamento PostgreSQL preserva false, true e distingue ausência (undefined)", async () => {
    assert.equal(parseOptionalBoolean(false), false);
    assert.equal(parseOptionalBoolean(true), true);
    assert.equal(parseOptionalBoolean("false"), false);
    assert.equal(parseOptionalBoolean("t"), true);
    assert.equal(parseOptionalBoolean(null), undefined);
    assert.equal(parseOptionalBoolean(undefined), undefined);

    const rowFalse: DbCatalogAnimeRow = {
      id: "anilist-5001",
      title: "Test Anime",
      anilistId: 5001,
      malId: null,
      kitsuId: null,
      titleRomaji: "Test Anime",
      titleEnglish: null,
      titleNative: null,
      cover: null,
      banner: null,
      synopsis: null,
      format: "TV",
      status: "RELEASING",
      episodesCount: 12,
      year: 2026,
      season: "SPRING",
      genres: [],
      trailerId: null,
      hidden: false,
      showInRecent: false,
      score: 80,
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const slim = dbCatalogRowToSlim(rowFalse);
    assert.equal(slim.showInRecent, false);

    const merged = mergeRowIntoSlim(
      { ...slim, showInRecent: true } as SlimAnime,
      rowFalse,
    );
    assert.equal(merged.showInRecent, false);

    const metaSql = {
      query: async () => [
        {
          id: "anilist-5001",
          anilistId: 5001,
          malId: null,
          kitsuId: null,
          cover: null,
          banner: null,
          title: "Test Anime",
          titleRomaji: "Test Anime",
          titleEnglish: null,
          titleNative: null,
          hidden: false,
          show_in_recent: false,
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
        {
          id: "anilist-5002",
          anilistId: 5002,
          malId: null,
          kitsuId: null,
          cover: null,
          banner: null,
          title: "Test Anime Absent",
          titleRomaji: "Test Anime Absent",
          titleEnglish: null,
          titleNative: null,
          hidden: false,
          show_in_recent: null,
          updatedAt: "2026-01-02T00:00:00.000Z",
        },
      ],
    } as unknown as Sql;
    const meta = await fetchAdminCatalogSyncMetaFromDb(metaSql, undefined, {
      episodeSqlOverride: createMockEpisodeDbForDefinitive({
        "anilist-5001": false,
        "anilist-5002": null,
      }),
    });
    assert.equal(meta[0]?.showInRecent, false);
    assert.equal("showInRecent" in (meta[1] ?? {}), false);
  });

  it("11. Mapeamento Turso converte 0 -> false, 1 -> true e null -> omitido", async () => {
    const clientFalse = createMockTursoClient(0);
    const rowsFalse = await loadTursoCatalogIndexRows({
      clientOverride: clientFalse,
      bypassCache: true,
    });
    assert.equal(rowsFalse[0]?.showInRecent, false);
    const localFalse = await buildTursoLocalAnimeById("anilist-5001", {
      clientOverride: clientFalse,
      includeBlocked: true,
      bypassCache: true,
    });
    assert.equal(localFalse?.showInRecent, false);

    const clientTrue = createMockTursoClient(1);
    const rowsTrue = await loadTursoCatalogIndexRows({
      clientOverride: clientTrue,
      bypassCache: true,
    });
    assert.equal(rowsTrue[0]?.showInRecent, true);

    const clientNull = createMockTursoClient(null);
    const rowsNull = await loadTursoCatalogIndexRows({
      clientOverride: clientNull,
      bypassCache: true,
    });
    assert.equal("showInRecent" in (rowsNull[0] ?? {}), false);
  });

  it("12. resolveAdminAnimeWithRemote não sobrescreve false remoto com true local obsoleto e preserva edição local pendente", () => {
    const staleLocal = makeLocalAnime({
      showInRecent: true,
      updatedAt: 1500,
      syncedAt: 1500,
    });
    const remoteFalse = makeRemoteAnime({
      showInRecent: false,
      catalogUpdatedAt: 1500,
    });
    const reconciled = resolveAdminAnimeWithRemote(staleLocal, remoteFalse);
    assert.equal(reconciled?.showInRecent, false);

    const pendingLocal = makeLocalAnime({
      showInRecent: false,
      showInRecentExplicitlyEdited: true,
      updatedAt: 3000,
      syncedAt: 1000,
    });
    const remoteOlderTrue = makeRemoteAnime({
      showInRecent: true,
      catalogUpdatedAt: 2000,
    });
    const preserved = resolveAdminAnimeWithRemote(pendingLocal, remoteOlderTrue);
    assert.equal(preserved?.showInRecent, false);

    const metaUpdates = computeAdminCatalogMetaUpdates(
      [staleLocal],
      [
        {
          id: staleLocal.id,
          anilistId: staleLocal.anilistId ?? null,
          malId: null,
          kitsuId: null,
          cover: staleLocal.cover,
          banner: staleLocal.banner,
          title: staleLocal.titleRomaji,
          titleRomaji: staleLocal.titleRomaji,
          titleEnglish: staleLocal.titleEnglish,
          titleNative: staleLocal.titleNative,
          hidden: false,
          showInRecent: false,
          updatedAt: 1500,
        },
      ],
    );
    assert.equal(metaUpdates.length, 1);
    assert.equal(metaUpdates[0]?.showInRecent, false);
  });

  it("13. undefined não apaga boolean local válido em animeToLocal(), upsertAnime() e slimSnapshot()", () => {
    const existing = makeLocalAnime({ showInRecent: false });
    const incomingWithoutField = makeRemoteAnime({ showInRecent: undefined });
    const fromAnimeToLocal = animeToLocal(incomingWithoutField, existing);
    assert.equal(fromAnimeToLocal.showInRecent, false);

    useHikariStore.getState().upsertAnime(existing);
    useHikariStore.getState().upsertAnime(makeLocalAnime({ showInRecent: undefined }));
    assert.equal(
      useHikariStore.getState().animes.find((a) => a.id === existing.id)?.showInRecent,
      false,
    );

    const snap = slimSnapshot(makeRemoteAnime({ showInRecent: false }));
    assert.equal(snap.showInRecent, false);
  });

  // --- ATUALIZAÇÕES INDEPENDENTES (14–17) ---
  it("14. Atualização de episódio/consolidação omite showInRecent (nunca reenvia valor antigo)", () => {
    const anime = makeLocalAnime({
      showInRecent: false,
      seasons: [
        {
          id: "s-1",
          number: 1,
          title: "Temporada 1",
          episodes: [{ id: "ep-1", number: 1, title: "Episódio 1", published: true }],
        },
      ],
    });
    const payload = buildConsolidatedAnimePayload(anime);
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);

    const payloadWithoutFlag = buildConsolidatedAnimePayload(
      makeLocalAnime({ showInRecent: undefined }),
    );
    assert.equal("showInRecent" in payloadWithoutFlag, false);
  });

  it("15. Troca de capa sem alterar checkbox omite showInRecent", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({
        cover: "https://cdn.example.com/nova-capa.jpg",
        showInRecent: false,
      }),
      { cover: true, banner: false },
    );
    assert.equal(payload.coverExplicitlyEdited, true);
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);
  });

  it("16. Troca de banner sem alterar checkbox omite showInRecent", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({
        banner: "https://cdn.example.com/novo-banner.jpg",
        showInRecent: false,
      }),
      { cover: false, banner: true },
    );
    assert.equal(payload.bannerExplicitlyEdited, true);
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);
  });

  it("17. Edição de metadados sem alterar checkbox omite showInRecent", () => {
    const payload = buildAdminCatalogAnimeSavePayload(
      makeLocalAnime({
        titleRomaji: "Título Atualizado",
        synopsis: "Sinopse atualizada",
        score: 91,
        showInRecent: false,
      }),
      { cover: false, banner: false },
    );
    assert.equal(payload.titleRomaji, "Título Atualizado");
    assert.equal(payload.synopsis, "Sinopse atualizada");
    assert.equal(payload.score, 91);
    assert.equal(payload.showInRecentExplicitlyEdited, false);
    assert.equal("showInRecent" in payload, false);
  });

  // --- HOME (18–20) ---
  it("18. Home exclui animes com show_in_recent = false no Episode DB", async () => {
    const epSql = createMockEpisodeDbForDefinitive({
      "anilist-hidden": false,
      "anilist-zero": false,
    });
    const mockSql = {
      query: async () => [],
    } as unknown as Sql;

    const res = await executeGetHomeRecentlyAdded({
      sqlOverride: mockSql,
      episodeSqlOverride: epSql,
      bypassCache: true,
    });
    assert.equal(res.status, "empty");
    assert.equal(res.items.length, 0);
  });

  it("19. Home mantém elegíveis os animes com show_in_recent = true no Episode DB", async () => {
    const epSql = createMockEpisodeDbForDefinitive({
      "anilist-visible": true,
    });
    const mockSql = {
      query: async (text: string) => {
        if (!text.includes("resolved_episodes")) return [];
        assert.equal(text.includes('COALESCE(a."show_in_recent", true)'), false);
        assert.ok(text.includes('ANY($2::text[])'));
        return [
          {
            id: "anilist-visible",
            title: "Visible Recent",
            anilistId: 6003,
            malId: null,
            kitsuId: null,
            titleRomaji: "Visible Recent",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            year: 2026,
            season: "SPRING",
            genres: [],
            score: 80,
            trailerId: null,
            countryOfOrigin: "JP",
            duplicateOfId: null,
            show_in_recent: true,
            hasEpisode: true,
            hasDubbedEpisode: false,
            matchedEpisodeAnimeIds: ["anilist-visible"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
          },
        ];
      },
    } as unknown as Sql;

    const res = await executeGetHomeRecentlyAdded({
      sqlOverride: mockSql,
      episodeSqlOverride: epSql,
      bypassCache: true,
    });
    assert.equal(res.status, "success");
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0]?.id, "anilist-visible");
    assert.equal(res.items[0]?.showInRecent, true);
  });

  it("20. Fallback 42703 no CORE mantém autoridade do Episode DB e falha do Episode DB retorna erro explícito", async () => {
    const epSql = createMockEpisodeDbForDefinitive({
      "anilist-keep-true": true,
      "anilist-filter-false": false,
    });
    const executedQueries: string[] = [];
    const mockMissingOriginSql = {
      query: async (text: string) => {
        if (!text.includes("resolved_episodes")) return [];
        executedQueries.push(text);
        if (executedQueries.length === 1) {
          const err = new Error("column a.country_of_origin does not exist") as Error & {
            code: string;
          };
          err.code = "42703";
          throw err;
        }
        return [
          {
            id: "anilist-keep-true",
            title: "Keep True",
            anilistId: 6004,
            malId: null,
            kitsuId: null,
            titleRomaji: "Keep True",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            year: 2026,
            season: "SPRING",
            genres: [],
            score: 80,
            trailerId: null,
            countryOfOrigin: null,
            duplicateOfId: null,
            show_in_recent: true,
            hasEpisode: true,
            hasDubbedEpisode: false,
            matchedEpisodeAnimeIds: ["anilist-keep-true"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
          },
          {
            id: "anilist-filter-false",
            title: "Filter False",
            anilistId: 6005,
            malId: null,
            kitsuId: null,
            titleRomaji: "Filter False",
            titleEnglish: null,
            titleNative: null,
            cover: null,
            banner: null,
            synopsis: null,
            format: "TV",
            status: "RELEASING",
            episodesCount: 12,
            year: 2026,
            season: "SPRING",
            genres: [],
            score: 80,
            trailerId: null,
            countryOfOrigin: null,
            duplicateOfId: null,
            show_in_recent: true,
            hasEpisode: true,
            hasDubbedEpisode: false,
            matchedEpisodeAnimeIds: ["anilist-filter-false"],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-02T00:00:00.000Z",
          },
        ];
      },
    } as unknown as Sql;

    const resOrigin = await executeGetHomeRecentlyAdded({
      sqlOverride: mockMissingOriginSql,
      episodeSqlOverride: epSql,
      bypassCache: true,
    });
    assert.equal(executedQueries.length, 2);
    assert.equal(executedQueries[1]?.includes('COALESCE(a."show_in_recent", true)'), false);
    assert.equal(resOrigin.status, "success");
    assert.deepEqual(
      resOrigin.items.map((a) => a.id),
      ["anilist-keep-true"],
    );

    const failingEpSql = {
      query: async () => {
        throw new Error("Episode DB unavailable");
      },
    } as unknown as Sql;

    const resMissing = await executeGetHomeRecentlyAdded({
      sqlOverride: mockMissingOriginSql,
      episodeSqlOverride: failingEpSql,
      bypassCache: true,
    });
    assert.equal(resMissing.status, "error");
    assert.equal(resMissing.errorCode, "EPISODE_DB_RECENT_ERROR");
    assert.equal(resMissing.items.length, 0);
  });
});
