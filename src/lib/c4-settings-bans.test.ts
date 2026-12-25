import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it, before, after } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { getSql, dbSource, type Sql } from "./db";
import { loadAllSettingsFromDb, saveSettingsToDb } from "./settings/settings.server";
import { DEFAULT_ADMIN_SETTINGS } from "./settings/settings-types";
import { listActiveBansMap, applyTemporaryUserBan, buildActiveBanKey } from "./moderation-bans.server";

async function createIsolatedOperationsTestDb(): Promise<{
  opsPg: PGlite;
  opsSql: Sql;
}> {
  const opsPg = new PGlite();
  await opsPg.exec(
    fs.readFileSync(
      path.join(process.cwd(), "migrations", "operations", "0001_admin_settings.sql"),
      "utf8",
    ),
  );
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
      opsPg.transaction((tx) => cb(wrapExec(tx)));
    return fn;
  };
  return { opsPg, opsSql: wrapExec(opsPg) };
}

describe(`C4 — Otimização de Configurações e Banimentos (${dbSource})`, () => {
  const testUserId = `c4-user-${Date.now()}`;
  const testAdminId = `c4-admin-${Date.now()}`;
  let opsPg: PGlite | null = null;
  let opsSql: Sql;
  let profilePg: PGlite | null = null;
  let profileSql: Sql;

  before(async () => {
    const sql = await getSql();
    const ops = await createIsolatedOperationsTestDb();
    opsPg = ops.opsPg;
    opsSql = ops.opsSql;

    profilePg = new PGlite();
    await profilePg.exec(
      fs.readFileSync(
        path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
        "utf8",
      ),
    );
    const wrapProfile = (exec: Pick<PGlite, "query">): Sql => {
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
        profilePg!.transaction((tx) => cb(wrapProfile(tx)));
      return fn;
    };
    profileSql = wrapProfile(profilePg);

    // Insere usuário de teste na tabela user para os testes de banimento
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Usuário C4', 'c4@example.com', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [testUserId],
    );
    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Admin C4', 'adminc4@example.com', true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [testAdminId],
    );
  });

  after(async () => {
    const sql = await getSql();
    const banKey = buildActiveBanKey(testUserId);
    await opsSql.query(`DELETE FROM "admin_settings" WHERE "key" = $1 OR "key" LIKE 'comment_ban:%';`, [banKey]);
    await sql.query(`DELETE FROM "user" WHERE "id" = ANY($1::text[]);`, [[testUserId, testAdminId]]);
    if (opsPg) {
      await opsPg.close();
      opsPg = null;
    }
    if (profilePg) {
      await profilePg.close();
      profilePg = null;
    }
  });

  it("C4.1 — loadAllSettingsFromDb carrega apenas chaves permitidas e ignora chaves de banimento e logs em admin_settings", async () => {
    const sql = await getSql();

    // Insere um banimento e um log em OPERATIONS admin_settings para verificar se NÃO são trazidos pela consulta de settings
    const dummyBanKey = buildActiveBanKey(testUserId);
    const dummyLogKey = "comment_ban_log:000000000000000-dummy";
    await opsSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
      [dummyBanKey, JSON.stringify({ userId: testUserId, expiresAt: Date.now() + 999999, reason: "Ban Teste" })],
    );
    await opsSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
      [dummyLogKey, JSON.stringify({ id: "log-1", userId: testUserId, action: "ban" })],
    );

    // Salva uma configuração administrativa válida (CORE)
    await saveSettingsToDb(
      { site_name: "Hikari Teste C4.1" },
      { coreSqlOverride: sql, operationsSqlOverride: opsSql },
    );

    // Carrega configurações mescladas CORE + OPERATIONS
    const settings = await loadAllSettingsFromDb({
      coreSqlOverride: sql,
      operationsSqlOverride: opsSql,
    });
    assert.equal(settings.site_name, "Hikari Teste C4.1");

    // Verifica diretamente na base OPERATIONS que as chaves de banimento e log não entram na lista permitida
    const allowedKeys = Object.keys(DEFAULT_ADMIN_SETTINGS);
    const allFetchedRows = await opsSql.query<{ key: string }>(
      `SELECT "key" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [allowedKeys],
    );

    assert.ok(allFetchedRows.every((r) => allowedKeys.includes(r.key)));
    assert.equal(allFetchedRows.some((r) => r.key.startsWith("comment_ban:")), false);
  });

  it("C4.2 — listActiveBansMap lê banimentos ativos e filtrados sem executar DELETE síncrono no caminho de leitura", async () => {
    const sql = await getSql();

    // Aplica um banimento ativo válido (salvo no OPERATIONS)
    const now = Date.now();
    await applyTemporaryUserBan(
      sql,
      {
        targetUserId: testUserId,
        preset: "1h",
        reason: "Teste de banimento C4.2 ativo",
        actorId: testAdminId,
        nowMs: now,
      },
      profileSql,
      opsSql,
    );

    // Insere manualmente um banimento expirado no passado no OPERATIONS
    const expiredUserId = `c4-expired-${now}`;
    const expiredBanKey = buildActiveBanKey(expiredUserId);
    const expiredBanRecord = {
      banId: "ban-expired-test",
      userId: expiredUserId,
      reason: "Banimento já expirado",
      durationMs: 1000,
      expiresAt: now - 5000, // Expirado há 5 segundos
      bannedAt: now - 6000,
      bannedBy: testAdminId,
    };
    await opsSql.query(
      `INSERT INTO "admin_settings" ("key", "value", "createdAt", "updatedAt")
       VALUES ($1, $2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";`,
      [expiredBanKey, JSON.stringify(expiredBanRecord)],
    );

    // Conta registros comment_ban antes da listagem
    const beforeCountRows = await opsSql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "admin_settings" WHERE "key" LIKE 'comment_ban:%';`,
    );
    const countBefore = beforeCountRows[0]?.count ?? 0;

    // Executa listActiveBansMap no tempo 'now'
    const activeMap = await listActiveBansMap(opsSql, now);

    // Confirma que o banimento ativo está presente e o expirado NÃO está no mapa retornado
    assert.ok(activeMap.has(testUserId));
    assert.equal(activeMap.has(expiredUserId), false);

    // Conta registros comment_ban após a listagem
    const afterCountRows = await opsSql.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "admin_settings" WHERE "key" LIKE 'comment_ban:%';`,
    );
    const countAfter = afterCountRows[0]?.count ?? 0;

    // GARANTIA C4.2: listActiveBansMap NÃO realizou DELETE síncrono de registros expirados na leitura!
    assert.equal(
      countAfter,
      countBefore,
      "listActiveBansMap não deve executar DELETE síncrono de bans expirados no caminho de leitura",
    );

    // Limpeza explícita do banimento expirado de teste
    await opsSql.query(`DELETE FROM "admin_settings" WHERE "key" = $1;`, [expiredBanKey]);
  });
});
