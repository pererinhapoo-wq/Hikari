import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { dbSource, getSql, type Sql } from "@/lib/db";
import { executeAdminUpsertCatalogAnime } from "@/lib/catalog-admin-ops.server";
import {
  fetchBatchAnimeMetadataForSync,
  persistAnimeMetadataRelations,
} from "@/lib/catalog-metadata.server";
import {
  buildLocalAnimeFromDb,
  invalidateCatalogIndex,
} from "@/lib/catalog-server-overlay.server";
import { executeFetchAnimeDetail } from "@/lib/api";
import { isExternalAniListEnabled } from "@/lib/anilist-mode";
import {
  queryCharactersLocal,
  queryPeopleLocal,
  queryPersonWorksLocal,
  queryStudioWorksLocal,
} from "@/lib/entity-works.server";
import { handleGetBackup, handlePostBackup } from "@/routes/api/admin/backup";
import {
  getTursoCatalogClient,
  resetTursoCatalogClientForTests,
} from "@/lib/turso-catalog";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { buildTursoLocalAnimeById } from "@/lib/turso-catalog-read.server";
import {
  syncCatalogNeonToTurso,
  type TursoSyncRedisLike,
} from "@/lib/turso-sync.server";

function createInMemoryRedis(): TursoSyncRedisLike {
  const store = new Map<string, string>();
  return {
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
    async eval(script, keys, args) {
      const key = keys[0] ?? "";
      const token = String(args[0] ?? "");
      if (script.includes("EXPIRE")) {
        return (store.get(key) === token ? 1 : 0) as never;
      }
      if (script.includes("DEL")) {
        if (store.get(key) === token) {
          store.delete(key);
          return 1 as never;
        }
        return 0 as never;
      }
      return 0 as never;
    },
  };
}

function installGlobalTursoMemoryClient(client: Client): void {
  process.env.TURSO_CATALOG_DATABASE_URL = "https://unit-test.turso.io";
  process.env.TURSO_CATALOG_AUTH_TOKEN = "unit-test-token-not-real";
  const placeholder = getTursoCatalogClient();
  assert.ok(placeholder);
  const ref = globalThis as unknown as {
    __hikariTursoCatalogClientEntry__?: { fingerprint: string; client: Client };
  };
  assert.ok(ref.__hikariTursoCatalogClientEntry__);
  ref.__hikariTursoCatalogClientEntry__.client = client;
}

