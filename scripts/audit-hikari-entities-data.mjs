#!/usr/bin/env node
import pg from "pg";
import { createClient } from "@libsql/client/web";

const TABLES = [
  "catalog_character", "catalog_studio", "catalog_company", "catalog_person",
  "anime_character", "character_voice_actor", "anime_studio", "anime_company", "anime_staff",
];
const MASTER_TABLES = ["catalog_anime", ...TABLES];
const RELATIONS = {
  anime_character: [["animeId", "catalog_anime", "id"], ["characterId", "catalog_character", "id"]],
  character_voice_actor: [["animeId", "catalog_anime", "id"], ["personId", "catalog_person", "id"]],
  anime_studio: [["animeId", "catalog_anime", "id"], ["studioId", "catalog_studio", "id"]],
  anime_company: [["animeId", "catalog_anime", "id"], ["companyId", "catalog_company", "id"]],
  anime_staff: [["animeId", "catalog_anime", "id"], ["personId", "catalog_person", "id"]],
};
const IDENTIFIERS = new Set([...MASTER_TABLES, "id", "animeId", "characterId", "personId", "studioId", "companyId", "kitsuId"]);
const ident = (value) => {
  if (!IDENTIFIERS.has(value)) throw new Error("Identificador SQL não permitido.");
  return '"' + value + '"';
};
function assertSelect(sql) {
  if (!/^\s*SELECT\b/i.test(sql) || /\b(INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|PRAGMA|ATTACH|DETACH|REPLACE)\b/i.test(sql) || /;\s*\S/.test(sql)) {
    throw new Error("Consulta não somente leitura bloqueada.");
  }
  return sql;
}
async function main() {
  const adminUrl = process.env.HIKARI_ADMIN_DATABASE_URL?.trim();
  const entitiesUrl = process.env.TURSO_ENTITIES_DATABASE_URL?.trim();
  const entitiesToken = process.env.TURSO_ENTITIES_AUTH_TOKEN?.trim();
  if (!adminUrl || !entitiesUrl || !entitiesToken) throw new Error("Secrets obrigatórios ausentes.");

  const pgPool = new pg.Pool({
    connectionString: adminUrl, max: 1, connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 5000, options: "-c default_transaction_read_only=on",
  });
  let pgClient;
  let turso;
  try {
    pgClient = await pgPool.connect();
    await pgClient.query("BEGIN READ ONLY");
    const readOnly = await pgClient.query("SELECT current_setting('transaction_read_only') AS mode");
    if (readOnly.rows[0]?.mode !== "on") throw new Error("HIKARI ADMIN não confirmou sessão read-only.");

    const parsed = new URL(entitiesUrl);
    const normalizedUrl = parsed.protocol === "libsql:" ? "https://" + entitiesUrl.slice("libsql://".length) : entitiesUrl;
    turso = createClient({ url: normalizedUrl, authToken: entitiesToken });
    const ping = await turso.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) throw new Error("hikari-entities indisponível.");

    const schemaResult = await pgClient.query(assertSelect(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1::text[]) ORDER BY table_name, ordinal_position"
    ), [MASTER_TABLES]);
    const sourceSchema = new Map();
    for (const row of schemaResult.rows) {
      if (!sourceSchema.has(row.table_name)) sourceSchema.set(row.table_name, new Set());
      sourceSchema.get(row.table_name).add(row.column_name);
    }
    const targetTablesResult = await turso.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
    const targetTables = new Set(targetTablesResult.rows.map((r) => String(r.name)));

    const report = {
      mode: "READ_ONLY",
      source: "HIKARI_ADMIN_DATABASE_URL",
      destination: "TURSO_ENTITIES_DATABASE_URL",
      writes: false,
      sourceTables: {},
      destinationTables: {},
      integrity: {},
      kitsuCoverage: null,
      missingSourceTables: [],
      missingDestinationTables: [],
    };

    for (const table of MASTER_TABLES) {
      const exists = sourceSchema.has(table);
      if (!exists) {
        report.sourceTables[table] = { exists: false, rows: null };
        if (TABLES.includes(table)) report.missingSourceTables.push(table);
        continue;
      }
      const count = await pgClient.query(assertSelect(
        `SELECT COUNT(*)::text AS rows FROM public.${ident(table)}`
      ));
      report.sourceTables[table] = { exists: true, rows: Number(count.rows[0].rows) };
    }

    for (const table of TABLES) {
      if (!targetTables.has(table)) {
        report.destinationTables[table] = { exists: false, rows: null };
        report.missingDestinationTables.push(table);
      } else {
        const count = await turso.execute(`SELECT COUNT(*) AS rows FROM "${table}"`);
        report.destinationTables[table] = { exists: true, rows: Number(count.rows[0].rows) };
      }
    }

    for (const [table, relations] of Object.entries(RELATIONS)) {
      if (!sourceSchema.has(table)) continue;
      report.integrity[table] = {};
      for (const [column, parent, parentColumn] of relations) {
        if (!sourceSchema.has(parent) || !sourceSchema.get(table).has(column) || !sourceSchema.get(parent).has(parentColumn)) {
          report.integrity[table][column] = { checked: false, reason: "tabela_ou_coluna_ausente" };
          continue;
        }
        const q = await pgClient.query(assertSelect(
          `SELECT COUNT(*)::text AS orphan_rows FROM public.${ident(table)} child WHERE child.${ident(column)} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.${ident(parent)} parent WHERE parent.${ident(parentColumn)} = child.${ident(column)})`
        ));
        report.integrity[table][column] = { checked: true, orphanRows: Number(q.rows[0].orphan_rows) };
      }
    }

    if (sourceSchema.has("catalog_anime") && sourceSchema.get("catalog_anime").has("kitsuId")) {
      const coverage = await pgClient.query(assertSelect(
        'SELECT COUNT(*)::text AS total, COUNT("kitsuId")::text AS with_kitsu_id, COUNT(*) FILTER (WHERE "kitsuId" IS NULL)::text AS without_kitsu_id FROM public."catalog_anime"'
      ));
      report.kitsuCoverage = {
        animeRows: Number(coverage.rows[0].total),
        withKitsuId: Number(coverage.rows[0].with_kitsu_id),
        withoutKitsuId: Number(coverage.rows[0].without_kitsu_id),
        note: "Cobertura de identificadores apenas; não consulta nem importa dados da API Kitsu.",
      };
    }

    console.log("[hikari-entities-data-audit] " + JSON.stringify(report, null, 2));
    const broken = report.missingSourceTables.length || report.missingDestinationTables.length ||
      Object.values(report.integrity).some((tables) => Object.values(tables).some((item) => item.checked && item.orphanRows > 0));
    if (broken) process.exitCode = 1;
  } finally {
    try { await pgClient?.query("ROLLBACK"); } catch {}
    pgClient?.release();
    await pgPool.end();
    await turso?.close();
  }
}
main().catch((error) => {
  console.error("[hikari-entities-data-audit] falha; detalhes sensíveis omitidos:", error instanceof Error ? error.message : "erro desconhecido");
  process.exitCode = 1;
});
