import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { executeUpdateProfile, updateProfileInputSchema } from "./profile.functions";

describe("Hikari — Profile Edit & Save (PROFILE Database Cutover)", () => {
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

  it("garante que executeUpdateProfile utiliza DATABASE_URL_PROFILE (getProfileSql) e preserva o CORE apenas para auth/role", async () => {
    let coreSqlCalled = false;
    let profileSqlCalled = false;
    let updatedProfileRow: any = null;

    const mockCoreSql = async (strings: TemplateStringsArray, ...values: any[]) => {
      coreSqlCalled = true;
      return [{ id: "user-1", name: "Test Core", email: "test@example.com", image: null }];
    };

    const mockProfileSql = async (strings: TemplateStringsArray, ...values: any[]) => {
      profileSqlCalled = true;
      const queryStr = strings.join(" ");
      if (queryStr.includes("where \"userId\" =")) {
        return [{
          nick: "oldnick",
          bio: "old bio",
          favorites: JSON.stringify(["fav1"]),
          displayName: "Test",
          avatarUrl: null,
          bannerUrl: null,
          accountType: "public",
          allowFollowers: true,
          privacyLists: "public",
          privacyFavorites: "public",
          privacyHistory: "public",
          privacyComments: "public",
          privacyFollowers: "public",
        }];
      }
      if (queryStr.includes("lower(\"nick\")")) {
        // No conflict
        return [];
      }
      if (queryStr.includes("insert into \"profile\"")) {
        updatedProfileRow = {
          userId: "user-1",
          nick: values[1],
          bio: values[2],
          favorites: values[3],
          displayName: values[4],
        };
      }
      return [];
    };

    const result = await executeUpdateProfile(
      mockCoreSql as any,
      "user-1",
      {
        nick: "newnick",
        bio: "new bio",
        favorites: ["TagA", "TagB"],
        name: "New Name",
      },
      {
        profileSqlOverride: mockProfileSql as any,
        socialSqlOverride: (async () => []) as any,
        commentsSqlOverride: (async () => 0) as any,
      }
    );

    assert.equal(profileSqlCalled, true, "Deve invocar o cliente SQL do banco PROFILE");
    assert.equal(coreSqlCalled, true, "Deve atualizar o CORE apenas para nome/avatar na tabela user (preservando role e auth)");
    assert.equal(result.nick, "newnick");
    assert.equal(result.bio, "new bio");
    assert.deepEqual(result.favorites, ["TagA", "TagB"]);
  });
});
