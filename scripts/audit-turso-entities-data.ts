import { createClient, type Client } from "@libsql/client/web";

type StoreConfig = {
  label: string;
  urlEnv: string;
  tokenEnv: string;
  includeAnimeTable: boolean;
};

const ENTITY_TABLES = [
  "catalog_character",
  "catalog_studio",
  "catalog_company",
  "catalog_person",
  "anime_character",
  "character_voice_actor",
  "anime_studio",
  "anime_company",
  "anime_staff",
] as const;

const STORES: StoreConfig[] = [
  {
    label: "legacy_hikari_catalog",
    urlEnv: "TURSO_CATALOG_DATABASE_URL",
    tokenEnv: "TURSO_CATALOG_AUTH_TOKEN",
    includeAnimeTable: true,
  },
  {
    label: "hikari_catalog_primary",
    urlEnv: "TURSO_CATALOG_PRIMARY_DATABASE_URL",
    tokenEnv: "TURSO_CATALOG_PRIMARY_AUTH_TOKEN",
    includeAnimeTable: true,
  },
  {
    label: "hikari_entities",
    urlEnv: "TURSO_ENTITIES_DATABASE_URL",
    tokenEnv: "TURSO_ENTITIES_AUTH_TOKEN",
    includeAnimeTable: false,
  },
];

type TableReport = {
  exists: boolean;
  rows?: number;
  columns?: string[];
};

type StoreReport = {
  connected: boolean;
  tables: Record<string, TableReport>;
  anime?: {
    total: number;
    withKitsuId: number | null;
  };
  error?: string;
};

function normalizeUrl(raw: string): string {
  return raw.startsWith("libsql://") ? `https://${raw.slice("libsql://".length)}` : raw;
}

async function inspectStore(config: StoreConfig): Promise<StoreReport> {
  const rawUrl = process.env[config.urlEnv]?.trim();
  const authToken = process.env[config.tokenEnv]?.trim();
  if (!rawUrl || !authToken) {
    throw new Error(`${config.label}: credenciais ausentes (${config.urlEnv}, ${config.tokenEnv}).`);
  }

  const client: Client = createClient({ url: normalizeUrl(rawUrl), authToken });
  try {
    const ping = await client.execute("SELECT 1 AS ok");
    if (Number(ping.rows[0]?.ok) !== 1) throw new Error("SELECT 1 falhou.");

    const objects = await client.execute(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );
    const existing = new Set(objects.rows.map((row) => String(row.name)));
    const tablesToInspect = config.includeAnimeTable
      ? ["catalog_anime", ...ENTITY_TABLES]
      : [...ENTITY_TABLES];

    const tables: StoreReport["tables"] = {};
    let anime: StoreReport["anime"];

    for (const table of tablesToInspect) {
      if (!existing.has(table)) {
        tables[table] = { exists: false };
        continue;
      }

      const [countResult, columnsResult] = await Promise.all([
        client.execute(`SELECT COUNT(*) AS total FROM "${table}"`),
        client.execute(`PRAGMA table_info("${table}")`),
      ]);
      const rows = Number(countResult.rows[0]?.total ?? 0);
      const columns = columnsResult.rows.map((row) => String(row.name));

      tables[table] = { exists: true, rows, columns };

      if (table === "catalog_anime") {
        let withKitsuId: number | null = null;
        if (columns.includes("kitsuId")) {
          const kitsuResult = await client.execute(
            'SELECT COUNT(*) AS total FROM "catalog_anime" WHERE "kitsuId" IS NOT NULL',
          );
          withKitsuId = Number(kitsuResult.rows[0]?.total ?? 0);
        }
        anime = { total: rows, withKitsuId };
      }
    }

    return { connected: true, tables, ...(anime ? { anime } : {}) };
  } catch (error) {
    return {
      connected: false,
      tables: {},
      error: error instanceof Error ? error.message : "erro desconhecido",
    };
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const report: Record<string, StoreReport> = {};
  let failed = false;

  for (const store of STORES) {
    try {
      report[store.label] = await inspectStore(store);
      if (!report[store.label].connected) failed = true;
    } catch (error) {
      report[store.label] = {
        connected: false,
        tables: {},
        error: error instanceof Error ? error.message : "erro desconhecido",
      };
      failed = true;
    }
  }

  console.log("[turso-entities:data-audit] modo=READ_ONLY; nenhuma escrita executada.");
  console.log(JSON.stringify(report, null, 2));

  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(
    "[turso-entities:data-audit] falha:",
    error instanceof Error ? error.message : "erro desconhecido",
  );
  process.exitCode = 1;
});
