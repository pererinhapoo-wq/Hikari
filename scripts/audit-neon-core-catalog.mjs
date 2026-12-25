#!/usr/bin/env node
import pg from "pg";
import { writeFile } from "node:fs/promises";

const CORE_TABLES = [
  "catalog_anime", "catalog_season", "catalog_episode", "episode_sources",
  "catalog_anime_id_alias", "anime_alias", "catalog_anime_recent_badges",
  "catalog_airing_schedule", "catalog_weekly_recurrence", "admin_settings",
  "catalog_character", "catalog_studio", "catalog_company", "catalog_person",
  "anime_character", "character_voice_actor", "anime_studio", "anime_company", "anime_staff",
];
const ENTITY_TABLES = [
  "catalog_character", "catalog_studio", "catalog_company", "catalog_person",
  "anime_character", "character_voice_actor", "anime_studio", "anime_company", "anime_staff",
];
const RELATION_TABLES = {
  anime_character: [["animeId", "catalog_anime", "id"], ["characterId", "catalog_character", "id"]],
  character_voice_actor: [["animeId", "catalog_anime", "id"], ["characterId", "catalog_character", "id"], ["personId", "catalog_person", "id"]],
  anime_studio: [["animeId", "catalog_anime", "id"], ["studioId", "catalog_studio", "id"]],
  anime_company: [["animeId", "catalog_anime", "id"], ["companyId", "catalog_company", "id"]],
  anime_staff: [["animeId", "catalog_anime", "id"], ["personId", "catalog_person", "id"]],
};
const SAFE_TABLES = new Set([
  ...CORE_TABLES, "profile", "admin_settings", "catalog_anime_recent_badges",
]);
const SAFE_COLUMNS = new Set([
  "id", "title", "anilistId", "malId", "kitsuId", "archived_at", "published",
  "animeId", "seasonNumber", "number", "audio", "old_id", "current_id",
  "anime_id", "alias", "alias_norm", "show_in_recent", "episode_id",
  "characterId", "personId", "studioId", "companyId", "role", "language",
  "key", "value", "createdAt", "updatedAt",
]);

function ident(value) {
  if (!SAFE_TABLES.has(value) && !SAFE_COLUMNS.has(value)) throw new Error("Identifier not allowlisted");
  return '"' + value.replaceAll('"', '""') + '"';
}
function countNumber(value) { return Number(value ?? 0); }
function addIssue(report, message) { report.issues.push(message); }

async function connectReadOnly(envName, label) {
  const connectionString = process.env[envName]?.trim();
  if (!connectionString) throw new Error("Secret ausente: " + envName);
  const pool = new pg.Pool({
    connectionString, max: 1, connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 5000, options: "-c default_transaction_read_only=on",
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    const mode = await client.query("SELECT current_setting('transaction_read_only') AS mode");
    if (mode.rows[0]?.mode !== "on") throw new Error("Sessão não confirmou read-only: " + label);
    return {
      label,
      client,
      async query(sql, params = []) {
        if (!/^\s*SELECT\b/i.test(sql) || /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|CALL|COPY|VACUUM|ANALYZE)\b/i.test(sql) || /;\s*\S/.test(sql)) {
          throw new Error("Consulta bloqueada pelo guard read-only");
        }
        return (await client.query(sql, params)).rows;
      },
      async close() {
        try { await client.query("ROLLBACK"); } catch {}
        client.release();
        await pool.end();
      },
    };
  } catch (error) {
    client.release();
    await pool.end().catch(() => {});
    throw error;
  }
}

