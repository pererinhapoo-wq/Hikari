import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AdminGuardError } from "./auth/admin-guard";
import { CrossSiteRequestError } from "./auth/isolation.server";
import { ANITUBE22_PROVIDER, parseAnitube22PlayerUrl } from "./anitube22";
import { getSql } from "./db";
import {
  handleGetEpisodeSources,
  handlePostEpisodeSources,
} from "@/routes/api/episode-sources";
import { deleteEpisodeSourcesForEpisode, listEpisodeSources } from "./sources";

const VALID_ANITUBE_SUB_URL =
  "https://www.anitube22.vip/playerricas.php?name=apphd/612345.mp4&img=https://www.hinatasoul.com/media/videos/tmb/612345/default.jpg&pais=pais=BR&time=1770000000&url=https://173fe263eae04670ecfcebf237fd6480.r2.cloudflarestorage.com/zful/612345.mp4";

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

describe("Segurança da API /api/episode-sources (T8.1)", () => {
  it("1. GET sem autenticação retorna 401 e usuário não-admin retorna 403 sem consultar fontes", async () => {
    let listCalled = false;

    const req = new Request(
      "https://hikaritv.cc.cd/api/episode-sources?episodeId=ep-sec-1&includeBroken=1",
    );

    const unauthRes = await handleGetEpisodeSources(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError(
            "Não autenticado. É necessário estar logado para acessar operações administrativas.",
            401,
          );
        },
        listSources: async () => {
          listCalled = true;
          return [];
        },
      },
    );
    assert.equal(unauthRes.status, 401);
    assert.equal(listCalled, false);

    const forbiddenRes = await handleGetEpisodeSources(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError(
            "Acesso proibido. Esta conta não possui privilégios administrativos no Hikari.",
            403,
          );
        },
        listSources: async () => {
          listCalled = true;
          return [];
        },
      },
    );
    assert.equal(forbiddenRes.status, 403);
    assert.equal(listCalled, false);

    // Também verifica comportamento real do requireAdminUser sem credenciais (401)
    const realUnauthRes = await handleGetEpisodeSources(
      { request: req },
      {
        assertSameSite: () => {},
        listSources: async () => {
          listCalled = true;
          return [];
        },
      },
    );
    assert.equal(realUnauthRes.status, 401);
    assert.equal(listCalled, false);
  });

  it("2. GET com administrador autorizado preserva formato exato de resposta", async () => {
    const req = new Request(
      "https://hikaritv.cc.cd/api/episode-sources?episodeId=ep-sec-2&includeBroken=1",
    );

    const res = await handleGetEpisodeSources(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        listSources: async (episodeId) => [
          {
            id: VALID_UUID,
            episodeId,
            provider: ANITUBE22_PROVIDER,
            externalId: "612345",
            lang: "sub",
            quality: "1080p",
            priority: 0,
            status: "active",
            failCount: 0,
            lastCheckedAt: null,
            namePath: "apphd/612345.mp4",
            urlPath: "https://r2.example.com/zful/612345.mp4",
            imgUrl: "https://cdn.example.com/tmb.jpg",
          },
        ],
      },
    );

    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.episodeId, "ep-sec-2");
    assert.equal(Array.isArray(body.sub), true);
    assert.equal(Array.isArray(body.dub), true);
    assert.equal(Array.isArray(body.sources), true);
    assert.equal(body.sub.length, 1);
    assert.equal(body.dub.length, 0);
    assert.equal(body.sources[0].id, VALID_UUID);
  });

  it("3. POST sem autenticação ou sem privilégio de admin não executa nenhuma operação", async () => {
    let anyOpCalled = false;
    const req = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "upsert",
        episodeId: "ep-sec-3",
        externalId: VALID_ANITUBE_SUB_URL,
        lang: "sub",
      }),
    });

    const unauthRes = await handlePostEpisodeSources(
      { request: req.clone() },
      {
        assertSameSite: () => {},
        upsertSource: async () => {
          anyOpCalled = true;
          throw new Error("should not execute");
        },
        invalidateCaches: async () => {
          anyOpCalled = true;
        },
      },
    );
    assert.equal(unauthRes.status, 401);
    assert.equal(anyOpCalled, false);

    const nonAdminRes = await handlePostEpisodeSources(
      { request: req.clone() },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError("Acesso proibido.", 403);
        },
        upsertSource: async () => {
          anyOpCalled = true;
          throw new Error("should not execute");
        },
      },
    );
    assert.equal(nonAdminRes.status, 403);
    assert.equal(anyOpCalled, false);
  });

  it("4. GET e POST sem origem permitida (cross-site) são rejeitados com 403 antes de qualquer operação", async () => {
    let touched = false;
    const postReq = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({
        action: "check",
        playerUrl: VALID_ANITUBE_SUB_URL,
      }),
    });

    const postRes = await handlePostEpisodeSources(
      { request: postReq },
      {
        assertSameSite: () => {
          throw new CrossSiteRequestError();
        },
        requireAdmin: async () => {
          touched = true;
          return "admin-1";
        },
        probePlayerUrl: async () => {
          touched = true;
          return { ok: true, httpStatus: 200, clientNetworkError: false, status: "active" };
        },
      },
    );
    assert.equal(postRes.status, 403);
    assert.equal(touched, false);

    const getReq = new Request(
      "https://hikaritv.cc.cd/api/episode-sources?episodeId=ep-1",
      { headers: { "sec-fetch-site": "cross-site" } },
    );
    const getRes = await handleGetEpisodeSources(
      { request: getReq },
      {
        assertSameSite: () => {
          throw new CrossSiteRequestError();
        },
        listSources: async () => {
          touched = true;
          return [];
        },
      },
    );
    assert.equal(getRes.status, 403);
    assert.equal(touched, false);
  });

  it("5. Ação 'check' não dispara probe externo nem consulta banco sem autorização", async () => {
    let probeCalled = false;
    let checkSourceCalled = false;

    const reqByUrl = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "check",
        playerUrl: VALID_ANITUBE_SUB_URL,
      }),
    });

    const resByUrl = await handlePostEpisodeSources(
      { request: reqByUrl },
      {
        assertSameSite: () => {},
        probePlayerUrl: async () => {
          probeCalled = true;
          return { ok: true, httpStatus: 200, clientNetworkError: false, status: "active" };
        },
      },
    );
    assert.equal(resByUrl.status, 401);
    assert.equal(probeCalled, false);

    const reqById = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "check",
        sourceId: VALID_UUID,
      }),
    });

    const resById = await handlePostEpisodeSources(
      { request: reqById },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError("Proibido.", 403);
        },
        checkAndRecordSource: async () => {
          checkSourceCalled = true;
          return {
            sourceId: VALID_UUID,
            ok: true,
            httpStatus: 200,
            clientNetworkError: false,
            status: "active",
            failCount: 0,
          };
        },
      },
    );
    assert.equal(resById.status, 403);
    assert.equal(checkSourceCalled, false);
  });

  it("6. Ação 'report' não atualiza registros sem autorização", async () => {
    let reportCalled = false;

    const req = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "report",
        sourceId: VALID_UUID,
        httpStatus: 500,
      }),
    });

    const unauthRes = await handlePostEpisodeSources(
      { request: req.clone() },
      {
        assertSameSite: () => {},
        recordIndexResult: async () => {
          reportCalled = true;
          return { updated: true };
        },
      },
    );
    assert.equal(unauthRes.status, 401);
    assert.equal(reportCalled, false);

    const nonAdminRes = await handlePostEpisodeSources(
      { request: req.clone() },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError("Proibido.", 403);
        },
        recordIndexResult: async () => {
          reportCalled = true;
          return { updated: true };
        },
      },
    );
    assert.equal(nonAdminRes.status, 403);
    assert.equal(reportCalled, false);
  });

  it("7. Ações 'upsert' e 'delete' continuam funcionando para administradores autorizados", async () => {
    const invalidatedCalls: Array<{ ep?: string | null; anime?: string | null }> = [];
    const createdItem = {
      id: VALID_UUID,
      episodeId: "ep-sec-7",
      provider: ANITUBE22_PROVIDER,
      externalId: "612345",
      lang: "sub" as const,
      quality: "1080p",
      priority: 0,
      status: "active" as const,
      failCount: 0,
      lastCheckedAt: null,
      namePath: "apphd/612345.mp4",
      urlPath: "https://r2.example.com/zful/612345.mp4",
      imgUrl: "https://cdn.example.com/tmb.jpg",
    };

    const upsertReq = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "upsert",
        episodeId: "ep-sec-7",
        animeId: "anime-sec-7",
        provider: ANITUBE22_PROVIDER,
        externalId: VALID_ANITUBE_SUB_URL,
        lang: "sub",
        quality: "1080p",
        priority: 0,
      }),
    });

    const upsertRes = await handlePostEpisodeSources(
      { request: upsertReq },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        upsertSource: async () => createdItem,
        invalidateCaches: async (ep, anime) => {
          invalidatedCalls.push({ ep, anime });
        },
      },
    );
    assert.equal(upsertRes.status, 200);
    const upsertJson = await upsertRes.json();
    assert.equal(upsertJson.ok, true);
    assert.equal(upsertJson.source.id, VALID_UUID);
    assert.equal(invalidatedCalls.length, 1);
    assert.equal(invalidatedCalls[0]?.ep, "ep-sec-7");
    assert.equal(invalidatedCalls[0]?.anime, "anime-sec-7");

    const deleteReq = new Request("https://hikaritv.cc.cd/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "delete",
        sourceId: VALID_UUID,
        animeId: "anime-sec-7",
      }),
    });

    const deleteRes = await handlePostEpisodeSources(
      { request: deleteReq },
      {
        assertSameSite: () => {},
        requireAdmin: async () => "admin-1",
        lookupEpisodeIdForSource: async () => "ep-sec-7",
        deleteSourceById: async () => true,
        invalidateCaches: async (ep, anime) => {
          invalidatedCalls.push({ ep, anime });
        },
      },
    );
    assert.equal(deleteRes.status, 200);
    const deleteJson = await deleteRes.json();
    assert.deepEqual(deleteJson, { ok: true, deleted: true });
    assert.equal(invalidatedCalls.length, 2);
    assert.equal(invalidatedCalls[1]?.ep, "ep-sec-7");
    assert.equal(invalidatedCalls[1]?.anime, "anime-sec-7");
  });

  it("8 e 9. Payloads inválidos, tentativas de SSRF, excesso de tamanho e ações desconhecidas são rejeitados", async () => {
    const adminDeps = {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
    };

    // Ação desconhecida
    const unknownActionRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "sync-all" }),
        }),
      },
      adminDeps,
    );
    assert.equal(unknownActionRes.status, 400);

    // JSON malformado
    const badJsonRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{broken-json",
        }),
      },
      adminDeps,
    );
    assert.equal(badJsonRes.status, 400);

    // Campos desconhecidos (.strict())
    const extraFieldRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "delete",
            sourceId: VALID_UUID,
            injectedSql: "DROP TABLE episode_sources;",
          }),
        }),
      },
      adminDeps,
    );
    assert.equal(extraFieldRes.status, 400);

    // sourceId não-UUID
    const badUuidRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "delete",
            sourceId: "not-a-uuid",
          }),
        }),
      },
      adminDeps,
    );
    assert.equal(badUuidRes.status, 400);

    // SSRF: hosts internos / arbitrários disfarçados de playerricas.php devem falhar
    const ssrfCandidates = [
      "http://127.0.0.1/playerricas.php?name=apphd/612345.mp4&url=https://r2.example.com/zful/612345.mp4",
      "http://169.254.169.254/latest/meta-data/playerricas.php?name=apphd/612345.mp4&url=https://r2.example.com/zful/612345.mp4",
      "https://evil.example.com/playerricas.php?name=apphd/612345.mp4&url=https://r2.example.com/zful/612345.mp4",
      "https://user:pass@www.anitube22.vip/playerricas.php?name=apphd/612345.mp4&url=https://r2.example.com/zful/612345.mp4",
      "https://www.anitube22.vip:8443/playerricas.php?name=apphd/612345.mp4&url=https://r2.example.com/zful/612345.mp4",
    ];
    for (const badUrl of ssrfCandidates) {
      assert.equal(parseAnitube22PlayerUrl(badUrl), null);
      const ssrfRes = await handlePostEpisodeSources(
        {
          request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "check",
              playerUrl: badUrl,
            }),
          }),
        },
        adminDeps,
      );
      assert.equal(ssrfRes.status, 400);
    }

    // Payload excedendo 16 KB -> 413
    const hugeBody = JSON.stringify({
      action: "report",
      sourceId: VALID_UUID,
      padding: "x".repeat(20 * 1024),
    });
    const tooLargeRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: hugeBody,
        }),
      },
      adminDeps,
    );
    assert.equal(tooLargeRes.status, 413);

    // GET com lang inválido ou episodeId vazio
    const badGetLang = await handleGetEpisodeSources(
      {
        request: new Request(
          "https://hikaritv.cc.cd/api/episode-sources?episodeId=ep-1&lang=invalid",
        ),
      },
      adminDeps,
    );
    assert.equal(badGetLang.status, 400);
  });

  it("10. Respostas de erro interno nunca expõem detalhes sensíveis do servidor", async () => {
    const secretDetail = "postgres://admin:supersecret@neon.internal/db relation episode_sources";
    const adminDeps = {
      assertSameSite: () => {},
      requireAdmin: async () => "admin-1",
    };

    const getErrRes = await handleGetEpisodeSources(
      {
        request: new Request(
          "https://hikaritv.cc.cd/api/episode-sources?episodeId=ep-1",
        ),
      },
      {
        ...adminDeps,
        listSources: async () => {
          throw new Error(secretDetail);
        },
      },
    );
    assert.equal(getErrRes.status, 500);
    const getText = await getErrRes.text();
    assert.equal(getText.includes(secretDetail), false);
    assert.equal(getText.includes("neon.internal"), false);

    const postErrRes = await handlePostEpisodeSources(
      {
        request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "delete",
            sourceId: VALID_UUID,
          }),
        }),
      },
      {
        ...adminDeps,
        lookupEpisodeIdForSource: async () => null,
        deleteSourceById: async () => {
          throw new Error(secretDetail);
        },
      },
    );
    assert.equal(postErrRes.status, 500);
    const postText = await postErrRes.text();
    assert.equal(postText.includes(secretDetail), false);
    assert.equal(postText.includes("neon.internal"), false);
  });
});

