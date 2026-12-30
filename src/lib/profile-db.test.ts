import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { DatabaseConfigurationError, type Sql } from "@/lib/db";
import {
  COMMENTS_DATABASE_SPEC,
  CORE_DATABASE_SPEC,
  PROFILE_DATABASE_SPEC,
  SOCIAL_DATABASE_SPEC,
  getDatabaseIdForModule,
  getDatabaseSpec,
  listDatabaseSpecs,
  readDatabaseEnvUrl,
  verifyDatabaseIntegrity,
} from "@/lib/db-registry";
import {
  assertTransactionalProfileOverride,
  getProfileSql,
  readProfileDatabaseUrl,
  verifyProfileDbIntegrity,
  withProfileTransaction,
} from "@/lib/profile-db";

function wrapPGliteAsSql(pg: PGlite): Sql {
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

describe("Etapa 1 — Banco PROFILE: Registry isolado, sem fallback para CORE e migration base", () => {
  it("1. PROFILE_DATABASE_SPEC está registrado com isolamento igual a SOCIAL/COMMENTS e sem alterar CORE/SOCIAL/COMMENTS", () => {
    assert.equal(PROFILE_DATABASE_SPEC.id, "profile");
    assert.equal(PROFILE_DATABASE_SPEC.label, "Hikari PROFILE");
    assert.equal(PROFILE_DATABASE_SPEC.envVar, "DATABASE_URL_PROFILE");
    assert.equal(PROFILE_DATABASE_SPEC.allowPgliteFallbackInDev, false);
    assert.equal(PROFILE_DATABASE_SPEC.migrationsDir, "migrations/profile");
    assert.equal(PROFILE_DATABASE_SPEC.migrationsTable, "_profile_migrations");
    assert.equal(PROFILE_DATABASE_SPEC.advisoryLockId, "884192038474");
    assert.deepEqual(PROFILE_DATABASE_SPEC.requiredTables, [
      "profile",
      "user_favorite",
      "user_anime_tracking",
      "user_custom_list",
      "user_custom_list_item",
      "user_episode_progress",
      "user_watched_episode",
    ]);
    assert.equal(PROFILE_DATABASE_SPEC.poolMax, 2);

    assert.deepEqual(getDatabaseSpec("profile"), PROFILE_DATABASE_SPEC);

    const registeredIds = listDatabaseSpecs().map((spec) => spec.id);
    assert.ok(registeredIds.includes("core"));
    assert.ok(registeredIds.includes("social"));
    assert.ok(registeredIds.includes("comments"));
    assert.ok(registeredIds.includes("profile"));

    // CORE, SOCIAL e COMMENTS permanecem inalterados
    assert.equal(CORE_DATABASE_SPEC.envVar, "DATABASE_URL");
    assert.equal(CORE_DATABASE_SPEC.advisoryLockId, "884192038471");
    assert.equal(SOCIAL_DATABASE_SPEC.envVar, "DATABASE_URL_SOCIAL");
    assert.equal(SOCIAL_DATABASE_SPEC.advisoryLockId, "884192038472");
    assert.equal(COMMENTS_DATABASE_SPEC.envVar, "DATABASE_URL_COMMENTS");
    assert.equal(COMMENTS_DATABASE_SPEC.advisoryLockId, "884192038473");

    // Etapa 5 redireciona o módulo profile para o banco PROFILE
    assert.equal(getDatabaseIdForModule("profile"), "profile");
  });

  it("2. readProfileDatabaseUrl e readDatabaseEnvUrl('profile') não fazem fallback para CORE, SOCIAL ou COMMENTS", () => {
    assert.equal(
      readProfileDatabaseUrl({
        DATABASE_URL_PROFILE: "  postgresql://user:pass@host-profile/db  ",
        DATABASE_URL: "postgresql://user:pass@host-core/db",
      }),
      "postgresql://user:pass@host-profile/db",
    );

    const missingEnv = {
      DATABASE_URL: "postgresql://user:pass@host-core/db",
      DATABASE_URL_SOCIAL: "postgresql://user:pass@host-social/db",
      DATABASE_URL_COMMENTS: "postgresql://user:pass@host-comments/db",
    };
    assert.equal(readProfileDatabaseUrl(missingEnv), undefined);
    assert.equal(readDatabaseEnvUrl("profile", missingEnv), undefined);
    assert.equal(
      readProfileDatabaseUrl({
        ...missingEnv,
        DATABASE_URL_PROFILE: "   ",
      }),
      undefined,
    );
  });

  it("3. getProfileSql e verifyProfileDbIntegrity falham explicitamente quando DATABASE_URL_PROFILE não está definida (zero fallback)", async () => {
    const prevProfile = process.env.DATABASE_URL_PROFILE;
    const prevCore = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL_PROFILE;
    process.env.DATABASE_URL = "postgresql://user:pass@host-core/db";

    try {
      await assert.rejects(
        () => getProfileSql(),
        (err: unknown) =>
          err instanceof DatabaseConfigurationError &&
          err.message.includes("DATABASE_URL_PROFILE"),
      );

      const integrity = await verifyProfileDbIntegrity({
        envObj: {
          DATABASE_URL: "postgresql://user:pass@host-core/db",
          DATABASE_URL_SOCIAL: "postgresql://user:pass@host-social/db",
          DATABASE_URL_COMMENTS: "postgresql://user:pass@host-comments/db",
          DATABASE_URL_PROFILE: "",
        },
      });
      assert.equal(integrity.id, "profile");
      assert.equal(integrity.configured, false);
      assert.equal(integrity.backend, "unconfigured");
      assert.equal(integrity.connected, false);
      assert.equal(integrity.status, "error");
      assert.deepEqual(integrity.missingTables, ["profile"]);
      assert.ok(integrity.error?.includes("DATABASE_URL_PROFILE"));

      const viaRegistry = await verifyDatabaseIntegrity("profile", {
        envObj: { DATABASE_URL: "postgresql://user:pass@host-core/db" },
      });
      assert.equal(viaRegistry.status, "error");
      assert.equal(viaRegistry.backend, "unconfigured");
    } finally {
      if (prevProfile === undefined) {
        delete process.env.DATABASE_URL_PROFILE;
      } else {
        process.env.DATABASE_URL_PROFILE = prevProfile;
      }
      if (prevCore === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = prevCore;
      }
    }
  });

  it("4. Guards server-only e assertTransactionalProfileOverride protegem profile-db", async () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {};
    try {
      await assert.rejects(() => getProfileSql(), /server-only/);
      await assert.rejects(
        () => withProfileTransaction(async () => "ok"),
        /server-only/,
      );
    } finally {
      (globalThis as Record<string, unknown>).window = origWindow;
    }

    assert.throws(
      () =>
        assertTransactionalProfileOverride({
          query: async () => [],
        } as unknown as Sql),
      /\.transaction\(\)/,
    );
  });

  it("5. migrations/profile/0001_profile_base.sql reproduz colunas visuais/públicas sem FK CORE, role, profile_report ou tracking/favoritos, e é idempotente", async () => {
    const migrationPath = path.join(
      process.cwd(),
      "migrations",
      "profile",
      "0001_profile_base.sql",
    );
    const sqlText = fs.readFileSync(migrationPath, "utf8");
    const sqlStatementsOnly = sqlText
      .split("\n")
      .map((line) => line.replace(/--.*$/, ""))
      .join("\n");

    // Verificações estáticas contra regressões de escopo
    assert.equal(/references\s+"?user"?/i.test(sqlStatementsOnly), false);
    assert.equal(/"role"\b/i.test(sqlStatementsOnly), false);
    assert.equal(/\bprofile_report\b/i.test(sqlStatementsOnly), false);
    assert.equal(/\b(anime_favorite|user_favorite|user_list|tracking|progress)\b/i.test(sqlStatementsOnly), false);

    const pg = new PGlite();
    try {
      await pg.exec(sqlText);

      // Apenas a tabela profile deve existir
      const tablesRes = await pg.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
      );
      assert.deepEqual(
        tablesRes.rows.map((r) => r.table_name),
        ["profile"],
      );

      // Nenhuma FK deve existir em profile
      const fkRes = await pg.query<{ constraint_name: string }>(
        `SELECT constraint_name
         FROM information_schema.table_constraints
         WHERE table_schema = 'public'
           AND table_name = 'profile'
           AND constraint_type = 'FOREIGN KEY';`,
      );
      assert.equal(fkRes.rows.length, 0);

      // Chave primária em userId
      const pkRes = await pg.query<{ column_name: string }>(
        `SELECT kcu.column_name
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
         WHERE tc.table_schema = 'public'
           AND tc.table_name = 'profile'
           AND tc.constraint_type = 'PRIMARY KEY';`,
      );
      assert.deepEqual(
        pkRes.rows.map((r) => r.column_name),
        ["userId"],
      );

      // Colunas, tipos, nulabilidade e defaults fiéis ao CORE (exceto role)
      const colsRes = await pg.query<{
        column_name: string;
        data_type: string;
        is_nullable: string;
        column_default: string | null;
      }>(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'profile'
         ORDER BY ordinal_position;`,
      );

      const colsByName = new Map(colsRes.rows.map((r) => [r.column_name, r]));
      assert.equal(colsByName.has("role"), false);

      const expectedColumns: Array<{
        name: string;
        type: string;
        nullable: "YES" | "NO";
      }> = [
        { name: "userId", type: "text", nullable: "NO" },
        { name: "nick", type: "text", nullable: "YES" },
        { name: "displayName", type: "text", nullable: "YES" },
        { name: "bio", type: "text", nullable: "YES" },
        { name: "favorites", type: "text", nullable: "YES" },
        { name: "avatarUrl", type: "text", nullable: "YES" },
        { name: "bannerUrl", type: "text", nullable: "YES" },
        { name: "accountType", type: "text", nullable: "NO" },
        { name: "allowFollowers", type: "boolean", nullable: "NO" },
        { name: "privacyLists", type: "text", nullable: "NO" },
        { name: "privacyFavorites", type: "text", nullable: "NO" },
        { name: "privacyHistory", type: "text", nullable: "NO" },
        { name: "privacyComments", type: "text", nullable: "NO" },
        { name: "privacyFollowers", type: "text", nullable: "NO" },
        { name: "isVerified", type: "boolean", nullable: "NO" },
        { name: "verifiedBlue", type: "boolean", nullable: "NO" },
        { name: "badgeH", type: "boolean", nullable: "NO" },
        { name: "badgeAdmin", type: "boolean", nullable: "NO" },
        { name: "badgeNexus", type: "boolean", nullable: "NO" },
        { name: "createdAt", type: "timestamp with time zone", nullable: "NO" },
        { name: "updatedAt", type: "timestamp with time zone", nullable: "NO" },
      ];

      assert.equal(colsRes.rows.length, expectedColumns.length);
      for (const expected of expectedColumns) {
        const col = colsByName.get(expected.name);
        assert.ok(col, `Coluna esperada ausente: ${expected.name}`);
        assert.equal(col.data_type, expected.type, `Tipo inválido em ${expected.name}`);
        assert.equal(col.is_nullable, expected.nullable, `Nullability inválida em ${expected.name}`);
      }

      // Defaults esperados
      assert.match(colsByName.get("accountType")?.column_default ?? "", /public/);
      assert.equal(colsByName.get("allowFollowers")?.column_default, "true");
      assert.equal(colsByName.get("isVerified")?.column_default, "false");
      assert.equal(colsByName.get("verifiedBlue")?.column_default, "false");
      assert.equal(colsByName.get("badgeH")?.column_default, "false");
      assert.equal(colsByName.get("badgeAdmin")?.column_default, "false");
      assert.equal(colsByName.get("badgeNexus")?.column_default, "false");

      // Índices: apenas PK e profile_nick_unique_idx (sem profile_userId_idx redundante)
      const idxRes = await pg.query<{ indexname: string; indexdef: string }>(
        `SELECT indexname, indexdef
         FROM pg_indexes
         WHERE schemaname = 'public' AND tablename = 'profile'
         ORDER BY indexname;`,
      );
      assert.deepEqual(
        idxRes.rows.map((r) => r.indexname),
        ["profile_nick_unique_idx", "profile_pkey"],
      );
      const nickIdxDef = idxRes.rows.find((r) => r.indexname === "profile_nick_unique_idx")?.indexdef ?? "";
      assert.match(nickIdxDef, /UNIQUE INDEX/i);
      assert.match(nickIdxDef, /lower\(nick\)/i);
      assert.match(nickIdxDef, /WHERE \(nick IS NOT NULL\)/i);

      // Inserção sem tabela "user" e verificação de defaults + CHECK constraints
      await pg.query(
        `INSERT INTO "profile" ("userId", "nick", "displayName", "bio", "favorites")
         VALUES ($1, $2, $3, $4, $5);`,
        ["u-prof-1", "HikariFan", "Hikari Fan", "Bio pública", "Frieren, Steins;Gate"],
      );

      const inserted = await pg.query<Record<string, unknown>>(
        `SELECT * FROM "profile" WHERE "userId" = $1;`,
        ["u-prof-1"],
      );
      assert.equal(inserted.rows.length, 1);
      assert.equal(inserted.rows[0]?.accountType, "public");
      assert.equal(inserted.rows[0]?.allowFollowers, true);
      assert.equal(inserted.rows[0]?.privacyLists, "public");
      assert.equal(inserted.rows[0]?.isVerified, false);
      assert.equal(inserted.rows[0]?.verifiedBlue, false);
      assert.equal(inserted.rows[0]?.badgeH, false);
      assert.equal(inserted.rows[0]?.badgeAdmin, false);
      assert.equal(inserted.rows[0]?.badgeNexus, false);

      // Unicidade case-insensitive de nick
      await assert.rejects(
        pg.query(
          `INSERT INTO "profile" ("userId", "nick") VALUES ($1, $2);`,
          ["u-prof-2", "hikarifan"],
        ),
        /profile_nick_unique_idx|unique/i,
      );

      // CHECK constraint em accountType e privacy*
      await assert.rejects(
        pg.query(
          `INSERT INTO "profile" ("userId", "accountType") VALUES ($1, $2);`,
          ["u-prof-bad-acct", "friends_only"],
        ),
      );
      await assert.rejects(
        pg.query(
          `INSERT INTO "profile" ("userId", "privacyHistory") VALUES ($1, $2);`,
          ["u-prof-bad-priv", "everyone"],
        ),
      );

      // Idempotência direta: re-executar 0001_profile_base.sql não falha e preserva dados
      await pg.exec(sqlText);
      const afterReexec = await pg.query<{ userId: string; nick: string }>(
        `SELECT "userId", "nick" FROM "profile";`,
      );
      assert.deepEqual(afterReexec.rows, [{ userId: "u-prof-1", nick: "HikariFan" }]);

      // Criar _profile_migrations e validar verifyProfileDbIntegrity + withProfileTransaction com override PGlite
      await pg.exec(`
        CREATE TABLE IF NOT EXISTS "_profile_migrations" (
          "name" text PRIMARY KEY,
          "applied_at" timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO "_profile_migrations" ("name")
        VALUES ('0001_profile_base.sql')
        ON CONFLICT DO NOTHING;
      `);

      const pgliteSql = wrapPGliteAsSql(pg);
      const integrityOk = await verifyProfileDbIntegrity({
        sqlOverride: pgliteSql,
        envObj: { DATABASE_URL_PROFILE: "postgres://u:p@profile.neon.tech/profile" },
      });
      assert.equal(integrityOk.id, "profile");
      assert.equal(integrityOk.status, "ok");
      assert.equal(integrityOk.connected, true);
      assert.deepEqual(integrityOk.missingTables, []);
      assert.equal(integrityOk.migrationsTablePresent, true);
      assert.equal(integrityOk.appliedMigrationsCount, 1);

      const txNick = await withProfileTransaction(async (tx) => {
        const rows = await tx<{ nick: string }>`
          UPDATE "profile" SET "bio" = ${"Bio transacional"} WHERE "userId" = ${"u-prof-1"} RETURNING "nick"
        `;
        return rows[0]?.nick;
      }, pgliteSql);
      assert.equal(txNick, "HikariFan");
    } finally {
      await pg.close();
    }
  });
});
