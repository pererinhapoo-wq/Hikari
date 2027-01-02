import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import {
  ADMIN_REQUIRED_COLUMNS,
  ADMIN_REQUIRED_TABLES,
  ISOLATED_ADMIN_GUARD_VARS,
  parseBootstrapAdminDbArgs,
  runBootstrapAdminDb,
  validateAdminTargetEnv,
} from "./bootstrap-admin-db.mjs";
import { ADMIN_MIGRATIONS_TABLE } from "./migration-plan.mjs";

function createPgClientAdapter(pglite) {
  return {
    async query(text, params = []) {
      const normalized = text.trim();
      if (/^SELECT pg_try_advisory_lock/i.test(normalized)) {
        return { rows: [{ acquired: true }] };
      }
      if (/^SELECT pg_advisory_unlock/i.test(normalized)) {
        return { rows: [{ pg_advisory_unlock: true }] };
      }
      if (/^BEGIN$/i.test(normalized)) {
        await pglite.exec("BEGIN");
        return { rows: [] };
      }
      if (/^COMMIT$/i.test(normalized)) {
        await pglite.exec("COMMIT");
        return { rows: [] };
      }
      if (/^ROLLBACK$/i.test(normalized)) {
        await pglite.exec("ROLLBACK");
        return { rows: [] };
      }
      if (params.length === 0) {
        const results = await pglite.exec(text);
        const last = results[results.length - 1];
        return { rows: last?.rows ?? [] };
      }
      const res = await pglite.query(text, params);
      return { rows: res.rows ?? [] };
    },
    release() {},
  };
}

const noopLogger = { log() {}, warn() {}, error() {} };

