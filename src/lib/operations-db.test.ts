import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseConfigurationError, type Sql } from "./db";
import {
  getOperationsSql,
  isOperationsMaintenanceKey,
  isOperationsOwnedSettingKey,
} from "./operations-db";
import {
  fetchAllSettingsFromDbStrict,
  loadMaintenanceSettingsFromOperations,
  loadPublicSettingsFromDb,
  saveSettingsWithInvalidation,
} from "./settings/settings.server";
import {
  assertCommentsWritesAllowed,
  CommentsMaintenanceBlockedError,
  readCommentsMaintenanceState,
} from "./settings/comments-maintenance.server";
import {
  applyTemporaryUserBan,
  buildActiveBanKey,
  getActiveUserBan,
  listActiveBansMap,
  revokeUserBan,
} from "./moderation-bans.server";
import { executeSetBlueVerified } from "./verified-badge.server";

function wrapPglite(pg: PGlite): Sql {
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i++) {
        params.push(values[i]);
        query += `$${params.length}${strings[i + 1]}`;
      }
      const res = await exec.query<T>(query, params);
      return res.rows;
    }) as unknown as Sql;
    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      const res = await exec.query<T>(text, params);
      return res.rows;
    };
    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));
    return fn;
  };
  return wrapExec(pg);
}

