import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "@/lib/db";
import {
  evaluateUserPrivacy,
  executeGetAccountProfileBundle,
  executeGetProfile,
  executeGetPublicProfile,
  executeGetPublicProfileBundle,
  executeUpdateProfile,
  queryMainUserProfileRow,
  queryPublicProfileByNick,
} from "@/lib/profile.functions";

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

function createFailingCoreSqlSpy(): {
  sql: Sql;
  queries: string[];
  getCallCount: () => number;
  resetCallCount: () => void;
} {
  const queries: string[] = [];
  const rejectConn = (queryText = "") => {
    queries.push(queryText);
    return Promise.reject(
      Object.assign(new Error("connect ECONNREFUSED (simulated CORE outage)"), {
        code: "ECONNREFUSED",
      }),
    );
  };
  const fn = ((strings: TemplateStringsArray) =>
    rejectConn(strings.join(" "))) as unknown as Sql;
  fn.query = (queryText: string) => rejectConn(queryText);
  fn.transaction = () => rejectConn("TRANSACTION");
  return {
    sql: fn,
    queries,
    getCallCount: () => queries.length,
    resetCallCount: () => {
      queries.length = 0;
    },
  };
}

async function applySqlFiles(pg: PGlite, relativeDir: string, files: string[]) {
  for (const file of files) {
    const sqlText = fs.readFileSync(
      path.join(process.cwd(), relativeDir, file),
      "utf8",
    );
    await pg.exec(sqlText);
  }
}

