import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { getSql, type Sql } from "@/lib/db";
import {
  buildCommentsRoomVersionKey,
  buildPublicCommentsListRedisKey,
  buildPublicCommentUpdatesRedisKey,
  COMMENTS_PUBLIC_LIST_REDIS_TTL_SEC,
  COMMENTS_PUBLIC_UPDATES_REDIS_TTL_SEC,
  createCommentsPublicRedisCooldownState,
  type RedisEvalClient,
} from "@/lib/redis";
import {
  handleGetComments,
  handlePostComments,
} from "@/routes/api/comments";
import { handleGetCommentUpdates } from "@/routes/api/comments.updates";
import type { evaluateAdaptiveGate } from "@/lib/security/adaptive-gate.server";

type AdaptiveGateResult = Awaited<ReturnType<typeof evaluateAdaptiveGate>>;

function wrapPGliteWithSpy(pg: PGlite): {
  sql: Sql;
  queries: string[];
  resetQueries: () => void;
} {
  const queries: string[] = [];
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i += 1) {
        params.push(values[i]);
        query += `$${params.length}${strings[i + 1]}`;
      }
      queries.push(query);
      const res = await exec.query<T>(query, params);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      queries.push(text);
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };

  return {
    sql: wrapExec(pg),
    queries,
    resetQueries: () => {
      queries.length = 0;
    },
  };
}

function wrapCoreSqlWithSpy(coreSql: Sql): {
  spyCoreSql: Sql;
  coreQueries: string[];
  resetCoreQueries: () => void;
} {
  const coreQueries: string[] = [];
  const spyCoreSql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    const text = strings.join("?");
    coreQueries.push(text);
    return coreSql<T>(strings, ...values);
  }) as unknown as Sql;

  spyCoreSql.query = async <T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]> => {
    coreQueries.push(text);
    return coreSql.query<T>(text, params);
  };

  if (typeof coreSql.transaction === "function") {
    spyCoreSql.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      coreSql.transaction!(async (tx) => {
        const wrappedTx = wrapCoreSqlWithSpy(tx);
        const result = await cb(wrappedTx.spyCoreSql);
        coreQueries.push(...wrappedTx.coreQueries);
        return result;
      });
  }

  return {
    spyCoreSql,
    coreQueries,
    resetCoreQueries: () => {
      coreQueries.length = 0;
    },
  };
}

class MockCommentsRedis implements RedisEvalClient {
  store = new Map<string, string>();
  ttlByKey = new Map<string, number>();
  expiresAtByKey = new Map<string, number>();
  nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  shouldThrow = false;
  returnMalformedRead = false;
  evalCalls = 0;

  advanceMs(ms: number): void {
    this.nowMs += ms;
  }

  private getValid(key: string): string | null {
    const exp = this.expiresAtByKey.get(key);
    if (exp !== undefined && this.nowMs >= exp) {
      this.store.delete(key);
      this.expiresAtByKey.delete(key);
      return null;
    }
    return this.store.get(key) ?? null;
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const k of keys) {
      if (this.store.delete(k)) {
        deleted += 1;
      }
      this.expiresAtByKey.delete(k);
    }
    return deleted;
  }

  async eval<TArgs extends unknown[], TData = unknown>(
    script: string,
    keys: string[],
    args: TArgs,
  ): Promise<TData> {
    this.evalCalls += 1;
    if (this.shouldThrow) {
      throw new Error("Simulated Redis outage");
    }

    const strArgs = (args ?? []).map((a) => String(a));

    if (
      script.includes('redis.call("GET", KEYS[1])') &&
      script.includes("out = { v")
    ) {
      if (this.returnMalformedRead) {
        return [":{invalid-json", ":0"] as TData;
      }
      const v = this.getValid(keys[0]);
      const g = this.getValid(keys[1]) ?? "0";
      return [v ? `:${v}` : "", `:${g}`] as TData;
    }

    if (
      script.includes('redis.call("SET", KEYS[1]') &&
      script.includes('return {"fenced"}')
    ) {
      for (let i = 1; i < keys.length; i += 1) {
        const currentGen = this.getValid(keys[i]) ?? "0";
        if (currentGen !== strArgs[i + 1]) {
          return ["fenced"] as TData;
        }
      }
      const ttlSec = Number(strArgs[1]);
      this.store.set(keys[0], strArgs[0]);
      this.ttlByKey.set(keys[0], ttlSec);
      this.expiresAtByKey.set(keys[0], this.nowMs + ttlSec * 1000);
      return ["inserted"] as TData;
    }

    throw new Error("Unsupported eval script in MockCommentsRedis");
  }
}

