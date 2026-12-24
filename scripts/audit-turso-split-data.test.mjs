import assert from "node:assert/strict";
import testCase from "node:test";
import { readFile } from "node:fs/promises";
import {
  assertReadOnlyQuery,
  compareIdSets,
  compareMetadataCopy,
  compareVideoSlotsByEpisodeId,
  summarizeAliasIntegrity,
  summarizeEpisodeMetadata,
  summarizeVideoSlots,
} from "./audit-turso-split-data.mjs";

const workflow = await readFile(
  new URL("../.github/workflows/audit-admin-migration.yml", import.meta.url),
  "utf8",
);
const source = await readFile(new URL("./audit-turso-split-data.mjs", import.meta.url), "utf8");

testCase("detailed split audit uses SELECT-only queries", () => {
  assert.equal(assertReadOnlyQuery("SELECT 1"), "SELECT 1");
  for (const sql of [
    "INSERT INTO t VALUES (1)",
    "UPDATE t SET x = 1",
    "DELETE FROM t",
    "CREATE TABLE t (id int)",
    "SELECT 1; DELETE FROM t",
    "WITH x AS (SELECT 1) DELETE FROM t",
    "PRAGMA table_info(t)",
  ]) {
    assert.throws(() => assertReadOnlyQuery(sql), /Blocked/);
  }
});

testCase("video URL report counts filled, empty and malformed/non-HTTP values without returning URLs", () => {
  const result = summarizeVideoSlots([
    { videoUrl: "https://cdn.example/a.m3u8", videoUrl2: "", videoUrl3: null, videoUrl4: "javascript:bad", videoUrl5: "//cdn.example/b.m3u8" },
    { videoUrl: null, videoUrl2: "https://cdn.example/b.m3u8", videoUrl3: "", videoUrl4: "", videoUrl5: "" },
  ]);
  assert.deepEqual(result.slots.player1, { field: "videoUrl", filled: 1, empty: 1, invalidFormat: 0 });
  assert.deepEqual(result.slots.player2, { field: "videoUrl2", filled: 1, empty: 1, invalidFormat: 0 });
  assert.equal(result.slots.player4.invalidFormat, 1);
  assert.equal(JSON.stringify(result).includes("cdn.example"), false);
});

testCase("legacy Turso video slots are compared by episode ID without exposing URL values", () => {
  const result = compareVideoSlotsByEpisodeId(
    [
      { id: "ep-a", videoUrl: "https://admin.example/a.m3u8", videoUrl2: null },
      { id: "ep-b", videoUrl: null, videoUrl2: "https://admin.example/b.m3u8" },
      { id: "admin-only", videoUrl3: "https://admin.example/c.m3u8" },
    ],
    [
      { id: "ep-a", videoUrl: "https://admin.example/a.m3u8", videoUrl2: "https://legacy.example/b.m3u8" },
      { id: "ep-b", videoUrl: "https://legacy.example/other.m3u8", videoUrl2: null },
      { id: "legacy-only", videoUrl3: "https://legacy.example/c.m3u8" },
    ],
  );
  assert.equal(result.matchedEpisodeIds, 2);
  assert.equal(result.adminOnlyEpisodeIds, 1);
  assert.equal(result.legacyOnlyEpisodeIds, 1);
  assert.deepEqual(result.slots.player1, {
    field: "videoUrl",
    adminFilled: 1,
    legacyTursoFilled: 2,
    legacyOnlyFilled: 1,
    adminOnlyFilled: 0,
    valueMismatches: 0,
  });
  assert.deepEqual(result.slots.player2, {
    field: "videoUrl2",
    adminFilled: 1,
    legacyTursoFilled: 1,
    legacyOnlyFilled: 1,
    adminOnlyFilled: 1,
    valueMismatches: 0,
  });
  assert.equal(JSON.stringify(result).includes("example"), false);
});