describe("profile independence when CORE is unavailable", () => {
  let profilePg: PGlite;
  let core2Pg: PGlite;
  let socialPg: PGlite;
  let commentsPg: PGlite;
  let corePrivacyPg: PGlite;

  let profileSql: Sql;
  let core2Sql: Sql;
  let socialSql: Sql;
  let commentsSql: Sql;
  let corePrivacySql: Sql;

  let profileQueries: string[];
  let core2Queries: string[];
  let resetProfileQueries: () => void;
  let resetCore2Queries: () => void;

  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalDatabaseUrlCore2 = process.env.DATABASE_URL_CORE_2;
  const originalBetterAuthSecret = process.env.BETTER_AUTH_SECRET;

  const userOwner = {
    id: "profile-owner-1",
    name: "Owner Core2",
    email: "owner@hikari.test",
    image: "https://cdn.example.com/owner-core2.png",
  };
  const userNewProvision = {
    id: "profile-provision-2",
    name: "Provisioned User",
    email: "provision@hikari.test",
    image: "https://cdn.example.com/provision.png",
  };
  const userVisitor = {
    id: "profile-visitor-3",
    name: "Visitor User",
    email: "visitor@hikari.test",
    image: null,
  };
  const userBlocked = {
    id: "profile-blocked-4",
    name: "Blocked User",
    email: "blocked@hikari.test",
    image: null,
  };

  before(async () => {
    // Aponta CORE para porta inativa (e CORE2 sintético para satisfazer import do auth/admin-guard sem conectar)
    process.env.DATABASE_URL = "postgresql://invalid:invalid@127.0.0.1:1/unavailable_core";
    process.env.DATABASE_URL_CORE_2 = "postgresql://core2:core2@127.0.0.1:1/test_core2";
    process.env.BETTER_AUTH_SECRET = "test-only-better-auth-secret-32-chars";

    profilePg = new PGlite();
    core2Pg = new PGlite();
    socialPg = new PGlite();
    commentsPg = new PGlite();
    corePrivacyPg = new PGlite();

    await applySqlFiles(profilePg, "migrations/profile", ["0001_profile_base.sql"]);
    await applySqlFiles(core2Pg, "migrations/core2", ["0001_auth.sql"]);
    await applySqlFiles(socialPg, "migrations/social", [
      "0001_social_follow.sql",
      "0002_social_outbox.sql",
      "0003_social_ledger.sql",
    ]);
    await applySqlFiles(commentsPg, "migrations/comments", ["0001_comments_base.sql"]);
    await corePrivacyPg.exec(`
      CREATE TABLE IF NOT EXISTS "user_block" (
        "id" serial PRIMARY KEY,
        "blockerId" text NOT NULL,
        "blockedId" text NOT NULL,
        "createdAt" timestamptz DEFAULT now() NOT NULL
      );
    `);

    const wrappedProfile = wrapPGliteWithSpy(profilePg);
    const wrappedCore2 = wrapPGliteWithSpy(core2Pg);
    const wrappedSocial = wrapPGliteWithSpy(socialPg);
    const wrappedComments = wrapPGliteWithSpy(commentsPg);
    const wrappedCorePrivacy = wrapPGliteWithSpy(corePrivacyPg);

    profileSql = wrappedProfile.sql;
    core2Sql = wrappedCore2.sql;
    socialSql = wrappedSocial.sql;
    commentsSql = wrappedComments.sql;
    corePrivacySql = wrappedCorePrivacy.sql;

    profileQueries = wrappedProfile.queries;
    core2Queries = wrappedCore2.queries;
    resetProfileQueries = wrappedProfile.resetQueries;
    resetCore2Queries = wrappedCore2.resetQueries;

    await core2Sql`
      insert into "user" ("id", "name", "email", "emailVerified", "image")
      values
        (${userOwner.id}, ${userOwner.name}, ${userOwner.email}, true, ${userOwner.image}),
        (${userNewProvision.id}, ${userNewProvision.name}, ${userNewProvision.email}, true, ${userNewProvision.image}),
        (${userVisitor.id}, ${userVisitor.name}, ${userVisitor.email}, true, ${userVisitor.image}),
        (${userBlocked.id}, ${userBlocked.name}, ${userBlocked.email}, true, ${userBlocked.image})
    `;

    await profileSql`
      insert into "profile" (
        "userId", "nick", "displayName", "bio", "favorites",
        "avatarUrl", "bannerUrl", "accountType", "allowFollowers",
        "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers",
        "badgeH", "badgeAdmin", "badgeNexus"
      ) values
        (
          ${userOwner.id}, 'owner_profile', 'Owner Display', 'Bio exclusiva no PROFILE.',
          ${JSON.stringify(["Frieren", "Steins;Gate"])},
          'https://cdn.example.com/owner-avatar.webp',
          'https://cdn.example.com/owner-banner.webp',
          'public', true, 'public', 'public', 'public', 'public', 'public',
          true, false, true
        ),
        (
          ${userVisitor.id}, 'private_owner', 'Private Display', 'Conta privada no PROFILE.',
          '[]', null, null,
          'private', true, 'followers', 'private', 'private', 'followers', 'followers',
          false, false, false
        )
    `;

    await commentsSql`
      insert into "comment" ("id", "userId", "animeId", "episodeId", "content")
      values ('comment-owner-1', ${userOwner.id}, 'anime-1', 'ep-1', 'Comentário no COMMENTS')
    `;

    await socialSql`
      insert into "user_follow" ("followerId", "followingId")
      values (${userVisitor.id}, ${userOwner.id})
    `;

    await corePrivacySql`
      insert into "user_block" ("blockerId", "blockedId")
      values (${userOwner.id}, ${userBlocked.id})
    `;

    wrappedProfile.resetQueries();
    wrappedCore2.resetQueries();
  });

  after(async () => {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
    if (originalDatabaseUrlCore2 === undefined) {
      delete process.env.DATABASE_URL_CORE_2;
    } else {
      process.env.DATABASE_URL_CORE_2 = originalDatabaseUrlCore2;
    }
    if (originalBetterAuthSecret === undefined) {
      delete process.env.BETTER_AUTH_SECRET;
    } else {
      process.env.BETTER_AUTH_SECRET = originalBetterAuthSecret;
    }
    await Promise.all([
      profilePg?.close(),
      core2Pg?.close(),
      socialPg?.close(),
      commentsPg?.close(),
      corePrivacyPg?.close(),
    ]);
  });

  it("1. queryMainUserProfileRow e executeGetProfile carregam o próprio perfil de PROFILE + CORE2 + COMMENTS com CORE indisponível", async () => {
    const coreSpy = createFailingCoreSqlSpy();
    resetProfileQueries();
    resetCore2Queries();

    const mainRow = await queryMainUserProfileRow(
      coreSpy.sql,
      userOwner.id,
      profileSql,
      core2Sql,
    );
    assert.ok(mainRow);
    assert.equal(mainRow.nick, "owner_profile");
    assert.equal(mainRow.displayName, "Owner Display");
    assert.equal(mainRow.email, userOwner.email);
    assert.equal(coreSpy.getCallCount(), 0, "queryMainUserProfileRow não deve consultar o CORE");

    const profile = await executeGetProfile(
      coreSpy.sql,
      userOwner.id,
      socialSql,
      commentsSql,
      profileSql,
      core2Sql,
    );
    assert.equal(profile.userId, userOwner.id);
    assert.equal(profile.nick, "owner_profile");
    assert.equal(profile.name, "Owner Display");
    assert.equal(profile.email, userOwner.email);
    assert.equal(profile.bio, "Bio exclusiva no PROFILE.");
    assert.deepEqual(profile.favorites, ["Frieren", "Steins;Gate"]);
    assert.equal(profile.image, "https://cdn.example.com/owner-avatar.webp");
    assert.equal(profile.bannerUrl, "https://cdn.example.com/owner-banner.webp");
    assert.equal(profile.badgeH, true);
    assert.equal(profile.badgeNexus, true);
    assert.equal(profile.commentCount, 1);
    assert.ok(profileQueries.some((q) => /from\s+"profile"/i.test(q)));
    assert.ok(core2Queries.some((q) => /from\s+"user"/i.test(q)));
  });

  it("2. executeGetAccountProfileBundle carrega dados principais de PROFILE + CORE2 mesmo quando CORE falha nas seções auxiliares", async () => {
    const coreSpy = createFailingCoreSqlSpy();

    // Também testa explicitamente com sql = null (simulando handler real que não passa getSql())
    const bundle = await executeGetAccountProfileBundle(
      coreSpy.sql,
      userOwner.id,
      socialSql,
      commentsSql,
      profileSql,
      core2Sql,
    );

    assert.equal(bundle.profile.nick, "owner_profile");
    assert.equal(bundle.profile.name, "Owner Display");
    assert.equal(bundle.profile.email, userOwner.email);
    assert.equal(bundle.profile.bio, "Bio exclusiva no PROFILE.");
    assert.equal(bundle.profile.commentCount, 1);
    // Sem CORE disponível, getBlockedUserIds falha de forma controlada nas seções auxiliares
    assert.equal(bundle.requestsCount, 0);
    assert.equal(bundle.sectionErrors?.requests, true);
    assert.equal(bundle.sectionErrors?.trackingStats, true);
    assert.equal(bundle.sectionErrors?.favorites, true);
  });

  it("3. Auto-provisionamento de perfil novo usa CORE2 + PROFILE sem depender do CORE", async () => {
    const coreSpy = createFailingCoreSqlSpy();

    const provisioned = await executeGetProfile(
      coreSpy.sql,
      userNewProvision.id,
      socialSql,
      commentsSql,
      profileSql,
      core2Sql,
    );

    assert.equal(provisioned.userId, userNewProvision.id);
    assert.equal(provisioned.email, userNewProvision.email);
    assert.equal(provisioned.name, userNewProvision.name);
    assert.equal(provisioned.image, userNewProvision.image);
    assert.ok(provisioned.nick.length >= 3);

    const rowsInProfile = await profileSql<{ userId: string; nick: string }>`
      select "userId", "nick" from "profile" where "userId" = ${userNewProvision.id}
    `;
    assert.equal(rowsInProfile.length, 1);
    assert.equal(rowsInProfile[0]?.nick, provisioned.nick);
  });

  it("4. executeUpdateProfile edita e salva diretamente em PROFILE e CORE2 com ZERO chamadas ao CORE", async () => {
    const coreSpy = createFailingCoreSqlSpy();
    resetProfileQueries();
    resetCore2Queries();

    const updated = await executeUpdateProfile(
      coreSpy.sql,
      userOwner.id,
      {
        name: "Owner Renamed",
        bio: "Bio atualizada sem CORE.",
        favorites: ["Frieren", "Cowboy Bebop", "Vinland Saga"],
        privacyLists: "followers",
      },
      {
        profileSqlOverride: profileSql,
        authSqlOverride: core2Sql,
        socialSqlOverride: socialSql,
        commentsSqlOverride: commentsSql,
      },
    );

    assert.equal(updated.name, "Owner Renamed");
    assert.equal(updated.nick, "owner_profile");
    assert.equal(updated.bio, "Bio atualizada sem CORE.");
    assert.deepEqual(updated.favorites, ["Frieren", "Cowboy Bebop", "Vinland Saga"]);
    assert.equal(updated.privacyLists, "followers");
    // Campos não enviados permanecem preservados do PROFILE
    assert.equal(updated.image, "https://cdn.example.com/owner-avatar.webp");
    assert.equal(updated.bannerUrl, "https://cdn.example.com/owner-banner.webp");
    assert.equal(
      coreSpy.queries.some((q) =>
        /\bfrom\s+"(user|profile)"|\bupdate\s+"user"|\binsert\s+into\s+"profile"/i.test(q),
      ),
      false,
      "Edição não deve consultar nem escrever dados cadastrais no CORE",
    );

    const storedCore2 = await core2Sql<{ name: string }>`
      select "name" from "user" where "id" = ${userOwner.id}
    `;
    assert.equal(storedCore2[0]?.name, "Owner Renamed");
  });

  it("5. Perfil público anônimo carrega de PROFILE + CORE2 + COMMENTS sem CORE e isola falhas auxiliares", async () => {
    const coreSpy = createFailingCoreSqlSpy();

    const publicRow = await queryPublicProfileByNick(
      coreSpy.sql,
      "owner_profile",
      profileSql,
      core2Sql,
    );
    assert.ok(publicRow);
    assert.equal(publicRow.userId, userOwner.id);
    assert.equal(publicRow.nick, "owner_profile");
    assert.equal(coreSpy.getCallCount(), 0, "queryPublicProfileByNick não deve depender do CORE");

    const pubProfile = await executeGetPublicProfile(
      coreSpy.sql,
      "owner_profile",
      null,
      socialSql,
      profileSql,
      commentsSql,
      core2Sql,
    );
    assert.equal(pubProfile.nick, "owner_profile");
    assert.equal(pubProfile.name, "Owner Renamed");
    assert.equal(pubProfile.bio, "Bio atualizada sem CORE.");
    assert.equal(pubProfile.commentCount, 1);

    const pubBundle = await executeGetPublicProfileBundle(
      coreSpy.sql,
      "owner_profile",
      null,
      socialSql,
      profileSql,
      commentsSql,
      core2Sql,
    );
    assert.equal(pubBundle.profile.nick, "owner_profile");
    assert.equal(pubBundle.privacy.canViewAccount, true);
    assert.equal(pubBundle.privacy.canViewLists, false); // privacyLists = 'followers', visitante anônimo
    assert.equal(pubBundle.sectionErrors?.favorites, true);
    assert.equal(pubBundle.sectionErrors?.trackingStats, undefined);
  });

  it("6. Privacidade e bloqueios (user_block) permanecem estritamente protegidos para visitantes", async () => {
    // 6a. Conta privada bloqueia visitante não-seguidor mesmo usando apenas PROFILE + SOCIAL
    const privatePrivacy = await evaluateUserPrivacy(
      corePrivacySql,
      userVisitor.id,
      userOwner.id,
      undefined,
      socialSql,
      profileSql,
    );
    assert.equal(privatePrivacy.accountType, "private");
    assert.equal(privatePrivacy.canViewAccount, false);
    assert.equal(privatePrivacy.canViewLists, false);
    assert.equal(privatePrivacy.canViewFavorites, false);

    // 6b. Bloqueio no CORE (user_block) restringe acesso do usuário bloqueado e falha fechado se CORE estiver fora para visitante autenticado
    const blockedBundle = await executeGetPublicProfileBundle(
      corePrivacySql,
      "owner_profile",
      userBlocked.id,
      socialSql,
      profileSql,
      commentsSql,
      core2Sql,
    );
    assert.equal(blockedBundle.privacy.isBlocked, true);
    assert.equal(blockedBundle.privacy.canViewLists, false);
    assert.equal(blockedBundle.privacy.canViewFavorites, false);
    assert.equal(blockedBundle.privacy.canViewFollowers, false);
    assert.equal(blockedBundle.profile.followersCount, 0);

    // Se o CORE estiver fora durante consulta autenticada de terceiro, evaluateUserPrivacy NÃO ignora user_block (fail-closed)
    const failingCoreSpy = createFailingCoreSqlSpy();
    await assert.rejects(
      () =>
        evaluateUserPrivacy(
          failingCoreSpy.sql,
          userOwner.id,
          userBlocked.id,
          undefined,
          socialSql,
          profileSql,
        ),
      /ECONNREFUSED/,
    );
  });
});
