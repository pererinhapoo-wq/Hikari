import { createClient as createLibsqlClient } from "@libsql/client/web";
import { Pool } from "pg";

export const ADMIN_TABLES = [
  { name: "admin_settings", key: "key" },
  { name: "feedback", key: "id" },
  { name: "profile_report", key: "id" },
  { name: "episode_report", key: "id" },
  { name: "catalog_airing_schedule", key: "id" },
  { name: "catalog_weekly_recurrence", key: "id" },
  { name: "catalog_anime_id_alias", key: "old_id" },
];

export const CATALOG_TABLES = [
  "catalog_anime",
  "catalog_season",
  "catalog_episode",
  "episode_sources",
  "catalog_anime_id_alias",
  "anime_alias",
];

const POSTGRES_TABLES = new Set([
  ...ADMIN_TABLES.map(({ name }) => name),
  ...CATALOG_TABLES,
  "user",
]);

const POSTGRES_COLUMNS = new Set([
  "id",
  "key",
  "old_id",
  "current_id",
  "user_id",
  "animeId",
  "anime_id",
  "episode_id",
  "internalAnimeId",
  "episodeId",
  "cover",
  "banner",
  "thumbnail",
]);

const ORPHAN_RELATIONS = [
  { table: "feedback", column: "user_id", target: "user", targetColumn: "id" },
  {
    table: "catalog_season",
    column: "animeId",
    target: "catalog_anime",
    targetColumn: "id",
  },
  {
    table: "catalog_episode",
    column: "animeId",
    target: "catalog_anime",
    targetColumn: "id",
  },
  {
    table: "episode_sources",
    column: "episode_id",
    target: "catalog_episode",
    targetColumn: "id",
  },
  {
    table: "catalog_airing_schedule",
    column: "animeId",
    target: "catalog_anime",
    targetColumn: "id",
  },
  {
    table: "catalog_weekly_recurrence",
    column: "animeId",
    target: "catalog_anime",
    targetColumn: "id",
  },
  {
    table: "catalog_anime_id_alias",
    column: "current_id",
    target: "catalog_anime",
    targetColumn: "id",
  },
  {
    table: "anime_alias",
    column: "anime_id",
    target: "catalog_anime",
    targetColumn: "id",
  },
];

export function assertReadOnlyQuery(sql) {
  if (
    typeof sql !== "string" ||
    !/^\s*SELECT\b/i.test(sql) ||
    /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|CALL|COPY|VACUUM|ANALYZE)\b/i.test(
      sql,
    ) ||
    /;\s*\S/.test(sql)
  ) {
    throw new Error("Blocked non-read-only or multi-statement SQL.");
  }
  return sql;
}

