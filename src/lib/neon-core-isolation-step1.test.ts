import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  executeGetPendingEpisodeReportsCount,
  executeListAdminEpisodeReports,
  executeUpdateEpisodeReportStatus,
} from "@/lib/episode-reports-admin.functions";
import { queryAdminProfileReportsFromDb } from "@/routes/api/admin/profile-reports";
import { listEpisodeSources } from "@/lib/sources";
import { setHikariAdminDatabaseTestAdapter } from "@/lib/hikari-admin-db.server";
import { fetchAdminSystemStatusFromDb } from "@/lib/admin-dashboard.functions";

const openPg: PGlite[] = [];

afterEach(async () => {
  setHikariAdminDatabaseTestAdapter(undefined);
  while (openPg.length > 0) {
    const pg = openPg.pop();
    if (pg) await pg.close();
  }
});

function wrapPg(pg: PGlite): Sql {
  const fn = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    const text = strings.reduce(
      (acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ""),
      "",
    );
    const res = await pg.query<T>(text, values);
    return res.rows;
  }) as unknown as Sql;

  fn.query = async <T = Record<string, unknown>>(
    text: string,
    params: unknown[] = [],
  ): Promise<T[]> => {
    const res = await pg.query<T>(text, params);
    return res.rows;
  };
  return fn;
}

async function createPgFromMigrations(files: string[]): Promise<Sql> {
  const pg = new PGlite();
  await pg.waitReady;
  openPg.push(pg);
  for (const relPath of files) {
    const sqlText = fs.readFileSync(path.resolve(process.cwd(), relPath), "utf8");
    await pg.exec(sqlText);
  }
  return wrapPg(pg);
}

test("episode_report lista, conta e atualiza exclusivamente no HIKARI ADMIN e enriquece via CORE 2", async () => {
  const adminSql = await createPgFromMigrations([
    "migrations/admin/0006_admin_reports.sql",
  ]);
  const core2Sql = await createPgFromMigrations([
    "migrations/core2/0001_auth.sql",
  ]);

  await core2Sql.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
    ["u-rep-1", "Maria Reporter", "maria@example.com"],
  );
  await adminSql.query(
    `INSERT INTO "episode_report" (
       "id", "animeId", "animeTitle", "episodeId", "episodeNumber",
       "episodeKey", "reason", "description", "reporterUserId", "reporterKey", "status"
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending');`,
    [
      "er-1",
      "anime-1",
      "Frieren",
      "ep-1",
      1,
      "anime-1:1",
      "broken_video",
      "Sem áudio",
      "u-rep-1",
      "key-1",
    ],
  );

  const listResult = await executeListAdminEpisodeReports(adminSql, core2Sql, {
    status: "pending",
    search: "",
    limit: 20,
    offset: 0,
  });
  assert.equal(listResult.total, 1);
  assert.equal(listResult.stats.pendingCount, 1);
  assert.equal(listResult.reports[0]?.reporterName, "Maria Reporter");
  assert.equal(listResult.reports[0]?.reporterEmail, "maria@example.com");

  // Sem CORE 2 disponível: continua funcionando sem fallback para Neon CORE antigo
  const fallbackResult = await executeListAdminEpisodeReports(adminSql, null, {
    status: "pending",
    search: "",
    limit: 20,
    offset: 0,
  });
  assert.equal(fallbackResult.total, 1);
  assert.equal(fallbackResult.reports[0]?.reporterName, "Usuário");
  assert.equal(fallbackResult.reports[0]?.reporterEmail, null);

  assert.equal(await executeGetPendingEpisodeReportsCount(adminSql), 1);

  await executeUpdateEpisodeReportStatus(
    adminSql,
    { id: "er-1", status: "resolved", adminNotes: "Corrigido" },
    "admin-1",
  );
  assert.equal(await executeGetPendingEpisodeReportsCount(adminSql), 0);
});

