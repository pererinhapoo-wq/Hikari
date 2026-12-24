#!/usr/bin/env node

import { createClient as createLibsqlClient } from "@libsql/client/web";
import pg from "pg";

/**
 * Auditoria independente e estritamente read-only dos bancos Hikari.
 * Não usa DATABASE_URL e não aplica migrations, grava dados ou compara contagens
 * entre bancos com responsabilidades diferentes.
 */
export const DATABASE_AUDIT_TARGETS = [
  {
    id: "core2",
    label: "Hikari CORE2",
    envVars: ["DATABASE_URL_CORE_2"],
    kind: "postgres",
    requiredTables: [
      "user", "session", "account", "verification",
      "catalog_airing_schedule", "catalog_weekly_recurrence",
      "admin_settings", "catalog_episode", "_core2_migrations",
    ],
    migrationsTable: "_core2_migrations",
  },
  {
    id: "admin",
    label: "Hikari Admin",
    envVars: ["HIKARI_ADMIN_DATABASE_URL"],
    kind: "postgres",
    requiredTables: [
      "catalog_anime", "catalog_season", "catalog_episode",
      "episode_sources", "catalog_anime_id_alias", "anime_alias",
      "admin_settings", "catalog_anime_recent_badges",
      "profile_report", "episode_report", "feedback", "_admin_migrations",
    ],
    migrationsTable: "_admin_migrations",
  },
  {
    id: "episodes",
    label: "Hikari Episode Storage",
    envVars: ["HIKARI_EPISODE_DATABASE_URL"],
    kind: "postgres",
    requiredTables: ["catalog_anime", "catalog_episode"],
    migrationsTable: null,
  },
  {
    id: "social",
    label: "Hikari Social",
    envVars: ["DATABASE_URL_SOCIAL"],
    kind: "postgres",
    requiredTables: [
      "user_follow", "user_follow_request", "social_outbox_events",
      "social_epochs", "social_operations", "social_aggregate_versions",
      "social_ledger_events", "social_aggregate_manifests",
      "social_checkpoints", "social_block_fences", "_social_migrations",
    ],
    migrationsTable: "_social_migrations",
  },
  {
    id: "comments",
    label: "Hikari Comments",
    envVars: ["DATABASE_URL_COMMENTS"],
    kind: "postgres",
    requiredTables: [
      "comment", "comment_like", "comment_report", "comment_typing",
      "comment_pinned", "_comments_migrations",
    ],
    migrationsTable: "_comments_migrations",
  },
  {
    id: "profile",
    label: "Hikari Profile",
    envVars: ["DATABASE_URL_PROFILE"],
    kind: "postgres",
    requiredTables: ["profile", "_profile_migrations"],
    migrationsTable: "_profile_migrations",
  },
  {
    id: "turso",
    label: "Turso hikari-catalog",
    envVars: ["TURSO_CATALOG_DATABASE_URL", "TURSO_CATALOG_AUTH_TOKEN"],
    kind: "turso",
    requiredTables: [
      "catalog_anime", "catalog_season", "catalog_episode",
      "episode_sources", "catalog_anime_id_alias", "anime_alias",
    ],
    migrationsTable: null,
  },
];

const IDENTIFIER_ALLOWLIST = new Set(
  DATABASE_AUDIT_TARGETS.flatMap((target) => [
    ...target.requiredTables,
    ...(target.migrationsTable ? [target.migrationsTable] : []),
  ]),
);

export function assertReadOnlyQuery(sql) {
  if (
    typeof sql !== "string" ||
    !/^\\s*SELECT\\b/i.test(sql) ||
    /\\b(?:INSERT|UPDATE|DELETE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|CALL|COPY|VACUUM|ANALYZE|PRAGMA|ATTACH|DETACH|REPLACE)\\b/i.test(sql) ||
    /;\\s*\\S/.test(sql)
  ) {
    throw new Error("Blocked non-read-only or multi-statement SQL.");
  }
  return sql;
}

