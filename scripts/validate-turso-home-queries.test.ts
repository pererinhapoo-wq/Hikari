import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@libsql/client/node";
import type { Client } from "@libsql/client/web";
import { ensureTursoCatalogSchema } from "../src/lib/turso-schema.server";
import { currentAnimeSeason } from "../src/lib/utils";
import {
  createReadOnlyInstrumentedClient,
  runTursoHomeReadValidation,
} from "./validate-turso-home-queries";

test("1. createReadOnlyInstrumentedClient allows SELECT/WITH and blocks mutations", async () => {
  const raw = createClient({ url: ":memory:" });
  try {
    await raw.execute(`CREATE TABLE t (id TEXT PRIMARY KEY, val TEXT)`);
    await raw.execute(`INSERT INTO t (id, val) VALUES ('1', 'Release Update')`);

    const { client, getQueryCount, resetQueryCount } = createReadOnlyInstrumentedClient(
      raw as unknown as Client,
    );

    const res = await client.execute({ sql: `SELECT "id", "val" FROM t`, args: [] });
    assert.equal(res.rows.length, 1);
    assert.equal(getQueryCount(), 1);

    resetQueryCount();
    assert.equal(getQueryCount(), 0);

    await assert.rejects(
      () => client.execute({ sql: `INSERT INTO t (id, val) VALUES ('2', 'x')`, args: [] }),
      /Read-only guard/i,
    );
    await assert.rejects(
      () => client.execute({ sql: `UPDATE t SET val = 'x'`, args: [] }),
      /Read-only guard/i,
    );
    await assert.rejects(
      () => client.execute({ sql: `DELETE FROM t`, args: [] }),
      /Read-only guard/i,
    );
    await assert.rejects(
      () => client.batch([{ sql: `SELECT 1`, args: [] }], "write"),
      /Read-only guard/i,
    );
  } finally {
    raw.close();
  }
});

test("2. runTursoHomeReadValidation validates all 5 Home queries across 3 passes strictly read-only", async () => {
  const raw = createClient({ url: ":memory:" });
  const client = raw as unknown as Client;
  try {
    await ensureTursoCatalogSchema({ clientOverride: client });

    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
    const cur = currentAnimeSeason(new Date(nowMs));

    await raw.execute({
      sql: `INSERT INTO "catalog_anime" (
              "id", "title", "anilistId", "malId", "format", "status", "episodesCount",
              "year", "season", "genres", "hidden", "score", "popularity", "trending",
              "country_of_origin", "createdAt", "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "anime-1",
        "Sample Hero Anime",
        91001,
        81001,
        "TV",
        "RELEASING",
        12,
        cur.year,
        cur.season,
        JSON.stringify(["Action"]),
        0,
        84,
        12000,
        55,
        "JP",
        recentIso,
        recentIso,
      ],
    });

    await raw.execute({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
            VALUES ('anime-1', 1, 'Season 1', 1)`,
    });

    await raw.execute({
      sql: `INSERT INTO "catalog_episode" (
              "id", "animeId", "seasonNumber", "number", "title",
              "videoUrl", "published", "publishedAt", "createdAt", "updatedAt"
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "ep-1",
        "anime-1",
        1,
        1,
        "Episode 1",
        "https://cdn.example.com/ep1.mp4",
        1,
        recentIso,
        recentIso,
        recentIso,
      ],
    });

    const result = await runTursoHomeReadValidation({
      clientOverride: client,
      runs: 3,
      episodesLimit: 10000,
      seasonOverride: cur.season,
      yearOverride: cur.year,
    });

    assert.equal(result.ok, true);
    assert.equal(result.summaries.length, 5);
    for (const s of result.summaries) {
      assert.equal(s.allOk, true, `${s.name} should pass all runs`);
      assert.equal(s.runs.length, 3);
      assert.equal(s.runs[0].phase, "cold");
      assert.equal(s.runs[1].phase, "warm");
      assert.equal(s.runs[2].phase, "warm");
      assert.ok(
        s.runs.every((r) => r.resultCount >= 1),
        `${s.name} should return >= 1 result on seeded DB`,
      );
      assert.ok(s.runs.every((r) => r.sqlQueries > 0));
    }
  } finally {
    raw.close();
  }
});