test("parseBootstrapAdminDbArgs exige confirmação explícita para --apply e assume --check por padrão", () => {
  assert.equal(parseBootstrapAdminDbArgs([]).mode, "check");
  assert.equal(parseBootstrapAdminDbArgs(["--check"]).mode, "check");
  assert.throws(
    () => parseBootstrapAdminDbArgs(["--apply"]),
    /BLOQUEIO.*--confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.throws(
    () => parseBootstrapAdminDbArgs(["--apply", "--confirm-target=DATABASE_URL"]),
    /BLOQUEIO.*--confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.throws(
    () => parseBootstrapAdminDbArgs(["--apply", "--confirm-target=hikari_admin_database_url"]),
    /BLOQUEIO.*--confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.throws(
    () => parseBootstrapAdminDbArgs(["--unknown"]),
    /Argumento desconhecido/,
  );
  assert.equal(
    parseBootstrapAdminDbArgs(["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"]).mode,
    "apply",
  );
});

test("validateAdminTargetEnv bloqueia colisão com TODOS os outros bancos do Hikari e exige todas as guard vars", () => {
  // Test missing guard var (e.g. DATABASE_URL_SOCIAL missing)
  assert.throws(
    () =>
      validateAdminTargetEnv({
        HIKARI_ADMIN_DATABASE_URL:
          "postgresql://u:p@ep-admin-1.us-east-2.aws.neon.tech/hikari_admin",
        DATABASE_URL: "postgresql://u:p@ep-legacy.us-east-2.aws.neon.tech/neondb",
        DATABASE_URL_CORE_2: "postgresql://u:p@ep-core2.us-east-2.aws.neon.tech/hikari_core_2",
        HIKARI_EPISODE_DATABASE_URL:
          "postgresql://u:p@ep-episode.us-east-2.aws.neon.tech/hikari_episode",
        DATABASE_URL_PROFILE: "postgresql://u:p@ep-profile.us-east-2.aws.neon.tech/hikari_profile",
        DATABASE_URL_COMMENTS:
          "postgresql://u:p@ep-comments.us-east-2.aws.neon.tech/hikari_comments",
        // DATABASE_URL_SOCIAL intentionally omitted
      }),
    /BLOQUEIO DE ISOLAMENTO.*DATABASE_URL_SOCIAL/,
  );

  for (const guardVar of ISOLATED_ADMIN_GUARD_VARS) {
    assert.throws(
      () =>
        validateAdminTargetEnv({
          HIKARI_ADMIN_DATABASE_URL:
            "postgresql://u:p@ep-shared-1.us-east-2.aws.neon.tech/hikari_shared",
          DATABASE_URL: "postgresql://u:p@ep-legacy.us-east-2.aws.neon.tech/neondb",
          DATABASE_URL_CORE_2: "postgresql://u:p@ep-core2.us-east-2.aws.neon.tech/hikari_core_2",
          HIKARI_EPISODE_DATABASE_URL:
            "postgresql://u:p@ep-episode.us-east-2.aws.neon.tech/hikari_episode",
          DATABASE_URL_PROFILE: "postgresql://u:p@ep-profile.us-east-2.aws.neon.tech/hikari_profile",
          DATABASE_URL_SOCIAL: "postgresql://u:p@ep-social.us-east-2.aws.neon.tech/hikari_social",
          DATABASE_URL_COMMENTS: "postgresql://u:p@ep-comments.us-east-2.aws.neon.tech/hikari_comments",
          [guardVar]:
            "postgresql://u2:p2@ep-shared-1-pooler.us-east-2.aws.neon.tech/hikari_shared",
        }),
      new RegExp(`BLOQUEIO DE ISOLAMENTO.*${guardVar}`),
    );
  }

  const ok = validateAdminTargetEnv({
    HIKARI_ADMIN_DATABASE_URL:
      "postgresql://u:p@ep-admin-1.us-east-2.aws.neon.tech/hikari_admin",
    DATABASE_URL: "postgresql://u:p@ep-legacy.us-east-2.aws.neon.tech/neondb",
    DATABASE_URL_CORE_2: "postgresql://u:p@ep-core2.us-east-2.aws.neon.tech/hikari_core_2",
    HIKARI_EPISODE_DATABASE_URL:
      "postgresql://u:p@ep-episode.us-east-2.aws.neon.tech/hikari_episode",
    DATABASE_URL_PROFILE: "postgresql://u:p@ep-profile.us-east-2.aws.neon.tech/hikari_profile",
    DATABASE_URL_SOCIAL: "postgresql://u:p@ep-social.us-east-2.aws.neon.tech/hikari_social",
    DATABASE_URL_COMMENTS:
      "postgresql://u:p@ep-comments.us-east-2.aws.neon.tech/hikari_comments",
  });
  assert.equal(ok.databaseName, "hikari_admin");
  assert.equal(ok.comparedGuards.length, 6);
  assert.deepEqual(ok.comparedGuards, ISOLATED_ADMIN_GUARD_VARS);
});

test("migrations/admin/ cria as 11 tabelas-base e as tabelas auxiliares Kitsu, extensão pg_trgm, trigger anti-ciclo e constraints de forma idempotente", async () => {
  const pg = new PGlite({ extensions: { pg_trgm } });
  await pg.waitReady;
  try {
    const client = createPgClientAdapter(pg);

    const checkBefore = await runBootstrapAdminDb({
      argv: ["--check"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(checkBefore.mode, "check");
    assert.equal(checkBefore.existingTableCount, 0);
    assert.equal(checkBefore.schemaComplete, false);
    assert.deepEqual(checkBefore.missingTables, ADMIN_REQUIRED_TABLES);
    assert.deepEqual(checkBefore.pendingMigrations, [
      "0001_catalog_anime.sql",
      "0002_catalog_season_and_episode.sql",
      "0003_episode_sources.sql",
      "0004_aliases_and_admin_settings.sql",
      "0005_catalog_anime_recent_badges.sql",
      "0006_admin_reports.sql",
      "0007_feedback.sql",
      "0008_kitsu_entity_cache.sql",
      "0009_kitsu_public_api_cache.sql",
    ]);

    const applyFirst = await runBootstrapAdminDb({
      argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(applyFirst.schemaComplete, true);
    assert.equal(applyFirst.pgTrgmInstalled, true);
    assert.equal(applyFirst.antiCycleTriggerInstalled, true);
    assert.deepEqual(applyFirst.missingTables, []);
    assert.deepEqual(applyFirst.missingColumns, {});
    assert.deepEqual(applyFirst.missingIndexes, []);
    assert.deepEqual(applyFirst.missingConstraints, []);
    assert.deepEqual(applyFirst.appliedNow, [
      "0001_catalog_anime.sql",
      "0002_catalog_season_and_episode.sql",
      "0003_episode_sources.sql",
      "0004_aliases_and_admin_settings.sql",
      "0005_catalog_anime_recent_badges.sql",
      "0006_admin_reports.sql",
      "0007_feedback.sql",
      "0008_kitsu_entity_cache.sql",
      "0009_kitsu_public_api_cache.sql",
    ]);

    // Apenas as 11 tabelas administrativas + _admin_migrations (sem tabelas de auth/social/calendário)
    const tablesRes = await pg.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name;`,
    );
    const tableNames = tablesRes.rows.map((r) => r.table_name);
    assert.deepEqual(
      tableNames,
      [
        ...ADMIN_REQUIRED_TABLES,
        "admin_kitsu_entity_cache",
        "admin_kitsu_api_gate",
        "hikari_kitsu_api_cache",
        "hikari_kitsu_api_control",
        ADMIN_MIGRATIONS_TABLE,
      ].sort(),
    );

    // Conferir todas as colunas exigidas nas tabelas administrativas
    for (const [table, expectedCols] of Object.entries(ADMIN_REQUIRED_COLUMNS)) {
      const colRes = await pg.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1;`,
        [table],
      );
      const actualCols = new Set(colRes.rows.map((r) => r.column_name));
      for (const col of expectedCols) {
        assert.equal(actualCols.has(col), true, `Coluna ausente em ${table}: ${col}`);
      }
    }

    // As tabelas administrativas preservam IDs lógicos sem depender de FKs em outros bancos.
    await pg.query(
      `INSERT INTO "profile_report" ("id", "reporterUserId", "reportedUserId", "reason")
       VALUES ('pr-1', 'user-in-profile-db', 'reported-user-in-profile-db', 'abuse');`,
    );
    await pg.query(
      `INSERT INTO "episode_report" ("id", "animeId", "episodeNumber", "episodeKey", "reason", "reporterKey")
       VALUES ('er-1', 'anime-in-turso', 2, 'anime-in-turso:2', 'playback', 'anon-key');`,
    );
    await pg.query(
      `INSERT INTO "feedback" ("user_id", "category", "title", "description")
       VALUES ('user-in-core-db', 'bug', 'Teste', 'Feedback sem FK entre bancos');`,
    );
    const isolatedRows = await pg.query(
      `SELECT
         (SELECT COUNT(*)::int FROM "profile_report") AS profile_reports,
         (SELECT COUNT(*)::int FROM "episode_report") AS episode_reports,
         (SELECT COUNT(*)::int FROM "feedback") AS feedback_count;`,
    );
    assert.deepEqual(isolatedRows.rows[0], {
      profile_reports: 1,
      episode_reports: 1,
      feedback_count: 1,
    });

    // Validar FK ON DELETE CASCADE e constraints de catalog_episode
    await pg.query(
      `INSERT INTO "catalog_anime" ("id", "title", "anilistId", "title_norm", "search_blob")
       VALUES ('anime-1', 'Frieren', 154587, 'frieren', 'frieren sousou no frieren');`,
    );
    await pg.query(
      `INSERT INTO "catalog_season" ("animeId", "number", "title", "position")
       VALUES ('anime-1', 1, 'Temporada 1', 1);`,
    );
    await pg.query(
      `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio", "hikari_player_episode_id")
       VALUES ('ep-1', 'anime-1', 1, 1, 'sub', 'hp_ep_1');`,
    );
    await assert.rejects(
      () =>
        pg.query(
          `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio")
           VALUES ('ep-dup', 'anime-1', 1, 1, 'dub');`,
        ),
      /catalog_episode_anime_season_number_key/,
    );
    await assert.rejects(
      () =>
        pg.query(
          `INSERT INTO "catalog_episode" ("id", "animeId", "seasonNumber", "number", "audio")
           VALUES ('ep-bad-audio', 'anime-1', 1, 2, 'raw');`,
        ),
      /catalog_episode_audio_check/,
    );

    // Validar índice parcial único em episode_sources (url_path)
    await pg.query(
      `INSERT INTO "episode_sources" ("episode_id", "provider", "lang", "url_path", "name_path")
       VALUES ('ep-1', 'anitube22', 'sub', '/video/1', 'Anime 1');`,
    );
    await assert.rejects(
      () =>
        pg.query(
          `INSERT INTO "episode_sources" ("episode_id", "provider", "lang", "url_path")
           VALUES ('ep-1', 'anitube22', 'sub', '/video/1');`,
        ),
      /episode_sources_ep_prov_lang_url_uidx/,
    );

    // Validar trigger anti-ciclo em catalog_anime_id_alias (auto-referência e 2-hop)
    await assert.rejects(
      () =>
        pg.query(
          `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id") VALUES ('a1', 'a1');`,
        ),
      /check|Ciclo/i,
    );
    await pg.query(
      `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id") VALUES ('a1', 'a2');`,
    );
    await assert.rejects(
      () =>
        pg.query(
          `INSERT INTO "catalog_anime_id_alias" ("old_id", "current_id") VALUES ('a2', 'a1');`,
        ),
      /Ciclo.*detectado/,
    );

    // Reexecutar --check e --apply deve preservar linhas e ser 100% idempotente
    const checkAfter = await runBootstrapAdminDb({
      argv: ["--check"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(checkAfter.schemaComplete, true);
    assert.deepEqual(checkAfter.pendingMigrations, []);
    assert.equal(checkAfter.counts.catalog_anime, "1");
    assert.equal(checkAfter.counts.catalog_episode, "1");
    assert.equal(checkAfter.counts.profile_report, "1");
    assert.equal(checkAfter.counts.episode_report, "1");
    assert.equal(checkAfter.counts.feedback, "1");

    const applySecond = await runBootstrapAdminDb({
      argv: ["--apply", "--confirm-target=HIKARI_ADMIN_DATABASE_URL"],
      clientOverride: client,
      logger: noopLogger,
    });
    assert.equal(applySecond.appliedNow.length, 0);
    assert.equal(applySecond.counts.catalog_anime, "1");
    assert.equal(applySecond.counts.profile_report, "1");
    assert.equal(applySecond.counts.episode_report, "1");
    assert.equal(applySecond.counts.feedback, "1");
  } finally {
    await pg.close();
  }
});

test("validate-admin-db.yml impõe check padrão, dupla confirmação para apply e isolamento de secrets", async () => {
  const workflowPath = new URL("../.github/workflows/validate-admin-db.yml", import.meta.url);
  const content = await readFile(workflowPath, "utf8");

  assert.match(content, /default:\s*check/);
  assert.match(content, /confirm_apply:/);
  assert.match(content, /confirm_target:/);
  assert.match(content, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(content, /node --test scripts\/bootstrap-admin-db\.test\.mjs/);
  assert.match(content, /npx tsx --test src\/lib\/admin-db\.test\.ts/);
  assert.match(content, /node scripts\/bootstrap-admin-db\.mjs --check/);
  assert.match(
    content,
    /node scripts\/bootstrap-admin-db\.mjs --apply --confirm-target=HIKARI_ADMIN_DATABASE_URL/,
  );
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'check'/,
  );
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'apply' && inputs\.confirm_apply == 'true' && inputs\.confirm_target == 'HIKARI_ADMIN_DATABASE_URL'/,
  );

  // validate-and-test nunca recebe nenhum secret
  const validateJobSection = content.split("\n  check:")[0];
  assert.equal(validateJobSection.includes("secrets."), false);

  // check e apply só mapeiam HIKARI_ADMIN_DATABASE_URL e os 6 secrets de guarda de colisão
  const allowedSecrets = new Set([
    "HIKARI_ADMIN_DATABASE_URL",
    ...ISOLATED_ADMIN_GUARD_VARS,
  ]);
  const secretRefs = [...content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretRefs.includes("HIKARI_ADMIN_DATABASE_URL"));
  for (const name of secretRefs) {
    assert.ok(allowedSecrets.has(name), `Secret inesperado no workflow: ${name}`);
  }

  // Nunca habilitar flags ou rodar scripts de runtime/sync neste workflow
  assert.equal(/HIKARI_ADMIN_DB_ENABLED|CORE2_[A-Z_]*ENABLED/.test(content), false);
  assert.equal(/TURSO_|UPSTASH_/.test(content), false);
  assert.equal(/anilist-sync|migrate-core/.test(content), false);

  // Prevenir injeção direta de expressões ${{ ... }} em blocos run
  const runBlocks = [...content.matchAll(/run:\s*\|([\s\S]*?)(?=\n\s{6}-|\n\s{2}[a-z]|\s*$)/g)].map(
    (m) => m[1],
  );
  assert.ok(runBlocks.length > 0);
  for (const block of runBlocks) {
    assert.equal(block.includes("${{"), false, "Expressão GitHub encontrada diretamente em bloco run");
  }
});