test("profile_report lê do HIKARI ADMIN e combina HIKARI PROFILE + CORE 2 sem LEFT JOIN no CORE antigo", async () => {
  const adminSql = await createPgFromMigrations([
    "migrations/admin/0006_admin_reports.sql",
  ]);
  const core2Sql = await createPgFromMigrations([
    "migrations/core2/0001_auth.sql",
  ]);
  const profileSql = await createPgFromMigrations([
    "migrations/profile/0001_profile_base.sql",
  ]);

  await core2Sql.query(
    `INSERT INTO "user" ("id", "name", "email", "image", "emailVerified", "createdAt", "updatedAt")
     VALUES
       ('u-reported', 'Conta Reported', 'reported@example.com', 'https://cdn.example/core.png', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP),
       ('u-reporter', 'Conta Reporter', 'reporter@example.com', NULL, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);`,
  );
  await profileSql.query(
    `INSERT INTO "profile" ("userId", "displayName", "nick", "avatarUrl")
     VALUES ('u-reported', 'Perfil Reported', 'reported_nick', 'https://cdn.example/profile.png');`,
  );
  await adminSql.query(
    `INSERT INTO "profile_report" (
       "id", "reporterUserId", "reportedUserId", "reason", "description", "status"
     ) VALUES ('pr-1', 'u-reporter', 'u-reported', 'spam', 'Spam no perfil', 'pending');`,
  );

  const payload = await queryAdminProfileReportsFromDb(
    adminSql,
    { statusFilter: "pending", page: 1, limit: 15 },
    profileSql,
    core2Sql,
  );
  assert.equal(payload.pendingCount, 1);
  assert.equal(payload.pagination.total, 1);
  assert.equal(payload.reports[0]?.reportedUser.name, "Perfil Reported");
  assert.equal(payload.reports[0]?.reportedUser.nick, "reported_nick");
  assert.equal(payload.reports[0]?.reportedUser.email, "reported@example.com");
  assert.equal(
    payload.reports[0]?.reportedUser.image,
    "https://cdn.example/profile.png",
  );
  assert.equal(payload.reports[0]?.reporterUser.name, "Conta Reporter");
  assert.equal(payload.reports[0]?.reporterUser.email, "reporter@example.com");

  // Sem CORE 2 disponível: mantém dados do ADMIN + PROFILE sem quebrar
  const degraded = await queryAdminProfileReportsFromDb(
    adminSql,
    { statusFilter: "pending", page: 1, limit: 15 },
    profileSql,
    null,
  );
  assert.equal(degraded.reports[0]?.reportedUser.name, "Perfil Reported");
  assert.equal(degraded.reports[0]?.reportedUser.email, null);
  assert.equal(degraded.reports[0]?.reporterUser.name, "Denunciante");
});

test("listEpisodeSources lê episode_sources diretamente do HIKARI ADMIN mesmo sem catalogAdmin", async () => {
  const adminSql = await createPgFromMigrations([
    "migrations/admin/0003_episode_sources.sql",
  ]);
  const srcId = "11111111-1111-4111-8111-111111111111";
  await adminSql.query(
    `INSERT INTO "episode_sources" (
       "id", "episode_id", "provider", "lang", "priority", "status", "name_path", "url_path"
     ) VALUES ($1, $2, 'anitube22', 'sub', 0, 'active', 'apphd/123.mp4', 'https://r2.example/123.mp4');`,
    [srcId, "ep-admin-1"],
  );

  setHikariAdminDatabaseTestAdapter({
    getSql: async () => adminSql,
    withTransaction: async (fn) => fn(adminSql),
  });

  const rows = await listEpisodeSources("ep-admin-1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, srcId);
  assert.equal(rows[0]?.episodeId, "ep-admin-1");
});

test("fetchAdminSystemStatusFromDb consulta episode_report em catalogSql (HIKARI ADMIN) e não em coreSql", async () => {
  const seenOnCore: string[] = [];
  const seenOnCatalog: string[] = [];

  const mockCatalog = {
    query: async <T>(text: string): Promise<T[]> => {
      seenOnCatalog.push(text);
      if (text.includes('"episode_report"')) {
        return [{ pendingEpisodeReportsCount: 4 } as T];
      }
      return [
        {
          animesCount: 10,
          episodesCount: 20,
          publishedEpisodesCount: 15,
          seasonsCount: 5,
        } as T,
      ];
    },
  } as unknown as Sql;

  const mockComments = {
    query: async <T>(): Promise<T[]> => [
      { pendingReportsCount: 2, commentsCount: 9 } as T,
    ],
  } as unknown as Sql;

  const mockCore = {
    query: async <T>(text: string): Promise<T[]> => {
      seenOnCore.push(text);
      if (text.includes('"episode_report"')) {
        throw new Error("episode_report NÃO deve ser consultado no CORE antigo");
      }
      if (text.includes('"admin_settings"')) return [];
      return [{ usersCount: 3, adminsCount: 1 } as T];
    },
  } as unknown as Sql;

  const status = await fetchAdminSystemStatusFromDb(
    mockCatalog,
    "test",
    mockComments,
    mockCore,
  );
  assert.equal(status.serverPendingEpisodeReportsCount, 4);
  assert.equal(
    seenOnCatalog.some((q) => q.includes('"episode_report"')),
    true,
  );
  assert.equal(
    seenOnCore.some((q) => q.includes('"episode_report"')),
    false,
  );
});


test("falha do banco COMMENTS não marca o PostgreSQL HIKARI ADMIN como Offline", async () => {
  const mockCatalog = {
    query: async <T>(text: string): Promise<T[]> => {
      if (text.includes('"catalog_anime"')) {
        return [{ animesCount: 10, episodesCount: 0, publishedEpisodesCount: 0, seasonsCount: 0 } as T];
      }
      if (text.includes('"episode_report"')) {
        return [{ pendingEpisodeReportsCount: 0 } as T];
      }
      return [];
    },
  } as unknown as Sql;

  const unavailableComments = {
    query: async <T>(): Promise<T[]> => {
      throw new Error("COMMENTS indisponível");
    },
  } as unknown as Sql;

  const status = await fetchAdminSystemStatusFromDb(
    mockCatalog,
    "hikari_admin",
    unavailableComments,
    undefined,
  );

  assert.equal(status.connected, true);
  assert.equal(status.serverAnimesCount, 10);
  assert.equal(status.serverCommentsCount, 0);
  assert.equal(status.serverPendingReportsCount, 0);
});