async function getSchema(db) {
  const rows = await db.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position",
  );
  const schema = new Map();
  for (const row of rows) {
    if (!schema.has(row.table_name)) schema.set(row.table_name, new Set());
    schema.get(row.table_name).add(row.column_name);
  }
  return schema;
}
async function countTable(db, schema, table, extra = "") {
  if (!schema.has(table)) return null;
  const rows = await db.query("SELECT COUNT(*)::text AS total" + extra + " FROM public." + ident(table));
  return Object.fromEntries(Object.entries(rows[0] ?? {}).map(([k, v]) => [k, countNumber(v)]));
}
async function getRows(db, schema, table, columns) {
  if (!schema.has(table)) return null;
  const available = schema.get(table);
  const selected = columns.filter((column) => available.has(column));
  if (!selected.length) return [];
  return db.query("SELECT " + selected.map(ident).join(", ") + " FROM public." + ident(table));
}
function compareIdLists(sourceRows, destRows) {
  const source = new Set(sourceRows.map((r) => String(r.id)));
  const dest = new Set(destRows.map((r) => String(r.id)));
  let common = 0;
  for (const id of source) if (dest.has(id)) common++;
  return {
    sourceUniqueIds: source.size, destinationUniqueIds: dest.size, matchingIds: common,
    missingInDestination: source.size - common, destinationOnly: dest.size - common,
  };
}
function externalKeyConflicts(sourceRows, destRows, key) {
  const byKey = new Map();
  for (const row of destRows) {
    const value = row[key];
    if (value !== null && value !== undefined) byKey.set(String(value), String(row.id));
  }
  const conflicts = [];
  for (const row of sourceRows) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    const destId = byKey.get(String(value));
    if (destId && destId !== String(row.id)) conflicts.push({ externalId: value, sourceId: String(row.id), destinationId: destId });
  }
  return { conflictCount: conflicts.length, examples: conflicts.slice(0, 20) };
}
function naturalEpisodeConflicts(sourceRows, destRows) {
  const key = (r) => [r.animeId, r.seasonNumber, r.number].map((v) => v == null ? "" : String(v)).join("|");
  const dest = new Map();
  for (const row of destRows) dest.set(key(row), String(row.id));
  const conflicts = [];
  for (const row of sourceRows) {
    const destinationId = dest.get(key(row));
    if (destinationId && destinationId !== String(row.id)) {
      conflicts.push({ animeId: row.animeId, seasonNumber: row.seasonNumber, number: row.number, sourceId: String(row.id), destinationId });
    }
  }
  return { conflictCount: conflicts.length, examples: conflicts.slice(0, 20) };
}
function inspectAliasGraph(rows) {
  const next = new Map(rows.filter((r) => r.current_id).map((r) => [String(r.old_id), String(r.current_id)]));
  const selfReferences = [...next].filter(([from, to]) => from === to).map(([id]) => id);
  const cycles = [];
  const globallyDone = new Set();
  for (const start of next.keys()) {
    if (globallyDone.has(start)) continue;
    const path = [];
    const index = new Map();
    let cursor = start;
    while (next.has(cursor) && !globallyDone.has(cursor)) {
      if (index.has(cursor)) {
        cycles.push(path.slice(index.get(cursor)));
        break;
      }
      index.set(cursor, path.length);
      path.push(cursor);
      cursor = next.get(cursor);
    }
    for (const id of path) globallyDone.add(id);
  }
  return { aliasRows: rows.length, selfReferenceCount: selfReferences.length, selfReferenceExamples: selfReferences.slice(0, 20), cycleCount: cycles.length, cycleExamples: cycles.slice(0, 10) };
}
async function orphanCount(db, schema, table, childColumn, parentTable, parentColumn) {
  if (!schema.has(table) || !schema.has(parentTable) || !schema.get(table).has(childColumn) || !schema.get(parentTable).has(parentColumn)) return { status: "not_checked_missing_table_or_column" };
  const rows = await db.query(
    "SELECT COUNT(*)::text AS total FROM public." + ident(table) + " c WHERE NOT EXISTS (SELECT 1 FROM public." + ident(parentTable) + " p WHERE p." + ident(parentColumn) + " = c." + ident(childColumn) + ")",
  );
  return { orphanRows: countNumber(rows[0]?.total) };
}

