
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";

const WORKFLOW_URL = new URL(
  "../.github/workflows/rebuild-calendar-core2.yml",
  import.meta.url,
);

function extractRunBlocks(yamlContent) {
  const lines = yamlContent.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const match = lines[i].match(/^(\s*)run:\s*\|\s*$/);
    if (!match) {
      i += 1;
      continue;
    }
    const baseIndent = match[1].length;
    const body = [];
    i += 1;
    while (
      i < lines.length &&
      (lines[i].trim() === "" || lines[i].match(/^ */)[0].length > baseIndent)
    ) {
      body.push(lines[i].slice(baseIndent + 2));
      i += 1;
    }
    blocks.push(body.join("\n"));
  }
  return blocks;
}

test("rebuild-calendar-core2.yml enforces read-only default and double confirmation", async () => {
  const content = await readFile(WORKFLOW_URL, "utf8");

  assert.match(content, /workflow_dispatch:/);
  assert.match(content, /mode:/);
  assert.match(content, /options:\s*\n\s*-\s*check\s*\n\s*-\s*apply/);
  assert.match(content, /default:\s*check/);
  assert.match(content, /confirm_apply:/);
  assert.match(content, /default:\s*""/);
  assert.match(content, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(content, /cancel-in-progress:\s*false/);

  assert.match(content, /"\$WORKFLOW_MODE"\s*!=\s*"apply"/);
  assert.match(content, /"\$CONFIRM_APPLY"\s*!=\s*"true"/);
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'check'/,
  );
  assert.match(
    content,
    /if:\s*needs\.validate-and-test\.result == 'success' && inputs\.mode == 'apply' && inputs\.confirm_apply == 'true'/,
  );
});

test("rebuild-calendar-core2.yml isolates DATABASE_URL_CORE_2 and excludes Upstash and other services", async () => {
  const content = await readFile(WORKFLOW_URL, "utf8");

  // Somente estas duas credenciais podem ser lidas de GitHub Secrets.
  const secretRefs = [...content.matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]);
  assert.ok(secretRefs.length > 0);
  assert.ok(
    secretRefs.every((name) =>
      name === "DATABASE_URL_CORE_2" || name === "CORE2_EXPECTED_HOST"
    ),
    `Unexpected secrets referenced: ${secretRefs.join(", ")}`,
  );

  // O endpoint esperado deve ser lido como Secret nos quatro pontos do workflow.
  assert.equal(
    (content.match(/\$\{\{\s*secrets\.CORE2_EXPECTED_HOST\s*\}\}/g) ?? []).length,
    4,
    "All four CORE2_EXPECTED_HOST mappings must read from GitHub Secrets",
  );

  // validate-and-test não pode receber nenhum secret.
  const validateSection = content.split("\n  check:")[0];
  assert.equal(validateSection.includes("secrets."), false);

  // Nenhum bloco env pode mapear Upstash, Turso, flags ou outros bancos.
  const envBlocks = [...content.matchAll(/env:\s*\n((?:\s+[A-Z0-9_]+:.*\n?)+)/g)].map(
    (m) => m[1],
  );
  assert.ok(envBlocks.length > 0);
  const combinedEnvYaml = envBlocks.join("\n");
  assert.equal(/UPSTASH_REDIS/i.test(combinedEnvYaml), false);
  assert.equal(/TURSO_/i.test(combinedEnvYaml), false);
  assert.equal(/CORE2_[A-Z_]*ENABLED/.test(combinedEnvYaml), false);
  assert.equal(
    /HIKARI_EPISODE_DATABASE_URL|DATABASE_URL_PROFILE|DATABASE_URL_SOCIAL|DATABASE_URL_COMMENTS/.test(
      combinedEnvYaml,
    ),
    false,
  );

  // DATABASE_URL deve vir exclusivamente de DATABASE_URL_CORE_2.
  const dbUrlMappings = [...combinedEnvYaml.matchAll(/^\s*DATABASE_URL:\s*(.+)$/gm)].map(
    (m) => m[1].trim(),
  );
  assert.deepEqual(dbUrlMappings, ["${{ secrets.DATABASE_URL_CORE_2 }}"]);
  assert.equal(/CORE2_[A-Z_]*ENABLED/.test(content), false);
});

