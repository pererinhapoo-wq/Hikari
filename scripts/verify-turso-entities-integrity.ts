import { createClient } from "@libsql/client/web";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";

const EXPECTED_TABLES = [
  "_turso_migrations", "catalog_character", "catalog_studio", "catalog_company",
  "catalog_person", "anime_character", "character_voice_actor", "anime_studio",
  "anime_company", "anime_staff",
] as const;

const EXPECTED_INDEXES = [
  "anime_character_characterId_idx",
  "character_voice_actor_personId_idx",
  "character_voice_actor_lookup_idx",
  "anime_studio_studioId_idx",
  "anime_company_companyId_idx",
  "anime_staff_personId_idx",
] as const;

const EXPECTED_FOREIGN_KEYS: Record<string, string[]> = {
  anime_character: ["catalog_character"],
  character_voice_actor: ["catalog_person", "anime_character"],
  anime_studio: ["catalog_studio"],
  anime_company: ["catalog_company"],
  anime_staff: ["catalog_person"],
};

async function main(): Promise<void> {
  const config = readTursoEntitiesConfig();
  if (!config.configured || !config.url || !config.authToken) {
    throw new Error(`hikari-entities: credenciais ausentes ou inválidas (${config.reason}).`);
  }

  const url = config.url.startsWith("libsql://")
    ? `https://${config.url.slice("libsql://".length)}`
    : config.url;
  const client = createClient({ url, authToken: config.authToken });

  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) throw new Error("SELECT 1 falhou.");

    const tableResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const tables = tableResult.rows.map((row) => String(row.name));
    const missingTables = EXPECTED_TABLES.filter((name) => !tables.includes(name));

    const indexResult = await client.execute(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const indexes = indexResult.rows.map((row) => String(row.name));
    const missingIndexes = EXPECTED_INDEXES.filter((name) => !indexes.includes(name));

    const foreignKeyIssues: string[] = [];
    for (const [table, expectedTargets] of Object.entries(EXPECTED_FOREIGN_KEYS)) {
      const result = await client.execute(`PRAGMA foreign_key_list("${table}")`);
      // SQLite returns one row per column in a composite FK. Group by FK id
      // so a two-column constraint is counted once, not as duplicate FKs.
      const foreignKeys = new Map<number, string>();
      for (const row of result.rows) {
        foreignKeys.set(Number(row.id), String(row.table));
      }
      const actualTargets = [...foreignKeys.values()].sort();
      const expected = [...expectedTargets].sort();
      if (JSON.stringify(actualTargets) !== JSON.stringify(expected)) {
        foreignKeyIssues.push(`${table}: esperado=${expected.join(",")}; encontrado=${actualTargets.join(",")}`);
      }
      if (actualTargets.includes("catalog_anime")) {
        foreignKeyIssues.push(`${table}: FK cross-database inesperada para catalog_anime`);
      }
    }

    const fkCheck = await client.execute("PRAGMA foreign_key_check");
    const integrity = await client.execute("PRAGMA integrity_check");
    const integrityStatus = String(integrity.rows[0]?.integrity_check ?? "sem resultado");
    const foreignKeyViolations = fkCheck.rows.length;

    const migrations = await client.execute(
      'SELECT MAX("version") AS version FROM "_turso_migrations"',
    );
    const version = Number(migrations.rows[0]?.version ?? 0);
    const ready = missingTables.length === 0
      && missingIndexes.length === 0
      && foreignKeyIssues.length === 0
      && foreignKeyViolations === 0
      && integrityStatus === "ok"
      && version >= 1;

    console.log(`[turso-entities] tabelas=${tables.length}; índices=${indexes.length}; versão=${version}; integridade=${integrityStatus}; violações_fk=${foreignKeyViolations}; schema_integrity_ready=${ready}; modo=READ_ONLY.`);
    console.log(`[turso-entities] tabelas_ausentes=${missingTables.join(",") || "nenhuma"}; índices_ausentes=${missingIndexes.join(",") || "nenhum"}; problemas_fk=${foreignKeyIssues.join(" | ") || "nenhum"}.`);

    if (!ready) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error("[turso-entities] falha na auditoria:", error instanceof Error ? error.message : "erro desconhecido");
  process.exitCode = 1;
});
