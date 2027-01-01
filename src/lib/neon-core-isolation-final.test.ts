import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  assertLegacyCoreEnabled,
  getLegacyCoreSql,
  LegacyCoreDisabledError,
} from "./db";

describe("Neon CORE antigo — isolamento operacional final", () => {
  it("assertLegacyCoreEnabled e getLegacyCoreSql bloqueiam em produção mesmo com DATABASE_URL", async () => {
    assert.throws(
      () =>
        assertLegacyCoreEnabled("Notificações", {
          NODE_ENV: "production",
          DATABASE_URL: "postgresql://old-core.example.com/hikari",
        }),
      (err: unknown) =>
        err instanceof LegacyCoreDisabledError &&
        err.message.includes("Notificações") &&
        err.message.includes("desativado operacionalmente"),
    );

    const prevNodeEnv = process.env.NODE_ENV;
    const prevUrl = process.env.DATABASE_URL;
    process.env.NODE_ENV = "production";
    process.env.DATABASE_URL = "postgresql://old-core.example.com/hikari";
    try {
      await assert.rejects(
        () => getLegacyCoreSql("Listas do perfil"),
        LegacyCoreDisabledError,
      );
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevUrl;
    }
  });

  it("módulos de perfil, listas, tracking, playback, notificações, social e comentários não possuem await getSql() direto", () => {
    const guardedFiles = [
      "src/lib/profile.functions.ts",
      "src/lib/profile-favorites.functions.ts",
      "src/lib/profile-lists.functions.ts",
      "src/lib/profile-tracking.functions.ts",
      "src/lib/social-queries.ts",
      "src/lib/profile-playback.functions.ts",
      "src/lib/notifications.functions.ts",
      "src/lib/social-mutations.ts",
      "src/lib/social-outbox.ts",
      "src/lib/core-block-outbox.ts",
      "src/routes/api/comments.ts",
      "src/routes/api/comments.edit.ts",
      "src/routes/api/comments.like.ts",
      "src/lib/notification-create.server.ts",
      "src/routes/api/comments.moderation.ts",
      "src/routes/api/admin/comments.ts",
      "src/routes/api/admin/comment-reports.ts",
      "src/lib/storage/blob-cleanup.server.ts",
      "src/routes/api/storage/cleanup-abandoned.ts",
    ];
    for (const file of guardedFiles) {
      const content = readFileSync(file, "utf8");
      if (file === "src/lib/profile-playback.functions.ts") {
        assert.doesNotMatch(
          content,
          /getLegacyCoreSql|isLegacyCoreDisabled/,
          "playback must use PROFILE, CATALOG and EPISODES instead of legacy CORE",
        );
      }
      if (file === "src/lib/profile-tracking.functions.ts") {
        assert.match(content, /import \{ getProfileSql \} from "@\/lib\/profile-db";/);
        assert.match(content, /import \{ getCatalogSql \} from "@\/lib\/catalog-db";/);
        assert.match(content, /import \{ getEpisodeSql \} from "@\/lib\/episode-db";/);
        assert.doesNotMatch(
          content,
          /JOIN "catalog_anime"/,
          "tracking must hydrate CATALOG metadata separately from PROFILE rows",
        );
        assert.doesNotMatch(
          content,
          /getLegacyCoreSql/,
          "tracking privacy and user data must not fall back to legacy CORE",
        );
        assert.match(content, /getSocialSql/);
      }
      if (file === "src/lib/profile.functions.ts") {
        assert.doesNotMatch(
          content,
          /getLegacyCoreSql/,
          "profile social actions must not depend on legacy CORE",
        );
        assert.match(content, /getCore2Sql/);
        assert.doesNotMatch(
          content,
          /\bfrom\s+"user_block"/i,
          "profile privacy and block management must read SOCIAL block fences, never CORE user_block",
        );
      }
      if (file === "src/lib/notifications.functions.ts") {
        assert.doesNotMatch(
          content,
          /\bfrom\s+"user_block"/i,
          "notification actor filtering must use SOCIAL block fences",
        );
      }
      if (
        file === "src/routes/api/comments.ts" ||
        file === "src/routes/api/comments.like.ts" ||
        file === "src/lib/notification-create.server.ts"
      ) {
        assert.doesNotMatch(
          content,
          /\bfrom\s+"user_block"/i,
          "comments and notification creation must use SOCIAL block fences, not CORE user_block",
        );
        assert.match(
          content,
          /getSocialSql|social-queries/,
          "the module must explicitly use the SOCIAL database for block checks",
        );
      }
      if (file === "src/lib/social-mutations.ts") {
        assert.doesNotMatch(
          content,
          /getLegacyCoreSql/,
          "social mutations must resolve identities through CORE2, never legacy CORE",
        );
        assert.match(content, /getCore2Sql/);
        assert.doesNotMatch(
          content,
          /readLiveCoreBlockStatesCombined|readLiveCoreBlockState\(|assertNoLiveCoreBlockAndSyncFenceInTx|\bfrom\s+"user_block"/i,
          "social interaction authorization must use SOCIAL block fences",
        );
      }
      if (file === "src/lib/storage/blob-cleanup.server.ts") {
        assert.doesNotMatch(
          content,
          /\\bgetSql\\b|isLegacyCoreDisabled/,
          "blob cleanup must never connect to legacy CORE",
        );
        for (const source of [
          "getCore2Sql",
          "getHikariAdminSql",
          "getEpisodeSql",
          "getCommentsSql",
          "getProfileSql",
          "executeTursoCatalogPrimaryQuery",
          "executeTursoEpisodesQuery",
          "executeTursoEntitiesQuery",
          "executeTursoPublicReadQuery",
        ]) {
          assert.match(content, new RegExp(source), `blob cleanup precisa consultar ${source}`);
        }
        continue;
      }
      assert.equal(
        /await getSql()/.test(content),
        false,
        `${file} ainda possui await getSql() direto`,
      );
      assert.equal(
        /deps?.getSql ?? getSql/.test(content),
        false,
        `${file} ainda faz fallback para getSql quando deps.getSql não é fornecido`,
      );
    }
  });

  it("bloqueios ativos têm SOCIAL como fonte e o cron não executa mais reconciliação CORE -> SOCIAL", () => {
    const registry = readFileSync("src/lib/db-registry.ts", "utf8");
    assert.match(registry, /blocks:\s*"social"/);
    assert.match(
      registry,
      /SOCIAL_DATABASE_SPEC[\s\S]*?"social_block_fences"/,
      "SOCIAL precisa exigir social_block_fences no registry",
    );

    const cron = readFileSync("src/routes/api/cron.social-outbox.ts", "utf8");
    assert.doesNotMatch(
      cron,
      /processCoreBlockOutboxBatch|reconcileCoreBlockOutbox|recoverStaleCoreBlockOutboxLocks/,
      "o cron não pode mais reprocessar o antigo estado de bloqueios do CORE",
    );

    const socialMutations = readFileSync("src/lib/social-mutations.ts", "utf8");
    assert.doesNotMatch(
      socialMutations,
      /\bfrom\s+"user_block"|readLiveCoreBlockState|assertNoLiveCoreBlockAndSyncFenceInTx/i,
      "mutations sociais devem autorizar interações usando as cercas do SOCIAL",
    );

    const profile = readFileSync("src/lib/profile.functions.ts", "utf8");
    assert.doesNotMatch(
      profile,
      /\bfrom\s+"user_block"/i,
      "privacidade e gestão de bloqueios de perfil não podem consultar user_block no CORE",
    );

    const notifications = readFileSync("src/lib/notifications.functions.ts", "utf8");
    assert.doesNotMatch(
      notifications,
      /\bfrom\s+"user_block"/i,
      "notificações devem filtrar atores bloqueados usando SOCIAL",
    );
  });

  it("catálogo, calendário e episódios de hoje não dependem de getSql()", () => {
    for (const file of [
      "src/lib/core2-calendar.server.ts",
      "src/lib/core2-recent-episodes.server.ts",
      "src/lib/turso-public-read.server.ts",
      "src/lib/turso-catalog-read.server.ts",
    ]) {
      const content = readFileSync(file, "utf8");
      assert.equal(/getSql/.test(content), false, `${file} não deve importar getSql`);
    }
  });

  it("os 6 workflows que acessavam secrets.DATABASE_URL possuem bloqueio operacional antes de qualquer conexão", () => {
    const blockedWorkflows = [
      ".github/workflows/audit-neon-core-catalog-readonly.yml",
      ".github/workflows/backfill-profile-db.yml",
      ".github/workflows/migrate-comments-data-dry-run.yml",
      ".github/workflows/migrate-comments-data.yml",
      ".github/workflows/migrate-core-0053-0054.yml",
      ".github/workflows/migrate-core-0055.yml",
    ];
    for (const wf of blockedWorkflows) {
      const content = readFileSync(wf, "utf8");
      const guardIdx = content.indexOf("Bloqueio operacional — Neon CORE antigo desativado");
      const secretIdx = content.indexOf("secrets.DATABASE_URL");
      assert.ok(guardIdx > 0, `${wf} precisa conter o step de bloqueio operacional`);
      assert.ok(
        secretIdx === -1 || guardIdx < secretIdx,
        `${wf} deve bloquear antes de referenciar secrets.DATABASE_URL`,
      );
    }
  });

  it("scripts operacionais ligados a DATABASE_URL abortam imediatamente sem conectar", () => {
    const blockedScripts = [
      "scripts/audit-neon-core-catalog.mjs",
      "scripts/backfill-profile.mjs",
      "scripts/backfill-social.mjs",
      "scripts/migrate-comments-data.mjs",
      "scripts/migrate-core-to-core2.mjs",
      "scripts/migrate.mjs",
      "scripts/anilist-sync.mjs",
      "scripts/backfill-country-of-origin.mjs",
      "scripts/catalog-import.mjs",
    ];
    for (const script of blockedScripts) {
      const res = spawnSync(process.execPath, [script], {
        env: {
          ...process.env,
          DATABASE_URL: "postgresql://blocked.invalid:5432/hikari",
        },
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(res.status, 1, `${script} deveria sair com status 1`);
      assert.match(
        res.stderr,
        /BLOQUEADO:/,
        `${script} deveria registrar bloqueio explícito em stderr`,
      );
    }
  });
});
