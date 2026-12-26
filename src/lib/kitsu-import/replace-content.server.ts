import type { Client } from "@libsql/client/web";

export type ManagedTursoDbName =
  | "hikari-catalog"
  | "hikari-entities"
  | "hikari-episodes"
  | "hikari-public-read";

export interface FourDbClients {
  catalog: Client;
  entities: Client;
  episodes: Client;
  publicRead: Client;
}

export interface TableClearCount {
  db: ManagedTursoDbName;
  table: string;
  present: boolean;
  rowsBefore: number;
  rowsDeleted: number;
  preserved: boolean;
  reason?: string;
}

export interface ReplaceContentOptions {
  /** DRY-RUN é SEMPRE o padrão. */
  dryRun?: boolean;
  /** Confirmação explícita obrigatória para dryRun=false. */
  confirm?: boolean;
  /** Frase de confirmação obrigatória: "FOUR_DBS". */
  targetConfirm?: string;
  /** Lista opcional de bancos alvo (padrão: todos os 4). */
  only?: ManagedTursoDbName[];
  /** Por padrão preserva episode_sources (fontes de reprodução próprias do Hikari). */
  preservePlaybackSources?: boolean;
  /** Se true, limpa também linhas residuais nas tabelas legadas de entidade dentro de hikari-catalog (NUNCA dropa tabelas). */
  clearLegacyCatalogEntities?: boolean;
  /** Se true, limpa turso_sync_state (exceto se dryRun). */
  clearSyncState?: boolean;
}

export interface ReplaceContentReport {
  mode: "DRY_RUN" | "EXECUTE";
  startedAt: string;
  finishedAt: string;
  preservedStructures: string[];
  tables: TableClearCount[];
  totalRowsBefore: number;
  totalRowsDeleted: number;
}

const LEGACY_CATALOG_ENTITY_TABLES_ORDER = [
  "character_voice_actor",
  "anime_character",
  "anime_studio",
  "anime_company",
  "anime_staff",
  "catalog_character",
  "catalog_person",
  "catalog_studio",
  "catalog_company",
] as const;

const FK_SAFE_CLEAR_PLAN: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-public-read": [
    "public_episode_projection",
    "public_anime_alias_projection",
    "public_anime_projection",
  ],
  "hikari-episodes": [
    "episode_sources",
    "catalog_episode",
    "catalog_season",
  ],
  "hikari-entities": [
    "character_voice_actor",
    "anime_character",
    "anime_studio",
    "anime_company",
    "anime_staff",
    "catalog_character",
    "catalog_person",
    "catalog_studio",
    "catalog_company",
  ],
  "hikari-catalog": [
    "anime_alias",
    "catalog_anime_id_alias",
    "catalog_anime",
  ],
};

function assertSafeIdentifier(table: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Identificador de tabela inválido: "${table}"`);
  }
  return `"${table}"`;
}

async function listExistingTables(client: Client): Promise<Set<string>> {
  const result = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return new Set(result.rows.map((row) => String((row as Record<string, unknown>).name ?? "")));
}

async function countTableRows(client: Client, table: string): Promise<number> {
  const safe = assertSafeIdentifier(table);
  const res = await client.execute(`SELECT COUNT(*) AS cnt FROM ${safe}`);
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

/**
 * Executa prévia (DRY-RUN padrão) ou limpeza segura SOMENTE DE CONTEÚDO nos 4 bancos Turso.
 * NUNCA executa DROP DATABASE, DROP TABLE, ALTER TABLE, nem remove índices, triggers,
 * estruturas FTS5 ou a tabela _turso_migrations.
 */
export async function replaceFourDbContent(
  clients: Partial<FourDbClients>,
  options: ReplaceContentOptions = {},
): Promise<ReplaceContentReport> {
  const dryRun = options.dryRun !== false;
  const confirm = options.confirm === true;
  const targetConfirm = options.targetConfirm ?? "";
  const preservePlaybackSources = options.preservePlaybackSources !== false;
  const clearLegacyCatalogEntities = options.clearLegacyCatalogEntities === true;
  const clearSyncState = options.clearSyncState === true;

  if (!dryRun) {
    if (!confirm || targetConfirm !== "FOUR_DBS") {
      throw new Error(
        'Limpeza real bloqueada: exige dryRun=false, confirm=true e targetConfirm="FOUR_DBS".',
      );
    }
  }

  const startedAt = new Date().toISOString();
  const targetDbs: ManagedTursoDbName[] =
    options.only && options.only.length > 0
      ? options.only
      : [
          "hikari-public-read",
          "hikari-episodes",
          "hikari-entities",
          "hikari-catalog",
        ];

  const clientByDb: Record<ManagedTursoDbName, Client | undefined> = {
    "hikari-catalog": clients.catalog,
    "hikari-entities": clients.entities,
    "hikari-episodes": clients.episodes,
    "hikari-public-read": clients.publicRead,
  };

  const tables: TableClearCount[] = [];
  let totalRowsBefore = 0;
  let totalRowsDeleted = 0;

  for (const dbName of targetDbs) {
    const client = clientByDb[dbName];
    if (!client) {
      throw new Error(`Cliente não fornecido para o banco ${dbName}.`);
    }
    const existingTables = await listExistingTables(client);

    const orderedTables: string[] = [...FK_SAFE_CLEAR_PLAN[dbName]];
    if (dbName === "hikari-catalog" && clearLegacyCatalogEntities) {
      for (const legacyTable of LEGACY_CATALOG_ENTITY_TABLES_ORDER) {
        if (!orderedTables.includes(legacyTable)) {
          orderedTables.push(legacyTable);
        }
      }
    }
    if (
      clearSyncState &&
      (dbName === "hikari-catalog" || dbName === "hikari-episodes") &&
      existingTables.has("turso_sync_state")
    ) {
      orderedTables.push("turso_sync_state");
    }

    for (const table of orderedTables) {
      if (!existingTables.has(table)) {
        tables.push({
          db: dbName,
          table,
          present: false,
          rowsBefore: 0,
          rowsDeleted: 0,
          preserved: false,
          reason: "tabela_ausente",
        });
        continue;
      }

      const rowsBefore = await countTableRows(client, table);
      totalRowsBefore += rowsBefore;

      if (dbName === "hikari-episodes" && table === "episode_sources" && preservePlaybackSources) {
        tables.push({
          db: dbName,
          table,
          present: true,
          rowsBefore,
          rowsDeleted: 0,
          preserved: true,
          reason: "fontes_de_reproducao_hikari_preservadas",
        });
        continue;
      }

      let rowsDeleted = 0;
      if (!dryRun && rowsBefore > 0) {
        const safe = assertSafeIdentifier(table);
        await client.execute(`DELETE FROM ${safe}`);
        rowsDeleted = rowsBefore;
        totalRowsDeleted += rowsDeleted;
      }

      tables.push({
        db: dbName,
        table,
        present: true,
        rowsBefore,
        rowsDeleted,
        preserved: dryRun,
        ...(dryRun ? { reason: "dry_run_nenhuma_exclusao_executada" } : {}),
      });
    }
  }

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    startedAt,
    finishedAt: new Date().toISOString(),
    preservedStructures: [
      "_turso_migrations",
      "schemas_e_tabelas",
      "indices",
      "triggers",
      "catalog_anime_fts",
      ...(preservePlaybackSources ? ["episode_sources (conteúdo preservado)"] : []),
    ],
    tables,
    totalRowsBefore,
    totalRowsDeleted,
  };
}
