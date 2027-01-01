import assert from "node:assert/strict";
import test from "node:test";
import {
  deleteUnreferencedBlobsSafely,
  findActiveImageReferences,
  type BlobReferenceSourceOptions,
  type SqlExecutor,
} from "./blob-cleanup.server";

const candidate = "https://blob.vercel-storage.com/hikari/profile-avatars/test-avatar.webp";

function fakeSql(
  name: string,
  calls: Array<{ name: string; statement: string; args: unknown[] }>,
  rows: Array<{ source?: string; ref_url: string | null }> = [],
): SqlExecutor {
  return {
    query: async (statement: string, args: unknown[] = []) => {
      calls.push({ name, statement, args });
      return rows;
    },
  } as unknown as SqlExecutor;
}

function referenceOptions(
  calls: Array<{ name: string; statement: string; args: unknown[] }>,
): BlobReferenceSourceOptions {
  const emptyRows = [{ ref_url: null }];
  const pg = (name: string) => fakeSql(name, calls, emptyRows);
  const turso = (name: string) => async (statement: string, args: unknown[]) => {
    calls.push({ name, statement, args });
    return { rows: emptyRows };
  };
  return {
    core2Sql: pg("core2"),
    adminSql: pg("admin"),
    episodeSql: pg("neon-episodes"),
    commentsSql: pg("comments"),
    profileSql: pg("profile"),
    catalogQuery: turso("turso-catalog"),
    episodesQuery: turso("turso-episodes"),
    entitiesQuery: turso("turso-entities"),
    publicReadQuery: turso("turso-public-read"),
  };
}

test("image reference lookup covers all isolated databases without legacy CORE", async () => {
  const calls: Array<{ name: string; statement: string; args: unknown[] }> = [];
  const options = referenceOptions(calls);
  options.core2Sql = fakeSql("core2", calls, [{ ref_url: candidate }]);

  const refs = await findActiveImageReferences([candidate], options);

  assert.equal(refs.has(candidate), true);
  assert.deepEqual(
    calls.map((call) => call.name).sort(),
    [
      "admin",
      "comments",
      "core2",
      "neon-episodes",
      "profile",
      "turso-catalog",
      "turso-entities",
      "turso-episodes",
      "turso-public-read",
    ].sort(),
  );
  const tursoCall = calls.find((call) => call.name === "turso-catalog");
  assert.match(tursoCall?.statement ?? "", /trim\("cover"\)/);
  assert.doesNotMatch(tursoCall?.statement ?? "", /btrim\(/);
  const profileCall = calls.find((call) => call.name === "profile");
  assert.match(profileCall?.statement ?? "", /user_custom_list_item/);
  assert.match(profileCall?.statement ?? "", /animeSnapshot/);
});

test("blob deletion aborts when any isolated reference source is unavailable", async () => {
  const calls: Array<{ name: string; statement: string; args: unknown[] }> = [];
  const options = referenceOptions(calls);
  options.episodesQuery = async () => {
    throw new Error("Turso EPISODES unavailable");
  };
  let deleteCalls = 0;

  const result = await deleteUnreferencedBlobsSafely([candidate], {
    ...options,
    token: "test-token",
    del: async () => {
      deleteCalls += 1;
    },
  });

  assert.equal(result.aborted, true);
  assert.equal(result.deleted.length, 0);
  assert.match(result.abortError ?? "", /Turso EPISODES unavailable/);
  assert.equal(deleteCalls, 0);
});
