import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import {
  ALLOWED_SOURCE_COLUMNS,
  ImportRecentEpisodesError,
  parseImportRecentEpisodesArgs,
  runImportRecentEpisodesToCore2,
  validateSourceAndTargetEnv,
} from "./import-recent-episodes-to-core2.mjs";

const SOURCE_EPISODE_STORAGE_DDL = `
  CREATE TABLE "catalog_episode" (
    "id" TEXT PRIMARY KEY,
    "animeId" TEXT NOT NULL,
    "seasonNumber" INTEGER NOT NULL DEFAULT 1,
    "number" INTEGER NOT NULL,
    "audio" TEXT,
    "hikari_player_episode_id" TEXT,
    "thumbnail" TEXT,
    "videoUrl" TEXT,
    "videoUrlDub" TEXT,
    "subtitles" TEXT,
    "published" BOOLEAN NOT NULL DEFAULT true,
    "publishedAt" TIMESTAMPTZ,
    "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`;

async function createSourceAndTarget() {
  const sourcePg = new PGlite();
  const targetPg = new PGlite();
  await Promise.all([sourcePg.waitReady, targetPg.waitReady]);
  await sourcePg.exec(SOURCE_EPISODE_STORAGE_DDL);
  const targetDdl = await readFile(
    "migrations/core2/0003_recent_episodes_minimal.sql",
    "utf8",
  );
  await targetPg.exec(targetDdl);
  return { sourcePg, targetPg };
}

function wrapQuerySpy(pg, recordedSqls = []) {
  return {
    query: async (text, params = []) => {
      recordedSqls.push(String(text));
      return pg.query(text, params);
    },
  };
}