test("rebuild-calendar-core2.yml runs exclusively anilist-sync --schedule in apply with strict guards", async () => {
  const content = await readFile(WORKFLOW_URL, "utf8");

  const syncCalls = content.match(/node scripts\/anilist-sync\.mjs[^\n]*/g) ?? [];
  assert.deepEqual(syncCalls, ["node scripts/anilist-sync.mjs --schedule"]);

  const checkSection = content.split("\n  check:")[1].split("\n  apply:")[0];
  assert.equal(checkSection.includes("anilist-sync.mjs"), false);

  assert.equal(content.includes("--full"), false);
  assert.equal(content.includes("--announcements"), false);
  assert.equal(content.includes("--incremental"), false);
  assert.equal(content.includes("--mode="), false);
  assert.equal(content.includes("migrate-core-to-core2"), false);
  assert.equal(content.includes("import-recent-episodes-to-core2"), false);
  assert.equal(content.includes("bootstrap-core2.mjs --apply"), false);

  assert.match(content, /validateCore2TargetEnv/);
  assert.match(content, /target\.isNeon/);
  assert.match(content, /target\.endpointId/);
  assert.match(content, /CORE2_EXPECTED_HOST/);
  assert.match(content, /EXPECTED_TARGET_HASH/);
  assert.match(content, /EXPECTED_HOST_HASH/);
  assert.match(content, /EXPECTED_ENDPOINT_HASH/);
  assert.match(content, /BEGIN READ ONLY/);
  assert.match(content, /current_database\(\)/);
  assert.match(content, /pg_is_in_recovery\(\)/);
  assert.match(content, /to_regclass\('public\.catalog_anime'\)/);
  assert.match(content, /0002_calendar_schedule\.sql/);
  assert.match(content, /catalog_airing_schedule/);
  assert.match(content, /catalog_weekly_recurrence/);
  assert.match(content, /admin_settings/);

  const postCheckSection = content.split("- name: Pós-verificação somente leitura do CORE 2")[1];
  assert.ok(postCheckSection, "postcheck step must exist");
  assert.match(postCheckSection, /validateCore2TargetEnv/);
  assert.match(postCheckSection, /current_database\(\)/);
  assert.match(postCheckSection, /pg_is_in_recovery\(\)/);
  assert.match(postCheckSection, /to_regclass\('public\.catalog_anime'\)/);
  assert.match(postCheckSection, /information_schema\.tables/);
  assert.match(postCheckSection, /CORE2_MIGRATIONS_TABLE/);
  assert.match(postCheckSection, /0002_calendar_schedule\.sql/);
  assert.match(postCheckSection, /EXPECTED_DATABASE/);
  assert.match(postCheckSection, /EXPECTED_HOST_HASH/);
  assert.match(postCheckSection, /EXPECTED_ENDPOINT_HASH/);
  assert.match(postCheckSection, /typeof rawSummary !== "string"/);
  assert.match(postCheckSection, /parsedSummary\.mode === "schedule"/);
  assert.match(postCheckSection, /parsedSummary\.completedAt/);
  assert.match(postCheckSection, /parsedSummary\.totalProcessed === 0/);
  assert.match(postCheckSection, /parsedSummary\.totalInserted === 0/);
  assert.match(postCheckSection, /parsedSummary\.totalUpdated === 0/);
  assert.match(postCheckSection, /Number\.isInteger\(parsedSummary\.importedSchedulesCount\)/);
  assert.match(postCheckSection, /Number\.isInteger\(parsedSummary\.scheduleDaysForward\)/);
  assert.match(postCheckSection, /anilist_sync_schedule_last_timestamp/);
  assert.match(postCheckSection, /anilist_sync_last_summary/);
  assert.match(postCheckSection, /anilist_sync_checkpoint/);
  assert.match(postCheckSection, /otherModeMarkersUnchanged/);
  assert.equal(postCheckSection.includes("?? 0"), false);

  assert.match(content, /unset "\$var"/);
});

test("rebuild-calendar-core2.yml has no tabs, no direct expression injection, and valid bash syntax", async () => {
  const content = await readFile(WORKFLOW_URL, "utf8");
  assert.equal(content.includes("\t"), false);

  const blocks = extractRunBlocks(content);
  assert.ok(blocks.length >= 6);

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    assert.equal(
      block.includes("${{"),
      false,
      `GitHub expression found directly in run block #${i + 1}`,
    );
    const bashCheck = spawnSync("bash", ["-n"], {
      input: block,
      encoding: "utf8",
    });
    assert.equal(
      bashCheck.status,
      0,
      `bash -n failed for run block #${i + 1}: ${bashCheck.stderr}`,
    );
  }

  const esmRegex = /node --input-type=module <<'EOF'\n([\s\S]*?)\n\s+EOF/g;
  let esmCount = 0;
  let match;
  while ((match = esmRegex.exec(content)) !== null) {
    esmCount += 1;
    const dedented = match[1]
      .split("\n")
      .map((line) => line.replace(/^          /, ""))
      .join("\n");
    const esmCheck = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: dedented,
      encoding: "utf8",
    });
    assert.equal(
      esmCheck.status,
      0,
      `node --check failed for embedded ESM block #${esmCount}: ${esmCheck.stderr}`,
    );
  }
  assert.equal(esmCount, 3);
});

test("anilist-sync.mjs --schedule summary format contract matches text JSON string with exact fields", async () => {
  const migrationSql = await readFile(
    new URL("../migrations/core2/0002_calendar_schedule.sql", import.meta.url),
    "utf8",
  );
  const syncSrc = await readFile(
    new URL("./anilist-sync.mjs", import.meta.url),
    "utf8",
  );

  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS "admin_settings"[\s\S]*?"value"\s+text\s+NOT NULL/i);
  assert.match(syncSrc, /const serialized = typeof value === "string" \? value : JSON\.stringify\(value\);/);
  assert.match(
    syncSrc,
    /upsertAdminSetting\("anilist_sync_last_summary",\s*\{\s*mode:\s*syncMode,\s*completedAt:\s*Date\.now\(\),\s*totalProcessed,\s*totalInserted,\s*totalUpdated,\s*importedSchedulesCount,\s*scheduleDaysForward,\s*\}\);/,
  );
  assert.match(
    syncSrc,
    /upsertAdminSetting\(\s*"anilist_sync_schedule_last_timestamp",\s*String\(floorTimestamp\)\s*\);/,
  );
});