function quoteName(name, allowlist) {
  if (!allowlist.has(name)) {
    throw new Error("Blocked identifier outside the audit allowlist.");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

async function queryPostgres(client, sql, params = []) {
  return client.query(assertReadOnlyQuery(sql), params);
}

async function queryTurso(client, sql, args = []) {
  return client.execute({ sql: assertReadOnlyQuery(sql), args });
}

function stringifyCount(value) {
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

function formatCount(value) {
  return value === null || value === undefined ? "indisponível" : String(value);
}

function newDatabaseReport(label, secretName) {
  return {
    database: label,
    secret: secretName,
    connectivity: "não verificada",
    tables: {},
    errors: [],
  };
}

function logDatabaseReport(report) {
  console.log(`\n### ${report.database}`);
  console.log(`Conectividade: ${report.connectivity}`);
  if (report.tables && Object.keys(report.tables).length > 0) {
    for (const [table, result] of Object.entries(report.tables)) {
      const detail =
        result.status === "ok"
          ? `${result.count} linhas`
          : result.status === "missing"
            ? "tabela ausente"
            : "consulta falhou (detalhes omitidos)";
      console.log(`- ${table}: ${detail}`);
    }
  }
  for (const error of report.errors) console.log(`- Aviso: ${error}`);
}

async function connectPostgres(label, secretName, connectionString) {
  const report = newDatabaseReport(label, secretName);
  if (!connectionString?.trim()) {
    report.connectivity = "indisponível: secret ausente";
    report.errors.push(`Configure o secret ${secretName}.`);
    return { report, client: null };
  }

  let client;
  try {
    client = new Pool({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 8_000,
      idleTimeoutMillis: 5_000,
      options: "-c default_transaction_read_only=on",
    });
    await queryPostgres(client, "SELECT 1 AS connected");
    report.connectivity = "conectado (sessão read-only)";
    return { report, client };
  } catch {
    report.connectivity = "falha de conexão ou sonda (detalhes omitidos)";
    report.errors.push("Consultas deste banco foram ignoradas.");
    if (client) await client.end().catch(() => {});
    return { report, client: null };
  }
}

async function connectTurso(url, authToken) {
  const report = newDatabaseReport(
    "Turso hikari-catalog",
    "TURSO_CATALOG_DATABASE_URL + TURSO_CATALOG_AUTH_TOKEN",
  );
  if (!url?.trim() || !authToken?.trim()) {
    report.connectivity = "indisponível: secret ausente";
    report.errors.push(
      "Configure TURSO_CATALOG_DATABASE_URL e TURSO_CATALOG_AUTH_TOKEN.",
    );
    return { report, client: null };
  }

  let client;
  try {
    client = createLibsqlClient({ url, authToken });
    await queryTurso(client, "SELECT 1 AS connected");
    report.connectivity = "conectado";
    return { report, client };
  } catch {
    report.connectivity = "falha de conexão ou sonda (detalhes omitidos)";
    report.errors.push("Consultas deste banco foram ignoradas.");
    if (client) await Promise.resolve(client.close()).catch(() => {});
    return { report, client: null };
  }
}

async function postgresSchema(client) {
  const [tableResult, columnResult] = await Promise.all([
    queryPostgres(
      client,
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_type = 'BASE TABLE'
         AND table_name = ANY($1::text[])`,
      [[...POSTGRES_TABLES]],
    ),
    queryPostgres(
      client,
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[])`,
      [[...POSTGRES_TABLES]],
    ),
  ]);
  return {
    tables: new Set(tableResult.rows.map((row) => row.table_name)),
    columns: new Map(),
    columnRows: columnResult.rows,
  };
}

function buildColumnMap(schema) {
  for (const row of schema.columnRows) {
    if (!schema.columns.has(row.table_name)) {
      schema.columns.set(row.table_name, new Set());
    }
    schema.columns.get(row.table_name).add(row.column_name);
  }
  return schema;
}

async function countPostgresTable(client, tableName) {
  const table = quoteName(tableName, POSTGRES_TABLES);
  const result = await queryPostgres(
    client,
    `SELECT COUNT(*)::text AS count FROM ${table}`,
  );
  return stringifyCount(result.rows[0]?.count);
}

async function countTursoTable(client, tableName) {
  if (!CATALOG_TABLES.includes(tableName)) {
    throw new Error("Blocked table outside the catalog allowlist.");
  }
  const table = quoteName(tableName, new Set(CATALOG_TABLES));
  const result = await queryTurso(
    client,
    `SELECT COUNT(*) AS count FROM ${table}`,
  );
  return stringifyCount(result.rows[0]?.count);
}

async function reportPostgresTables(report, client, tableNames) {
  try {
    const schema = buildColumnMap(await postgresSchema(client));
    report.schema = schema;
    for (const tableName of tableNames) {
      if (!schema.tables.has(tableName)) {
        report.tables[tableName] = { status: "missing", count: null };
        continue;
      }
      try {
        report.tables[tableName] = {
          status: "ok",
          count: await countPostgresTable(client, tableName),
        };
      } catch {
        report.tables[tableName] = { status: "error", count: null };
      }
    }
  } catch {
    report.errors.push("Não foi possível consultar metadados/tabelas.");
  }
}

async function reportTursoTables(report, client) {
  try {
    const result = await queryTurso(
      client,
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${CATALOG_TABLES.map((name) => `'${name}'`).join(", ")})`,
    );
    const tables = new Set(result.rows.map((row) => row.name));
    for (const tableName of CATALOG_TABLES) {
      if (!tables.has(tableName)) {
        report.tables[tableName] = { status: "missing", count: null };
        continue;
      }
      try {
        report.tables[tableName] = {
          status: "ok",
          count: await countTursoTable(client, tableName),
        };
      } catch {
        report.tables[tableName] = { status: "error", count: null };
      }
    }
  } catch {
    report.errors.push("Não foi possível consultar tabelas/contagens.");
  }
}

async function tableKeys(client, table, key, count) {
  const quotedTable = quoteName(table, POSTGRES_TABLES);
  const quotedKey = quoteName(key, POSTGRES_COLUMNS);
  const keys = new Set();
  const batchSize = 1_000;
  let cursor = "";

  while (keys.size < count) {
    const result = await queryPostgres(
      client,
      `SELECT ${quotedKey}::text AS audit_key
       FROM ${quotedTable}
       WHERE ${quotedKey}::text > $1
       ORDER BY ${quotedKey}::text
       LIMIT $2`,
      [cursor, batchSize],
    );
    if (result.rows.length === 0) break;
    for (const row of result.rows) {
      keys.add(row.audit_key);
      cursor = row.audit_key;
    }
  }
  return keys;
}

async function reportAdminKeyOverlaps(source, destination) {
  console.log("\n### Conflitos potenciais de chaves Admin (interseção origem/destino)");
  if (!source.client || !destination.client || !source.report.schema || !destination.report.schema) {
    console.log("Não avaliados: ambas as conexões e schemas precisam estar disponíveis.");
    return;
  }

  let incomplete = false;
  for (const { name, key } of ADMIN_TABLES) {
    const srcTable = source.report.schema.tables.has(name);
    const dstTable = destination.report.schema.tables.has(name);
    const srcColumn = source.report.schema.columns.get(name)?.has(key);
    const dstColumn = destination.report.schema.columns.get(name)?.has(key);
    if (!srcTable || !dstTable || !srcColumn || !dstColumn) {
      console.log(`- ${name}.${key}: não avaliável (tabela/coluna ausente).`);
      incomplete = true;
      continue;
    }
    if (
      source.report.tables[name]?.status !== "ok" ||
      destination.report.tables[name]?.status !== "ok"
    ) {
      console.log(`- ${name}.${key}: não avaliável (contagem indisponível).`);
      incomplete = true;
      continue;
    }
    try {
      const sourceCount = source.report.tables[name].count;
      const destinationCount = destination.report.tables[name].count;
      const [sourceKeys, destinationKeys] = await Promise.all([
        tableKeys(source.client, name, key, sourceCount),
        tableKeys(destination.client, name, key, destinationCount),
      ]);
      let overlap = 0;
      for (const keyValue of sourceKeys) {
        if (destinationKeys.has(keyValue)) overlap += 1;
      }
      console.log(`- ${name}.${key}: ${overlap} chave(s) presente(s) em ambos os bancos.`);
    } catch {
      incomplete = true;
      console.log(`- ${name}.${key}: consulta falhou (detalhes omitidos).`);
    }
  }
  if (incomplete) {
    source.report.errors.push("Comparações de chaves Admin incompletas.");
    console.log("Algumas comparações de chaves ficaram incompletas.");
  }
}

async function reportPostgresOrphans(report, client) {
  const schema = report.schema;
  if (!schema) return;
  console.log(`\n### Registros órfãos em ${report.database}`);
  for (const relation of ORPHAN_RELATIONS) {
    const sourceColumns = schema.columns.get(relation.table);
    const targetColumns = schema.columns.get(relation.target);
    if (
      !schema.tables.has(relation.table) ||
      !schema.tables.has(relation.target) ||
      !sourceColumns?.has(relation.column) ||
      !targetColumns?.has(relation.targetColumn)
    ) {
      continue;
    }
    try {
      const sourceTable = quoteName(relation.table, POSTGRES_TABLES);
      const sourceColumn = quoteName(relation.column, POSTGRES_COLUMNS);
      const targetTable = quoteName(relation.target, POSTGRES_TABLES);
      const targetColumn = quoteName(relation.targetColumn, POSTGRES_COLUMNS);
      const result = await queryPostgres(
        client,
        `SELECT COUNT(*)::text AS count
         FROM ${sourceTable} source_row
         WHERE source_row.${sourceColumn} IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM ${targetTable} target_row
             WHERE target_row.${targetColumn} = source_row.${sourceColumn}
           )`,
      );
      console.log(`- ${relation.table}.${relation.column} -> ${relation.target}.${relation.targetColumn}: ${formatCount(stringifyCount(result.rows[0]?.count))}`);
    } catch {
      report.errors.push(
        `Consulta de órfãos falhou para ${relation.table}.${relation.column}.`,
      );
      console.log(`- ${relation.table}.${relation.column}: consulta falhou (detalhes omitidos).`);
    }
  }
}

async function loadMediaRows(client, schema, table, fields) {
  const required = ["id", ...fields];
  if (
    !schema.tables.has(table) ||
    required.some((field) => !schema.columns.get(table)?.has(field))
  ) {
    return null;
  }
  const quotedTable = quoteName(table, POSTGRES_TABLES);
  const selected = required
    .map((field) => `${quoteName(field, POSTGRES_COLUMNS)}::text AS ${quoteName(field, POSTGRES_COLUMNS)}`)
    .join(", ");
  const result = await queryPostgres(
    client,
    `SELECT ${selected} FROM ${quotedTable} ORDER BY "id"`,
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

export function compareMediaRows(leftRows, rightRows, fields) {
  let leftOnly = 0;
  let rightOnly = 0;
  let mediaDifferences = 0;
  for (const [id, left] of leftRows) {
    const right = rightRows.get(id);
    if (!right) {
      leftOnly += 1;
      continue;
    }
    if (fields.some((field) => left[field] !== right[field])) {
      mediaDifferences += 1;
    }
  }
  for (const id of rightRows.keys()) {
    if (!leftRows.has(id)) rightOnly += 1;
  }
  return { leftOnly, rightOnly, mediaDifferences };
}

export function isAuditComplete({
  connectionFailures,
  incompleteTables,
  reportErrors,
}) {
  return (
    connectionFailures === 0 &&
    incompleteTables === 0 &&
    reportErrors === 0
  );
}

async function reportMediaParity(left, right) {
  console.log(`\n### IDs e thumbnails: ${left.report.database} x ${right.report.database}`);
  if (!left.client || !right.client || !left.report.schema || !right.report.schema) {
    console.log("Não avaliados: ambas as conexões e schemas precisam estar disponíveis.");
    return;
  }
  for (const { table, fields, label } of [
    { table: "catalog_anime", fields: ["cover", "banner"], label: "capas/banners" },
    { table: "catalog_episode", fields: ["thumbnail"], label: "thumbnails de episódios" },
  ]) {
    try {
      const [leftRows, rightRows] = await Promise.all([
        loadMediaRows(left.client, left.report.schema, table, fields),
        loadMediaRows(right.client, right.report.schema, table, fields),
      ]);
      if (!leftRows || !rightRows) {
        console.log(`- ${table} (${label}): não avaliável (tabela/coluna ausente).`);
        continue;
      }
      const comparison = compareMediaRows(leftRows, rightRows, fields);
      console.log(`- ${table} (${label}): só em ${left.report.database}=${comparison.leftOnly}; só em ${right.report.database}=${comparison.rightOnly}; divergências de mídia=${comparison.mediaDifferences}.`);
    } catch {
      left.report.errors.push(`Comparação de mídia falhou para ${table}.`);
      console.log(`- ${table}: comparação falhou (detalhes omitidos).`);
    }
  }
}

async function compareCatalogCounts(source, turso) {
  console.log("\n### Contagens do catálogo: DATABASE_URL x Turso hikari-catalog");
  if (!source.client || !turso.client) {
    console.log("Não avaliadas: conexões de origem e Turso precisam estar disponíveis.");
    return;
  }

  for (const table of CATALOG_TABLES) {
    const sourceResult = source.report.tables[table];
    const tursoResult = turso.report.tables[table];
    const match =
      sourceResult?.status === "ok" &&
      tursoResult?.status === "ok" &&
      sourceResult.count === tursoResult.count;
    console.log(
      `- ${table}: origem=${formatCount(sourceResult?.count)}; Turso=${formatCount(tursoResult?.count)}; ${match ? "igual" : "divergente/indisponível"}`,
    );
  }
}

async function reportTursoOrphans(turso) {
  if (!turso.client) return;
  console.log("\n### Registros órfãos em Turso hikari-catalog");
  const relations = [
    { table: "catalog_season", column: "animeId", target: "catalog_anime", targetColumn: "id" },
    { table: "catalog_episode", column: "animeId", target: "catalog_anime", targetColumn: "id" },
    { table: "episode_sources", column: "episode_id", target: "catalog_episode", targetColumn: "id" },
    { table: "catalog_anime_id_alias", column: "current_id", target: "catalog_anime", targetColumn: "id" },
    { table: "anime_alias", column: "anime_id", target: "catalog_anime", targetColumn: "id" },
  ];
  let available;
  try {
    const tableResult = await queryTurso(
      turso.client,
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name IN (${CATALOG_TABLES.map((name) => `'${name}'`).join(", ")})`,
    );
    available = new Set(tableResult.rows.map((row) => row.name));
  } catch {
    turso.report.errors.push("Consulta de metadados de órfãos falhou.");
    console.log("Não foi possível consultar metadados Turso (detalhes omitidos).");
    return;
  }
  for (const relation of relations) {
    if (!available.has(relation.table) || !available.has(relation.target)) continue;
    try {
      const table = quoteName(relation.table, new Set(CATALOG_TABLES));
      const column = quoteName(relation.column, POSTGRES_COLUMNS);
      const target = quoteName(relation.target, new Set(CATALOG_TABLES));
      const targetColumn = quoteName(relation.targetColumn, POSTGRES_COLUMNS);
      const result = await queryTurso(
        turso.client,
        `SELECT COUNT(*) AS count
         FROM ${table} source_row
         WHERE source_row.${column} IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM ${target} target_row
             WHERE target_row.${targetColumn} = source_row.${column}
           )`,
      );
      console.log(`- ${relation.table}.${relation.column} -> ${relation.target}.${relation.targetColumn}: ${formatCount(stringifyCount(result.rows[0]?.count))}`);
    } catch {
      turso.report.errors.push(
        `Consulta de órfãos falhou para ${relation.table}.${relation.column}.`,
      );
      console.log(`- ${relation.table}.${relation.column}: consulta falhou (detalhes omitidos).`);
    }
  }
}

async function reportEpisodeReportOrphans(reportDatabase, episodesDatabase) {
  console.log(
    `\n### Referências de denúncias de episódios: ${reportDatabase.report.database} x Hikari Episode Storage`,
  );
  if (
    !reportDatabase.client ||
    !episodesDatabase.client ||
    !reportDatabase.report.schema ||
    !episodesDatabase.report.schema
  ) {
    console.log("Não avaliadas: ambas as conexões e schemas precisam estar disponíveis.");
    return;
  }

  const references = [
    {
      column: "internalAnimeId",
      targetTable: "catalog_anime",
      label: "animes",
    },
    { column: "episodeId", targetTable: "catalog_episode", label: "episódios" },
  ];
  const sourceSchema = reportDatabase.report.schema;
  const targetSchema = episodesDatabase.report.schema;
  for (const reference of references) {
    if (
      !sourceSchema.tables.has("episode_report") ||
      !sourceSchema.columns.get("episode_report")?.has(reference.column) ||
      !targetSchema.tables.has(reference.targetTable) ||
      !targetSchema.columns.get(reference.targetTable)?.has("id")
    ) {
      console.log(`- ${reference.label}: não avaliável (tabela/coluna ausente).`);
      continue;
    }

    try {
      const sourceTable = quoteName("episode_report", POSTGRES_TABLES);
      const sourceColumn = quoteName(reference.column, POSTGRES_COLUMNS);
      const targetTable = quoteName(reference.targetTable, POSTGRES_TABLES);
      const refResult = await queryPostgres(
        reportDatabase.client,
        `SELECT DISTINCT ${sourceColumn}::text AS reference_id
         FROM ${sourceTable}
         WHERE ${sourceColumn} IS NOT NULL`,
      );
      let orphanCount = 0;
      const referenceIds = refResult.rows.map((row) => row.reference_id);
      for (let offset = 0; offset < referenceIds.length; offset += 500) {
        const batch = referenceIds.slice(offset, offset + 500);
        const existingResult = await queryPostgres(
          episodesDatabase.client,
          `SELECT "id"::text AS id
           FROM ${targetTable}
           WHERE "id"::text = ANY($1::text[])`,
          [batch],
        );
        const existing = new Set(existingResult.rows.map((row) => row.id));
        for (const id of batch) {
          if (!existing.has(id)) orphanCount += 1;
        }
      }
      console.log(`- ${reference.label} sem correspondência: ${orphanCount}.`);
    } catch {
      reportDatabase.report.errors.push(
        `Consulta de referências de episódio falhou para ${reference.label}.`,
      );
      console.log(`- ${reference.label}: consulta falhou (detalhes omitidos).`);
    }
  }
}

async function main() {
  console.log("HIKARI ADMIN — Auditoria de migração (somente leitura)");
  console.log("Nenhum workflow de sincronização, migration ou escrita é executado.");

  const [source, admin, episodes, turso] = await Promise.all([
    connectPostgres("Neon legado / origem", "DATABASE_URL", process.env.DATABASE_URL),
    connectPostgres("Hikari Admin / destino", "HIKARI_ADMIN_DATABASE_URL", process.env.HIKARI_ADMIN_DATABASE_URL),
    connectPostgres("Hikari Episode Storage", "HIKARI_EPISODE_DATABASE_URL", process.env.HIKARI_EPISODE_DATABASE_URL),
    connectTurso(process.env.TURSO_CATALOG_DATABASE_URL, process.env.TURSO_CATALOG_AUTH_TOKEN),
  ]);

  const postgresConnections = [source, admin, episodes];
  await Promise.all(
    postgresConnections.map(async ({ report, client }) => {
      if (!client) return;
      const isSourceOrAdmin =
        report === source.report || report === admin.report;
      await reportPostgresTables(
        report,
        client,
        isSourceOrAdmin
          ? ADMIN_TABLES.map(({ name }) => name)
          : CATALOG_TABLES,
      );
      if (report === source.report) {
        await reportPostgresTables(report, client, CATALOG_TABLES);
      }
    }),
  );
  if (turso.client) await reportTursoTables(turso.report, turso.client);

  for (const { report } of postgresConnections) logDatabaseReport(report);
  logDatabaseReport(turso.report);

  await reportAdminKeyOverlaps(source, admin);
  for (const database of postgresConnections) {
    if (database.client) await reportPostgresOrphans(database.report, database.client);
  }
  await Promise.all([
    reportEpisodeReportOrphans(source, episodes),
    reportEpisodeReportOrphans(admin, episodes),
  ]);
  if (turso.client) await reportTursoOrphans(turso);
  await Promise.all([
    reportMediaParity(source, episodes),
    reportMediaParity(admin, episodes),
    compareCatalogCounts(source, turso),
  ]);

  const failures = [
    ...postgresConnections.filter(({ report }) => !report.connectivity.startsWith("conectado")),
    ...(turso.report.connectivity === "conectado" ? [] : [turso]),
  ];
  const incompleteTables = postgresConnections
    .flatMap(({ report }) => Object.values(report.tables))
    .concat(Object.values(turso.report.tables))
    .filter((result) => result.status !== "ok").length;
  const reportErrors = [
    ...postgresConnections.map(({ report }) => report.errors.length),
    turso.report.errors.length,
  ].reduce((total, count) => total + count, 0);

  for (const { client } of postgresConnections) {
    if (client) await client.end().catch(() => {});
  }
  if (turso.client) await Promise.resolve(turso.client.close()).catch(() => {});

  const completed = isAuditComplete({
    connectionFailures: failures.length,
    incompleteTables,
    reportErrors,
  });
  console.log(
    `\nResultado: ${completed ? "conectividade e contagens verificadas" : `${failures.length} conexão(ões) indisponível(is), ${incompleteTables} contagem(ns) ausente(s)/com falha, ${reportErrors} erro(s) de relatório; consultas independentes executadas`}.`,
  );
  if (!completed) process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(() => {
    console.error("Auditoria interrompida por uma falha inesperada; detalhes omitidos para proteger credenciais.");
    process.exitCode = 1;
  });
}