testCase("metadata report counts Player IDs, thumbnails, matching and orphan identities", () => {
  const admin = [
    { id: "ep-pub", published: true },
    { id: "ep-unpub", published: false },
  ];
  const result = summarizeEpisodeMetadata(
    [
      { id: "ep-pub", animeId: "anime-1", hikari_player_episode_id: "hp_001", thumbnail: "https://cdn.example/a.jpg" },
      { id: "ep-unpub", animeId: "anime-1", hikari_player_episode_id: "https://hikariplayer.cc.cd/e/x", thumbnail: "javascript:bad" },
      { id: "orphan", animeId: "anime-missing", hikari_player_episode_id: null, thumbnail: null },
    ],
    admin,
    ["anime-1"],
  );
  assert.deepEqual(result.relationToAdmin, {
    matchingPublished: 1,
    matchingUnpublished: 1,
    notPresentInAdmin: 1,
  });
  assert.equal(result.playerId.filled, 2);
  assert.equal(result.playerId.invalid, 1);
  assert.equal(result.thumbnail.filled, 2);
  assert.equal(result.thumbnail.invalid, 1);
  assert.equal(result.missingAnimeParentRows, 1);
});

testCase("published episode ID comparison reports exact overlap and differences", () => {
  assert.deepEqual(compareIdSets(["a", "b", "c"], ["a", "c", "d"]), {
    leftCount: 3,
    rightCount: 3,
    matched: 2,
    leftOnly: 1,
    rightOnly: 1,
  });
});

testCase("alias integrity detects unresolved mappings and orphan search aliases", () => {
  const result = summarizeAliasIntegrity({
    aliases: [
      { old_id: "old-1", current_id: "anime-1" },
      { old_id: "old-2", current_id: "missing" },
      { old_id: "old-3", current_id: "old-1" },
    ],
    animeIds: ["anime-1"],
    searchAliases: [
      { anime_id: "anime-1", alias_norm: "valid" },
      { anime_id: "missing", alias_norm: "" },
    ],
  });
  assert.deepEqual(result, {
    catalogAliases: 3,
    unresolvedTargets: 1,
    selfReferences: 0,
    searchAliases: 2,
    searchAliasOrphans: 1,
    emptyNormalizedAliases: 1,
  });
});

testCase("CORE2 copy comparison detects missing IDs and metadata drift", () => {
  const result = compareMetadataCopy(
    [
      { id: "a", hikari_player_episode_id: "hp_a", thumbnail: "https://cdn/a.jpg" },
      { id: "b", hikari_player_episode_id: null, thumbnail: null },
    ],
    [
      { id: "a", hikari_player_episode_id: "hp_old", thumbnail: null },
      { id: "missing", hikari_player_episode_id: "hp_x", thumbnail: "https://cdn/x.jpg" },
    ],
  );
  assert.deepEqual(result, {
    copyRows: 2,
    copyIdsMissingInEpisodeStorage: 1,
    playerIdsMissingInCopy: 0,
    thumbnailsMissingInCopy: 1,
    playerIdConflicts: 1,
    thumbnailConflicts: 0,
  });
});

testCase("workflow runs detailed audit with only the existing isolated database secrets", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /permissions:\s*\n\s+contents:\s+read/);
  for (const name of [
    "DATABASE_URL_CORE_2",
    "HIKARI_ADMIN_DATABASE_URL",
    "HIKARI_EPISODE_DATABASE_URL",
    "TURSO_CATALOG_DATABASE_URL",
    "TURSO_CATALOG_AUTH_TOKEN",
  ]) {
    assert.match(workflow, new RegExp(name + ": \\$\\{\\{ secrets\\." + name + " \\}\\}"));
  }
  assert.match(workflow, /node scripts\/audit-turso-split-data\.mjs/);
  assert.doesNotMatch(workflow, /^\s+DATABASE_URL:\s+\$\{\{\s*secrets\.DATABASE_URL\s*\}\}/m);
  assert.doesNotMatch(workflow, /--apply|INSERT INTO|UPDATE public|DELETE FROM/i);
  assert.match(source, /default_transaction_read_only=on/);
  assert.match(source, /assertReadOnlyQuery\(sql\)/);
});
