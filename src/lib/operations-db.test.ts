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
  invalidatePublicSettingsCache,
  loadAllSettingsFromDb,
  loadMaintenanceSettingsFromOperations,
  loadPublicSettingsFromDb,
  OperationsMaintenanceUnavailableError,
  saveSettingsWithInvalidation,
} from "./settings/settings.server";
import { DEFAULT_PUBLIC_SETTINGS } from "./settings/settings-types";
import {
  getRedisPublicSettingsWithFence,
  setRedisPublicSettings,
  type RedisEvalClient,
} from "./redis";
import { runWithStartContext } from "@tanstack/start-storage-context";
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
  ModerationBanError,
  parseActiveBanJson,
  parseBanRecordJson,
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

  it("7. Manutenção fail-closed: OPERATIONS disponível + desativada, disponível + ativada, indisponível e CORE indisponível + OPERATIONS disponível", async () => {
    const failingCoreSql = {
      query: async () => {
        throw new Error("CORE quota exceeded");
      },
    } as unknown as Sql;
    const failingOpsSql = {
      query: async () => {
        throw new Error("OPERATIONS unreachable");
      },
    } as unknown as Sql;
    const corruptOpsSql = {
      query: async () => [{ key: "maintenance_mode", value: "{corrupted" }],
    } as unknown as Sql;

    // 7.1 OPERATIONS disponível e manutenção desativada
    await opsSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ('maintenance_mode', 'false', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
    );
    const offPub = await loadPublicSettingsFromDb({
      coreSqlOverride: coreSql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(offPub.maintenance.active, false);
    assert.equal(offPub.maintenance.unavailable, false);
    assert.equal(offPub.maintenance.failClosed, false);
    assert.equal(offPub.maintenance.status, "ok");

    // 7.2 OPERATIONS disponível e manutenção ativada
    await opsSql.query(
      `UPDATE "admin_settings" SET "value" = 'true' WHERE "key" = 'maintenance_mode';`,
    );
    const onPub = await loadPublicSettingsFromDb({
      coreSqlOverride: coreSql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(onPub.maintenance.active, true);
    assert.equal(onPub.maintenance.unavailable, false);
    assert.equal(onPub.maintenance.failClosed, false);
    assert.equal(onPub.maintenance.status, "ok");

    // 7.3 OPERATIONS indisponível -> falha fechado (nunca active=false silencioso!)
    const downPub = await loadPublicSettingsFromDb({
      coreSqlOverride: coreSql,
      operationsSqlOverride: failingOpsSql,
    });
    assert.equal(downPub.maintenance.active, true);
    assert.equal(downPub.maintenance.unavailable, true);
    assert.equal(downPub.maintenance.failClosed, true);
    assert.equal(downPub.maintenance.status, "unavailable");

    await assert.rejects(
      () =>
        loadAllSettingsFromDb({
          coreSqlOverride: coreSql,
          operationsSqlOverride: failingOpsSql,
        }),
      (err: unknown) =>
        err instanceof OperationsMaintenanceUnavailableError &&
        /OPERATIONS unreachable/.test(err.message),
    );

    // Valor corrompido em maintenance_mode também falha fechado
    const corruptPub = await loadPublicSettingsFromDb({
      coreSqlOverride: coreSql,
      operationsSqlOverride: corruptOpsSql,
    });
    assert.equal(corruptPub.maintenance.active, true);
    assert.equal(corruptPub.maintenance.unavailable, true);
    assert.equal(corruptPub.maintenance.failClosed, true);
    assert.equal(corruptPub.maintenance.status, "unavailable");

    // 7.4 CORE indisponível, mas OPERATIONS disponível -> preserva defaults CORE + estado real do OPERATIONS
    const coreDownPub = await loadPublicSettingsFromDb({
      coreSqlOverride: failingCoreSql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(coreDownPub.site_name, DEFAULT_PUBLIC_SETTINGS.site_name);
    assert.equal(coreDownPub.maintenance.active, true);
    assert.equal(coreDownPub.maintenance.unavailable, false);
    assert.equal(coreDownPub.maintenance.failClosed, false);
    assert.equal(coreDownPub.maintenance.status, "ok");

    const coreDownAll = await loadAllSettingsFromDb({
      coreSqlOverride: failingCoreSql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(coreDownAll.site_name, DEFAULT_PUBLIC_SETTINGS.site_name);
    assert.equal(coreDownAll.maintenance_mode, true);
  });

  it("8. Cache L1, Redis e cache por request NÃO ocultam falha de OPERATIONS nem servem manutenção desatualizada", async () => {
    const store = new Map<string, string>();
    const mockRedis: RedisEvalClient = {
      eval: async <TArgs extends unknown[], TData = unknown>(
        script: string,
        keys: string[],
        args: TArgs,
      ): Promise<TData> => {
        const strArgs = (args ?? []).map((a) => String(a));
        if (
          script.includes('redis.call("GET", KEYS[1])') &&
          script.includes("out = { v")
        ) {
          const v = store.get(keys[0]) ?? null;
          const out: string[] = [v ? `:${v}` : ""];
          for (let i = 1; i < keys.length; i += 1) {
            out.push(`:${store.get(keys[i]) ?? "0"}`);
          }
          return out as TData;
        }
        if (script.includes("currentGen ~= tostring(ARGV[i + 1])")) {
          for (let i = 1; i < keys.length; i += 1) {
            if ((store.get(keys[i]) ?? "0") !== strArgs[i + 1]) {
              return ["fenced"] as TData;
            }
          }
          store.set(keys[0], strArgs[0]);
          return ["inserted"] as TData;
        }
        if (script.includes('string.match(v, "^v1|(%d+)|")')) {
          const curGen = store.get(keys[1]) ?? "0";
          const v = store.get(keys[0]);
          if (v && new RegExp(`^v1\\|${curGen}\\|`).test(v)) {
            return ["hit", `:${v}`] as TData;
          }
          return ["miss", `:${curGen}`] as TData;
        }
        if (script.includes("local curGenInVal, curTsStr = string.match")) {
          const curGen = store.get(keys[1]) ?? "0";
          if (curGen !== strArgs[1]) return ["fenced"] as TData;
          store.set(keys[0], strArgs[0]);
          return ["inserted"] as TData;
        }
        return [store.get(keys[1] ?? "") ?? "0", store.get(keys[0] ?? "") ?? null] as TData;
      },
      del: async (...keys: string[]): Promise<number> => {
        let deleted = 0;
        for (const key of keys) {
          if (store.delete(key)) deleted += 1;
        }
        return deleted;
      },
    };

    invalidatePublicSettingsCache({ skipRedis: true });

    // Aquece Redis L2 e L1 com snapshot desatualizado contendo maintenance.active = false
    const fence = await getRedisPublicSettingsWithFence(mockRedis);
    await setRedisPublicSettings(
      {
        ...DEFAULT_PUBLIC_SETTINGS,
        site_name: "Hikari Cache Core",
        maintenance: {
          active: false,
          message: "stale off",
          allow_admin_bypass: true,
        },
      },
      fence.fence,
      Date.now(),
      mockRedis,
    );

    // OPERATIONS está com manutenção LIGADA -> não pode servir false do L1/Redis!
    await opsSql.query(
      `UPDATE "admin_settings" SET "value" = 'true' WHERE "key" = 'maintenance_mode';`,
    );

    const req = new Request("https://hikaritv.test/");
    await runWithStartContext(
      {
        request: req,
        contextAfterGlobalMiddlewares: {},
        executedRequestMiddlewares: new Set(),
      } as never,
      async () => {
        // Primeira leitura (Redis L2 hit para CORE, leitura viva para OPERATIONS)
        const fromL2 = await loadPublicSettingsFromDb({
          redisOverride: mockRedis,
          operationsSqlOverride: opsSql,
        });
        assert.equal(fromL2.site_name, "Hikari Cache Core");
        assert.equal(fromL2.maintenance.active, true);
        assert.equal(fromL2.maintenance.unavailable, false);
        assert.equal(fromL2.maintenance.status, "ok");

        // Segunda leitura no mesmo request (sem redisOverride -> usa corePublicSettingsRequestCache + L1)
        const sameReqWhileOn = await loadPublicSettingsFromDb({
          operationsSqlOverride: opsSql,
        });
        assert.equal(sameReqWhileOn.site_name, "Hikari Cache Core");
        assert.equal(sameReqWhileOn.maintenance.active, true);
        assert.equal(sameReqWhileOn.maintenance.status, "ok");

        // Terceira leitura no mesmo request enquanto OPERATIONS cai -> falha fechado (não oculta queda!)
        const failingOpsSql = {
          query: async () => {
            throw new Error("OPERATIONS dropped mid-request");
          },
        } as unknown as Sql;

        const duringOutage = await loadPublicSettingsFromDb({
          operationsSqlOverride: failingOpsSql,
        });
        assert.equal(duringOutage.site_name, "Hikari Cache Core");
        assert.equal(duringOutage.maintenance.active, true);
        assert.equal(duringOutage.maintenance.unavailable, true);
        assert.equal(duringOutage.maintenance.failClosed, true);
        assert.equal(duringOutage.maintenance.status, "unavailable");

        // Quarta leitura no mesmo request após OPERATIONS voltar com manutenção DESLIGADA
        await opsSql.query(
          `UPDATE "admin_settings" SET "value" = 'false' WHERE "key" = 'maintenance_mode';`,
        );
        const afterRecovery = await loadPublicSettingsFromDb({
          operationsSqlOverride: opsSql,
        });
        assert.equal(afterRecovery.site_name, "Hikari Cache Core");
        assert.equal(afterRecovery.maintenance.active, false);
        assert.equal(afterRecovery.maintenance.unavailable, false);
        assert.equal(afterRecovery.maintenance.status, "ok");
      },
    );

    invalidatePublicSettingsCache({ skipRedis: true });
  });

  it("9. Tombstones de banimento: revogação e expiração persistem tombstones, suportam registros legados e bloqueiam ressurreição concorrente", async () => {
    const t0 = Date.now() + 100_000;
    const targetId = "ops-user-1";
    const banKey = buildActiveBanKey(targetId);

    // 9.1 Registro legado (sem status/tombstone) continua compatível como banimento ativo
    const legacyActive = {
      banId: "ban-legacy-active",
      userId: targetId,
      reason: "Ban legado",
      durationPreset: "1h",
      durationLabel: "1 hora",
      durationMs: 3_600_000,
      bannedAt: t0,
      expiresAt: t0 + 3_600_000,
      bannedBy: "ops-admin-1",
      bannedByName: "Admin Ops",
    };
    await opsSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
      [banKey, JSON.stringify(legacyActive)],
    );
    const loadedLegacy = await getActiveUserBan(coreSql, targetId, t0 + 1000, opsSql);
    assert.equal(loadedLegacy?.banId, "ban-legacy-active");

    // 9.2 Revogação grava tombstone persistente `status: "revoked"` em vez de DELETE físico
    const revokeAt = t0 + 5_000;
    const revoked = await revokeUserBan(
      coreSql,
      {
        targetUserId: targetId,
        actorId: "ops-admin-1",
        revokeReason: "Revisão administrativa",
        nowMs: revokeAt,
      },
      profileSql,
      opsSql,
    );
    assert.equal(revoked.ok, true);

    const rawAfterRevoke = await opsSql.query<{ value: string }>(
      `SELECT "value" FROM "admin_settings" WHERE "key" = $1;`,
      [banKey],
    );
    assert.equal(rawAfterRevoke.length, 1, "Tombstone deve permanecer persistido na chave");
    const parsedTombstone = parseBanRecordJson(rawAfterRevoke[0]!.value);
    assert.equal(parsedTombstone.kind, "tombstone");
    if (parsedTombstone.kind === "tombstone") {
      assert.equal(parsedTombstone.tombstone.status, "revoked");
      assert.equal(parsedTombstone.tombstone.tombstone, true);
      assert.equal(parsedTombstone.tombstone.banId, "ban-legacy-active");
      assert.equal(parsedTombstone.tombstone.userId, targetId);
      assert.equal(parsedTombstone.tombstone.endedAt, Math.floor(revokeAt));
      assert.equal(parsedTombstone.tombstone.revokedAt, Math.floor(revokeAt));
      assert.equal(parsedTombstone.tombstone.endedBy, "ops-admin-1");
    }
    assert.equal(parseActiveBanJson(rawAfterRevoke[0]!.value), null);

    // Tombstone nunca aparece como ban ativo
    assert.equal(await getActiveUserBan(coreSql, targetId, revokeAt + 1000, opsSql), null);
    assert.equal((await listActiveBansMap(opsSql, revokeAt + 1000)).has(targetId), false);
    await assert.rejects(
      () =>
        revokeUserBan(
          coreSql,
          { targetUserId: targetId, actorId: "ops-admin-1", nowMs: revokeAt + 1000 },
          profileSql,
          opsSql,
        ),
      (err: unknown) => err instanceof ModerationBanError && err.status === 404,
    );

    // 9.3 Escrita atrasada (nowMs anterior ao tombstone) NÃO ressuscita ban revogado
    await assert.rejects(
      () =>
        applyTemporaryUserBan(
          coreSql,
          {
            targetUserId: targetId,
            preset: "24h",
            reason: "Escrita atrasada stale",
            actorId: "ops-admin-1",
            nowMs: t0 + 2_000,
          },
          profileSql,
          opsSql,
        ),
      (err: unknown) => err instanceof ModerationBanError && err.status === 409,
    );
    const stillTombstone = await opsSql.query<{ value: string }>(
      `SELECT "value" FROM "admin_settings" WHERE "key" = $1;`,
      [banKey],
    );
    assert.equal(parseBanRecordJson(stillTombstone[0]!.value).kind, "tombstone");

    // 9.4 Novo banimento legítimo posterior (nowMs > endedAt) substitui o tombstone
    const rebanAt = revokeAt + 10_000;
    const reban = await applyTemporaryUserBan(
      coreSql,
      {
        targetUserId: targetId,
        preset: "1h",
        reason: "Novo banimento válido",
        actorId: "ops-admin-1",
        nowMs: rebanAt,
      },
      profileSql,
      opsSql,
    );
    assert.equal(reban.status, "active");
    assert.equal((await getActiveUserBan(coreSql, targetId, rebanAt + 100, opsSql))?.banId, reban.banId);

    // 9.5 Expiração concorrente grava exatamente 1 tombstone `status: "expired"` e 1 notificação deduplicada
    const expiredAt = rebanAt + 2 * 60 * 60 * 1000;
    const [e1, e2] = await Promise.all([
      getActiveUserBan(coreSql, targetId, expiredAt, opsSql),
      getActiveUserBan(coreSql, targetId, expiredAt, opsSql),
    ]);
    assert.equal(e1, null);
    assert.equal(e2, null);

    const rawAfterExpire = await opsSql.query<{ value: string }>(
      `SELECT "value" FROM "admin_settings" WHERE "key" = $1;`,
      [banKey],
    );
    assert.equal(rawAfterExpire.length, 1);
    const parsedExpired = parseBanRecordJson(rawAfterExpire[0]!.value);
    assert.equal(parsedExpired.kind, "tombstone");
    if (parsedExpired.kind === "tombstone") {
      assert.equal(parsedExpired.tombstone.status, "expired");
      assert.equal(parsedExpired.tombstone.banId, reban.banId);
      assert.equal(parsedExpired.tombstone.expiredAt, Math.floor(expiredAt));
    }

    const dedupNotifs = await coreSql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM "notification" WHERE "userId" = $1 AND "dedupKey" = $2;`,
      [targetId, `ban_ended:${targetId}:${reban.banId}`],
    );
    assert.equal(Number(dedupNotifs[0]?.count ?? "0"), 1);
  });
});