async function auditDatabase(envName, label, tableNames) {
  const db = await connectReadOnly(envName, label);
  try {
    const schema = await getSchema(db);
    const tables = {};
    for (const table of tableNames) {
      if (!schema.has(table)) {
        tables[table] = { exists: false, rows: null };
        continue;
      }
      const extras = table === "catalog_anime" && schema.get(table).has("archived_at")
        ? ', COUNT(*) FILTER (WHERE "archived_at" IS NULL)::text AS active'
        : table === "catalog_episode" && schema.get(table).has("published")
          ? ', COUNT(*) FILTER (WHERE "published" IS TRUE)::text AS published, COUNT(*) FILTER (WHERE "published" IS NOT TRUE)::text AS unpublished'
          : "";
      tables[table] = { exists: true, ...(await countTable(db, schema, table, extras)) };
    }
    return { db, schema, tables };
  } catch (error) {
    await db.close();
    throw error;
  }
}

async function main() {
  console.error("[audit-neon-core-catalog] BLOQUEADO: O banco Neon CORE antigo (DATABASE_URL) foi desativado operacionalmente. Nenhuma conexão, consulta, migration, backfill ou sincronização é permitida.");
  process.exitCode = 1;
  return;
  const report = {
    generatedAt: new Date().toISOString(),
    mode: "READ ONLY — BEGIN READ ONLY em cada sessão PostgreSQL",
    source: "Neon CORE antigo (DATABASE_URL)",
    destinations: ["HIKARI ADMIN", "HIKARI EPISODE STORAGE", "HIKARI CORE 2"],
    counts: {}, comparisons: {}, integrity: {}, issues: [],
    safety: {
      writesExecuted: false, migrationsExecuted: false, dataCopied: false,
      secretsPrinted: false, tursoAccessed: false,
    },
  };
  const opened = [];
  try {
    const core = await auditDatabase("DATABASE_URL", "Neon CORE antigo", CORE_TABLES);
    opened.push(core.db);
    report.counts.core = core.tables;
    const admin = await auditDatabase("HIKARI_ADMIN_DATABASE_URL", "HIKARI ADMIN", CORE_TABLES);
    opened.push(admin.db);
    report.counts.admin = admin.tables;
    const episodes = await auditDatabase("HIKARI_EPISODE_DATABASE_URL", "HIKARI EPISODE STORAGE", ["catalog_anime", "catalog_episode"]);
    opened.push(episodes.db);
    report.counts.episodeStorage = episodes.tables;
    const core2 = await auditDatabase("DATABASE_URL_CORE_2", "HIKARI CORE 2", ["catalog_airing_schedule", "catalog_weekly_recurrence", "catalog_episode", "admin_settings"]);
    opened.push(core2.db);
    report.counts.core2 = core2.tables;

    const animeSource = await getRows(core.db, core.schema, "catalog_anime", ["id", "anilistId", "malId", "kitsuId"]);
    const animeAdmin = await getRows(admin.db, admin.schema, "catalog_anime", ["id", "anilistId", "malId", "kitsuId"]);
    if (animeSource && animeAdmin) {
      report.comparisons.catalogAnime = {
        ids: compareIdLists(animeSource, animeAdmin),
        externalKeyCollisions: {
          anilistId: externalKeyConflicts(animeSource, animeAdmin, "anilistId"),
          malId: externalKeyConflicts(animeSource, animeAdmin, "malId"),
          kitsuId: externalKeyConflicts(animeSource, animeAdmin, "kitsuId"),
        },
      };
    } else addIssue(report, "catalog_anime ausente na origem ou no HIKARI ADMIN; comparação ignorada.");

    const episodeSource = await getRows(core.db, core.schema, "catalog_episode", ["id", "animeId", "seasonNumber", "number", "audio", "published"]);
    const episodeAdmin = await getRows(admin.db, admin.schema, "catalog_episode", ["id", "animeId", "seasonNumber", "number", "audio", "published"]);
    if (episodeSource && episodeAdmin) {
      report.comparisons.catalogEpisode = {
        ids: compareIdLists(episodeSource, episodeAdmin),
        naturalKeyCollisions: naturalEpisodeConflicts(episodeSource, episodeAdmin),
        sourcePublished: episodeSource.filter((r) => r.published === true).length,
        sourceUnpublished: episodeSource.filter((r) => r.published !== true).length,
        destinationPublished: episodeAdmin.filter((r) => r.published === true).length,
        destinationUnpublished: episodeAdmin.filter((r) => r.published !== true).length,
      };
    } else addIssue(report, "catalog_episode ausente na origem ou no HIKARI ADMIN; comparação ignorada.");

    for (const table of ["catalog_season", "episode_sources", "catalog_anime_id_alias", "anime_alias", ...ENTITY_TABLES]) {
      const sourceRows = await getRows(core.db, core.schema, table, ["id", "animeId", "seasonNumber", "number", "episode_id", "old_id", "current_id", "anime_id", "alias_norm", "characterId", "personId", "studioId", "companyId", "role", "language"]);
      const destRows = await getRows(admin.db, admin.schema, table, ["id", "animeId", "seasonNumber", "number", "episode_id", "old_id", "current_id", "anime_id", "alias_norm", "characterId", "personId", "studioId", "companyId", "role", "language"]);
      if (!sourceRows) {
        report.comparisons[table] = { sourceTableMissing: true };
      } else if (!destRows) {
        report.comparisons[table] = { destinationTableMissing: true, sourceRows: sourceRows.length };
      } else if (sourceRows.every((r) => r.id !== undefined) && destRows.every((r) => r.id !== undefined)) {
        report.comparisons[table] = { ids: compareIdLists(sourceRows, destRows) };
      } else {
        report.comparisons[table] = { sourceRows: sourceRows.length, destinationRows: destRows.length, note: "Tabela relacional sem coluna id; requer reconciliação por chave composta." };
      }
    }

    const aliases = await getRows(core.db, core.schema, "catalog_anime_id_alias", ["old_id", "current_id"]);
    if (aliases) report.integrity.aliasGraph = inspectAliasGraph(aliases);
    const searchAliases = await getRows(core.db, core.schema, "anime_alias", ["anime_id", "alias_norm"]);
    const badgeSettings = core.schema.has("admin_settings")
      ? await core.db.query('SELECT "key" FROM public."admin_settings" WHERE "key" LIKE $1', ["anime_recent_badges:%"])
      : null;
    report.integrity.legacyBadgeSettings = { tableExists: core.schema.has("admin_settings"), matchingKeys: badgeSettings?.length ?? null };
    if (aliases && animeSource) {
      const animeIds = new Set(animeSource.map((r) => String(r.id)));
      const aliasIds = new Set(aliases.map((r) => String(r.old_id)));
      report.integrity.aliasTargetsUnresolved = aliases.filter((r) => r.current_id && !animeIds.has(String(r.current_id)) && !aliasIds.has(String(r.current_id))).length;
    }
    if (searchAliases && animeSource) {
      const animeIds = new Set(animeSource.map((r) => String(r.id)));
      report.integrity.animeAliasOrphans = searchAliases.filter((r) => !animeIds.has(String(r.anime_id))).length;
    }

    if (core.schema.has("character_voice_actor") && core.schema.has("anime_character")) {
      const rows = await core.db.query('SELECT COUNT(*)::text AS total FROM public."character_voice_actor" v WHERE NOT EXISTS (SELECT 1 FROM public."anime_character" ac WHERE ac."animeId" = v."animeId" AND ac."characterId" = v."characterId")');
      report.integrity.characterVoiceActorAnimeCharacter = { orphanRows: countNumber(rows[0]?.total) };
    }
    for (const [table, relations] of Object.entries(RELATION_TABLES)) {
      report.integrity[table] = {};
      for (const [column, parent, parentColumn] of relations) {
        report.integrity[table][column] = await orphanCount(core.db, core.schema, table, column, parent, parentColumn);
      }
    }
    if (core.schema.has("episode_sources")) {
      report.integrity.episodeSourcesEpisode = await orphanCount(core.db, core.schema, "episode_sources", "episode_id", "catalog_episode", "id");
    }
    if (core.schema.has("catalog_episode")) {
      report.integrity.episodeAnime = await orphanCount(core.db, core.schema, "catalog_episode", "animeId", "catalog_anime", "id");
      if (core.schema.has("catalog_season") && core.schema.get("catalog_episode").has("animeId") && core.schema.get("catalog_episode").has("seasonNumber") && core.schema.get("catalog_season").has("animeId") && core.schema.get("catalog_season").has("number")) {
        const rows = await core.db.query('SELECT COUNT(*)::text AS total FROM public."catalog_episode" e WHERE NOT EXISTS (SELECT 1 FROM public."catalog_season" s WHERE s."animeId" = e."animeId" AND s."number" = e."seasonNumber")');
        report.integrity.episodeSeason = { orphanRows: countNumber(rows[0]?.total) };
      } else report.integrity.episodeSeason = { status: "not_checked_missing_table_or_column" };
    }
    if (core.schema.has("catalog_season")) {
      report.integrity.seasonAnime = await orphanCount(core.db, core.schema, "catalog_season", "animeId", "catalog_anime", "id");
    }
    report.integrity.catalogEntities = Object.fromEntries(ENTITY_TABLES.map((table) => [table, {
      sourceExists: core.schema.has(table), destinationExists: admin.schema.has(table),
    }]));

    const episodeStorageRows = await getRows(episodes.db, episodes.schema, "catalog_episode", ["id", "hikari_player_episode_id", "thumbnail"]);
    if (episodeStorageRows && episodeAdmin) {
      const adminById = new Map(episodeAdmin.map((r) => [String(r.id), r]));
      report.comparisons.episodeStorageMetadata = {
        episodeStorageRows: episodeStorageRows.length,
        idsNotInAdmin: episodeStorageRows.filter((r) => !adminById.has(String(r.id))).length,
        playerIdsFilled: episodeStorageRows.filter((r) => Boolean(r.hikari_player_episode_id)).length,
        thumbnailsFilled: episodeStorageRows.filter((r) => Boolean(r.thumbnail)).length,
      };
    }

    const scheduleRows = await getRows(core.db, core.schema, "catalog_airing_schedule", ["id", "anilistId", "episode"]);
    const core2ScheduleRows = await getRows(core2.db, core2.schema, "catalog_airing_schedule", ["id", "anilistId", "episode"]);
    report.comparisons.calendar = {
      sourceRows: scheduleRows?.length ?? null,
      core2Rows: core2ScheduleRows?.length ?? null,
      sourceTableExists: Boolean(scheduleRows),
      destinationTableExists: Boolean(core2ScheduleRows),
    };

    const outputPath = process.env.GITHUB_OUTPUT_FILE || "hikari-neon-core-comparison.json";
    await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    console.log("Auditoria concluída. Relatório JSON salvo como artefato; nenhuma credencial foi exibida.");
    console.log(JSON.stringify({
      sourceCatalogAnime: report.counts.core.catalog_anime,
      adminCatalogAnime: report.counts.admin.catalog_anime,
      catalogAnimeComparison: report.comparisons.catalogAnime?.ids ?? null,
      catalogEpisodeComparison: report.comparisons.catalogEpisode?.ids ?? null,
      legacyBadgeSettings: report.integrity.legacyBadgeSettings,
      entityTablesMissingInAdmin: ENTITY_TABLES.filter((t) => !admin.schema.has(t)),
      issues: report.issues,
      reportFile: outputPath,
    }, null, 2));
  } catch (error) {
    addIssue(report, "Auditoria incompleta: " + String(error?.message || "erro não detalhado").replace(/postgres(?:ql)?:\/\/\S+/gi, "postgres://[oculto]"));
    const outputPath = process.env.GITHUB_OUTPUT_FILE || "hikari-neon-core-comparison.json";
    await writeFile(outputPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 }).catch(() => {});
    console.error("Auditoria incompleta. Verifique se os GitHub Secrets necessários existem; valores não são exibidos.");
    console.error(report.issues[0]);
    process.exitCode = 1;
  } finally {
    for (const db of opened.reverse()) await db.close();
  }
}

main().catch(() => {
  console.error("Falha inesperada na auditoria; detalhes omitidos para proteger credenciais.");
  process.exitCode = 1;
});
