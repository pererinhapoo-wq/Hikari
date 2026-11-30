import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { crossSerializeStream } from "seroval";
import React from "react";
import { renderToString } from "react-dom/server";

import cacheControlMiddleware from "../../server/middleware/cache-control";
import {
  HIKARI_SSR_ANON_ANIME_HEADER,
  HIKARI_SSR_ANON_ROOT_HEADER,
  HIKARI_SSR_PRIVATE_HEADER,
  MAX_HTML_SCAN_BYTES,
  PRIVATE_NO_STORE_CACHE_CONTROL,
  containsPrivateSsrPayload,
  hasPotentialAuthCredentials,
  hasRequiredAnonymousSsrMarkers,
} from "./ssr-cache-policy";
import { resolveRootSessionUserWithDeps } from "./ssr-root-session.server";
import { resolveOptionalAuthUserIdWithDeps } from "./auth/optional-auth.server";
import { executeFetchAnimeUserInitialState } from "./anime-user-initial-state.server";
import { isAuthorizedAdminAccount } from "./auth/admin-guard";
import type { Sql } from "./db";
import {
  InitialSessionUserContext,
  useCurrentUserState,
  type AppUser,
} from "./auth/use-current-user";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function serializeSerovalSsrHtml(payload: unknown): string {
  const chunks: string[] = [];
  crossSerializeStream(payload, {
    onSerialize(data) {
      chunks.push(data);
    },
  });
  return `<!doctype html><html><head><title>Hikari</title></head><body><div id="root">Hikari</div><script>${chunks.join(";")}</script></body></html>`;
}

/**
 * Simula um cache compartilhado estilo Vercel Edge CDN que:
 * - Armazena apenas respostas com política explícita `public` + `s-maxage`
 *   e sem `private`/`no-store`/`no-cache`/`Set-Cookie`.
 * - Chaveia apenas por pathname (sem `Cookie` na chave, pois `Vary` não inclui `Cookie`).
 */
class SimulatedSharedCdn {
  private store = new Map<
    string,
    { body: string; status: number; headers: [string, string][] }
  >();

