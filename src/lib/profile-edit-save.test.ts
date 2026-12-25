import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "./db";
import { executeUpdateProfile, updateProfileInputSchema } from "./profile.functions";

function wrapPGliteAsSql(pg: PGlite, onQuery?: (sql: string) => void): Sql {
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
      onQuery?.(query);
      const res = await exec.query<T>(query, params);
      return res.rows;
    }) as unknown as Sql;

    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      onQuery?.(text);
      const res = await exec.query<T>(text, params);
      return res.rows;
    };

    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));

    return fn;
  };
  return wrapExec(pg);
}

describe("Hikari — Profile Edit & Save (PROFILE Database Ownership)", () => {
  it("valida schema de entrada para atualização de perfil", () => {
    const valid = updateProfileInputSchema.safeParse({
      nick: "testuser",
      bio: "Hello world",
      favorites: ["Tag1", "Tag2"],
      accountType: "public",
      allowFollowers: true,
    });
    assert.equal(valid.success, true);
  });

  it("salva e preserva dados do perfil exclusivamente em PROFILE (+ CORE2 opcional) mesmo com CORE indisponível", async () => {
    const profilePg = new PGlite();
    const core2Pg = new PGlite();

    try {
      await profilePg.exec(
        fs.readFileSync(
          path.resolve(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
          "utf8",
        ),
      );
      await core2Pg.exec(
        fs.readFileSync(
          path.resolve(process.cwd(), "migrations", "core2", "0001_auth.sql"),
          "utf8",
        ),
      );

      const coreQueriesAttempted: string[] = [];
      const failingCoreSql = (async (strings: TemplateStringsArray) => {
        coreQueriesAttempted.push(strings.join(" "));
        throw new Error("CORE database unavailable");
      }) as unknown as Sql;
      failingCoreSql.query = async (queryText: string) => {
        coreQueriesAttempted.push(queryText);
        throw new Error("CORE database unavailable");
      };

      const profileQueries: string[] = [];
      const core2Queries: string[] = [];
      const profileSql = wrapPGliteAsSql(profilePg, (q) => profileQueries.push(q));
      const core2Sql = wrapPGliteAsSql(core2Pg, (q) => core2Queries.push(q));

      await core2Sql`
        insert into "user" ("id", "name", "email", "emailVerified", "image")
        values ('user-1', 'Test Core2', 'test@example.com', true, 'https://cdn.example.com/initial.png')
      `;
      await profileSql`
        insert into "profile" (
          "userId", "nick", "bio", "favorites", "displayName", "avatarUrl", "bannerUrl",
          "accountType", "allowFollowers", "privacyLists", "privacyFavorites",
          "privacyHistory", "privacyComments", "privacyFollowers"
        ) values (
          'user-1', 'oldnick', 'old bio', ${JSON.stringify(["fav1"])}, 'Existing Display',
          'https://cdn.example.com/kept-avatar.png', 'https://cdn.example.com/kept-banner.png',
          'public', true, 'followers', 'public', 'private', 'public', 'followers'
        )
      `;

      profileQueries.length = 0;
      core2Queries.length = 0;

      // 1) Atualiza apenas nick, bio e favorites — preserva displayName, avatarUrl, bannerUrl e privacidade do PROFILE mesmo com CORE fora
      const firstResult = await executeUpdateProfile(
        failingCoreSql,
        "user-1",
        {
          nick: "newnick",
          bio: "new bio",
          favorites: ["TagA", "TagB"],
        },
        {
          profileSqlOverride: profileSql,
          authSqlOverride: core2Sql,
          socialSqlOverride: (async () => []) as unknown as Sql,
          commentsSqlOverride: (async () => [{ count: "0" }]) as unknown as Sql,
        },
      );

      assert.equal(
        coreQueriesAttempted.some((q) => /\bfrom\s+"(user|profile)"|\bupdate\s+"user"|\binsert\s+into\s+"profile"/i.test(q)),
        false,
        "CORE antigo não deve ser consultado nem escrito para dados cadastrais de perfil/usuário",
      );
      assert.equal(firstResult.nick, "newnick");
      assert.equal(firstResult.name, "Existing Display");
      assert.equal(firstResult.bio, "new bio");
      assert.deepEqual(firstResult.favorites, ["TagA", "TagB"]);
      assert.equal(firstResult.image, "https://cdn.example.com/kept-avatar.png");
      assert.equal(firstResult.bannerUrl, "https://cdn.example.com/kept-banner.png");
      assert.equal(firstResult.privacyLists, "followers");
      assert.equal(firstResult.privacyHistory, "private");
      assert.ok(profileQueries.some((q) => /insert\s+into\s+"profile"/i.test(q)));

      // 2) Atualiza nome e imagem — persiste em PROFILE e sincroniza usuário no CORE2 mesmo com CORE indisponível
      coreQueriesAttempted.length = 0;
      const secondResult = await executeUpdateProfile(
        failingCoreSql,
        "user-1",
        {
          name: "New Core2 Name",
          image: "https://cdn.example.com/new-avatar.png",
        },
        {
          profileSqlOverride: profileSql,
          authSqlOverride: core2Sql,
          socialSqlOverride: (async () => []) as unknown as Sql,
          commentsSqlOverride: (async () => [{ count: "0" }]) as unknown as Sql,
        },
      );

      assert.equal(
        coreQueriesAttempted.some((q) => /\bfrom\s+"(user|profile)"|\bupdate\s+"user"|\binsert\s+into\s+"profile"/i.test(q)),
        false,
        "CORE antigo não deve ser usado ao salvar nome/avatar",
      );
      assert.equal(secondResult.name, "New Core2 Name");
      assert.equal(secondResult.image, "https://cdn.example.com/new-avatar.png");

      const core2Rows = await core2Sql<{ name: string; image: string | null }>`
        select "name", "image" from "user" where "id" = 'user-1'
      `;
      assert.equal(core2Rows[0]?.name, "New Core2 Name");
      assert.equal(core2Rows[0]?.image, "https://cdn.example.com/new-avatar.png");
    } finally {
      await Promise.all([profilePg.close(), core2Pg.close()]);
    }
  });
});
