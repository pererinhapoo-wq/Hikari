import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  EPISODE_REPORT_REASON_VALUES,
  validateEpisodeReportPayload,
} from "@/lib/episode-report";
import { handlePostEpisodeReport } from "@/routes/api/episode-report";
import { handlePostEpisodeSources } from "@/routes/api/episode-sources";
import { AdminGuardError } from "@/lib/auth/admin-guard";
import { CrossSiteRequestError } from "@/lib/auth/isolation.server";

function wrapPgliteAsSql(pg: PGlite): Sql & { queryCount: number } {
  let queryCount = 0;
  const run = async <T>(text: string, params: unknown[]) => {
    queryCount += 1;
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
  }) as unknown as Sql & { queryCount: number };

  sql.query = <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ) => run<T>(text, params);

  Object.defineProperty(sql, "queryCount", {
    get: () => queryCount,
    set: (v: number) => {
      queryCount = v;
    },
  });

  return sql;
}

describe("Episode Report validation & API flow", () => {
  let pg: PGlite;
  let sql: Sql & { queryCount: number };

  before(async () => {
    pg = new PGlite();
    await pg.waitReady;

    // Minimal tables to verify episode_report never mutates catalog_episode/episode_sources
    await pg.exec(`
      CREATE TABLE IF NOT EXISTS "catalog_anime" (
        "id" TEXT PRIMARY KEY,
        "title" TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS "catalog_episode" (
        "id" TEXT PRIMARY KEY,
        "animeId" TEXT NOT NULL,
        "seasonNumber" INTEGER NOT NULL DEFAULT 1,
        "number" INTEGER NOT NULL,
        "published" BOOLEAN NOT NULL DEFAULT true,
        "hikari_player_episode_id" TEXT
      );
      CREATE TABLE IF NOT EXISTS "episode_sources" (
        "id" TEXT PRIMARY KEY,
        "episode_id" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'active'
      );
    `);

    const migrationSql = readFileSync(
      join(process.cwd(), "migrations", "0056_episode_reports.sql"),
      "utf8",
    );
    await pg.exec(migrationSql);

    await pg.query(
      `INSERT INTO "catalog_anime" ("id", "title") VALUES ($1, $2)`,
      ["anime-21", "One Piece"],
    );
    await pg.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "published", "hikari_player_episode_id")
       VALUES ($1, $2, 1, 100, true, $3)`,
      ["ep-internal-100", "anime-21", "hp_ep_100"],
    );
    await pg.query(
      `INSERT INTO "episode_sources" ("id", "episode_id", "status") VALUES ($1, $2, 'active')`,
      ["src-100", "ep-internal-100"],
    );

    sql = wrapPgliteAsSql(pg);
  });

  after(async () => {
    await pg.close();
  });

  it("validates all 6 required reasons and enforces server-side rules for 'other'", () => {
    for (const reason of EPISODE_REPORT_REASON_VALUES) {
      const result = validateEpisodeReportPayload({
        animeId: "21",
        internalAnimeId: "anime-21",
        animeTitle: "One Piece",
        episodeId: "ep-internal-100",
        episodeNumber: 100,
        hikariPlayerEpisodeId: "hp_ep_100",
        reason,
        description: reason === "other" ? "Audio dessincronizado aos 12:30" : null,
      });
      assert.equal(result.ok, true, `Reason ${reason} should be valid`);
    }

    const shortOther = validateEpisodeReportPayload({
      animeId: "21",
      episodeNumber: 1,
      reason: "other",
      description: "abc",
    });
    assert.equal(shortOther.ok, false);

    const invalidReason = validateEpisodeReportPayload({
      animeId: "21",
      episodeNumber: 1,
      reason: "invalid_reason",
    });
    assert.equal(invalidReason.ok, false);

    const badHikariUrl = validateEpisodeReportPayload({
      animeId: "21",
      episodeNumber: 1,
      hikariPlayerEpisodeId: "https://hikariplayer.cc.cd/e/abc123",
      reason: "video_not_working",
    });
    assert.equal(badHikariUrl.ok, false);

    const badExtraField = validateEpisodeReportPayload({
      animeId: "21",
      episodeNumber: 1,
      reason: "video_not_working",
      status: "resolved",
    });
    assert.equal(badExtraField.ok, false);
  });

  it("blocks cross-site requests without touching database", async () => {
    const beforeQueries = sql.queryCount;
    const req = new Request("http://localhost:3000/api/episode-report", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        animeId: "21",
        episodeNumber: 1,
        reason: "video_not_working",
      }),
    });

    const res = await handlePostEpisodeReport(req, {
      assertSameSite: () => {
        throw new CrossSiteRequestError();
      },
      getAdminSql: async () => sql,
    });
    assert.equal(res.status, 403);
    assert.equal(sql.queryCount, beforeQueries);
  });

  it("keeps /api/episode-sources strictly administrative and inaccessible to public users", async () => {
    const req = new Request("http://localhost:3000/api/episode-sources", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "report",
        sourceId: "11111111-1111-4111-8111-111111111111",
        clientNetworkError: true,
      }),
    });

    const res = await handlePostEpisodeSources(
      { request: req },
      {
        assertSameSite: () => {},
        requireAdmin: async () => {
          throw new AdminGuardError("Não autenticado.", 401);
        },
      },
    );
    assert.equal(res.status, 401);
  });

  it("persists public episode report in single query without calling resolveUser for anonymous visitors and without modifying episode or sources", async () => {
    let resolveUserCalled = false;
    sql.queryCount = 0;

    const req = new Request("http://localhost:3000/api/episode-report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-real-ip": "203.0.113.10",
        "user-agent": "Mozilla/5.0 TestBrowser",
      },
      body: JSON.stringify({
        animeId: "21",
        internalAnimeId: "anime-21",
        animeTitle: "One Piece",
        episodeId: "ep-internal-100",
        episodeNumber: 100,
        hikariPlayerEpisodeId: "hp_ep_100",
        reason: "episode_not_loading",
        description: "should be stripped for non-other",
      }),
    });

    const res = await handlePostEpisodeReport(req, {
      assertSameSite: () => {},
      evaluateGate: async () => ({
        status: "allow",
        trustStatus: "untrusted",
        shouldRenewTrust: false,
        redisAvailable: false,
      }),
      getAdminSql: async () => sql,
      resolveUser: async () => {
        resolveUserCalled = true;
        return null;
      },
    });

    assert.equal(res.status, 201);
    assert.equal(resolveUserCalled, false);
    // Uma única consulta atômica no HIKARI ADMIN; sem consulta de diagnóstico ou CORE legado.
    assert.equal(sql.queryCount, 1);

    const payload = (await res.json()) as {
      ok: boolean;
      reportId: string;
      status: string;
    };
    assert.equal(payload.ok, true);
    assert.equal(payload.status, "pending");
    assert.ok(payload.reportId.startsWith("eprep-"));

    const saved = await pg.query<{
      animeId: string;
      internalAnimeId: string;
      animeTitle: string;
      episodeId: string;
      episodeNumber: number;
      hikariPlayerEpisodeId: string;
      reason: string;
      description: string | null;
      status: string;
      reporterUserId: string | null;
    }>(`SELECT * FROM "episode_report" WHERE "id" = $1`, [payload.reportId]);

    assert.equal(saved.rows.length, 1);
    assert.equal(saved.rows[0].animeId, "21");
    assert.equal(saved.rows[0].internalAnimeId, "anime-21");
    assert.equal(saved.rows[0].animeTitle, "One Piece");
    assert.equal(saved.rows[0].episodeId, "ep-internal-100");
    assert.equal(saved.rows[0].episodeNumber, 100);
    assert.equal(saved.rows[0].hikariPlayerEpisodeId, "hp_ep_100");
    assert.equal(saved.rows[0].reason, "episode_not_loading");
    assert.equal(saved.rows[0].description, null);
    assert.equal(saved.rows[0].status, "pending");
    assert.equal(saved.rows[0].reporterUserId, null);

    // Confirm catalog_episode and episode_sources remain completely untouched
    const epCheck = await pg.query<{ published: boolean; hikari_player_episode_id: string }>(
      `SELECT "published", "hikari_player_episode_id" FROM "catalog_episode" WHERE "id" = $1`,
      ["ep-internal-100"],
    );
    assert.equal(epCheck.rows[0].published, true);
    assert.equal(epCheck.rows[0].hikari_player_episode_id, "hp_ep_100");

    const srcCheck = await pg.query<{ status: string }>(
      `SELECT "status" FROM "episode_sources" WHERE "id" = $1`,
      ["src-100"],
    );
    assert.equal(srcCheck.rows[0].status, "active");
  });

  it("blocks duplicate pending reports for same reporter, episode, and reason", async () => {
    const req = new Request("http://localhost:3000/api/episode-report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-real-ip": "203.0.113.10",
        "user-agent": "Mozilla/5.0 TestBrowser",
      },
      body: JSON.stringify({
        animeId: "21",
        episodeId: "ep-internal-100",
        episodeNumber: 100,
        reason: "episode_not_loading",
      }),
    });

    const res = await handlePostEpisodeReport(req, {
      assertSameSite: () => {},
      evaluateGate: async () => ({
        status: "allow",
        trustStatus: "untrusted",
        shouldRenewTrust: false,
        redisAvailable: false,
      }),
      getAdminSql: async () => sql,
    });

    assert.equal(res.status, 409);
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, "DUPLICATE_REPORT");
  });

  it("enforces burst anti-spam limit across episodes in 10-minute window", async () => {
    const makeReq = (epNum: number, reason: string, desc?: string) =>
      new Request("http://localhost:3000/api/episode-report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-real-ip": "198.51.100.77",
          "user-agent": "SpamTest/1.0",
        },
        body: JSON.stringify({
          animeId: "anime-spam",
          episodeId: `ep-spam-${epNum}`,
          episodeNumber: epNum,
          reason,
          description: desc ?? null,
        }),
      });

    for (let i = 1; i <= 5; i += 1) {
      const res = await handlePostEpisodeReport(
        makeReq(i, "other", `Detalhe válido número ${i}`),
        {
          assertSameSite: () => {},
          evaluateGate: async () => ({
            status: "allow",
            trustStatus: "untrusted",
            shouldRenewTrust: false,
            redisAvailable: false,
          }),
          getAdminSql: async () => sql,
        },
      );
      assert.equal(res.status, 201, `Report #${i} should succeed`);
    }

    const blockedRes = await handlePostEpisodeReport(
      makeReq(6, "audio_issue"),
      {
        assertSameSite: () => {},
        evaluateGate: async () => ({
          status: "allow",
          trustStatus: "untrusted",
          shouldRenewTrust: false,
          redisAvailable: false,
        }),
        getAdminSql: async () => sql,
      },
    );
    assert.equal(blockedRes.status, 429);
    const blockedBody = (await blockedRes.json()) as { ok: boolean; code: string };
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.code, "RATE_LIMITED");
  });

  it("attributes authenticated user via session without passing an admin/legacy SQL client", async () => {
    let resolveUserArgsLength = -1;
    const req = new Request("http://localhost:3000/api/episode-report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer valid-looking-token",
        "x-real-ip": "192.0.2.44",
      },
      body: JSON.stringify({
        animeId: "anime-auth",
        episodeNumber: 5,
        reason: "wrong_subtitle",
      }),
    });

    const res = await handlePostEpisodeReport(req, {
      assertSameSite: () => {},
      evaluateGate: async () => ({
        status: "allow",
        trustStatus: "trusted",
        shouldRenewTrust: false,
        redisAvailable: true,
      }),
      getAdminSql: async () => sql,
      resolveUser: async (...args) => {
        resolveUserArgsLength = args.length;
        return {
        id: "user-123",
        name: "Hikari Tester",
        email: "tester@hikari.local",
        image: null,
        };
      },
    });

    assert.equal(resolveUserArgsLength, 1);
    assert.equal(res.status, 201);
    const body = (await res.json()) as { reportId: string };
    const saved = await pg.query<{ reporterUserId: string | null }>(
      `SELECT "reporterUserId" FROM "episode_report" WHERE "id" = $1`,
      [body.reportId],
    );
    assert.equal(saved.rows[0].reporterUserId, "user-123");
  });
});