  async request(
    urlStr: string,
    requestHeaders: Headers,
    originHandler: (reqHeaders: Headers) => Promise<Response>,
  ): Promise<{ response: Response; cacheStatus: "HIT" | "MISS" | "BYPASS" }> {
    const url = new URL(urlStr);
    const cacheKey = `${url.pathname}${url.search}`;

    // Verifica se há entrada cacheada na borda
    const cached = this.store.get(cacheKey);
    if (cached && !hasPotentialAuthCredentials(requestHeaders)) {
      return {
        cacheStatus: "HIT",
        response: new Response(cached.body, {
          status: cached.status,
          headers: new Headers(cached.headers),
        }),
      };
    }

    const res = (await cacheControlMiddleware(
      { url, req: { method: "GET", headers: requestHeaders } },
      () => originHandler(requestHeaders),
    )) as Response;

    const cc = (res.headers.get("Cache-Control") ?? "").toLowerCase();
    const cdnCc = (res.headers.get("CDN-Cache-Control") ?? "").toLowerCase();
    const effective = cdnCc || cc;
    const hasSetCookie =
      (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie?.()
        .length > 0 || res.headers.has("set-cookie");

    const isCacheablePublic =
      res.status === 200 &&
      !hasSetCookie &&
      effective.includes("public") &&
      effective.includes("s-maxage=") &&
      !effective.includes("private") &&
      !effective.includes("no-store") &&
      !effective.includes("no-cache");

    const bodyText = await res.text();
    const headersEntries = Array.from(res.headers.entries());

    if (isCacheablePublic) {
      this.store.set(cacheKey, {
        body: bodyText,
        status: res.status,
        headers: headersEntries,
      });
    }

    return {
      cacheStatus: isCacheablePublic ? "MISS" : "BYPASS",
      response: new Response(bodyText, {
        status: res.status,
        headers: new Headers(headersEntries),
      }),
    };
  }
}

type TestAccountRecord = {
  id: string;
  name: string;
  email: string;
  nick: string;
  role: string;
  isAdmin: boolean;
  trackingStatus?: "watching" | "completed";
  watchedIds?: string[];
};

function createControlledSqlMock(
  accountsByUserId: Record<string, TestAccountRecord>,
  recordedQueries: Array<{ sql: string; params: unknown[] }>,
): Sql {
  const queryFn = async <T = Record<string, unknown>>(
    sqlText: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    recordedQueries.push({ sql: sqlText, params });
    const userId = typeof params[0] === "string" ? params[0] : "";
    const account = accountsByUserId[userId];
    if (!account) {
      return [];
    }

    if (sqlText.includes('FROM "user_anime_tracking"')) {
      if (!account.trackingStatus) return [];
      return [
        {
          userId: account.id,
          animeId: "123",
          status: account.trackingStatus,
          score: 9,
          episodesWatched: account.watchedIds?.length ?? 0,
          animeSnapshot: { title: "Anime Teste" },
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        } as T,
      ];
    }

    if (sqlText.includes('FROM "user_favorite"')) {
      return [
        {
          id: `fav-${account.id}`,
          targetType: "anime",
          targetId: "123",
          title: "Anime Teste",
          nativeTitle: null,
          animeFormat: "TV",
          animeYear: 2025,
          animeAnilistId: 123,
          animeMalId: null,
          animeKitsuId: null,
          animeSnapshot: null,
        } as T,
      ];
    }

    if (sqlText.includes('FROM "user_episode_progress"')) {
      const firstEp = account.watchedIds?.[0];
      if (!firstEp) return [];
      return [
        {
          episodeId: firstEp,
          episodeNumber: 1,
          currentTime: 120,
          duration: 1440,
          updatedAt: "2026-01-01T00:00:00Z",
        } as T,
      ];
    }

    if (sqlText.includes('FROM "user_watched_episode"')) {
      return (account.watchedIds ?? []).map(
        (episodeId, idx) =>
          ({
            episodeId,
            episodeNumber: idx + 1,
            watchedAt: "2026-01-01T00:00:00Z",
          }) as T,
      );
    }

    return [];
  };

  return {
    query: queryFn,
  } as unknown as Sql;
}

async function simulateRootAndAnimeSsr(params: {
  pathname: string;
  requestHeaders: Headers;
  sessionsByCredential: Record<string, TestAccountRecord>;
  simulateAuthError?: boolean;
  simulateProfileError?: boolean;
  simulateAdminError?: boolean;
  simulateAnimeStateError?: boolean;
  omitSetCookie?: boolean;
  forceSetCookie?: string;
}): Promise<Response> {
  const responseHeaders = new Headers({
    "content-type": "text/html; charset=utf-8",
  });
  const req = new Request(`https://hikari.example${params.pathname}`, {
    method: "GET",
    headers: params.requestHeaders,
  });

  const markPrivate = () => {
    responseHeaders.set("Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
    responseHeaders.set("CDN-Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
    responseHeaders.set("Pragma", "no-cache");
    responseHeaders.set(HIKARI_SSR_PRIVATE_HEADER, "1");
    responseHeaders.delete(HIKARI_SSR_ANON_ROOT_HEADER);
    responseHeaders.delete(HIKARI_SSR_ANON_ANIME_HEADER);
  };

  const markAnonymousRoot = () => {
    if (responseHeaders.get(HIKARI_SSR_PRIVATE_HEADER) === "1") return;
    if (hasPotentialAuthCredentials(req.headers)) {
      markPrivate();
      return;
    }
    responseHeaders.set(HIKARI_SSR_ANON_ROOT_HEADER, "1");
  };

  const extractToken = (headers: Headers): string | null => {
    const authHeader = headers.get("authorization");
    if (authHeader?.toLowerCase().startsWith("bearer ")) {
      return authHeader.slice(7).trim();
    }
    const gateIdentity = headers.get("x-grok-identity");
    if (gateIdentity?.trim()) {
      return gateIdentity.trim();
    }
    const cookie = headers.get("cookie") ?? "";
    const match = cookie.match(
      /(?:__Host-grok-auth\.session_token|__Host-grok-auth\.session_data|better-auth\.session_token)=([^;]+)/,
    );
    return match ? match[1].trim() : null;
  };

  const getSessionFromHeaders = async (headers: Headers) => {
    if (params.simulateAuthError) {
      throw new Error("Simulated Neon/BetterAuth failure");
    }
    const token = extractToken(headers);
    if (!token || !params.sessionsByCredential[token]) {
      return null;
    }
    const found = params.sessionsByCredential[token];
    return {
      user: {
        id: found.id,
        name: found.name,
        email: found.email,
        image: null,
      },
    };
  };

  const sessionUser = await resolveRootSessionUserWithDeps({
    getRequest: () => req,
    isRealAuthActive: () => true,
    getSession: getSessionFromHeaders,
    loadProfile: async (userId) => {
      if (params.simulateProfileError) {
        throw new Error("Simulated Neon profile query failure");
      }
      const match = Object.values(params.sessionsByCredential).find(
        (u) => u.id === userId,
      );
      return match
        ? {
            displayName: match.name,
            nick: match.nick,
            avatarUrl: null,
            role: match.role,
          }
        : null;
    },
    isAuthorizedAdminAccount: async ({ userId, email, profileRole }) => {
      if (params.simulateAdminError) {
        throw new Error("Simulated admin guard failure");
      }
      if (params.simulateProfileError) {
        return false;
      }
      return isAuthorizedAdminAccount({ userId, email, profileRole });
    },
    markPrivate,
    markAnonymousRoot,
  });

  if (sessionUser && !params.omitSetCookie) {
    responseHeaders.append(
      "set-cookie",
      "__Host-grok-auth.session_data=cached; Path=/; HttpOnly; Secure; SameSite=Lax",
    );
  }
  if (params.forceSetCookie) {
    responseHeaders.append("set-cookie", params.forceSetCookie);
  }

  let initialUserStatus: unknown = null;
  if (params.pathname.startsWith("/anime/")) {
    const accountsByUserId = Object.fromEntries(
      Object.values(params.sessionsByCredential).map((acc) => [acc.id, acc]),
    );
    const recordedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const mockSql = createControlledSqlMock(accountsByUserId, recordedQueries);

    const { userId } = await resolveOptionalAuthUserIdWithDeps(
      {
        bearerToken: params.requestHeaders
          .get("authorization")
          ?.toLowerCase()
          .startsWith("bearer ")
          ? params.requestHeaders.get("authorization")!.slice(7).trim()
          : undefined,
      },
      {
        assertSameSiteRequest: () => {},
        currentRequestHasPotentialCredentials: () =>
          hasPotentialAuthCredentials(req.headers),
        markCurrentSsrResponsePrivate: markPrivate,
        getSessionUser: async () => {
          const sess = await getSessionFromHeaders(req.headers);
          return sess?.user
            ? { id: sess.user.id, email: sess.user.email ?? null }
            : null;
        },
        isAuthConfigured: () => true,
        isViteAuthDisabled: () => false,
        hasDatabaseUrl: () => true,
        devUserId: "dev-user",
      },
    );

    try {
      initialUserStatus = await executeFetchAnimeUserInitialState(
        {
          userId,
          data: {
            animeId: "123",
            candidateIds: ["123"],
            titles: ["Anime Teste"],
          },
        },
        {
          currentRequestHasPotentialCredentials: () =>
            hasPotentialAuthCredentials(req.headers),
          markCurrentSsrResponsePrivate: markPrivate,
          getSql: async () => {
            if (params.simulateAnimeStateError) {
              throw new Error("Simulated Neon anime initial state error");
            }
            return mockSql;
          },
          resolveAnimeCandidateIdsFromDb: async () => ({
            canonicalId: "123",
            candidateIds: ["123"],
            row: null,
          }),
          lookupCatalogRowForTracking: async () => null,
        },
      );
      if (initialUserStatus !== null) {
        markPrivate();
      } else if (
        responseHeaders.get(HIKARI_SSR_PRIVATE_HEADER) !== "1" &&
        !hasPotentialAuthCredentials(req.headers)
      ) {
        responseHeaders.set(HIKARI_SSR_ANON_ANIME_HEADER, "1");
      }
    } catch {
      markPrivate();
      initialUserStatus = null;
    }
  }

  const html = serializeSerovalSsrHtml({
    sessionUser,
    initialUserStatus,
    publicSettings: {
      site_name: "HIKARI",
      site_description: "Catálogo de animes",
    },
  });

  return new Response(html, {
    status: 200,
    headers: responseHeaders,
  });
}

const TEST_ACCOUNTS: Record<string, TestAccountRecord> = {
  "token-user-a": {
    id: "user-a-123",
    name: "Alice Hikari",
    email: "alice@example.com",
    nick: "alice_otaku",
    role: "user",
    isAdmin: false,
    trackingStatus: "watching",
    watchedIds: ["ep-1", "ep-2"],
  },
  "token-user-b": {
    id: "user-b-456",
    name: "Bruno Hikari",
    email: "bruno@example.com",
    nick: "bruno_san",
    role: "user",
    isAdmin: false,
    trackingStatus: "completed",
    watchedIds: ["ep-1", "ep-2", "ep-3"],
  },
  "token-admin-1": {
    id: "admin-999",
    name: "Admin Root",
    email: "nexaweeb@gmail.com",
    nick: "admin_hikari",
    role: "admin",
    isAdmin: true,
    trackingStatus: "watching",
    watchedIds: ["ep-99"],
  },
  "token-role-admin": {
    id: "role-admin-777",
    name: "Moderador Role",
    email: "mod-por-role@example.com",
    nick: "mod_role",
    role: "admin",
    isAdmin: true,
    trackingStatus: "watching",
    watchedIds: ["ep-77"],
  },
};

describe("Fase 1 — Blindagem de Segurança do Cache SSR (Hikari Principal)", () => {
  it("1. Visitante anônimo recebe somente conteúdo público com cache CDN habilitado e sem dados privados", async () => {
    const cdn = new SimulatedSharedCdn();
    const res1 = await cdn.request(
      "https://hikari.example/",
      new Headers({ cookie: "hikari-theme=Claro" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );

    assert.equal(res1.response.status, 200);
    assert.equal(res1.cacheStatus, "MISS");
    assert.match(
      res1.response.headers.get("Cache-Control") ?? "",
      /^public, s-maxage=300/,
    );
    assert.match(
      res1.response.headers.get("CDN-Cache-Control") ?? "",
      /^public, s-maxage=300/,
    );
    assert.equal(res1.response.headers.get("Vary"), "Accept-Encoding");
    assert.equal(res1.response.headers.get(HIKARI_SSR_PRIVATE_HEADER), null);
    assert.equal(res1.response.headers.get(HIKARI_SSR_ANON_ROOT_HEADER), null);

    const htmlHome = await res1.response.text();
    assert.equal(containsPrivateSsrPayload(htmlHome), false);
    assert.ok(htmlHome.includes("sessionUser:null"));

    const resAnime = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(resAnime.response.status, 200);
    assert.match(
      resAnime.response.headers.get("Cache-Control") ?? "",
      /^public, s-maxage=60/,
    );
    assert.match(
      resAnime.response.headers.get("CDN-Cache-Control") ?? "",
      /^public, s-maxage=60/,
    );
    assert.equal(resAnime.response.headers.get(HIKARI_SSR_ANON_ANIME_HEADER), null);
    const htmlAnime = await resAnime.response.text();
    assert.equal(containsPrivateSsrPayload(htmlAnime), false);
    assert.ok(htmlAnime.includes("initialUserStatus:null"));
  });

  it("2. Usuário autenticado recebe seu próprio estado privado com Cache-Control e CDN-Cache-Control private, no-store", async () => {
    const cdn = new SimulatedSharedCdn();
    const headersA = new Headers({
      cookie: "__Host-grok-auth.session_token=token-user-a",
    });
    const { response, cacheStatus } = await cdn.request(
      "https://hikari.example/anime/123",
      headersA,
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );

    assert.equal(cacheStatus, "BYPASS");
    assert.equal(
      response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      response.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    const html = await response.text();
    assert.ok(html.includes("alice@example.com"));
    assert.ok(html.includes("alice_otaku"));
    assert.ok(html.includes('status:"watching"'));
    assert.ok(html.includes('"ep-2"'));
    assert.equal(containsPrivateSsrPayload(html), true);
  });

  it("3. Administrador recebe isAdmin: true (por e-mail ou profile.role) somente na própria resposta com private, no-store", async () => {
    const cdn = new SimulatedSharedCdn();
    const adminHeaders = new Headers({
      cookie: "__Host-grok-auth.session_token=token-admin-1",
    });

    const { response, cacheStatus } = await cdn.request(
      "https://hikari.example/",
      adminHeaders,
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );

    assert.equal(cacheStatus, "BYPASS");
    assert.equal(
      response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      response.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    const html = await response.text();
    assert.ok(html.includes("isAdmin:!0"));
    assert.ok(html.includes("nexaweeb@gmail.com"));

    // Admin autorizado exclusivamente por profile.role === 'admin' (e-mail fora da allowlist estática)
    const roleAdminRes = await cdn.request(
      "https://hikari.example/",
      new Headers({
        cookie: "__Host-grok-auth.session_token=token-role-admin",
      }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(roleAdminRes.cacheStatus, "BYPASS");
    const roleAdminHtml = await roleAdminRes.response.text();
    assert.ok(roleAdminHtml.includes("isAdmin:!0"));
    assert.ok(roleAdminHtml.includes("mod-por-role@example.com"));
  });

  it("4. Resposta autenticada nunca recebe cache público mesmo sem Set-Cookie (cookieCache) ou com header público acidental do handler", async () => {
    const reqHeaders = new Headers({
      cookie: "__Host-grok-auth.session_data=token-user-a",
    });

    // Simula handler com bug que devolve HTML autenticado SEM Set-Cookie e COM Cache-Control: public
    const buggyRes = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/anime/123"),
        req: { method: "GET", headers: reqHeaders },
      },
      async () => {
        const html = serializeSerovalSsrHtml({
          sessionUser: {
            id: "user-a-123",
            primaryEmail: "alice@example.com",
            isAdmin: false,
            isDevFallback: false,
          },
          initialUserStatus: {
            userId: "user-a-123",
            watchedEpisodeIds: ["ep-1"],
          },
        });
        return new Response(html, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "Cache-Control": "public, s-maxage=60",
            "CDN-Cache-Control": "public, s-maxage=60",
          },
        });
      },
    )) as Response;

    assert.equal(
      buggyRes.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      buggyRes.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    // Rotas privadas e /_serverFn sempre recebem private, no-store
    for (const privatePath of [
      "/_serverFn/fetchRootSessionUser",
      "/profile/alice_otaku",
      "/account",
      "/my-list",
      "/notifications",
      "/settings-profile",
      "/admin/users",
      "/watch/123/ep-1",
    ]) {
      const privRes = (await cacheControlMiddleware(
        {
          url: new URL(`https://hikari.example${privatePath}`),
          req: { method: "GET", headers: new Headers() },
        },
        async () =>
          new Response("<html><body>Private</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      )) as Response;
      assert.equal(
        privRes.headers.get("Cache-Control"),
        PRIVATE_NO_STORE_CACHE_CONTROL,
        `Esperado private, no-store para ${privatePath}`,
      );
      assert.equal(
        privRes.headers.get("CDN-Cache-Control"),
        PRIVATE_NO_STORE_CACHE_CONTROL,
        `Esperado CDN-Cache-Control private, no-store para ${privatePath}`,
      );
    }
  });

  it("5. Resposta de um usuário não pode ser reutilizada pelo CDN para outro usuário ou visitante anônimo", async () => {
    const cdn = new SimulatedSharedCdn();

    // Usuário A acessa /anime/123 (sem Set-Cookie, simulando hit em cookieCache)
    const hitA = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({
        cookie: "__Host-grok-auth.session_token=token-user-a",
      }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          omitSetCookie: true,
        }),
    );
    assert.equal(hitA.cacheStatus, "BYPASS");
    const bodyA = await hitA.response.text();
    assert.ok(bodyA.includes("alice@example.com"));

    // Visitante anônimo acessa imediatamente depois — nunca pode receber dados de Alice
    const hitAnon = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    const bodyAnon = await hitAnon.response.text();
    assert.ok(!bodyAnon.includes("alice@example.com"));
    assert.ok(!bodyAnon.includes("user-a-123"));
    assert.ok(bodyAnon.includes("sessionUser:null"));
    assert.ok(bodyAnon.includes("initialUserStatus:null"));

    // Usuário B acessa depois (mesmo com cache anônimo aquecido na borda) — recebe apenas seus dados
    const hitB = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({
        cookie: "__Host-grok-auth.session_token=token-user-b",
      }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(hitB.cacheStatus, "BYPASS");
    const bodyB = await hitB.response.text();
    assert.ok(bodyB.includes("bruno@example.com"));
    assert.ok(bodyB.includes('status:"completed"'));
    assert.ok(!bodyB.includes("alice@example.com"));

    // Defesa em profundidade: mesmo com marcador anônimo de rota, payload privado no HTML bloqueia cache público
    const leakScanRes = await cdn.request(
      "https://hikari.example/browse/trending",
      new Headers(),
      async () =>
        new Response(
          serializeSerovalSsrHtml({
            sessionUser: {
              id: "leak-user",
              primaryEmail: "leak@example.com",
              isAdmin: false,
              isDevFallback: false,
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
            },
          },
        ),
    );
    assert.equal(leakScanRes.cacheStatus, "BYPASS");
    assert.equal(
      leakScanRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
  });

  it("6. Resposta administrativa nunca pode ser compartilhada com visitantes", async () => {
    const cdn = new SimulatedSharedCdn();

    const adminRes = await cdn.request(
      "https://hikari.example/",
      new Headers({
        cookie: "__Host-grok-auth.session_token=token-admin-1",
      }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(adminRes.cacheStatus, "BYPASS");
    assert.ok((await adminRes.response.text()).includes("isAdmin:!0"));

    const anonRes = await cdn.request(
      "https://hikari.example/",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    const anonHtml = await anonRes.response.text();
    assert.ok(!anonHtml.includes("isAdmin:!0"));
    assert.ok(!anonHtml.includes("nexaweeb@gmail.com"));
    assert.ok(anonHtml.includes("sessionUser:null"));
  });

  it("7. Cookie inválido ou sessão expirada não concede acesso (fail-closed) e não recebe cache público", async () => {
    const cdn = new SimulatedSharedCdn();
    const invalidCookieHeaders = new Headers({
      cookie:
        "__Host-grok-auth.session_token=expired-or-tampered-token; better-auth.session_token=bad",
    });

    const { response, cacheStatus } = await cdn.request(
      "https://hikari.example/anime/123",
      invalidCookieHeaders,
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );

    assert.equal(cacheStatus, "BYPASS");
    assert.equal(
      response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      response.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    const html = await response.text();
    assert.ok(html.includes("sessionUser:null"));
    assert.ok(html.includes("initialUserStatus:null"));
    assert.equal(containsPrivateSsrPayload(html), false);
  });

  it("8. Authorization: Bearer e x-grok-identity são reconhecidos como credenciais, preservando sessão válida e bloqueando cache público", async () => {
    const cdn = new SimulatedSharedCdn();

    // Bearer válido
    const validBearerRes = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({ authorization: "Bearer token-user-a" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(validBearerRes.cacheStatus, "BYPASS");
    assert.equal(
      validBearerRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      validBearerRes.response.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.ok((await validBearerRes.response.text()).includes("alice@example.com"));

    // Bearer inválido -> fail-closed e nunca cacheável
    const invalidBearerRes = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({ authorization: "Bearer invalid-token" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(invalidBearerRes.cacheStatus, "BYPASS");
    assert.equal(
      invalidBearerRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    const invalidHtml = await invalidBearerRes.response.text();
    assert.ok(invalidHtml.includes("sessionUser:null"));
    assert.ok(invalidHtml.includes("initialUserStatus:null"));

    // x-grok-identity (válido e inválido) detectado no fluxo completo
    assert.equal(
      hasPotentialAuthCredentials(
        new Headers({ "x-grok-identity": "eyJ.invalid.jwt" }),
      ),
      true,
    );

    const validGateRes = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({ "x-grok-identity": "token-user-b" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(validGateRes.cacheStatus, "BYPASS");
    assert.equal(
      validGateRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.ok((await validGateRes.response.text()).includes("bruno@example.com"));

    const invalidGateRes = await cdn.request(
      "https://hikari.example/",
      new Headers({ "x-grok-identity": "tampered-gate-jwt" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
        }),
    );
    assert.equal(invalidGateRes.cacheStatus, "BYPASS");
    assert.equal(
      invalidGateRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.ok((await invalidGateRes.response.text()).includes("sessionUser:null"));
  });

  it("9. Falha na resolução de sessão, Neon, autorização ou stream falha fechada (fail-closed) sem retornar HTML 200 vazio", async () => {
    const cdn = new SimulatedSharedCdn();

    // 9a. Falha no getSession (Neon / Better Auth indisponível)
    const authFailRes = await cdn.request(
      "https://hikari.example/",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          simulateAuthError: true,
        }),
    );
    assert.equal(authFailRes.cacheStatus, "BYPASS");
    assert.equal(
      authFailRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.ok((await authFailRes.response.text()).includes("sessionUser:null"));

    // 9b. Falha na consulta de perfil no Neon para usuário válido -> isAdmin falha fechado (false) e private, no-store
    const profileFailRes = await cdn.request(
      "https://hikari.example/",
      new Headers({ cookie: "__Host-grok-auth.session_token=token-admin-1" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          simulateProfileError: true,
        }),
    );
    assert.equal(profileFailRes.cacheStatus, "BYPASS");
    assert.equal(
      profileFailRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    const profileFailHtml = await profileFailRes.response.text();
    assert.ok(profileFailHtml.includes("isAdmin:!1"));
    assert.ok(!profileFailHtml.includes("isAdmin:!0"));

    // 9c. Falha em isAuthorizedAdminAccount -> isAdmin: false e private, no-store
    const adminGuardFailRes = await cdn.request(
      "https://hikari.example/",
      new Headers({ cookie: "__Host-grok-auth.session_token=token-admin-1" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          simulateAdminError: true,
        }),
    );
    assert.equal(adminGuardFailRes.cacheStatus, "BYPASS");
    assert.ok((await adminGuardFailRes.response.text()).includes("isAdmin:!1"));

    // 9d. Falha ao carregar initialUserStatus em /anime/$id -> nunca cacheia público
    const animeStateFailRes = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers({ cookie: "__Host-grok-auth.session_token=token-user-a" }),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          simulateAnimeStateError: true,
        }),
    );
    assert.equal(animeStateFailRes.cacheStatus, "BYPASS");
    assert.equal(
      animeStateFailRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.ok((await animeStateFailRes.response.text()).includes("initialUserStatus:null"));

    const animeAuthFailRes = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/anime/123",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          simulateAuthError: true,
        }),
    );
    assert.equal(animeAuthFailRes.cacheStatus, "BYPASS");
    assert.equal(
      animeAuthFailRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    // 9e. Resposta HTTP 500 ou corpo HTML > MAX_HTML_SCAN_BYTES nunca recebe cache público
    const res500 = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/anime/123"),
        req: { method: "GET", headers: new Headers() },
      },
      async () =>
        new Response("<html><body>Erro interno</body></html>", {
          status: 500,
          headers: {
            "content-type": "text/html; charset=utf-8",
            [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
            [HIKARI_SSR_ANON_ANIME_HEADER]: "1",
          },
        }),
    )) as Response;
    assert.equal(res500.headers.get("Cache-Control"), PRIVATE_NO_STORE_CACHE_CONTROL);
    assert.equal(
      res500.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    const hugeHtml = `<html><body>${"a".repeat(MAX_HTML_SCAN_BYTES + 128)}</body></html>`;
    const resHuge = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/"),
        req: { method: "GET", headers: new Headers() },
      },
      async () =>
        new Response(hugeHtml, {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
          },
        }),
    )) as Response;
    assert.equal(resHuge.headers.get("Cache-Control"), PRIVATE_NO_STORE_CACHE_CONTROL);
    assert.equal(
      resHuge.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal((await resHuge.text()).length, hugeHtml.length);

    // 9f. readResult.kind === "error": nunca devolve HTTP 200 vazio, preserva bytes lidos e propaga erro
    const partialText = "<!doctype html><html><body>partial-ssr";
    const encoder = new TextEncoder();
    const makeFailingStream = () => {
      let step = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (step === 0) {
            step += 1;
            controller.enqueue(encoder.encode(partialText));
            return;
          }
          controller.error(new Error("Simulated SSR stream failure"));
        },
      });
    };

    const streamErrRes = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/anime/123"),
        req: { method: "GET", headers: new Headers() },
      },
      async () =>
        new Response(makeFailingStream(), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
            [HIKARI_SSR_ANON_ANIME_HEADER]: "1",
          },
        }),
    )) as Response;

    assert.equal(streamErrRes.status, 500);
    assert.notEqual(streamErrRes.status, 200);
    assert.equal(
      streamErrRes.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      streamErrRes.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(streamErrRes.headers.get(HIKARI_SSR_ANON_ROOT_HEADER), null);
    assert.equal(streamErrRes.headers.get(HIKARI_SSR_ANON_ANIME_HEADER), null);

    const reader = streamErrRes.body!.getReader();
    const firstChunk = await reader.read();
    assert.equal(firstChunk.done, false);
    assert.equal(new TextDecoder().decode(firstChunk.value), partialText);
    await assert.rejects(
      () => reader.read(),
      /Simulated SSR stream failure/,
    );
  });

  it("10. Navegação SPA e fluxo VITE_AUTH_ENABLED=true preservam autenticação e user.isAdmin sem confiar no cliente", () => {
    // Verifica contrato de roteamento raiz e autorização visual em anime.$id.tsx
    const rootSource = readFileSync(
      resolve(process.cwd(), "src/routes/__root.tsx"),
      "utf-8",
    );
    assert.match(rootSource, /staleTime:\s*Infinity/);
    assert.match(rootSource, /shouldReload:\s*false/);
    assert.match(rootSource, /markSsrRootAnonymousOnServer/);

    const animeRouteSource = readFileSync(
      resolve(process.cwd(), "src/routes/anime.$id.tsx"),
      "utf-8",
    );
    assert.ok(!animeRouteSource.includes("isHikariAdmin("));
    assert.match(animeRouteSource, /useAdminAccess/);
    assert.match(animeRouteSource, /user\?\.isAdmin/);

    // Executa useCurrentUserState com VITE_AUTH_ENABLED=true em processo isolado para
    // garantir cobertura do ramo real de produção (authClient.useSession + initialSessionUser)
    const script = `
      import React from "react";
      import { renderToString } from "react-dom/server";
      import assert from "node:assert/strict";
      import { authEnabled } from "./src/lib/auth/client.ts";
      import { InitialSessionUserContext, useCurrentUserState } from "./src/lib/auth/use-current-user.ts";

      assert.equal(authEnabled, true);
      function Probe() {
        const { user, isPending } = useCurrentUserState();
        return React.createElement("div", {
          "data-user": user?.id ?? "guest",
          "data-admin": String(Boolean(user?.isAdmin)),
          "data-pending": String(isPending),
        }, user ? "Olá, " + user.displayName : "Entrar");
      }

      const authUser = {
        id: "admin-999",
        displayName: "Admin Root",
        primaryEmail: "nexaweeb@gmail.com",
        profileImageUrl: null,
        profileNick: "admin_hikari",
        isAdmin: true,
        isDevFallback: false,
      };
      const htmlAuthed = renderToString(
        React.createElement(InitialSessionUserContext.Provider, { value: authUser }, React.createElement(Probe))
      );
      assert.ok(htmlAuthed.includes("Olá, Admin Root"));
      assert.ok(htmlAuthed.includes('data-user="admin-999"'));
      assert.ok(htmlAuthed.includes('data-admin="true"'));
      assert.ok(htmlAuthed.includes('data-pending="false"'));
      assert.ok(!htmlAuthed.includes("Entrar"));

      const htmlAnon = renderToString(
        React.createElement(InitialSessionUserContext.Provider, { value: null }, React.createElement(Probe))
      );
      assert.ok(htmlAnon.includes('data-user="guest"'));
      assert.ok(htmlAnon.includes('data-admin="false"'));
    `;

    execFileSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          VITE_AUTH_ENABLED: "true",
        },
        stdio: "pipe",
      },
    );

    // Também valida renderização direta no processo atual
    const fallbackUser: AppUser = {
      id: "admin-999",
      displayName: "Admin Root",
      primaryEmail: "nexaweeb@gmail.com",
      profileImageUrl: null,
      profileNick: "admin_hikari",
      isAdmin: true,
      isDevFallback: false,
    };
    function ProbeLocal() {
      const { user, isPending } = useCurrentUserState();
      return React.createElement("span", {
        "data-id": user?.id ?? "guest",
        "data-admin": String(Boolean(user?.isAdmin)),
        "data-pending": String(isPending),
      });
    }
    const localHtml = renderToString(
      React.createElement(
        InitialSessionUserContext.Provider,
        { value: fallbackUser },
        React.createElement(ProbeLocal),
      ),
    );
    assert.ok(localHtml.includes('data-id="admin-999"'));
    assert.ok(localHtml.includes('data-admin="true"'));
  });

  it("11. Marcadores de anonimato obrigatórios, anti-spoofing, Set-Cookie anônimo e rotas de mídia reais", async () => {
    const cdn = new SimulatedSharedCdn();

    // 11a. Ausência de x-hikari-ssr-anon-root em `/` ou `/browse/trending` força private, no-store
    const homeWithoutMarker = await cdn.request(
      "https://hikari.example/",
      new Headers(),
      async () =>
        new Response("<!doctype html><html><body>Home</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    assert.equal(homeWithoutMarker.cacheStatus, "BYPASS");
    assert.equal(
      homeWithoutMarker.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    // 11b. `/anime/123` com anon-root mas SEM anon-anime força private, no-store
    const animeMissingMarker = await cdn.request(
      "https://hikari.example/anime/123",
      new Headers(),
      async () =>
        new Response("<!doctype html><html><body>Anime</body></html>", {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
          },
        }),
    );
    assert.equal(animeMissingMarker.cacheStatus, "BYPASS");
    assert.equal(
      animeMissingMarker.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    // 11c. Spoofing de marcadores nos headers da REQUISIÇÃO do cliente é ignorado
    const spoofedReqHeaders = new Headers({
      [HIKARI_SSR_ANON_ROOT_HEADER]: "1",
      [HIKARI_SSR_ANON_ANIME_HEADER]: "1",
    });
    const spoofAttemptRes = await cdn.request(
      "https://hikari.example/anime/123",
      spoofedReqHeaders,
      async () =>
        new Response("<!doctype html><html><body>Sem marcador server</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    );
    assert.equal(spoofAttemptRes.cacheStatus, "BYPASS");
    assert.equal(
      spoofAttemptRes.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(hasRequiredAnonymousSsrMarkers("/anime/123", new Headers()), false);

    // 11d. Set-Cookie em resposta anônima de rota pública sempre força private, no-store
    const anonWithSetCookie = await cdn.request(
      "https://hikari.example/",
      new Headers(),
      (hdrs) =>
        simulateRootAndAnimeSsr({
          pathname: "/",
          requestHeaders: hdrs,
          sessionsByCredential: TEST_ACCOUNTS,
          forceSetCookie: "anon_ab=1; Path=/; HttpOnly",
        }),
    );
    assert.equal(anonWithSetCookie.cacheStatus, "BYPASS");
    assert.equal(
      anonWithSetCookie.response.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      anonWithSetCookie.response.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    // 11e. Rotas reais de mídia (/api/hls e /api/video-proxy): preservam streaming sem quebrar usuário logado,
    //      mas NUNCA ignoram Set-Cookie nem substituem diretiva private por política pública
    const hlsWithCookieReq = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/api/hls?u=https://cdn.example/master.m3u8"),
        req: {
          method: "GET",
          headers: new Headers({
            cookie: "__Host-grok-auth.session_token=token-user-a",
          }),
        },
      },
      async () =>
        new Response("#EXTM3U", {
          status: 200,
          headers: {
            "content-type": "application/vnd.apple.mpegurl",
            "Cache-Control": "public, max-age=5, stale-while-revalidate=30",
            "CDN-Cache-Control": "public, max-age=5, stale-while-revalidate=30",
          },
        }),
    )) as Response;
    assert.equal(
      hlsWithCookieReq.headers.get("Cache-Control"),
      "public, max-age=5, stale-while-revalidate=30",
    );

    const videoProxyWithSetCookie = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/api/video-proxy?url=https://cdn.example/ep1.mp4"),
        req: { method: "GET", headers: new Headers() },
      },
      async () =>
        new Response("video-bytes", {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "Set-Cookie": "proxy_session=secret; Path=/; HttpOnly",
            "Cache-Control": "public, max-age=31536000",
          },
        }),
    )) as Response;
    assert.equal(
      videoProxyWithSetCookie.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      videoProxyWithSetCookie.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );

    const videoProxyWithPrivate = (await cacheControlMiddleware(
      {
        url: new URL("https://hikari.example/api/video-proxy?url=https://cdn.example/ep1.mp4"),
        req: { method: "GET", headers: new Headers() },
      },
      async () =>
        new Response("video-bytes", {
          status: 200,
          headers: {
            "content-type": "video/mp4",
            "Cache-Control": "private, max-age=300",
          },
        }),
    )) as Response;
    assert.equal(
      videoProxyWithPrivate.headers.get("Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
    assert.equal(
      videoProxyWithPrivate.headers.get("CDN-Cache-Control"),
      PRIVATE_NO_STORE_CACHE_CONTROL,
    );
  });

  it("12. Execução direta de resolveOptionalAuthUserIdWithDeps e executeFetchAnimeUserInitialState com mocks de SQL/auth", async () => {
    const privateMarks: number[] = [];
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const accountsByUserId = {
      "user-a-123": TEST_ACCOUNTS["token-user-a"],
      "user-b-456": TEST_ACCOUNTS["token-user-b"],
    };
    const mockSql = createControlledSqlMock(accountsByUserId, queries);

    // 12a. optionalAuth falha fechado quando auth está desligada mas DATABASE_URL existe
    const noDevFallbackWithDb = await resolveOptionalAuthUserIdWithDeps(
      {},
      {
        assertSameSiteRequest: () => {},
        currentRequestHasPotentialCredentials: () => false,
        markCurrentSsrResponsePrivate: () => privateMarks.push(1),
        getSessionUser: async () => null,
        isAuthConfigured: () => false,
        isViteAuthDisabled: () => true,
        hasDatabaseUrl: () => true,
        devUserId: "dev-user",
      },
    );
    assert.equal(noDevFallbackWithDb.userId, null);
    assert.equal(privateMarks.length, 0);

    // 12b. optionalAuth com credencial inválida marca privado e retorna null
    const invalidCreds = await resolveOptionalAuthUserIdWithDeps(
      {},
      {
        assertSameSiteRequest: () => {},
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => privateMarks.push(1),
        getSessionUser: async () => null,
        isAuthConfigured: () => true,
        isViteAuthDisabled: () => false,
        hasDatabaseUrl: () => true,
        devUserId: "dev-user",
      },
    );
    assert.equal(invalidCreds.userId, null);
    assert.equal(privateMarks.length, 1);

    // 12c. executeFetchAnimeUserInitialState anônimo não consulta SQL
    const anonInitial = await executeFetchAnimeUserInitialState(
      { userId: null, data: { animeId: "123" } },
      {
        currentRequestHasPotentialCredentials: () => false,
        markCurrentSsrResponsePrivate: () => privateMarks.push(1),
        getSql: async () => mockSql,
      },
    );
    assert.equal(anonInitial, null);
    assert.equal(queries.length, 0);

    // 12d. executeFetchAnimeUserInitialState para Usuário A escopa todas as queries para user-a-123
    const stateA = await executeFetchAnimeUserInitialState(
      { userId: "user-a-123", data: { animeId: "123", candidateIds: ["123"] } },
      {
        currentRequestHasPotentialCredentials: () => true,
        markCurrentSsrResponsePrivate: () => privateMarks.push(1),
        getSql: async () => mockSql,
        resolveAnimeCandidateIdsFromDb: async () => ({
          canonicalId: "123",
          candidateIds: ["123"],
          row: null,
        }),
        lookupCatalogRowForTracking: async () => null,
      },
    );
    assert.equal(stateA?.userId, "user-a-123");
    assert.equal(stateA?.tracking?.status, "watching");
    assert.deepEqual(stateA?.watchedEpisodeIds, ["ep-1", "ep-2"]);
    assert.ok(queries.length >= 4);
    assert.ok(queries.every((q) => q.params[0] === "user-a-123"));

    // 12e. Erro SQL em executeFetchAnimeUserInitialState marca resposta privada antes de propagar
    const beforeErrMarks = privateMarks.length;
    await assert.rejects(
      () =>
        executeFetchAnimeUserInitialState(
          { userId: "user-b-456", data: { animeId: "123" } },
          {
            currentRequestHasPotentialCredentials: () => false,
            markCurrentSsrResponsePrivate: () => privateMarks.push(1),
            getSql: async () => {
              throw new Error("Neon timeout");
            },
          },
        ),
      /Neon timeout/,
    );
    assert.ok(privateMarks.length > beforeErrMarks);
  });

  it("13. Inspeção HTML SSR evita falsos positivos em sinopses públicas e detecta referências Seroval $R[n]", () => {
    const publicSynopsisHtml =
      '<!doctype html><html><body><script>window.__DATA__={sessionUser:null,initialUserStatus:null,remote:{synopsis:"A história acompanha um sistema de tracking: {avançado} onde primaryEmail: contato@hikari.tv e isAdmin: true aparecem no texto."}}</script></body></html>';
    assert.equal(containsPrivateSsrPayload(publicSynopsisHtml), false);

    // Referências Seroval $R[n] (sem `=`) também são capturadas
    const serovalBackrefUser =
      '<script>$R[0]={id:"u1"};$R[1]={sessionUser:$R[0],initialUserStatus:null}</script>';
    assert.equal(containsPrivateSsrPayload(serovalBackrefUser), true);

    const serovalBackrefStatus =
      '<script>$R[4]={tracking:$R[5]};$R[2]={sessionUser:null,initialUserStatus:$R[4]}</script>';
    assert.equal(containsPrivateSsrPayload(serovalBackrefStatus), true);

    const serovalCleanNulls =
      '<script>$R[1]={sessionUser:null,initialUserStatus:null,continueEpisode:null}</script>';
    assert.equal(containsPrivateSsrPayload(serovalCleanNulls), false);
  });
});
