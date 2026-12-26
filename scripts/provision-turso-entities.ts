import { createClient } from "@libsql/client/web";
import { ensureTursoEntitiesSchema, inspectTursoEntitiesSchema } from "../src/lib/turso-entities-schema.server";
import { readTursoEntitiesConfig } from "../src/lib/turso-entities";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const confirm = process.argv.includes("--confirm");
  if (apply && !confirm) throw new Error("Aplicação bloqueada: use --apply --confirm.");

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
    if (Number(ping.rows[0]?.ok) !== 1) throw new Error("hikari-entities: SELECT 1 falhou.");

    if (apply) {
      const result = await ensureTursoEntitiesSchema({ clientOverride: client });
      console.log(`[turso-entities] migrations aplicadas: ${result.appliedVersions.join(",") || "nenhuma"}; versão=${result.currentVersion}.`);
    }

    const inspection = await inspectTursoEntitiesSchema({ clientOverride: client });
    console.log(`[turso-entities] tabelas=${inspection.tables.length}; versão=${inspection.currentVersion}; schema_ready=${inspection.schemaReady}; ausentes=${inspection.missingTables.join(",") || "nenhuma"}; modo=${apply ? "APPLY_SCHEMA" : "READ_ONLY"}.`);
    if (apply && !inspection.schemaReady) throw new Error("hikari-entities: schema incompleto após aplicação.");
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error("[turso-entities] falha:", error instanceof Error ? error.message : "erro desconhecido");
  process.exitCode = 1;
});