describe("scripts/import-recent-episodes-to-core2.mjs", () => {
  it("1. parseImportRecentEpisodesArgs exige confirmação explícita em --apply e usa --check por padrão", () => {
    assert.deepEqual(parseImportRecentEpisodesArgs([]), {
      mode: "check",
      confirmTarget: null,
      limit: null,
    });
    assert.deepEqual(parseImportRecentEpisodesArgs(["--dry-run", "--limit=50"]), {
      mode: "check",
      confirmTarget: null,
      limit: 50,
    });
    assert.throws(
      () => parseImportRecentEpisodesArgs(["--apply"]),
      ImportRecentEpisodesError,
    );
    assert.throws(
      () =>
        parseImportRecentEpisodesArgs([
          "--apply",
          "--confirm-target=DATABASE_URL",
        ]),
      ImportRecentEpisodesError,
    );
    assert.deepEqual(
      parseImportRecentEpisodesArgs([
        "--apply",
        "--confirm-target=DATABASE_URL_CORE_2",
      ]),
      {
        mode: "apply",
        confirmTarget: "DATABASE_URL_CORE_2",
        limit: null,
      },
    );
  });

  it("2. validateSourceAndTargetEnv bloqueia colisão entre origem, destino e outros bancos isolados", () => {
    assert.throws(
      () =>
        validateSourceAndTargetEnv({
          HIKARI_EPISODE_DATABASE_URL:
            "postgres://user:pass@ep-same-123.us-east-1.aws.neon.tech/neondb",
          DATABASE_URL_CORE_2:
            "postgres://user:pass@ep-same-123-pooler.us-east-1.aws.neon.tech/neondb",
        }),
      /mesmo banco/i,
    );

    assert.throws(
      () =>
        validateSourceAndTargetEnv({
          HIKARI_EPISODE_DATABASE_URL:
            "postgres://u:p@ep-epstorage.us-east-1.aws.neon.tech/storage",
          DATABASE_URL_CORE_2:
            "postgres://u:p@ep-legacy.us-east-1.aws.neon.tech/hikari",
          DATABASE_URL:
            "postgres://u:p@ep-legacy-pooler.us-east-1.aws.neon.tech/hikari",
        }),
      /COLISÃO/i,
    );

    const ok = validateSourceAndTargetEnv({
      HIKARI_EPISODE_DATABASE_URL:
        "postgres://u:p@ep-epstorage.us-east-1.aws.neon.tech/storage",
      DATABASE_URL_CORE_2:
        "postgres://u:p@ep-core2.us-east-1.aws.neon.tech/core2",
      DATABASE_URL:
        "postgres://u:p@ep-legacy.us-east-1.aws.neon.tech/hikari",
      DATABASE_URL_PROFILE:
        "postgres://u:p@ep-profile.us-east-1.aws.neon.tech/profile",
    });
    assert.equal(ok.source.label, "HIKARI_EPISODE_DATABASE_URL");
    assert.equal(ok.target.label, "DATABASE_URL_CORE_2");
  });

  it("3. --check/--dry-run é estritamente somente leitura e não lê videoUrl nem subtitles", async () => {
    const { sourcePg, targetPg } = await createSourceAndTarget();
    try {
      await sourcePg.query(
        `INSERT INTO "catalog_episode"
           ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "videoUrl", "videoUrlDub", "subtitles", "published")
         VALUES
           ('ep-1', 'anime-1', 1, 1, 'sub', 'hp_ep_100', 'https://cdn.example/1.jpg', 'https://secret-video/1.m3u8', NULL, 'https://subs/1.vtt', true),
           ('ep-bad', 'anime-1', 1, 0, 'invalid-audio', 'hp_bad', NULL, NULL, NULL, NULL, true);`,
      );

      const sourceSqls = [];
      const targetSqls = [];
      const report = await runImportRecentEpisodesToCore2({
        mode: "check",
        sourceClientOverride: wrapQuerySpy(sourcePg, sourceSqls),
        targetClientOverride: wrapQuerySpy(targetPg, targetSqls),
      });

      assert.equal(report.mode, "check");
      assert.equal(report.read, 2);
      assert.equal(report.imported, 0);
      assert.equal(report.updated, 0);
      assert.equal(report.ignored, 1);
      assert.equal(report.wouldImport, 1);
      assert.equal(report.wouldUpdate, 0);
      assert.deepEqual(report.sourceColumnsSelected, [...ALLOWED_SOURCE_COLUMNS]);

      for (const sql of sourceSqls) {
        assert.doesNotMatch(sql, /videoUrl|subtitles|\b(?:DELETE|UPDATE|INSERT)\b/i);
      }
      for (const sql of targetSqls) {
        assert.doesNotMatch(sql, /\b(?:DELETE|UPDATE|INSERT)\b/i);
      }

      const countTarget = await targetPg.query(
        `SELECT COUNT(*)::int AS c FROM "catalog_episode";`,
      );
      assert.equal(countTarget.rows[0].c, 0);
    } finally {
      await Promise.all([sourcePg.close(), targetPg.close()]);
    }
  });

  it("4. --apply importa registros mínimos, preserva origem, não limpa player IDs e é idempotente", async () => {
    const { sourcePg, targetPg } = await createSourceAndTarget();
    try {
      await sourcePg.query(
        `INSERT INTO "catalog_episode"
           ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "videoUrl", "subtitles", "published", "publishedAt")
         VALUES
           ('ep-1', 'anime-10', 1, 1, 'sub', 'hp_ep_001', 'https://cdn.example/ep1.jpg', 'https://video.example/1.m3u8', 'https://subs.example/1.vtt', true, '2026-12-01T12:00:00Z'),
           ('ep-2', 'anime-10', 1, 2, 'dub', 'https://hikariplayer.cc.cd/e/bad-url', 'https://cdn.example/ep2.jpg', 'https://video.example/2.m3u8', NULL, true, '2026-12-02T12:00:00Z'),
           ('ep-3-dup-slot', 'anime-20', 1, 1, 'sub', NULL, 'https://cdn.example/ep3-new.jpg', NULL, NULL, true, '2026-12-03T12:00:00Z'),
           ('ep-invalid', '', 1, 1, 'sub', 'hp_x', NULL, NULL, NULL, true, NULL);`,
      );

      await targetPg.query(
        `INSERT INTO "catalog_episode"
           ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail", "published", "publishedAt", "sync_source")
         VALUES
           ('ep-3-existing', 'anime-20', 1, 1, 'sub', 'hp_keep_me_999', NULL, true, '2026-12-03T10:00:00Z', 'manual');`,
      );

      const firstRun = await runImportRecentEpisodesToCore2({
        mode: "apply",
        confirmTarget: "DATABASE_URL_CORE_2",
        sourceClientOverride: sourcePg,
        targetClientOverride: targetPg,
      });

      assert.equal(firstRun.read, 4);
      assert.equal(firstRun.imported, 2);
      assert.equal(firstRun.updated, 1);
      assert.equal(firstRun.ignored, 1);
      assert.equal(firstRun.invalidPlayerIdsSkipped, 1);
      assert.equal(firstRun.preservedExistingPlayerIds, 1);

      const targetRows = await targetPg.query(
        `SELECT "id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id", "thumbnail"
         FROM "catalog_episode"
         ORDER BY "id" ASC;`,
      );
      assert.deepEqual(targetRows.rows, [
        {
          id: "ep-1",
          animeId: "anime-10",
          seasonNumber: 1,
          number: 1,
          audio: "sub",
          hikari_player_episode_id: "hp_ep_001",
          thumbnail: "https://cdn.example/ep1.jpg",
        },
        {
          id: "ep-2",
          animeId: "anime-10",
          seasonNumber: 1,
          number: 2,
          audio: "dub",
          hikari_player_episode_id: null,
          thumbnail: "https://cdn.example/ep2.jpg",
        },
        {
          id: "ep-3-existing",
          animeId: "anime-20",
          seasonNumber: 1,
          number: 1,
          audio: "sub",
          hikari_player_episode_id: "hp_keep_me_999",
          thumbnail: "https://cdn.example/ep3-new.jpg",
        },
      ]);

      const sourceCount = await sourcePg.query(
        `SELECT COUNT(*)::int AS c FROM "catalog_episode";`,
      );
      assert.equal(sourceCount.rows[0].c, 4);

      const secondRun = await runImportRecentEpisodesToCore2({
        mode: "apply",
        confirmTarget: "DATABASE_URL_CORE_2",
        sourceClientOverride: sourcePg,
        targetClientOverride: targetPg,
      });
      assert.equal(secondRun.read, 4);
      assert.equal(secondRun.imported, 0);
      assert.equal(secondRun.updated, 0);
      assert.equal(secondRun.unchanged, 3);
      assert.equal(secondRun.ignored, 4);
    } finally {
      await Promise.all([sourcePg.close(), targetPg.close()]);
    }
  });
});