describe("Hikari OPERATIONS — separação exclusiva de admin_settings (CORE → OPERATIONS)", () => {
  let opsPg: PGlite;
  let corePg: PGlite;
  let profilePg: PGlite;
  let opsSql: Sql;
  let coreSql: Sql;
  let profileSql: Sql;

  before(async () => {
    opsPg = new PGlite();
    await opsPg.exec(
      fs.readFileSync(
        path.join(
          process.cwd(),
          "migrations",
          "operations",
          "0001_admin_settings.sql",
        ),
        "utf8",
      ),
    );
    opsSql = wrapPglite(opsPg);

    corePg = new PGlite();
    await corePg.exec(`
      CREATE TABLE "admin_settings" (
        "key" text PRIMARY KEY NOT NULL,
        "value" text NOT NULL,
        "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
        "updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE "user" (
        "id" text PRIMARY KEY NOT NULL,
        "name" text NOT NULL,
        "email" text NOT NULL,
        "emailVerified" boolean DEFAULT false NOT NULL,
        "image" text,
        "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
        "updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE "profile" (
        "userId" text PRIMARY KEY NOT NULL,
        "nick" text,
        "displayName" text,
        "avatarUrl" text,
        "bannerUrl" text,
        "role" text DEFAULT 'user' NOT NULL,
        "accountType" text DEFAULT 'public' NOT NULL,
        "bio" text,
        "verifiedBlue" boolean DEFAULT false NOT NULL,
        "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
        "updatedAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL
      );
      CREATE TABLE "notification" (
        "id" text PRIMARY KEY NOT NULL,
        "userId" text NOT NULL,
        "actorId" text,
        "type" text NOT NULL,
        "message" text NOT NULL,
        "read" boolean DEFAULT false NOT NULL,
        "createdAt" timestamp DEFAULT CURRENT_TIMESTAMP NOT NULL,
        "commentId" text,
        "animeId" text,
        "episodeId" text,
        "dedupKey" text UNIQUE
      );
      INSERT INTO "user" ("id", "name", "email", "emailVerified")
      VALUES
        ('ops-admin-1', 'Admin Ops', 'admin-ops@example.com', true),
        ('ops-user-1', 'User Ops', 'user-ops@example.com', true);
      INSERT INTO "profile" ("userId", "nick", "displayName", "role")
      VALUES
        ('ops-admin-1', 'admin_ops', 'Admin Ops', 'admin'),
        ('ops-user-1', 'user_ops', 'User Ops', 'user');
    `);
    coreSql = wrapPglite(corePg);

    profilePg = new PGlite();
    await profilePg.exec(
      fs.readFileSync(
        path.join(
          process.cwd(),
          "migrations",
          "profile",
          "0001_profile_base.sql",
        ),
        "utf8",
      ),
    );
    profileSql = wrapPglite(profilePg);
    await profileSql.query(
      `INSERT INTO "profile" ("userId", "nick", "displayName", "accountType")
       VALUES ('ops-admin-1', 'admin_ops', 'Admin Ops', 'public'),
              ('ops-user-1', 'user_ops', 'User Ops', 'public');`,
    );
  });

  after(async () => {
    await Promise.all([
      opsPg?.close(),
      corePg?.close(),
      profilePg?.close(),
    ]);
  });

  it("1. Classifica exatamente as chaves pertencentes ao OPERATIONS", () => {
    assert.equal(isOperationsMaintenanceKey("maintenance_mode"), true);
    assert.equal(isOperationsMaintenanceKey("maintenance_message"), true);
    assert.equal(
      isOperationsMaintenanceKey("maintenance_allow_admin_bypass"),
      true,
    );
    assert.equal(isOperationsMaintenanceKey("site_name"), false);
    assert.equal(isOperationsMaintenanceKey("comment_ban:u1"), false);

    assert.equal(isOperationsOwnedSettingKey("maintenance_mode"), true);
    assert.equal(isOperationsOwnedSettingKey("maintenance_message"), true);
    assert.equal(
      isOperationsOwnedSettingKey("maintenance_allow_admin_bypass"),
      true,
    );
    assert.equal(isOperationsOwnedSettingKey("comment_ban:user-1"), true);
    assert.equal(
      isOperationsOwnedSettingKey("comment_ban_log:123-abc"),
      true,
    );
    assert.equal(isOperationsOwnedSettingKey("verified_blue_log:123"), false);
    assert.equal(isOperationsOwnedSettingKey("anilist_sync_cursor"), false);
    assert.equal(isOperationsOwnedSettingKey("site_name"), false);
  });

  it("2. getOperationsSql falha fechado sem DATABASE_URL_OPERATIONS (zero fallback para CORE)", async () => {
    const prev = process.env.DATABASE_URL_OPERATIONS;
    delete process.env.DATABASE_URL_OPERATIONS;
    try {
      await assert.rejects(
        () => getOperationsSql(),
        (err: unknown) => err instanceof DatabaseConfigurationError,
      );
    } finally {
      if (prev !== undefined) {
        process.env.DATABASE_URL_OPERATIONS = prev;
      }
    }
  });

  it("3. settings.server.ts particiona leituras/escritas, sobrevive à queda do CORE e falha quando OPERATIONS cai", async () => {
    await saveSettingsWithInvalidation(
      {
        site_name: "Hikari Core Name",
        maintenance_mode: true,
        maintenance_message: "Manutenção exclusiva no OPERATIONS",
        maintenance_allow_admin_bypass: false,
      },
      {
        coreSqlOverride: coreSql,
        operationsSqlOverride: opsSql,
        redisOverride: null,
      },
    );

    const coreKeys = await coreSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" ORDER BY "key";`,
    );
    const opsKeys = await opsSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" ORDER BY "key";`,
    );
    assert.deepEqual(
      coreKeys.map((r) => r.key),
      ["site_name"],
    );
    assert.deepEqual(
      opsKeys.map((r) => r.key),
      [
        "maintenance_allow_admin_bypass",
        "maintenance_message",
        "maintenance_mode",
      ],
    );

    // Planta valor stale/divergente no CORE para garantir que OPERATIONS nunca seja sobrescrito
    await coreSql.query(
      `INSERT INTO "admin_settings" ("key", "value")
       VALUES ('maintenance_mode', 'false')
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
    );

    const merged = await fetchAllSettingsFromDbStrict({
      coreSqlOverride: coreSql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(merged.site_name, "Hikari Core Name");
    assert.equal(merged.maintenance_mode, true);
    assert.equal(
      merged.maintenance_message,
      "Manutenção exclusiva no OPERATIONS",
    );
    assert.equal(merged.maintenance_allow_admin_bypass, false);

    // Escrita apenas de chave OPERATIONS NÃO deve executar escrita no CORE
    const coreQueriesDuringOpsWrite: string[] = [];
    const failingCoreSql = {
      query: async (text: string) => {
        coreQueriesDuringOpsWrite.push(text);
        throw new Error("CORE quota exceeded");
      },
    } as unknown as Sql;

    const opsOnlyWrite = await saveSettingsWithInvalidation(
      { maintenance_message: "Mensagem atualizada sem CORE" },
      {
        coreSqlOverride: failingCoreSql,
        operationsSqlOverride: opsSql,
        redisOverride: null,
      },
    );
    assert.equal(
      opsOnlyWrite.settings.maintenance_message,
      "Mensagem atualizada sem CORE",
    );
    assert.equal(opsOnlyWrite.settings.maintenance_mode, true);
    assert.equal(
      coreQueriesDuringOpsWrite.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)),
      false,
      "Escrita exclusiva de chave OPERATIONS não pode gravar no CORE",
    );

    // Confirma que leitura com CORE indisponível preserva valores reais de OPERATIONS
    const publicDuringCoreOutage = await loadPublicSettingsFromDb({
      coreSqlOverride: failingCoreSql,
      operationsSqlOverride: opsSql,
      redisOverride: null,
    });
    assert.equal(publicDuringCoreOutage.maintenance.active, true);
    assert.equal(
      publicDuringCoreOutage.maintenance.message,
      "Mensagem atualizada sem CORE",
    );

    // Confirma que falha no OPERATIONS rejeita estritamente (sem fallback ao CORE)
    const failingOpsSql = {
      query: async () => {
        throw new Error("OPERATIONS down");
      },
    } as unknown as Sql;

    await assert.rejects(
      () =>
        fetchAllSettingsFromDbStrict({
          coreSqlOverride: coreSql,
          operationsSqlOverride: failingOpsSql,
        }),
      /OPERATIONS down/,
    );
    await assert.rejects(
      () => loadMaintenanceSettingsFromOperations(failingOpsSql),
      /OPERATIONS down/,
    );
  });

  it("4. comments-maintenance.server.ts lê somente do OPERATIONS e falha fechado", async () => {
    const blockedState = await readCommentsMaintenanceState(opsSql);
    assert.equal(blockedState.blocked, true);
    assert.equal(blockedState.active, true);
    assert.equal(blockedState.reason, "maintenance_mode");

    await assert.rejects(
      () => assertCommentsWritesAllowed(opsSql),
      (err: unknown) => err instanceof CommentsMaintenanceBlockedError,
    );

    // Desativa manutenção apenas no OPERATIONS
    await opsSql.query(
      `UPDATE "admin_settings" SET "value" = 'false' WHERE "key" = 'maintenance_mode';`,
    );
    // Garante que CORE com maintenance_mode=true não interfere
    await coreSql.query(
      `UPDATE "admin_settings" SET "value" = 'true' WHERE "key" = 'maintenance_mode';`,
    );

    const openState = await readCommentsMaintenanceState(opsSql);
    assert.equal(openState.blocked, false);
    assert.equal(openState.active, false);

    const failingOpsSql = {
      query: async () => {
        throw new Error("ops timeout");
      },
    } as unknown as Sql;
    const failedState = await readCommentsMaintenanceState(failingOpsSql);
    assert.equal(failedState.blocked, true);
    assert.equal(failedState.reason, "operations_query_failed");
  });

  it("5. moderation-bans.server.ts grava/expira/revoga bans e logs no OPERATIONS mantendo notificações no CORE", async () => {
    const now = Date.now();
    const applied = await applyTemporaryUserBan(
      coreSql,
      {
        targetUserId: "ops-user-1",
        preset: "1h",
        reason: "Teste isolamento banimentos",
        actorId: "ops-admin-1",
        nowMs: now,
      },
      profileSql,
      opsSql,
    );

    const opsBanRows = await opsSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" = $1 OR "key" LIKE 'comment_ban_log:%';`,
      [buildActiveBanKey("ops-user-1")],
    );
    const coreBanRows = await coreSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" LIKE 'comment_ban%';`,
    );
    assert.ok(opsBanRows.length >= 2);
    assert.equal(coreBanRows.length, 0);

    const activeMap = await listActiveBansMap(opsSql, now);
    assert.equal(activeMap.get("ops-user-1")?.banId, applied.banId);

    // Expiração concorrente remove no OPERATIONS e notifica exatamente 1 vez no CORE
    const afterExpiry = now + 2 * 60 * 60 * 1000;
    const [r1, r2] = await Promise.all([
      getActiveUserBan(coreSql, "ops-user-1", afterExpiry, opsSql),
      getActiveUserBan(coreSql, "ops-user-1", afterExpiry, opsSql),
    ]);
    assert.equal(r1, null);
    assert.equal(r2, null);

    const endedNotifs = await coreSql.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM "notification"
       WHERE "userId" = 'ops-user-1' AND "dedupKey" = $1;`,
      [`ban_ended:ops-user-1:${applied.banId}`],
    );
    assert.equal(Number(endedNotifs[0]?.count ?? "0"), 1);

    // Novo banimento + revogação manual mesmo com CORE degradado na consulta pós-DELETE
    await applyTemporaryUserBan(
      coreSql,
      {
        targetUserId: "ops-user-1",
        preset: "24h",
        reason: "Banimento para revogação",
        actorId: "ops-admin-1",
        nowMs: afterExpiry,
      },
      profileSql,
      opsSql,
    );
    const revoked = await revokeUserBan(
      coreSql,
      {
        targetUserId: "ops-user-1",
        actorId: "ops-admin-1",
        nowMs: afterExpiry + 1000,
      },
      profileSql,
      opsSql,
    );
    assert.equal(revoked.ok, true);

    const stillActive = await getActiveUserBan(
      coreSql,
      "ops-user-1",
      afterExpiry + 2000,
      opsSql,
    );
    assert.equal(stillActive, null);

    const unbanLogs = await opsSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" LIKE 'comment_ban_log:%';`,
    );
    assert.ok(unbanLogs.length >= 2);
  });

  it("6. verified-badge.server.ts mantém verified_blue_log:* exclusivamente no CORE", async () => {
    const res = await executeSetBlueVerified(
      coreSql,
      {
        userId: "ops-admin-1",
        email: "admin-ops@example.com",
        name: "Admin Ops",
      },
      {
        targetUserId: "ops-user-1",
        enabled: true,
      },
      profileSql,
    );
    assert.equal(res.verifiedBlue, true);

    const coreLogs = await coreSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" LIKE 'verified_blue_log:%';`,
    );
    const opsLogs = await opsSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" LIKE 'verified_blue_log:%';`,
    );
    assert.equal(coreLogs.length, 1);
    assert.equal(opsLogs.length, 0);
  });
});