describe("Integração real Better Auth + PGlite na rota /api/episode-sources", () => {
  const animeId = `local-ep-sources-sec-${Date.now()}`;
  const episodeId = `ep-sec-real-${Date.now()}`;
  const adminUserId = `sec-admin-${Date.now()}`;
  const adminSessionToken = `sec-admin-tok-${Date.now()}`;
  const adminSessionId = `sec-admin-sess-${Date.now()}`;
  const regularUserId = `sec-user-${Date.now()}`;
  const regularSessionToken = `sec-user-tok-${Date.now()}`;
  const regularSessionId = `sec-user-sess-${Date.now()}`;
  let prevAdminIds: string | undefined;

  before(async () => {
    prevAdminIds = process.env.ADMIN_USER_IDS;
    process.env.ADMIN_USER_IDS = prevAdminIds
      ? `${prevAdminIds},${adminUserId}`
      : adminUserId;

    const sql = await getSql();
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES
         ($1, 'Sec Admin', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
         ($3, 'Regular User', $4, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [
        adminUserId,
        `${adminUserId}@hikaritv.test`,
        regularUserId,
        `${regularUserId}@hikaritv.test`,
      ],
    );
    await sql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
       VALUES
         ($1, CURRENT_TIMESTAMP + INTERVAL '1 day', $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $3),
         ($4, CURRENT_TIMESTAMP + INTERVAL '1 day', $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, $6);`,
      [
        adminSessionId,
        adminSessionToken,
        adminUserId,
        regularSessionId,
        regularSessionToken,
        regularUserId,
      ],
    );
    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "createdAt", "updatedAt")
       VALUES ($1, 'Anime Security Test', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
       VALUES ($1, 1, 'Temporada 1', 0, CURRENT_TIMESTAMP);`,
      [animeId],
    );
    await sql.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "title", "published", "createdAt", "updatedAt")
       VALUES ($1, $2, 1, 1, 'Episódio 1', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [episodeId, animeId],
    );
  });

  after(async () => {
    if (prevAdminIds === undefined) delete process.env.ADMIN_USER_IDS;
    else process.env.ADMIN_USER_IDS = prevAdminIds;

    const sql = await getSql();
    await deleteEpisodeSourcesForEpisode(episodeId);
    await sql.query(`DELETE FROM "catalog_episode" WHERE "id" = $1;`, [episodeId]);
    await sql.query(`DELETE FROM "catalog_season" WHERE "animeId" = $1;`, [animeId]);
    await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = $1;`, [animeId]);
    await sql.query(`DELETE FROM "session" WHERE "id" IN ($1, $2);`, [
      adminSessionId,
      regularSessionId,
    ]);
    await sql.query(`DELETE FROM "user" WHERE "id" IN ($1, $2);`, [
      adminUserId,
      regularUserId,
    ]);
  });

  it("11. Bloqueia usuário comum (403) e permite admin real listar, inserir e excluir em PGlite sem chamadas externas", async () => {
    const prevFetch = globalThis.fetch;
    let externalProbeCalled = false;
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("anitube22.vip")) {
        externalProbeCalled = true;
        return new Response("ok", { status: 200 });
      }
      throw new Error(`Unexpected fetch in test: ${url}`);
    }) as typeof fetch;

    try {
      // Usuário comum autenticado recebe 403 no GET e no POST (incluindo check/report)
      const userGet = await handleGetEpisodeSources(
        {
          request: new Request(
            `https://hikaritv.cc.cd/api/episode-sources?episodeId=${episodeId}`,
            { headers: { Authorization: `Bearer ${regularSessionToken}` } },
          ),
        },
        { assertSameSite: () => {} },
      );
      assert.equal(userGet.status, 403);

      const userCheck = await handlePostEpisodeSources(
        {
          request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${regularSessionToken}`,
            },
            body: JSON.stringify({
              action: "check",
              playerUrl: VALID_ANITUBE_SUB_URL,
            }),
          }),
        },
        { assertSameSite: () => {} },
      );
      assert.equal(userCheck.status, 403);
      assert.equal(externalProbeCalled, false);

      // Admin real consegue fazer upsert, GET e delete
      const adminUpsert = await handlePostEpisodeSources(
        {
          request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              action: "upsert",
              episodeId,
              animeId,
              provider: ANITUBE22_PROVIDER,
              externalId: VALID_ANITUBE_SUB_URL,
              lang: "sub",
              priority: 0,
            }),
          }),
        },
        { assertSameSite: () => {}, invalidateCaches: async () => {} },
      );
      assert.equal(adminUpsert.status, 200);
      assert.equal(externalProbeCalled, true);
      const upsertBody = await adminUpsert.json();
      assert.equal(upsertBody.ok, true);
      const createdId = upsertBody.source.id as string;

      const adminGet = await handleGetEpisodeSources(
        {
          request: new Request(
            `https://hikaritv.cc.cd/api/episode-sources?episodeId=${episodeId}&includeBroken=1`,
            { headers: { Authorization: `Bearer ${adminSessionToken}` } },
          ),
        },
        { assertSameSite: () => {} },
      );
      assert.equal(adminGet.status, 200);
      const getBody = await adminGet.json();
      assert.equal(getBody.ok, true);
      assert.equal(getBody.sources.length, 1);
      assert.equal(getBody.sources[0].id, createdId);

      const adminDelete = await handlePostEpisodeSources(
        {
          request: new Request("https://hikaritv.cc.cd/api/episode-sources", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${adminSessionToken}`,
            },
            body: JSON.stringify({
              action: "delete",
              sourceId: createdId,
              animeId,
            }),
          }),
        },
        { assertSameSite: () => {}, invalidateCaches: async () => {} },
      );
      assert.equal(adminDelete.status, 200);
      assert.deepEqual(await adminDelete.json(), { ok: true, deleted: true });

      const remaining = await listEpisodeSources(episodeId, { includeBroken: true });
      assert.equal(remaining.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
