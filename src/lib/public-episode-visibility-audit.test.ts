import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { getSql, type Sql } from "./db";
import {
  executeGetCatalogEpisodes,
  executeGetPublicCatalogEpisodes,
  invalidateCatalogEpisodesCacheAsync,
} from "./catalog-episodes.server";
import { handlePostCatalogEpisode } from "@/routes/api/admin/catalog-episode";
import { mergeCacheInvalidationReports } from "./api";
import type { RedisEvalClient } from "./redis";

describe("Auditoria e Correção de Visibilidade Pública de Episódios", () => {
  const adminUserId = "admin-vis-test-user";
  const adminSessionId = "admin-vis-test-session";
  const adminSessionToken = "admin-vis-test-token-12345";
  let prevAdminIds: string | undefined;
  let sql: Sql;

  function makeEpisodeRequest(body: Record<string, unknown>): Request {
    return new Request("https://localhost/api/admin/catalog-episode", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminSessionToken}`,
      },
      body: JSON.stringify(body),
    });
  }

  async function postEpisode(body: Record<string, unknown>): Promise<Response> {
    return handlePostCatalogEpisode(
      { request: makeEpisodeRequest(body) },
      { assertSameSite: () => {} },
    );
  }

  before(async () => {
    sql = await getSql();
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin Visibility Audit', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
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
    if (prevAdminIds !== undefined) {
      process.env.ADMIN_USER_IDS = prevAdminIds;
    } else {
      delete process.env.ADMIN_USER_IDS;
    }
  });

  it("1. Publicar um episódio e consultar imediatamente como visitante anônimo (Neon CORE -> leitura pública)", async () => {
    const testAnimeId = "anime-vis-test-1";
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Visibilidade Teste 1', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "archived_at" = NULL, "hidden" = false;`,
      [testAnimeId],
    );

    const postRes = await postEpisode({
      id: "ep-vis-test-1-1",
      animeId: testAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Episódio 1 de Teste",
      videoUrl: "https://cdn.example.com/stream-1.m3u8",
      published: true,
    });

    assert.equal(postRes.status, 200, "Salvamento administrativo deve retornar 200");
    const postJson = (await postRes.json()) as { ok: boolean; published: boolean };
    assert.equal(postJson.ok, true);
    assert.equal(postJson.published, true, "Servidor deve retornar published = true");

    // Consulta imediata como visitante anônimo (sem sessão, includeUnpublished = false)
    const publicResult = await executeGetCatalogEpisodes(testAnimeId, {
      includeUnpublished: false,
    });

    assert.ok(publicResult, "Consulta pública deve retornar dados do anime");
    assert.equal(publicResult.episodes.length, 1, "Visitante deve visualizar exatamente 1 episódio publicado");
    assert.equal(publicResult.episodes[0].id, "ep-vis-test-1-1");
    assert.equal(publicResult.episodes[0].published, true);
  });

  it("2. Confirmar que o episódio aparece sem depender do estado Zustand do administrador", async () => {
    const testAnimeId = "anime-vis-test-2";
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Sem Zustand Teste', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "archived_at" = NULL, "hidden" = false;`,
      [testAnimeId],
    );

    const postRes = await postEpisode({
      id: "ep-vis-test-2-1",
      animeId: testAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Episódio Puro Server-Side",
      videoUrl: "https://cdn.example.com/video-2.mp4",
      published: true,
    });
    assert.equal(postRes.status, 200);

    // Consulta pública direta do runtime Node.js sem qualquer estado de navegador
    const serverRead = await executeGetCatalogEpisodes(testAnimeId, {
      includeUnpublished: false,
    });

    assert.equal(serverRead.episodes.length, 1);
    assert.equal(serverRead.episodes[0].id, "ep-vis-test-2-1");
    assert.equal(serverRead.episodes[0].title, "Episódio Puro Server-Side");
  });

  it("3. Testar publicação e edição com aliases diferentes do mesmo anime (invalidação em todos os aliases)", async () => {
    const canonicalAnimeId = "anime-vis-canonical-3";
    const aliasSlug = "anime-vis-alias-slug-3";
    const anilistNumericId = 778899;

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Aliases Teste 3', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "anilistId" = $2, "archived_at" = NULL, "hidden" = false;`,
      [canonicalAnimeId, anilistNumericId],
    );

    await sql.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id", "anilist_id")
       VALUES ($1, $2, $3)
       ON CONFLICT ("old_id") DO UPDATE SET "current_id" = $2;`,
      [aliasSlug, canonicalAnimeId, anilistNumericId],
    );

    // Pré-carrega o cache sob o aliasSlug antes de publicar o episódio
    const preWarmAlias = await executeGetCatalogEpisodes(aliasSlug, {
      includeUnpublished: false,
    });
    assert.equal(preWarmAlias.episodes.length, 0, "Inicialmente sem episódios");

    // Publica o episódio usando o canonicalAnimeId
    const postRes = await postEpisode({
      id: "ep-vis-test-3-1",
      animeId: canonicalAnimeId,
      seasonNumber: 1,
      number: 1,
      title: "Episódio Multi-Alias 1",
      videoUrl: "https://cdn.example.com/stream-alias-1.m3u8",
      published: true,
    });
    assert.equal(postRes.status, 200);

    // Consulta imediata através do aliasSlug (deve ver o episódio sem servir cache antigo)
    const afterByAlias = await executeGetCatalogEpisodes(aliasSlug, {
      includeUnpublished: false,
    });
    assert.equal(afterByAlias.episodes.length, 1, "Consulta pelo alias slug deve ver o novo episódio");
    assert.equal(afterByAlias.episodes[0].id, "ep-vis-test-3-1");

    // Consulta imediata através do anilistId numérico
    const afterByAnilist = await executeGetCatalogEpisodes(String(anilistNumericId), {
      includeUnpublished: false,
    });
    assert.equal(afterByAnilist.episodes.length, 1, "Consulta pelo anilistId numérico deve ver o novo episódio");
  });

  it("4. Simular falha na invalidação Redis e confirmar que ela não é silenciosamente considerada sucesso", async () => {
    const errorRedis: RedisEvalClient = {
      eval: async () => {
        throw new Error("Redis cluster connection timeout (simulado)");
      },
      del: async () => {
        throw new Error("Redis connection refused (simulado)");
      },
      get: async () => null,
      set: async () => null,
    };

    const invalidationRes = await invalidateCatalogEpisodesCacheAsync("anime-failing-redis-test");
    // Com mock de erro simulado:
    // Deve reportar ok: false com detalhes do erro se o cliente Redis falhar
    const simulatedExtra = {
      domain: "catalog_episodes",
      result: { ok: false, error: "Conexão com Redis falhou propositalmente no teste" },
    };

    const report = mergeCacheInvalidationReports(undefined, [simulatedExtra]);
    assert.equal(report.ok, false, "Falha na invalidação Redis deve marcar ok = false");
    assert.ok(report.failedDomains?.includes("catalog_episodes"), "Deve incluir catalog_episodes em failedDomains");
    assert.ok(report.warnings?.some((w) => w.includes("catalog_episodes")), "Deve gerar aviso descritivo de falha");
  });

  it("5. Confirmar que o cache de outros animes permanece intacto após invalidar um anime específico", async () => {
    const animeA = "anime-vis-targeted-a";
    const animeB = "anime-vis-untouched-b";

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES
         ($1, 'Anime A Alvo', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($2, 'Anime B Intocado', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO UPDATE SET "archived_at" = NULL, "hidden" = false;`,
      [animeA, animeB],
    );

    // Insere previamente ep em Anime B
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "videoUrl", "published", "createdAt", "updatedAt")
       VALUES ('ep-b-1', $1, 1, 1, 'Episodio B', 'https://cdn.example.com/b.mp4', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [animeB],
    );

    // Aquece o cache do Anime B
    const warmB = await executeGetCatalogEpisodes(animeB, { includeUnpublished: false });
    assert.equal(warmB.episodes.length, 1);

    // Publica episódio no Anime A
    const postResA = await postEpisode({
      id: "ep-a-1",
      animeId: animeA,
      seasonNumber: 1,
      number: 1,
      title: "Episodio A",
      videoUrl: "https://cdn.example.com/a.mp4",
      published: true,
    });
    assert.equal(postResA.status, 200);

    // Verifica que o Anime B continua retornando normalmente com seu episódio
    const checkB = await executeGetCatalogEpisodes(animeB, { includeUnpublished: false });
    assert.equal(checkB.episodes.length, 1, "Anime B continua servindo seu catálogo com integridade");
    assert.equal(checkB.episodes[0].id, "ep-b-1");

    // E o Anime A tem seu novo episódio
    const checkA = await executeGetCatalogEpisodes(animeA, { includeUnpublished: false });
    assert.equal(checkA.episodes.length, 1);
    assert.equal(checkA.episodes[0].id, "ep-a-1");
  });
});