function quoteIdentifier(name) {
  if (!IDENTIFIER_ALLOWLIST.has(name)) {
    throw new Error("Blocked identifier outside the database audit allowlist.");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function emptyReport(target) {
  return {
    database: target.label,
    connectivity: "não verificada",
    missingTables: [],
    migrations: "não aplicável",
    migrationCount: null,
    errors: [],
  };
}

async function auditPostgresTarget(target, envObj) {
  const report = emptyReport(target);
  const connectionString = envObj[target.envVars[0]]?.trim();
  if (!connectionString) {
    report.connectivity = "indisponível: variável ausente";
    report.errors.push(`Configure o secret ${target.envVars[0]}.`);
    return report;
  }

  const pool = new pg.Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 8_000,
    idleTimeoutMillis: 5_000,
    options: "-c default_transaction_read_only=on",
  });

  try {
    const identity = await pool.query(
      assertReadOnlyQuery("SELECT current_database() AS database, current_setting('transaction_read_only') AS read_only"),
    );
    if (identity.rows[0]?.read_only !== "on") {
      throw new Error("A sessão PostgreSQL não confirmou read-only.");
    }
    report.connectivity = `conectado (read-only; ${identity.rows[0]?.database ?? "database desconhecido"})`;

    const tablesResult = await pool.query(
      assertReadOnlyQuery(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name = ANY($1::text[])",
      ),
      [target.requiredTables],
    );
    const existing = new Set(tablesResult.rows.map((row) => row.table_name));
    report.missingTables = target.requiredTables.filter((name) => !existing.has(name));

    if (target.migrationsTable && existing.has(target.migrationsTable)) {
      const table = quoteIdentifier(target.migrationsTable);
      const result = await pool.query(
        assertReadOnlyQuery(`SELECT COUNT(*)::text AS count FROM public.${table}`),
      );
      report.migrationCount = Number(result.rows[0]?.count ?? 0);
      report.migrations = "tabela de controle presente";
    } else if (target.migrationsTable) {
      report.migrations = "tabela de controle ausente";
    }
  } catch {
    report.errors.push("Falha ao consultar identidade ou metadados (detalhes omitidos).");
  } finally {
    await pool.end().catch(() => {});
  }

  return report;
}

async function auditTursoTarget(target, envObj) {
  const report = emptyReport(target);
  const url = envObj.TURSO_CATALOG_DATABASE_URL?.trim();
  const authToken = envObj.TURSO_CATALOG_AUTH_TOKEN?.trim();
  if (!url || !authToken) {
    report.connectivity = "indisponível: variável ausente";
    report.errors.push("Configure TURSO_CATALOG_DATABASE_URL e TURSO_CATALOG_AUTH_TOKEN.");
    return report;
  }

  let client;
  try {
    client = createLibsqlClient({ url, authToken });
    await client.execute({ sql: assertReadOnlyQuery("SELECT 1 AS connected") });
    report.connectivity = "conectado";

    const names = target.requiredTables.map((name) => `'${name}'`).join(", ");
    const result = await client.execute({
      sql: assertReadOnlyQuery(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${names})`,
      ),
    });
    const existing = new Set(result.rows.map((row) => String(row.name)));
    report.missingTables = target.requiredTables.filter((name) => !existing.has(name));
  } catch {
    report.errors.push("Falha ao consultar Turso ou seus metadados (detalhes omitidos).");
  } finally {
    if (client) await Promise.resolve(client.close()).catch(() => {});
  }
  return report;
}

export async function runDatabaseAudit({
  envObj = process.env,
  auditPostgres = auditPostgresTarget,
  auditTurso = auditTursoTarget,
  logger = console,
} = {}) {
  const reports = [];
  for (const target of DATABASE_AUDIT_TARGETS) {
    const report = target.kind === "turso"
      ? await auditTurso(target, envObj)
      : await auditPostgres(target, envObj);
    reports.push(report);
  }

  logger.log("HIKARI — Auditoria independente de bancos (somente leitura)");
  logger.log("Nenhuma migration, escrita, cópia ou comparação de contagens entre bancos foi executada.");
  for (const report of reports) {
    logger.log(`\\n### ${report.database}`);
    logger.log(`Conectividade: ${report.connectivity}`);
    logger.log(
      report.missingTables.length === 0
        ? "Tabelas obrigatórias: todas presentes"
        : `Tabelas ausentes: ${report.missingTables.join(", ")}`,
    );
    if (report.migrations !== "não aplicável") {
      logger.log(`Migrations: ${report.migrations}; registradas: ${report.migrationCount ?? "indisponível"}`);
    }
    for (const error of report.errors) logger.log(`Aviso: ${error}`);
  }

  const failed = reports.filter(
    (report) =>
      !report.connectivity.startsWith("conectado") ||
      report.missingTables.length > 0 ||
      report.errors.length > 0 ||
      (report.migrations === "tabela de controle ausente"),
  );
  logger.log(`\\nResultado: ${failed.length === 0 ? "todos os destinos verificados" : `${failed.length} destino(s) com pendências; veja os detalhes acima`}`);
  return { ok: failed.length === 0, reports };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  runDatabaseAudit()
    .then(({ ok }) => {
      if (!ok) process.exitCode = 1;
    })
    .catch(() => {
      console.error("Auditoria interrompida; detalhes omitidos para proteger credenciais.");
      process.exitCode = 1;
    });
}