describe("Regressão Definitiva de Metadados do Catálogo (ANILIST_EXTERNAL_ENABLED=false)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const adminUserId = `admin-meta-${runTag}`;
  const adminSessionId = `sess-meta-${runTag}`;
  const adminSessionToken = `tok-meta-${runTag}`;

  const prevEnv = {
    ANILIST_EXTERNAL_ENABLED: process.env.ANILIST_EXTERNAL_ENABLED,
    VITE_ANILIST_EXTERNAL_ENABLED: process.env.VITE_ANILIST_EXTERNAL_ENABLED,
    HIKARI_CATALOG_READ_SOURCE: process.env.HIKARI_CATALOG_READ_SOURCE,
    TURSO_CATALOG_SYNC_ENABLED: process.env.TURSO_CATALOG_SYNC_ENABLED,
    TURSO_CATALOG_DATABASE_URL: process.env.TURSO_CATALOG_DATABASE_URL,
    TURSO_CATALOG_AUTH_TOKEN: process.env.TURSO_CATALOG_AUTH_TOKEN,
    ADMIN_USER_IDS: process.env.ADMIN_USER_IDS,
  };
  const originalFetch = globalThis.fetch;

  const animeMainId = `990101${Math.floor(Math.random() * 900 + 100)}`;
  const animeEmptyId = `990102${Math.floor(Math.random() * 900 + 100)}`;
  const animeHiddenId = `990103${Math.floor(Math.random() * 900 + 100)}`;
  const animeCnId = `990104${Math.floor(Math.random() * 900 + 100)}`;
  const animeBackupId = `990105${Math.floor(Math.random() * 900 + 100)}`;

  const createdAnimeIds = [
    animeMainId,
    animeEmptyId,
    animeHiddenId,
    animeCnId,
    animeBackupId,
  ];
  const openTursoClients: Client[] = [];

  before(async () => {
    process.env.ANILIST_EXTERNAL_ENABLED = "false";
    process.env.VITE_ANILIST_EXTERNAL_ENABLED = "false";
    process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
    process.env.ADMIN_USER_IDS = prevEnv.ADMIN_USER_IDS
      ? `${prevEnv.ADMIN_USER_IDS},${adminUserId}`
      : adminUserId;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (/anilist\.co|kitsu\.app|jikan\.moe/i.test(url)) {
        throw new Error(`Chamada externa proibida com ANILIST_EXTERNAL_ENABLED=false: ${url}`);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    if (dbSource !== "pglite") return;
    const sql = await getSql();
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin Metadata Test', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [adminUserId, `${adminUserId}@hikaritv.test`],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3);`,
      [adminSessionId, adminSessionToken, adminUserId],
    );
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    resetTursoCatalogClientForTests();
    invalidateCatalogIndex();
    for (const c of openTursoClients) {
      try {
        c.close();
      } catch {
        // ignore close errors
      }
    }

    process.env.ANILIST_EXTERNAL_ENABLED = prevEnv.ANILIST_EXTERNAL_ENABLED;
    process.env.VITE_ANILIST_EXTERNAL_ENABLED = prevEnv.VITE_ANILIST_EXTERNAL_ENABLED;
    process.env.HIKARI_CATALOG_READ_SOURCE = prevEnv.HIKARI_CATALOG_READ_SOURCE;
    process.env.TURSO_CATALOG_SYNC_ENABLED = prevEnv.TURSO_CATALOG_SYNC_ENABLED;
    process.env.TURSO_CATALOG_DATABASE_URL = prevEnv.TURSO_CATALOG_DATABASE_URL;
    process.env.TURSO_CATALOG_AUTH_TOKEN = prevEnv.TURSO_CATALOG_AUTH_TOKEN;
    process.env.ADMIN_USER_IDS = prevEnv.ADMIN_USER_IDS;

    if (dbSource !== "pglite") return;
    const sql = await getSql();
    await sql.query(`DELETE FROM "character_voice_actor" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "anime_character" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "anime_staff" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "anime_studio" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "anime_company" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "catalog_anime_id_alias" WHERE "current_id" = ANY($1::text[]) OR "old_id" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [createdAnimeIds]);
    await sql.query(`DELETE FROM "session" WHERE "token" = $1;`, [adminSessionToken]);
    await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [adminUserId]);
  });

  it("1. Mantém AniList externo desativado e persiste/lê todos os metadados via Neon sem chamadas externas", async () => {
    assert.equal(isExternalAniListEnabled(), false);

    const upsertRes = await executeAdminUpsertCatalogAnime({
      id: animeMainId,
      titleRomaji: `Chronicles of Metadata ${runTag}`,
      titleEnglish: `Metadata Chronicles ${runTag}`,
      titleNative: "メタデータ年代記",
      format: "TV",
      status: "FINISHED",
      year: 2024,
      season: "SPRING",
      episodesCount: 12,
      genres: ["Ação", "Fantasia"],
      tags: ["Viagem no Tempo", "Drama Psicológico"],
      studios: ["Studio Trigger Test"],
      producers: ["Aniplex Test"],
      licensors: ["Crunchyroll Test"],
      characters: [
        {
          id: 71001,
          name: { full: `Heroina Alfa ${runTag}`, native: "アルファ" },
          role: "MAIN",
          image: "https://cdn.example/char-alfa.jpg",
          voiceActors: [
            {
              id: 81001,
              name: { full: `Seiyuu Kana ${runTag}`, native: "カナ" },
              image: "https://cdn.example/va-kana.jpg",
              language: "Japanese",
            },
            {
              id: 81002,
              name: { full: `Dubladora Maria ${runTag}` },
              image: "https://cdn.example/va-maria.jpg",
              language: "Portuguese",
            },
          ],
        },
        {
          id: 71002,
          name: { full: `Rival Beta ${runTag}` },
          role: "SUPPORTING",
          voiceActors: [],
        },
      ],
      staff: [
        { id: 91001, name: `Diretor Hiroyuki ${runTag}`, role: "Diretor" },
        { id: 91002, name: `Roteirista Kazuki ${runTag}`, role: "Roteiro" },
        { id: 91003, name: `Compositor Hiroyuki ${runTag}`, role: "Música" },
      ],
    });

    assert.equal(upsertRes.ok, true);
    assert.equal(upsertRes.savedId, animeMainId);

    // Lê direto de buildLocalAnimeFromDb e também via executeFetchAnimeDetail com AniList desativado
    invalidateCatalogIndex();
    const localAnime = await buildLocalAnimeFromDb(animeMainId, { bypassCache: true });
    assert.ok(localAnime);
    assert.deepEqual(localAnime.tags, ["Viagem no Tempo", "Drama Psicológico"]);
    assert.deepEqual(localAnime.studios, ["Studio Trigger Test"]);
    assert.deepEqual(localAnime.producers, ["Aniplex Test"]);
    assert.deepEqual(localAnime.licensors, ["Crunchyroll Test"]);
    assert.equal(localAnime.characters?.length, 2);
    assert.equal(localAnime.characters?.[0]?.name.full, `Heroina Alfa ${runTag}`);
    assert.equal(localAnime.characters?.[0]?.role, "MAIN");
    assert.equal(localAnime.characters?.[0]?.voiceActors.length, 2);
    assert.deepEqual(
      localAnime.characters?.[0]?.voiceActors.map((v) => ({
        name: v.name.full,
        language: v.language,
      })),
      [
        { name: `Seiyuu Kana ${runTag}`, language: "Japanese" },
        { name: `Dubladora Maria ${runTag}`, language: "Portuguese" },
      ],
    );
    assert.deepEqual(
      localAnime.staff?.map((s) => ({ name: s.name, role: s.role })),
      [
        { name: `Compositor Hiroyuki ${runTag}`, role: "Música" },
        { name: `Diretor Hiroyuki ${runTag}`, role: "Diretor" },
        { name: `Roteirista Kazuki ${runTag}`, role: "Roteiro" },
      ],
    );

    const detail = await executeFetchAnimeDetail(animeMainId);
    assert.ok(detail);
    assert.deepEqual(detail.tags, ["Viagem no Tempo", "Drama Psicológico"]);
    assert.deepEqual(detail.studios, ["Studio Trigger Test"]);
    assert.deepEqual(detail.producers, ["Aniplex Test"]);
    assert.deepEqual(detail.licensors, ["Crunchyroll Test"]);
    assert.equal(detail.characters?.length, 2);
    assert.equal(detail.staff?.length, 3);
  });

  it("2. Atualiza relacionamentos sem deixar órfãos em character_voice_actor e trata anime sem metadados com arrays vazios", async () => {
    const sql = await getSql();

    // Atualiza o mesmo anime substituindo personagem e dublador
    await persistAnimeMetadataRelations(
      sql,
      animeMainId,
      {
        tags: ["Viagem no Tempo", "Mecha"],
        studios: ["Studio Trigger Test"],
        producers: ["Aniplex Test"],
        licensors: ["Crunchyroll Test"],
        characters: [
          {
            id: 71001,
            name: { full: `Heroina Alfa ${runTag}`, native: "アルファ" },
            role: "MAIN",
            image: "https://cdn.example/char-alfa.jpg",
            voiceActors: [
              {
                id: 81001,
                name: { full: `Seiyuu Kana ${runTag}`, native: "カナ" },
                image: "https://cdn.example/va-kana.jpg",
                language: "Japanese",
              },
              {
                id: 81002,
                name: { full: `Dubladora Maria ${runTag}` },
                image: "https://cdn.example/va-maria.jpg",
                language: "Portuguese",
              },
            ],
          },
        ],
        staff: [
          { id: 91001, name: `Diretor Hiroyuki ${runTag}`, role: "Diretor" },
          { id: 91002, name: `Roteirista Kazuki ${runTag}`, role: "Roteiro" },
        ],
      },
      { replaceExisting: true },
    );

    const vaCountRows = await sql.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM "character_voice_actor" WHERE "animeId" = $1;`,
      [animeMainId],
    );
    assert.equal(Number(vaCountRows[0]?.c), 2);

    // Anime sem metadados não quebra nem chama AniList
    const emptyRes = await executeAdminUpsertCatalogAnime({
      id: animeEmptyId,
      titleRomaji: `Anime Sem Metadados ${runTag}`,
      format: "TV",
      status: "FINISHED",
      year: 2022,
    });
    assert.equal(emptyRes.ok, true);

    invalidateCatalogIndex();
    const emptyDetail = await buildLocalAnimeFromDb(animeEmptyId, { bypassCache: true });
    assert.ok(emptyDetail);
    assert.deepEqual(emptyDetail.tags, []);
    assert.deepEqual(emptyDetail.studios, []);
    assert.deepEqual(emptyDetail.producers, []);
    assert.deepEqual(emptyDetail.licensors, []);
    assert.deepEqual(emptyDetail.characters, []);
    assert.deepEqual(emptyDetail.staff, []);
  });

  it("3. Backup POST/GET normaliza formatos plain e AniList ({ nodes/edges }) e preserva metadados completos na exportação", async () => {
    const sql = await getSql();
    const payload = {
      animes: [
        {
          id: animeBackupId,
          titleRomaji: `Backup Metadata Anime ${runTag}`,
          titleEnglish: `Backup Metadata EN ${runTag}`,
          format: "TV",
          status: "RELEASING",
          year: 2025,
          genres: ["Sci-Fi"],
          tags: [{ name: "Cyberpunk", isMediaSpoiler: false }, { name: "Spoiler Oculto", isMediaSpoiler: true }],
          studios: { nodes: [{ name: "Science SARU Test", isAnimationStudio: true }, { name: "Bandai Namco Test", isAnimationStudio: false }] },
          licensors: ["Netflix Test"],
          characters: {
            edges: [
              {
                role: "MAIN",
                node: {
                  id: 72001,
                  name: { full: `Momo Ayase ${runTag}`, native: "モモ" },
                  image: { large: "https://cdn.example/momo.jpg" },
                },
                voiceActors: [
                  {
                    id: 82001,
                    name: { full: `Shion Wakayama ${runTag}` },
                    language: "Japanese",
                    image: { large: "https://cdn.example/shion.jpg" },
                  },
                ],
              },
            ],
          },
          staff: {
            edges: [
              {
                role: "Director",
                node: {
                  id: 92001,
                  name: { full: `Fuga Yamashiro ${runTag}` },
                  image: { large: "https://cdn.example/fuga.jpg" },
                },
              },
            ],
          },
        },
      ],
    };

    const req = new Request("https://hikaritv.cc.cd/api/admin/backup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSessionToken}`,
      },
      body: JSON.stringify(payload),
    });

    const postRes = await handlePostBackup({ request: req }, { assertSameSite: () => {} });
    assert.equal(postRes.status, 200);
    const postJson = (await postRes.json()) as { ok: boolean; imported?: number; upserted?: number };
    assert.equal(postJson.ok, true);

    const localBackup = await buildLocalAnimeFromDb(animeBackupId, { bypassCache: true });
    assert.ok(localBackup);
    assert.deepEqual(localBackup.tags, ["Cyberpunk"]);
    assert.ok(localBackup.studios?.includes("Science SARU Test"));
    assert.ok(localBackup.producers?.includes("Bandai Namco Test"));
    assert.deepEqual(localBackup.licensors, ["Netflix Test"]);
    assert.equal(localBackup.characters?.[0]?.name.full, `Momo Ayase ${runTag}`);
    assert.equal(localBackup.characters?.[0]?.voiceActors?.[0]?.name.full, `Shion Wakayama ${runTag}`);
    assert.equal(localBackup.characters?.[0]?.voiceActors?.[0]?.language, "Japanese");
    assert.equal(localBackup.staff?.[0]?.name, `Fuga Yamashiro ${runTag}`);

    // Verifica exportação em lote via fetchBatchAnimeMetadataForSync e GET /api/admin/backup
    const batchMeta = await fetchBatchAnimeMetadataForSync(sql, [animeBackupId]);
    assert.deepEqual(batchMeta.tagsByAnimeId.get(animeBackupId), ["Cyberpunk"]);
    assert.ok(batchMeta.relatedEntitiesJsonByAnimeId.get(animeBackupId)?.includes("Science SARU Test"));

    const exportReq = new Request("https://hikaritv.cc.cd/api/admin/backup?format=json&type=catalog", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${adminSessionToken}`,
      },
    });
    const exportRes = await handleGetBackup({ request: exportReq });
    assert.equal(exportRes.status, 200);
    const exportJson = (await exportRes.json()) as { animes?: Array<Record<string, unknown>> };
    const exportedAnime = exportJson.animes?.find((a) => a.id === animeBackupId);
    assert.ok(exportedAnime);
    assert.deepEqual(exportedAnime.tags, ["Cyberpunk"]);
    assert.ok(Array.isArray(exportedAnime.characters) && exportedAnime.characters.length === 1);
    assert.ok(Array.isArray(exportedAnime.staff) && exportedAnime.staff.length === 1);
  });

  it("4. Sincroniza Neon -> Turso e lê todos os metadados no modo Turso sem consultar Neon nem AniList", async () => {
    const sql = await getSql();
    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;
    openTursoClients.push(tursoClient);
    await ensureTursoCatalogSchema({ clientOverride: tursoClient });

    const redis = createInMemoryRedis();
    const syncRes = await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql as Sql,
      redisClient: redis,
      entities: ["catalog_anime"],
    });
    assert.equal(syncRes.ok, true, `Sync error: ${JSON.stringify(syncRes.errors)}`);

    // Leitura direta Turso (sem Neon): precisa retornar tags, studios, producers, licensors, characters+voiceActors+language e staff
    const tursoAnime = await buildTursoLocalAnimeById(animeMainId, {
      clientOverride: tursoClient,
      bypassVisibilityCache: true,
    });
    assert.ok(tursoAnime);
    assert.deepEqual(tursoAnime.tags, ["Viagem no Tempo", "Drama Psicológico"]);
    assert.deepEqual(tursoAnime.studios, ["Studio Trigger Test"]);
    assert.deepEqual(tursoAnime.producers, ["Aniplex Test"]);
    assert.deepEqual(tursoAnime.licensors, ["Crunchyroll Test"]);
    assert.equal(tursoAnime.characters?.length, 1);
    assert.equal(tursoAnime.characters?.[0]?.name.full, `Heroina Alfa ${runTag}`);
    assert.deepEqual(
      tursoAnime.characters?.[0]?.voiceActors.map((v) => ({
        name: v.name.full,
        language: v.language,
      })),
      [
        { name: `Seiyuu Kana ${runTag}`, language: "Japanese" },
        { name: `Dubladora Maria ${runTag}`, language: "Portuguese" },
      ],
    );
    assert.deepEqual(
      tursoAnime.staff?.map((s) => ({ name: s.name, role: s.role })),
      [
        { name: `Diretor Hiroyuki ${runTag}`, role: "Diretor" },
        { name: `Roteirista Kazuki ${runTag}`, role: "Roteiro" },
      ],
    );

    // Garante também executeFetchAnimeDetail com HIKARI_CATALOG_READ_SOURCE=turso
    process.env.HIKARI_CATALOG_READ_SOURCE = "turso";
    installGlobalTursoMemoryClient(tursoClient);
    invalidateCatalogIndex();
    const detailFromTurso = await executeFetchAnimeDetail(animeMainId);
    assert.ok(detailFromTurso);
    assert.deepEqual(detailFromTurso.tags, ["Viagem no Tempo", "Mecha"]);
    assert.deepEqual(detailFromTurso.studios, ["Studio Trigger Test"]);
    assert.equal(detailFromTurso.characters?.[0]?.voiceActors?.length, 2);

    // Restaura read source para Neon para os demais checks
    process.env.HIKARI_CATALOG_READ_SOURCE = "neon";
    invalidateCatalogIndex();
  });

  it("5. Consultas locais de estúdio, pessoa (dublador + equipe técnica), personagem e busca funcionam em Neon e Turso respeitando visibilidade pública", async () => {
    const sql = await getSql();

    // Cria anime oculto e donghua (CN) compartilhando mesmo estúdio/personagem/pessoa para provar filtro de visibilidade
    await executeAdminUpsertCatalogAnime({
      id: animeHiddenId,
      titleRomaji: `Hidden Metadata Work ${runTag}`,
      format: "TV",
      status: "FINISHED",
      year: 2024,
      hidden: true,
      studios: ["Studio Trigger Test"],
      characters: [
        {
          id: 71099,
          name: { full: `Hidden Char ${runTag}` },
          role: "MAIN",
          voiceActors: [{ id: 81001, name: { full: `Seiyuu Kana ${runTag}` }, language: "Japanese" }],
        },
      ],
      staff: [{ id: 91001, name: `Diretor Hiroyuki ${runTag}`, role: "Diretor" }],
    });

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "titleRomaji", "format", "status", "year", "country_of_origin", "hidden", "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'TV', 'FINISHED', 2024, 'CN', false, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "country_of_origin" = 'CN', "hidden" = false;`,
      [animeCnId, `Donghua Metadata Work ${runTag}`],
    );
    await persistAnimeMetadataRelations(sql, animeCnId, {
      studios: ["Studio Trigger Test"],
      characters: [
        {
          id: 71098,
          name: { full: `Donghua Char ${runTag}` },
          role: "MAIN",
          voiceActors: [{ id: 81001, name: { full: `Seiyuu Kana ${runTag}` }, language: "Chinese" }],
        },
      ],
    });

    const tursoClient = createClient({ url: ":memory:" }) as unknown as Client;
    openTursoClients.push(tursoClient);
    await ensureTursoCatalogSchema({ clientOverride: tursoClient });
    await syncCatalogNeonToTurso({
      allowExecutionForTest: true,
      clientOverride: tursoClient,
      neonSql: sql as Sql,
      redisClient: createInMemoryRedis(),
      entities: ["catalog_anime"],
    });

    for (const source of ["neon", "turso"] as const) {
      const opts =
        source === "turso"
          ? { sourceOverride: "turso" as const, tursoClientOverride: tursoClient }
          : { sourceOverride: "neon" as const };

      const studioRes = await queryStudioWorksLocal(
        { studioName: "Studio Trigger Test" },
        opts,
      );
      assert.equal(studioRes.kind, "studio");
      assert.deepEqual(
        studioRes.studioAnimes?.map((a) => a.id),
        [animeMainId],
        `[${source}] studio works deve excluir ocultos e CN`,
      );

      const vaRes = await queryPersonWorksLocal(
        { personName: `Seiyuu Kana ${runTag}`, personId: 81001, prefer: "dublador" },
        opts,
      );
      assert.equal(vaRes.kind, "dublador");
      assert.equal(vaRes.dubladorWorks?.length, 1);
      assert.equal(vaRes.dubladorWorks?.[0]?.animeId, animeMainId);
      assert.equal(vaRes.dubladorWorks?.[0]?.characterName, `Heroina Alfa ${runTag}`);

      const staffRes = await queryPersonWorksLocal(
        { personName: `Diretor Hiroyuki ${runTag}`, personId: 91001, prefer: "staff" },
        opts,
      );
      assert.equal(staffRes.kind, "staff");
      assert.equal(staffRes.staffWorks?.length, 1);
      assert.equal(staffRes.staffWorks?.[0]?.animeId, animeMainId);
      assert.equal(staffRes.staffWorks?.[0]?.role, "Diretor");

      const charSearch = await queryCharactersLocal({ query: `Heroina Alfa ${runTag}` }, opts);
      assert.equal(charSearch.items.length, 1);
      assert.equal(charSearch.items[0]?.anime?.id, animeMainId);

      const hiddenCharSearch = await queryCharactersLocal({ query: `Hidden Char ${runTag}` }, opts);
      assert.equal(hiddenCharSearch.items.length, 0);

      const cnCharSearch = await queryCharactersLocal({ query: `Donghua Char ${runTag}` }, opts);
      assert.equal(cnCharSearch.items.length, 0);

      const peopleSearch = await queryPeopleLocal({ query: `Seiyuu Kana ${runTag}` }, opts);
      assert.equal(peopleSearch.items.length, 1);
      assert.equal(peopleSearch.items[0]?.name.full, `Seiyuu Kana ${runTag}`);
    }
  });
});