async function createIsolatedCommentsDatabase(): Promise<{
  commentsPg: PGlite;
  commentsSql: Sql;
  commentQueries: string[];
  resetCommentQueries: () => void;
}> {
  const commentsPg = new PGlite();
  const migrationsDir = path.join(process.cwd(), "migrations", "comments");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of files) {
    await commentsPg.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
  }
  const { sql, queries, resetQueries } = wrapPGliteWithSpy(commentsPg);
  return {
    commentsPg,
    commentsSql: sql,
    commentQueries: queries,
    resetCommentQueries: resetQueries,
  };
}

async function createIsolatedProfileDatabase(): Promise<{
  profilePg: PGlite;
  profileSql: Sql;
}> {
  const profilePg = new PGlite();
  const sqlText = fs.readFileSync(
    path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
    "utf8",
  );
  await profilePg.exec(sqlText);
  const { sql } = wrapPGliteWithSpy(profilePg);
  return { profilePg, profileSql: sql };
}

const ALLOW_GATE = {
  status: "allow",
  trustStatus: "trusted",
  shouldRenewTrust: false,
  redisAvailable: true,
} as unknown as AdaptiveGateResult;

describe("Public Comments & Updates GET Redis Cache", () => {
  const runTag = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const userId1 = `cgc-u1-${runTag}`;
  const userId2 = `cgc-u2-${runTag}`;
  const adminId = `cgc-adm-${runTag}`;
  const animeId = `cgc-anime-${runTag}`;
  const animeId2 = `cgc-anime2-${runTag}`;
  const ep1 = `ep-1-${runTag}`;
  const ep2 = `ep-2-${runTag}`;
  const comment1Id = `c1-${runTag}`;
  const comment2Id = `c2-${runTag}`;
  const comment3Id = `c3-${runTag}`;
  const reply1Id = `r1-${runTag}`;
  const commentEp2Id = `c-ep2-${runTag}`;
  const commentAnime2Id = `c-a2-${runTag}`;

  let commentsPg: PGlite;
  let commentsSql: Sql;
  let commentQueries: string[];
  let resetCommentQueries: () => void;
  let profilePg: PGlite;
  let profileSql: Sql;
  let prevViteAuthEnabled: string | undefined;
  let prevAdminUserIds: string | undefined;

  before(async () => {
    prevViteAuthEnabled = process.env.VITE_AUTH_ENABLED;
    prevAdminUserIds = process.env.ADMIN_USER_IDS;
    delete process.env.VITE_AUTH_ENABLED;
    process.env.ADMIN_USER_IDS = prevAdminUserIds
      ? `${prevAdminUserIds},${adminId}`
      : adminId;

    const coreSql = await getSql();
    const isolatedComments = await createIsolatedCommentsDatabase();
    commentsPg = isolatedComments.commentsPg;
    commentsSql = isolatedComments.commentsSql;
    commentQueries = isolatedComments.commentQueries;
    resetCommentQueries = isolatedComments.resetCommentQueries;

    const isolatedProfile = await createIsolatedProfileDatabase();
    profilePg = isolatedProfile.profilePg;
    profileSql = isolatedProfile.profileSql;

    for (const u of [
      { id: userId1, name: "Leitor Publico", nick: `pub1_${runTag.slice(-4)}` },
      { id: userId2, name: "Autor Segundo", nick: `pub2_${runTag.slice(-4)}` },
      { id: adminId, name: "Moderador", nick: `adm_${runTag.slice(-4)}` },
    ]) {
      await coreSql.query(
        `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT ("id") DO NOTHING;`,
        [u.id, u.name, `${u.id}@hikaritv.test`],
      );
      await coreSql.query(
        `INSERT INTO "profile" ("userId", "nick", "displayName", "role", "accountType")
         VALUES ($1, $2, $3, 'user', 'public')
         ON CONFLICT ("userId") DO NOTHING;`,
        [u.id, u.nick, u.name],
      );
      await profileSql.query(
        `INSERT INTO "profile" ("userId", "nick", "displayName", "accountType")
         VALUES ($1, $2, $3, 'public')
         ON CONFLICT ("userId") DO NOTHING;`,
        [u.id, u.nick, u.name],
      );
    }

    const baseTime = Date.UTC(2026, 6, 1, 10, 0, 0);
    await commentsSql.query(
      `INSERT INTO "comment" ("id", "animeId", "episodeId", "content", "userId", "createdAt", "updatedAt")
       VALUES
         ($1, $2, $3, 'Primeiro comentário', $4, $5::timestamptz, $5::timestamptz),
         ($6, $2, $3, 'Segundo comentário', $7, $8::timestamptz, $8::timestamptz),
         ($9, $2, $3, 'Terceiro comentário', $4, $10::timestamptz, $10::timestamptz),
         ($11, $2, $12, 'Comentário ep2', $4, $10::timestamptz, $10::timestamptz),
         ($13, $14, $3, 'Comentário outro anime', $7, $10::timestamptz, $10::timestamptz);`,
      [
        comment1Id,
        animeId,
        ep1,
        userId1,
        new Date(baseTime + 1000).toISOString(),
        comment2Id,
        userId2,
        new Date(baseTime + 2000).toISOString(),
        comment3Id,
        new Date(baseTime + 3000).toISOString(),
        commentEp2Id,
        ep2,
        commentAnime2Id,
        animeId2,
      ],
    );

    await commentsSql.query(
      `INSERT INTO "comment" ("id", "animeId", "episodeId", "parentId", "content", "userId", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, 'Resposta ao primeiro', $5, $6::timestamptz, $6::timestamptz);`,
      [
        reply1Id,
        animeId,
        ep1,
        comment1Id,
        userId2,
        new Date(baseTime + 4000).toISOString(),
      ],
    );

    // userId1 curtiu comment2Id — não deve vazar em cache público anônimo
    await commentsSql.query(
      `INSERT INTO "comment_like" ("id", "commentId", "userId", "type")
       VALUES ($1, $2, $3, 'like');`,
      [`like-${runTag}`, comment2Id, userId1],
    );
  });

  afterEach(() => {
    if (prevViteAuthEnabled === undefined) {
      delete process.env.VITE_AUTH_ENABLED;
    } else {
      process.env.VITE_AUTH_ENABLED = prevViteAuthEnabled;
    }
  });

  after(async () => {
    if (prevAdminUserIds === undefined) {
      delete process.env.ADMIN_USER_IDS;
    } else {
      process.env.ADMIN_USER_IDS = prevAdminUserIds;
    }
    await commentsPg?.close();
    await profilePg?.close();
  });

  it("1 & 2. Cache miss em GET /api/comments consulta COMMENTS e armazena com TTL de 60s; GET anônimo seguinte usa cache sem abrir CORE nem COMMENTS", async () => {
    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();
    const { spyCoreSql, coreQueries, resetCoreQueries } = wrapCoreSqlWithSpy(coreSql);
    resetCommentQueries();

    const url = `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&sortBy=recent&limit=25`;

    // 1a. Cache MISS -> consulta COMMENTS & CORE e grava no Redis (TTL 60s)
    const res1 = await handleGetComments(new Request(url), {
      getSql: async () => spyCoreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as {
      comments: Array<{ id: string; liked: boolean; userReaction: string | null }>;
      currentUserId: string | null;
      isAdmin: boolean;
      currentUserBan: unknown;
      totalCount: number;
    };
    assert.equal(body1.currentUserId, null);
    assert.equal(body1.isAdmin, false);
    assert.equal(body1.currentUserBan, null);
    assert.equal(body1.totalCount, 4);
    assert.ok(body1.comments.length === 4);
    assert.equal(
      body1.comments.every((c) => c.liked === false && c.userReaction === null),
      true,
    );
    assert.ok(commentQueries.length > 0, "Cache miss deve consultar COMMENTS");

    const expectedKey = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    assert.equal(
      mockRedis.ttlByKey.get(expectedKey),
      COMMENTS_PUBLIC_LIST_REDIS_TTL_SEC,
    );
    assert.equal(COMMENTS_PUBLIC_LIST_REDIS_TTL_SEC, 60);

    // 1b. Cache HIT anônimo -> ZERO consultas ao COMMENTS e ao CORE (nem getSql/getCommentsSql é chamado)
    resetCommentQueries();
    resetCoreQueries();
    let getSqlCalledOnHit = 0;
    let getCommentsSqlCalledOnHit = 0;
    const res2 = await handleGetComments(new Request(url), {
      getSql: async () => {
        getSqlCalledOnHit += 1;
        return spyCoreSql;
      },
      getCommentsSql: async () => {
        getCommentsSqlCalledOnHit += 1;
        return commentsSql;
      },
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(res2.status, 200);
    const body2 = (await res2.json()) as typeof body1;
    assert.deepEqual(body2, body1);
    assert.equal(getSqlCalledOnHit, 0);
    assert.equal(getCommentsSqlCalledOnHit, 0);
    assert.equal(commentQueries.length, 0);
    assert.equal(coreQueries.length, 0);
  });

  it("3. Parâmetros diferentes geram chaves distintas e parâmetros inválidos são rejeitados com 400 antes do cache/DB", async () => {
    const keyBase = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    const keyDiffEp = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep2,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    const keyNoEp = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: null,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    const keyDiffAnime = buildPublicCommentsListRedisKey({
      animeId: animeId2,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    const keyDiffLimit = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 10,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    const keyDiffSort = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 25,
      sortBy: "oldest",
      cursor: null,
      targetCommentId: null,
    });
    const keyDiffTarget = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: comment2Id,
    });
    const keyDiffCursor = buildPublicCommentsListRedisKey({
      animeId,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: {
        v: 1,
        sortBy: "recent",
        createdAt: "2026-07-01T10:00:02.000000Z",
        id: comment2Id,
      },
      targetCommentId: null,
    });

    const distinctKeys = new Set([
      keyBase,
      keyDiffEp,
      keyNoEp,
      keyDiffAnime,
      keyDiffLimit,
      keyDiffSort,
      keyDiffTarget,
      keyDiffCursor,
    ]);
    assert.equal(distinctKeys.size, 8);

    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();

    // Consultas reais com parâmetros diferentes não colidem entre si
    const rLimit1 = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&limit=1&sortBy=oldest`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    const pLimit1 = (await rLimit1.json()) as {
      comments: Array<{ id: string }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    assert.equal(pLimit1.hasMore, true);
    assert.ok(pLimit1.nextCursor);

    const rCursor = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&limit=1&sortBy=oldest&cursor=${encodeURIComponent(pLimit1.nextCursor!)}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    const pCursor = (await rCursor.json()) as { comments: Array<{ id: string }> };
    assert.notEqual(pCursor.comments[0]?.id, pLimit1.comments[0]?.id);

    // Parâmetros inválidos ou com caractere de controle não tocam Redis nem DB
    const evalsBefore = mockRedis.evalCalls;
    const badReq = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent("bad\u0000id")}`,
      ),
      {
        getSql: async () => {
          throw new Error("DB não deve abrir em validação 400");
        },
        getCommentsSql: async () => {
          throw new Error("DB não deve abrir em validação 400");
        },
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    assert.equal(badReq.status, 400);
    assert.equal(mockRedis.evalCalls, evalsBefore);
  });

  it("4. Cache expirado após 60s permite nova consulta ao banco COMMENTS", async () => {
    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();
    const url = `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep2)}`;

    resetCommentQueries();
    const res1 = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(res1.status, 200);
    assert.ok(commentQueries.length > 0);

    // 59s depois: ainda válido no cache
    mockRedis.advanceMs(59_000);
    resetCommentQueries();
    const resWarm = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(resWarm.status, 200);
    assert.equal(commentQueries.length, 0);

    // +2s (total 61s): cache expirado -> consulta COMMENTS novamente
    mockRedis.advanceMs(2_000);
    resetCommentQueries();
    const resExpired = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(resExpired.status, 200);
    assert.ok(commentQueries.length > 0, "Após expiração de 60s deve consultar COMMENTS");
  });

  it("5. Redis indisponível preserva comportamento atual de /api/comments e /api/comments.updates", async () => {
    const coreSql = await getSql();
    resetCommentQueries();

    const listRes = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: null,
      },
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { comments: unknown[] };
    assert.equal(listJson.comments.length, 4);
    assert.ok(commentQueries.length > 0);

    resetCommentQueries();
    const updRes = await handleGetCommentUpdates(
      new Request(
        `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&since=${encodeURIComponent(new Date(Date.UTC(2026, 6, 1, 9, 0, 0)).toISOString())}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: null,
      },
    );
    assert.equal(updRes.status, 200);
    const updJson = (await updRes.json()) as { items: unknown[] };
    assert.equal(updJson.items.length, 4);
    assert.ok(commentQueries.length > 0);
  });

  it("6. Usuários autenticados NÃO recebem cache compartilhado mesmo quando existe cache anônimo quente", async () => {
    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();
    const url = `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}`;

    // Aquece cache anônimo
    const anonRes = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(anonRes.status, 200);

    // Requisição autenticada via Bearer + resolveUser -> NÃO pode usar cache anônimo e deve retornar curtida do usuário
    resetCommentQueries();
    const evalsBefore = mockRedis.evalCalls;
    const authRes = await handleGetComments(
      new Request(url, {
        headers: {
          Authorization: "Bearer valid-session-token-1234567890",
        },
      }),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: async () => ({
          id: userId1,
          name: "Leitor Publico",
          email: `${userId1}@hikaritv.test`,
          image: null,
        }),
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    assert.equal(authRes.status, 200);
    assert.equal(mockRedis.evalCalls, evalsBefore, "Autenticado não deve ler/escrever cache compartilhado");
    assert.ok(commentQueries.length > 0);
    const authBody = (await authRes.json()) as {
      currentUserId: string | null;
      comments: Array<{ id: string; liked: boolean; userReaction: string | null }>;
    };
    assert.equal(authBody.currentUserId, userId1);
    const likedComment = authBody.comments.find((c) => c.id === comment2Id);
    assert.equal(likedComment?.liked, true);
    assert.equal(likedComment?.userReaction, "like");
  });

  it("7. Respostas privadas, individualizadas ou de admin/dev-user NÃO são gravadas nem aceitas de cache compartilhado", async () => {
    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();
    const url = `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId2)}&episodeId=${encodeURIComponent(ep1)}`;

    // 7a. Admin ou usuário com sessão via cookie/header nunca grava no cache
    const adminRes = await handleGetComments(
      new Request(url, {
        headers: {
          Cookie: "__host-grok-auth.session_token=sess_admin_123456789012345.sig_abcdefghijklmnopqrst",
        },
      }),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        resolveUser: async () => ({
          id: adminId,
          name: "Moderador",
          email: `${adminId}@hikaritv.test`,
          image: null,
        }),
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    assert.equal(adminRes.status, 200);
    assert.equal(mockRedis.store.size, 0);

    // 7b. VITE_AUTH_ENABLED=false (dev-user fallback) também nunca grava no cache compartilhado
    process.env.VITE_AUTH_ENABLED = "false";
    const devRes = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(devRes.status, 200);
    assert.equal(mockRedis.store.size, 0);
    delete process.env.VITE_AUTH_ENABLED;

    // 7c. Se houver payload envenenado no Redis com currentUserId/liked privado, leitura rejeita e recarrega limpo
    const key = buildPublicCommentsListRedisKey({
      animeId: animeId2,
      episodeId: ep1,
      limit: 25,
      sortBy: "recent",
      cursor: null,
      targetCommentId: null,
    });
    mockRedis.store.set(
      key,
      JSON.stringify({
        v: 1,
        gens: ["0"],
        cachedAt: mockRedis.nowMs,
        data: {
          comments: [],
          nextCursor: null,
          hasMore: false,
          totalCount: 0,
          totalRoots: 0,
          targetFound: false,
          currentUserId: "leaked-user",
          isAdmin: true,
          currentUserBan: null,
          serverTime: new Date().toISOString(),
        },
      }),
    );
    mockRedis.expiresAtByKey.set(key, mockRedis.nowMs + 60_000);

    resetCommentQueries();
    const cleanRes = await handleGetComments(new Request(url), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(cleanRes.status, 200);
    const cleanBody = (await cleanRes.json()) as {
      currentUserId: string | null;
      isAdmin: boolean;
      comments: Array<{ id: string }>;
    };
    assert.equal(cleanBody.currentUserId, null);
    assert.equal(cleanBody.isAdmin, false);
    assert.equal(cleanBody.comments.length, 1);
    assert.ok(commentQueries.length > 0);
  });

  it("8. /api/comments.updates respeita TTL de 15s, diferencia parâmetros, mantém typing dinâmico e isola autenticados", async () => {
    const mockRedis = new MockCommentsRedis();
    const cooldownState = createCommentsPublicRedisCooldownState();
    const coreSql = await getSql();
    const since = new Date(Date.UTC(2026, 6, 1, 9, 0, 0)).toISOString();
    const updUrl = `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&since=${encodeURIComponent(since)}&includeComments=1&includeTyping=1`;

    let typingCounter = 0;
    const dynamicTyping = async () => {
      typingCounter += 1;
      return {
        isTyping: typingCounter % 2 === 1,
        typingCount: typingCounter % 2 === 1 ? 1 : 0,
        expiresInMs: typingCounter % 2 === 1 ? 4200 : 0,
      };
    };

    // 8a. Cache MISS -> consulta COMMENTS e grava payload público (sem typing) com TTL de 15s
    resetCommentQueries();
    const r1 = await handleGetCommentUpdates(new Request(updUrl), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      getTyping: dynamicTyping,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(r1.status, 200);
    const j1 = (await r1.json()) as {
      items: unknown[];
      comments: Array<{ liked: boolean; userReaction: string | null }>;
      typing?: { isTyping: boolean };
    };
    assert.equal(j1.items.length, 4);
    assert.equal(j1.comments.length, 4);
    assert.equal(j1.typing?.isTyping, true);
    assert.equal(
      j1.comments.every((c) => c.liked === false && c.userReaction === null),
      true,
    );
    assert.ok(commentQueries.length > 0);

    const updKey = buildPublicCommentUpdatesRedisKey({
      animeId,
      episodeId: ep1,
      since,
      includeComments: true,
    });
    assert.equal(
      mockRedis.ttlByKey.get(updKey),
      COMMENTS_PUBLIC_UPDATES_REDIS_TTL_SEC,
    );
    assert.equal(COMMENTS_PUBLIC_UPDATES_REDIS_TTL_SEC, 15);
    assert.equal(mockRedis.store.get(updKey)?.includes('"typing"'), false);

    // 8b. +10s (dentro do TTL de 15s): cache HIT sem consultar COMMENTS, e typing continua vivo (não congelado)
    mockRedis.advanceMs(10_000);
    resetCommentQueries();
    const r2 = await handleGetCommentUpdates(new Request(updUrl), {
      getSql: async () => coreSql,
      getCommentsSql: async () => {
        throw new Error("COMMENTS SQL não deve ser aberto em cache HIT de updates");
      },
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      getTyping: dynamicTyping,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(r2.status, 200);
    const j2 = (await r2.json()) as typeof j1;
    assert.equal(j2.items.length, 4);
    assert.equal(j2.typing?.isTyping, false);
    assert.equal(commentQueries.length, 0);

    // 8c. +6s (total 16s > 15s): expirado -> consulta COMMENTS novamente
    mockRedis.advanceMs(6_000);
    resetCommentQueries();
    const r3 = await handleGetCommentUpdates(new Request(updUrl), {
      getSql: async () => coreSql,
      getCommentsSql: async () => commentsSql,
      getProfileSql: async () => profileSql,
      evaluateGate: async () => ALLOW_GATE,
      getTyping: dynamicTyping,
      redisOverride: mockRedis,
      cooldownState,
    });
    assert.equal(r3.status, 200);
    assert.ok(commentQueries.length > 0, "Após 15s deve reconsultar COMMENTS");

    // 8d. Usuário autenticado em /api/comments.updates exclui os próprios comentários e não usa cache compartilhado
    const evalsBeforeAuth = mockRedis.evalCalls;
    const rAuth = await handleGetCommentUpdates(
      new Request(updUrl, {
        headers: { Authorization: "Bearer auth-updates-token-1234567890" },
      }),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        getTyping: dynamicTyping,
        resolveUser: async () => ({
          id: userId1,
          name: "Leitor Publico",
          email: `${userId1}@hikaritv.test`,
          image: null,
        }),
        redisOverride: mockRedis,
        cooldownState,
      },
    );
    assert.equal(rAuth.status, 200);
    assert.equal(mockRedis.evalCalls, evalsBeforeAuth);
    const jAuth = (await rAuth.json()) as {
      items: Array<{ userId: string }>;
    };
    assert.equal(
      jAuth.items.some((item) => item.userId === userId1),
      false,
      "Autenticado não deve receber os próprios comentários nem cache compartilhado",
    );
  });

  it("9. Operações de escrita (POST /api/comments) continuam inalteradas e funcionando normalmente", async () => {
    const coreSql = await getSql();
    const writeAnimeId = `cgc-write-anime-${runTag}`;
    const writeEpId = `cgc-write-ep-${runTag}`;

    // Cria token de sessão válido no CORE para testar handlePostComments
    const token = `tok-write-${runTag}`;
    await coreSql.query(
      `INSERT INTO "session" ("id", "expiresAt", "token", "userId", "createdAt", "updatedAt")
       VALUES ($1, CURRENT_TIMESTAMP + interval '1 day', $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
      [`sess-${runTag}`, token, userId1],
    );

    const postRes = await handlePostComments(
      new Request("https://hikaritv.cc.cd/api/comments", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          animeId: writeAnimeId,
          episodeId: writeEpId,
          content: "Comentário criado após cache de leitura",
        }),
      }),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
      },
    );
    assert.equal(postRes.status, 201);
    const postJson = (await postRes.json()) as {
      comment: { id: string; content: string; animeId: string };
    };
    assert.equal(postJson.comment.animeId, writeAnimeId);
    assert.equal(
      postJson.comment.content,
      "Comentário criado após cache de leitura",
    );

    const checkListRes = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(writeAnimeId)}&episodeId=${encodeURIComponent(writeEpId)}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: null,
      },
    );
    assert.equal(checkListRes.status, 200);
    const checkListJson = (await checkListRes.json()) as {
      comments: Array<{ id: string }>;
    };
    assert.equal(checkListJson.comments.length, 1);
    assert.equal(checkListJson.comments[0]?.id, postJson.comment.id);
  });

  it("10. Falhas ou JSON corrompido no Redis não quebram /api/comments nem /api/comments.updates", async () => {
    const coreSql = await getSql();
    const brokenRedis = new MockCommentsRedis();
    brokenRedis.shouldThrow = true;

    const listResOnThrow = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: brokenRedis,
        cooldownState: createCommentsPublicRedisCooldownState(),
      },
    );
    assert.equal(listResOnThrow.status, 200);

    const updatesResOnThrow = await handleGetCommentUpdates(
      new Request(
        `https://hikaritv.cc.cd/api/comments/updates?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}&since=${encodeURIComponent(new Date(Date.UTC(2026, 6, 1, 9, 0, 0)).toISOString())}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: brokenRedis,
        cooldownState: createCommentsPublicRedisCooldownState(),
      },
    );
    assert.equal(updatesResOnThrow.status, 200);

    // Payload corrompido retornado pelo Redis também faz fallback seguro ao COMMENTS
    const corruptRedis = new MockCommentsRedis();
    corruptRedis.returnMalformedRead = true;
    const listResCorrupt = await handleGetComments(
      new Request(
        `https://hikaritv.cc.cd/api/comments?animeId=${encodeURIComponent(animeId)}&episodeId=${encodeURIComponent(ep1)}`,
      ),
      {
        getSql: async () => coreSql,
        getCommentsSql: async () => commentsSql,
        getProfileSql: async () => profileSql,
        evaluateGate: async () => ALLOW_GATE,
        redisOverride: corruptRedis,
        cooldownState: createCommentsPublicRedisCooldownState(),
      },
    );
    assert.equal(listResCorrupt.status, 200);

    // Chave de versionamento de sala usa ROOM_VER_REDIS_KEY_PREFIX esperado por bumpRedisRoomVersion
    assert.equal(
      buildCommentsRoomVersionKey(animeId, ep1),
      `hikari:comments:roomver:v1:${animeId}:${ep1}`,
    );
  });
});
