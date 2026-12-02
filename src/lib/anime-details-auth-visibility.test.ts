import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, describe, it } from "node:test";
import vm from "node:vm";
import { dbSource, getSql } from "@/lib/db";
import { executeFetchAnimeUserInitialState } from "@/lib/anime-user-initial-state.server";
import {
  executeAddProfileFavorite,
  executeGetMyProfileFavorites,
  executeRemoveProfileFavorite,
} from "@/lib/profile-favorites.functions";
import { addFavoriteSchema, removeFavoriteSchema } from "@/types/favorite";

const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const userA = `adv-user-a-${runTag}`;
const userB = `adv-user-b-${runTag}`;
const animeWatchedId = `adv-anime-watched-${runTag}`;
const animeUnwatchedId = `adv-anime-unwatched-${runTag}`;
const personVaId = `adv-va-${runTag}`;
const personStaffId = `adv-staff-${runTag}`;
const studioId = `adv-studio-${runTag}`;

async function ensureUser(sql: Awaited<ReturnType<typeof getSql>>, userId: string) {
  await sql.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified")
     VALUES ($1, $2, $3, true)
     ON CONFLICT ("id") DO NOTHING;`,
    [userId, `User ${userId}`, `${userId}@test.local`],
  );
  const safeNick = `n_${userId.replace(/[^a-zA-Z0-9_]/g, "_").slice(-24)}`;
  await sql.query(
    `INSERT INTO "profile" ("userId", "nick", "displayName", "accountType", "privacyFavorites", "privacyLists", "privacyHistory", "privacyComments")
     VALUES ($1, $2, $3, 'public', 'public', 'public', 'public', 'public')
     ON CONFLICT DO NOTHING;`,
    [userId, safeNick, `Display ${userId}`],
  );
}

describe("Detalhes de Animes — Visibilidade, Corações e Continuar por Sessão", () => {
  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    await ensureUser(sql, userA);
    await ensureUser(sql, userB);

    await sql.query(
      `INSERT INTO "catalog_anime" ("id", "title", "format", "year")
       VALUES
         ($1, $2, 'TV', 2024),
         ($3, $4, 'TV', 2025)
       ON CONFLICT ("id") DO NOTHING;`,
      [animeWatchedId, `Anime Assistido ${runTag}`, animeUnwatchedId, `Anime Novo ${runTag}`],
    );

    await sql.query(
      `INSERT INTO "catalog_person" ("id", "name", "biography")
       VALUES
         ($1, $2, 'Dublador(a) como Protagonista (Japonês)'),
         ($3, $4, 'Direção')
       ON CONFLICT ("id") DO NOTHING;`,
      [personVaId, `Dublador Teste ${runTag}`, personStaffId, `Diretor Teste ${runTag}`],
    );

    await sql.query(
      `INSERT INTO "catalog_studio" ("id", "name", "description")
       VALUES ($1, $2, 'Estúdio de animação')
       ON CONFLICT ("id") DO NOTHING;`,
      [studioId, `Estúdio Teste ${runTag}`],
    );

    // Histórico de reprodução pré-existente exclusivo do userA em animeWatchedId
    await sql.query(
      `INSERT INTO "user_episode_progress" ("userId", "animeId", "episodeId", "episodeNumber", "currentTime", "duration")
       VALUES ($1, $2, $3, 5, 420, 1440)
       ON CONFLICT ("userId", "animeId", "episodeId") DO UPDATE SET "currentTime" = 420, "episodeNumber" = 5;`,
      [userA, animeWatchedId, `${animeWatchedId}-ep-5`],
    );
    await sql.query(
      `INSERT INTO "user_watched_episode" ("userId", "animeId", "episodeId", "episodeNumber", "origin")
       VALUES ($1, $2, $3, 4, 'playback')
       ON CONFLICT ("userId", "animeId", "episodeId") DO NOTHING;`,
      [userA, animeWatchedId, `${animeWatchedId}-ep-4`],
    );
  });

  after(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();
    await sql.query(`DELETE FROM "user_favorite" WHERE "userId" = ANY($1::text[]);`, [[userA, userB]]);
    await sql.query(`DELETE FROM "user_episode_progress" WHERE "userId" = ANY($1::text[]);`, [[userA, userB]]);
    await sql.query(`DELETE FROM "user_watched_episode" WHERE "userId" = ANY($1::text[]);`, [[userA, userB]]);
    await sql.query(`DELETE FROM "profile" WHERE "userId" = ANY($1::text[]);`, [[userA, userB]]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [[userA, userB]]);
    await sql.query(`DELETE FROM "catalog_anime" WHERE "id" = ANY($1::text[]);`, [[animeWatchedId, animeUnwatchedId]]);
    await sql.query(`DELETE FROM "catalog_person" WHERE "id" = ANY($1::text[]);`, [[personVaId, personStaffId]]);
    await sql.query(`DELETE FROM "catalog_studio" WHERE "id" = $1;`, [studioId]);
  });

  it("1. Visitante sem conta não visualiza os corações nas áreas de Dubladores, Estúdio e Direção técnica", () => {
    const animeRoute = readFileSync(resolve(process.cwd(), "src/routes/anime.$id.tsx"), "utf-8");

    assert.match(animeRoute, /interface FavoritesEntityContextType \{\s*canFavoriteEntities: boolean;/);
    assert.match(animeRoute, /const FavoritesEntityContext = createContext<FavoritesEntityContextType>\(\{\s*canFavoriteEntities: false,/);
    assert.match(animeRoute, /canFavoriteEntities: isAuthenticated,/);

    // ElencoCard, DubladorCard e StaffCard protegem o CardFavoriteButton com canFavoriteEntities
    const cardFavMatches = animeRoute.match(/\{canFavoriteEntities && \(\s*(?:<div onClick=\{\(e\) => e\.stopPropagation\(\)\}>\s*)?<CardFavoriteButton/g);
    assert.equal(
      cardFavMatches?.length ?? 0,
      3,
      "Todos os 3 cards de entidade (Elenco, Dubladores e Estúdio/Direção técnica) devem renderizar CardFavoriteButton apenas quando canFavoriteEntities for true",
    );

    // Manipulação direta da UI sem sessão não abre modal nem dispara escrita
    assert.match(
      animeRoute,
      /const handleToggleEntityFavorite = useCallback\([\s\S]*?if \(!isAuthenticated \|\| !user\?\.id\) \{\s*return;\s*\}/,
    );
  });

  it("2. Usuário autenticado visualiza e utiliza os corações existentes (Dublador, Estúdio e Direção técnica)", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    const favVa = await executeAddProfileFavorite(userA, {
      targetType: "person",
      targetId: personVaId,
      personSnapshot: {
        name: `Dublador Teste ${runTag}`,
        biography: "Dublador(a) como Protagonista (Japonês)",
      },
    });
    const favStudio = await executeAddProfileFavorite(userA, {
      targetType: "studio",
      targetId: studioId,
      studioSnapshot: {
        name: `Estúdio Teste ${runTag}`,
        description: "Estúdio de animação",
      },
    });
    const favStaff = await executeAddProfileFavorite(userA, {
      targetType: "person",
      targetId: personStaffId,
      personSnapshot: {
        name: `Diretor Teste ${runTag}`,
        biography: "Direção",
      },
    });

    assert.ok(favVa.id);
    assert.ok(favStudio.id);
    assert.ok(favStaff.id);

    const initialA = await executeFetchAnimeUserInitialState(
      { userId: userA, data: { animeId: animeWatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );

    assert.ok(initialA);
    const idsA = new Set(initialA.favoriteEntities.map((e) => `${e.targetType}:${e.targetId}`));
    assert.ok(idsA.has(`person:${personVaId}`));
    assert.ok(idsA.has(`studio:${studioId}`));
    assert.ok(idsA.has(`person:${personStaffId}`));

    // Remoção pelo próprio usuário autenticado funciona normalmente
    const removedStaff = await executeRemoveProfileFavorite(sql, userA, {
      targetType: "person",
      targetId: personStaffId,
    });
    assert.equal(removedStaff.success, true);

    const myFavsAfter = await executeGetMyProfileFavorites(sql, userA);
    assert.equal(myFavsAfter.items.some((i) => i.targetId === personStaffId), false);
    assert.equal(myFavsAfter.items.some((i) => i.targetId === personVaId), true);
    assert.equal(myFavsAfter.items.some((i) => i.targetId === studioId), true);
  });

  it("3. Visitante não consegue executar ações protegidas por requisições diretas", async () => {
    // 3a. Middleware e validações de servidor nos handlers de favorito
    const favSource = readFileSync(resolve(process.cwd(), "src/lib/profile-favorites.functions.ts"), "utf-8");
    assert.match(favSource, /addProfileFavorite = createServerFn[\s\S]*?\.middleware\(\[authMiddleware\]\)/);
    assert.match(favSource, /removeProfileFavorite = createServerFn[\s\S]*?\.middleware\(\[authMiddleware\]\)/);
    assert.match(favSource, /getMyProfileFavorites = createServerFn[\s\S]*?\.middleware\(\[authMiddleware\]\)/);

    // 3b. Sessão anônima retorna null e modo real (VITE_AUTH_ENABLED=true) está ativo no Better Auth
    const probeScript = `
      import assert from "node:assert/strict";
      import { auth, authConfigured } from "@/lib/auth/server";
      import { executeAddProfileFavorite } from "@/lib/profile-favorites.functions";

      assert.equal(authConfigured, true);
      const anonSession = await auth.api.getSession({ headers: new Headers() });
      assert.equal(anonSession, null);
      await assert.rejects(
        () => executeAddProfileFavorite("", { targetType: "studio", targetId: "test-studio" }),
        (err) => err instanceof Error && err.name === "UnauthorizedError" && err.status === 401 && err.message === "Unauthorized",
      );
    `;
    execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", probeScript],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          VITE_AUTH_ENABLED: "true",
          GOOGLE_CLIENT_ID: "test-google-client-id",
          GOOGLE_CLIENT_SECRET: "test-google-client-secret",
          BETTER_AUTH_SECRET: "test-better-auth-secret-32-chars-min",
        },
        stdio: "pipe",
      },
    );

    // 3c. Chamadas diretas aos executores sem userId válido rejeitam com 401 Unauthorized
    await assert.rejects(
      () =>
        executeAddProfileFavorite("", {
          targetType: "studio",
          targetId: studioId,
        }),
      (err: Error & { status?: number }) => err.message === "Unauthorized" && err.status === 401,
    );

    if (dbSource === "pglite") {
      const sql = await getSql();
      await assert.rejects(
        () =>
          executeRemoveProfileFavorite(sql, "   ", {
            targetType: "studio",
            targetId: studioId,
          }),
        (err: Error & { status?: number }) => err.message === "Unauthorized" && err.status === 401,
      );
      await assert.rejects(
        () => executeGetMyProfileFavorites(sql, ""),
        (err: Error & { status?: number }) => err.message === "Unauthorized" && err.status === 401,
      );
    }

    // 3d. Schemas ignoram userId forjado no payload do cliente
    const parsedAdd = addFavoriteSchema.parse({
      targetType: "studio",
      targetId: studioId,
      userId: userA,
    }) as Record<string, unknown>;
    assert.equal("userId" in parsedAdd, false);

    const parsedRemove = removeFavoriteSchema.parse({
      targetType: "studio",
      targetId: studioId,
      userId: userA,
    }) as Record<string, unknown>;
    assert.equal("userId" in parsedRemove, false);
  });

  it("4. As interações continuam privadas entre usuários, sem exposição a visitantes ou terceiros", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    let visitorMarkedPrivate = false;
    const visitorInitial = await executeFetchAnimeUserInitialState(
      { userId: null, data: { animeId: animeWatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => false,
        markCurrentSsrResponsePrivate: () => {
          visitorMarkedPrivate = true;
        },
      },
    );
    assert.equal(visitorInitial, null);
    assert.equal(visitorMarkedPrivate, false);

    let userBMarkedPrivate = false;
    const initialB = await executeFetchAnimeUserInitialState(
      { userId: userB, data: { animeId: animeWatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {
          userBMarkedPrivate = true;
        },
      },
    );
    assert.ok(initialB);
    assert.equal(userBMarkedPrivate, true);
    assert.equal(initialB.favoriteEntities.length, 0);

    // Usuário B não consegue remover favorito pertencente ao Usuário A
    await assert.rejects(() =>
      executeRemoveProfileFavorite(sql, userB, {
        targetType: "person",
        targetId: personVaId,
      }),
    );
  });

  it("5. Visitante sem conta não visualiza Continuar mesmo com anonymousContinueWatching ou cache local", async (t) => {
    // 5a. Servidor retorna null para visitante
    if (dbSource === "pglite") {
      const sql = await getSql();
      const visitorInitial = await executeFetchAnimeUserInitialState(
        { userId: null, data: { animeId: animeWatchedId } },
        {
          getSql: async () => sql,
          currentRequestHasPotentialCredentials: () => false,
          markCurrentSsrResponsePrivate: () => {},
        },
      );
      assert.equal(visitorInitial, null);
    }

    // 5b. Inline script pré-hidratação em anime.$id.tsx nunca transforma "Assistir" em "Continuar" para visitante
    const animeRoute = readFileSync(resolve(process.cwd(), "src/routes/anime.$id.tsx"), "utf-8");
    const scriptMatch = animeRoute.match(/__html:\s*`([\s\S]*?)`,\s*\}\}/);
    assert.ok(scriptMatch?.[1], "Script inline de pré-hidratação deve existir em anime.$id.tsx");
    assert.equal(
      scriptMatch[1].includes("anonymousContinueWatching"),
      false,
      "Script inline nunca deve ler anonymousContinueWatching",
    );

    // Simula execução do script inline no DOM de um visitante com localStorage populado
    const watchEl = { textContent: "Assistir" };
    const evalSnippet = scriptMatch[1]
      .replace('${JSON.stringify(typeof user?.id === "string" ? user.id : null)}', "null")
      .replace("${JSON.stringify(Boolean(matchesInitialUser))}", "false")
      .replace(
        "${JSON.stringify(matchesInitialUser && initialUserStatus?.continueEpisode?.number ? initialUserStatus.continueEpisode.number : null)}",
        "null",
      )
      .replace("${JSON.stringify(Array.isArray(candidateAnimeIds) ? candidateAnimeIds : [])}", JSON.stringify([animeWatchedId]))
      .replace('${JSON.stringify(typeof id === "string" ? id : "")}', JSON.stringify(animeWatchedId));

    const visitorStorage = new Map<string, string>([
      [
        "hikari-user-state-v1",
        JSON.stringify({
          state: {
            currentUserId: null,
            anonymousContinueWatching: [{ animeId: animeWatchedId, episodeId: "ep-9", episodeNumber: 9 }],
            userContinueWatching: {
              [userA]: [{ animeId: animeWatchedId, episodeId: "ep-5", episodeNumber: 5 }],
            },
          },
        }),
      ],
      [
        "hikari_anime_user_cache_v1",
        JSON.stringify({
          ownerUserId: userA,
          entries: { [animeWatchedId]: { continueEpisode: { id: "ep-5", number: 5 } } },
        }),
      ],
    ]);

    vm.runInNewContext(evalSnippet, {
      localStorage: { getItem: (k: string) => visitorStorage.get(k) ?? null },
      sessionStorage: { getItem: () => null },
      document: {
        getElementById: (elId: string) => (elId === "hikari-watch-btn-text" ? watchEl : null),
      },
    });
    assert.equal(watchEl.textContent, "Assistir");
  });

  it("6 & 7. Continuar aparece apenas para usuário autenticado com histórico de reprodução e nunca para quem não começou", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    // Usuário A TEM histórico em animeWatchedId (ep. 5), mas NÃO tem histórico em animeUnwatchedId
    const watchedStateA = await executeFetchAnimeUserInitialState(
      { userId: userA, data: { animeId: animeWatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );
    assert.deepEqual(watchedStateA?.continueEpisode, {
      id: `${animeWatchedId}-ep-5`,
      number: 5,
    });

    const unwatchedStateA = await executeFetchAnimeUserInitialState(
      { userId: userA, data: { animeId: animeUnwatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );
    assert.equal(unwatchedStateA?.continueEpisode, null);
    assert.deepEqual(unwatchedStateA?.watchedEpisodeIds, []);

    // Usuário B NÃO tem histórico em animeWatchedId
    const watchedStateB = await executeFetchAnimeUserInitialState(
      { userId: userB, data: { animeId: animeWatchedId } },
      {
        getSql: async () => sql,
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => {},
      },
    );
    assert.equal(watchedStateB?.continueEpisode, null);
    assert.deepEqual(watchedStateB?.watchedEpisodeIds, []);
  });

  it("8. O progresso de reprodução existente permanece intacto após interações de favoritos e leituras", async (t) => {
    if (dbSource !== "pglite") return t.skip("Requer PGLite isolado");
    const sql = await getSql();

    const progressRows = await sql.query<{
      episodeId: string;
      episodeNumber: number;
      currentTime: number;
    }>(
      `SELECT "episodeId", "episodeNumber", "currentTime"
       FROM "user_episode_progress"
       WHERE "userId" = $1 AND "animeId" = $2;`,
      [userA, animeWatchedId],
    );
    assert.equal(progressRows.length, 1);
    assert.equal(progressRows[0].episodeId, `${animeWatchedId}-ep-5`);
    assert.equal(progressRows[0].episodeNumber, 5);
    assert.equal(Number(progressRows[0].currentTime), 420);

    const watchedRows = await sql.query<{ episodeId: string; episodeNumber: number }>(
      `SELECT "episodeId", "episodeNumber"
       FROM "user_watched_episode"
       WHERE "userId" = $1 AND "animeId" = $2;`,
      [userA, animeWatchedId],
    );
    assert.equal(watchedRows.length, 1);
    assert.equal(watchedRows[0].episodeId, `${animeWatchedId}-ep-4`);
  });

  it("9. Navegação e estrutura dos detalhes dos animes permanecem íntegros", () => {
    const animeRoute = readFileSync(resolve(process.cwd(), "src/routes/anime.$id.tsx"), "utf-8");
    assert.match(animeRoute, /const continueTarget =\s*continueEpisode \?\?\s*allEpisodes\[0\];/);
    assert.match(
      animeRoute,
      /const watchButtonLabel =\s*continueEpisode\s*\?\s*`Continuar no ep\. \$\{continueEpisode\.number\}`\s*:\s*"Assistir";/,
    );
    // Seleção de DubladorCard e StaffCard (navegação para trabalhos/produções) permanece intacta
    assert.match(animeRoute, /onClick=\{\(\) => onSelect\?\.\(item\)\}/);
    assert.match(animeRoute, /to="\/watch\/\$id\/\$ep"/);
  });
});
