import test from "node:test";
import assert from "node:assert/strict";
import { TABLES, analyzeTableRows, stableRow, validateConnections } from "./backfill-profile-user-data.mjs";

test("declares exactly the six PROFILE user-data tables in FK-safe order", () => {
  assert.deepEqual(TABLES.map((table) => table.name), [
    "user_favorite",
    "user_anime_tracking",
    "user_custom_list",
    "user_custom_list_item",
    "user_episode_progress",
    "user_watched_episode",
  ]);
  assert.ok(TABLES.findIndex((table) => table.name === "user_custom_list") <
    TABLES.findIndex((table) => table.name === "user_custom_list_item"));
});

test("stableRow ignores JSON object key order", () => {
  assert.equal(stableRow({ a: 1, nested: { x: 1, y: 2 } }), stableRow({ nested: { y: 2, x: 1 }, a: 1 }));
});

test("plans missing rows without overwriting identical destination rows", () => {
  const table = { key: ["userId", "animeId"] };
  const sourceRows = [
    { userId: "u1", animeId: "a1", status: "watching" },
    { userId: "u1", animeId: "a2", status: "completed" },
  ];
  const destinationRows = [{ userId: "u1", animeId: "a1", status: "watching" }];
  const plan = analyzeTableRows({ table, sourceRows, destinationRows });
  assert.equal(plan.insertCount, 1);
  assert.equal(plan.alreadyPresentCount, 1);
  assert.equal(plan.conflicts.length, 0);
});

test("blocks divergent records with the same primary key", () => {
  const table = { key: ["id"] };
  const plan = analyzeTableRows({
    table,
    sourceRows: [{ id: "f1", userId: "u1", position: 1 }],
    destinationRows: [{ id: "f1", userId: "u1", position: 2 }],
  });
  assert.equal(plan.insertCount, 0);
  assert.equal(plan.conflicts.length, 1);
});

test("blocks duplicate source keys", () => {
  const table = { key: ["id"] };
  const plan = analyzeTableRows({
    table,
    sourceRows: [{ id: "x" }, { id: "x" }],
    destinationRows: [],
  });
  assert.equal(plan.duplicates.length, 1);
});

test("rejects identical CORE and PROFILE connection identities", () => {
  const url = "postgresql://user:pass@db.example.test:5432/neondb";
  assert.throws(() => validateConnections(url, url), /mesmo banco/);
});
