import type { Client, Transaction } from "@libsql/client/web";
import {
  snapshotPlaybackData,
  type PlaybackSnapshot,
} from "./playback-preservation.server";

export type ManagedTursoDbName =
  | "hikari-catalog"
  | "hikari-entities"
  | "hikari-episodes"
  | "hikari-public-read";

export const ALL_MANAGED_TURSO_DBS: readonly ManagedTursoDbName[] = [
  "hikari-public-read",
  "hikari-episodes",
  "hikari-entities",
  "hikari-catalog",
] as const;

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
  rowsPreserved: number;
  rowsAfter: number;
  preserved: boolean;
  reason?: string;
}

export type DbCleanupStatus =
  | "dry_run"
  | "committed"
  | "rolled_back"
  | "failed"
  | "not_started"
  | "validation_failed";

export interface PerDbCleanupReport {
  db: ManagedTursoDbName;
  status: DbCleanupStatus;
  transactional: boolean;
  missingRequiredTables: string[];
  totalRowsBefore: number;
  totalRowsDeleted: number;
  totalRowsPreserved: number;
  totalRowsAfter: number;
  error?: string;
  tables: TableClearCount[];
}

export interface ReplaceContentOptions {
  /** DRY-RUN é SEMPRE o padrão. */
  dryRun?: boolean;
  /** Confirmação explícita obrigatória para dryRun=false. */
  confirm?: boolean;
  /** Frase de confirmação obrigatória: "FOUR_DBS". */
  targetConfirm?: string;
  /** Lista opcional de bancos alvo. Se fornecida, não pode ser vazia nem conter nomes inválidos. */
  only?: ManagedTursoDbName[];
  /** Por padrão preserva episode_sources E episódios com videoUrl..videoUrl5. */
  preservePlaybackSources?: boolean;
  /** Se true, limpa também linhas residuais nas tabelas legadas de entidade dentro de hikari-catalog (NUNCA dropa tabelas). */
  clearLegacyCatalogEntities?: boolean;
  /** Se true, limpa turso_sync_state (exceto se dryRun). */
  clearSyncState?: boolean;
  /** Hook opcional para testes de falha parcial e rollback por banco. */
  onBeforeDeleteTable?: (
    db: ManagedTursoDbName,
    table: string,
  ) => Promise<void> | void;
}

export interface ReplaceContentReport {
  mode: "DRY_RUN" | "EXECUTE";
  startedAt: string;
  finishedAt: string;
  /** A limpeza é transacional POR BANCO, mas NÃO existe atomicidade distribuída entre os 4 bancos Turso. */
  crossDatabaseAtomicity: false;
  haltedOnError: boolean;
  error?: string;
  preservedStructures: string[];
  playbackSnapshot: PlaybackSnapshot | null;
  dbReports: PerDbCleanupReport[];
  tables: TableClearCount[];
  totalRowsBefore: number;
  totalRowsDeleted: number;
  totalRowsPreserved: number;
  totalRowsAfter: number;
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

const REQUIRED_SCHEMA_TABLES: Record<ManagedTursoDbName, readonly string[]> = {
  "hikari-public-read": [
    "_turso_migrations",
    "public_anime_projection",
    "public_episode_projection",
    "public_anime_alias_projection",
  ],
  "hikari-episodes": [
    "_turso_migrations",
    "catalog_season",
    "catalog_episode",
    "episode_sources",
  ],
  "hikari-entities": [
    "_turso_migrations",
    "catalog_character",
    "catalog_studio",
    "catalog_company",
    "catalog_person",
    "anime_character",
    "character_voice_actor",
    "anime_studio",
    "anime_company",
    "anime_staff",
  ],
  "hikari-catalog": [
    "_turso_migrations",
    "catalog_anime",
    "anime_alias",
    "catalog_anime_id_alias",
  ],
};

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

const VALID_DB_SET = new Set<string>(ALL_MANAGED_TURSO_DBS);

export function parseAndValidateTargetDbs(rawList?: readonly string[]): ManagedTursoDbName[] {
  if (rawList === undefined) {
    return [...ALL_MANAGED_TURSO_DBS];
  }
  if (rawList.length === 0) {
    throw new Error(
      `Destino inválido: --only não pode ser vazio. Valores válidos: ${ALL_MANAGED_TURSO_DBS.join(", ")}.`,
    );
  }
  const unique: ManagedTursoDbName[] = [];
  for (const item of rawList) {
    const clean = String(item ?? "").trim();
    if (!clean || !VALID_DB_SET.has(clean)) {
      throw new Error(
        `Destino inválido: "${clean}". Valores válidos: ${ALL_MANAGED_TURSO_DBS.join(", ")}.`,
      );
    }
    if (!unique.includes(clean as ManagedTursoDbName)) {
      unique.push(clean as ManagedTursoDbName);
    }
  }
  return unique;
}

function assertSafeIdentifier(table: string): string {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Identificador de tabela inválido: "${table}"`);
  }
  return `"${table}"`;
}

type SqlExecutor = Pick<Client, "execute"> | Pick<Transaction, "execute">;

async function listExistingTables(exec: SqlExecutor): Promise<Set<string>> {
  const result = await exec.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return new Set(
    result.rows.map((row) => String((row as Record<string, unknown>).name ?? "")),
  );
}

async function countTableRows(exec: SqlExecutor, table: string): Promise<number> {
  const safe = assertSafeIdentifier(table);
  const res = await exec.execute(`SELECT COUNT(*) AS cnt FROM ${safe}`);
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

async function getTableColumns(
  exec: SqlExecutor,
  table: string,
): Promise<Set<string>> {
  const safe = assertSafeIdentifier(table);
  const res = await exec.execute(`PRAGMA table_info(${safe})`);
  return new Set(
    res.rows.map((row) => String((row as Record<string, unknown>).name ?? "")),
  );
}

/**
 * Constrói a cláusula SQL de proteção para catalog_episode verificando as colunas
 * reais existentes no banco (suporta schema completo e split sem hikari_player_episode_id).
 * Protege episódios com: videoUrl..videoUrl5, audio, opening_start_seconds,
 * opening_end_seconds, badges (lancamento/novo/final), hikari_player_episode_id (se existir)
 * ou qualquer vínculo em episode_sources.
 */
function buildEpisodeHasImportantDataSql(epCols: ReadonlySet<string>): string {
  const clauses: string[] = [];
  for (const col of ["videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5"]) {
    if (epCols.has(col)) {
      clauses.push(`(COALESCE(trim("${col}"), '') <> '')`);
    }
  }
  if (epCols.has("audio")) {
    clauses.push(`(COALESCE(trim("audio"), '') <> '')`);
  }
  if (epCols.has("opening_start_seconds")) {
    clauses.push(`("opening_start_seconds" IS NOT NULL)`);
  }
  if (epCols.has("opening_end_seconds")) {
    clauses.push(`("opening_end_seconds" IS NOT NULL)`);
  }
  for (const badge of ["badge_lancamento", "badge_novo", "badge_final"]) {
    if (epCols.has(badge)) {
      clauses.push(`(COALESCE("${badge}", 0) = 1)`);
    }
  }
  if (epCols.has("hikari_player_episode_id")) {
    clauses.push(`(COALESCE(trim("hikari_player_episode_id"), '') <> '')`);
  }
  clauses.push(
    `EXISTS (SELECT 1 FROM "episode_sources" es WHERE es."episode_id" = "catalog_episode"."id")`,
  );
  if (clauses.length === 0) {
    throw new Error(
      "Schema incompatível em catalog_episode: nenhuma coluna de proteção encontrada.",
    );
  }
  return `(\n  ${clauses.join(" OR\n  ")}\n)`;
}

async function countPreservedEpisodes(
  exec: SqlExecutor,
  epCols: ReadonlySet<string>,
): Promise<number> {
  const protectionSql = buildEpisodeHasImportantDataSql(epCols);
  const res = await exec.execute(
    `SELECT COUNT(*) AS cnt FROM "catalog_episode" WHERE ${protectionSql}`,
  );
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

async function countPreservedSeasons(exec: SqlExecutor): Promise<number> {
  const res = await exec.execute(
    `SELECT COUNT(*) AS cnt FROM "catalog_season" s
     WHERE EXISTS (
       SELECT 1 FROM "catalog_episode" e
       WHERE e."animeId" = s."animeId"
         AND e."seasonNumber" = s."number"
     )`,
  );
  return Number((res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0);
}

function buildOrderedTablesForDb(
  dbName: ManagedTursoDbName,
  existingTables: Set<string>,
  clearLegacyCatalogEntities: boolean,
  clearSyncState: boolean,
): string[] {
  const ordered: string[] = [...FK_SAFE_CLEAR_PLAN[dbName]];
  if (dbName === "hikari-catalog" && clearLegacyCatalogEntities) {
    for (const legacyTable of LEGACY_CATALOG_ENTITY_TABLES_ORDER) {
      if (!ordered.includes(legacyTable)) {
        ordered.push(legacyTable);
      }
    }
  }
  if (
    clearSyncState &&
    (dbName === "hikari-catalog" || dbName === "hikari-episodes") &&
    existingTables.has("turso_sync_state")
  ) {
    ordered.push("turso_sync_state");
  }
  return ordered;
}

/**
 * Executa prévia (DRY-RUN padrão) ou limpeza segura e recuperável SOMENTE DE CONTEÚDO.
 *
 * Garantias:
 * - Valida presença e schema de TODOS os bancos alvo ANTES de iniciar qualquer exclusão.
 * - Captura snapshot de episode_sources e catalog_episode com videoUrl..videoUrl5 antes de limpar.
 * - Por padrão preserva episode_sources E todos os episódios/temporadas que possuam URLs de reprodução
 *   ou estejam referenciados por episode_sources.
 * - Usa transação libSQL por banco (rollback automático se qualquer etapa falhar no banco).
 * - Se um banco falhar, interrompe imediatamente sem avançar para os demais bancos.
 * - NUNCA afirma atomicidade distribuída entre os 4 bancos (crossDatabaseAtomicity = false).
 * - NUNCA executa DROP/ALTER nem remove índices, triggers, FTS5 ou _turso_migrations.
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

  const targetDbs = parseAndValidateTargetDbs(options.only);

  if (!dryRun) {
    if (!confirm || targetConfirm !== "FOUR_DBS") {
      throw new Error(
        'Limpeza real bloqueada: exige dryRun=false, confirm=true e targetConfirm="FOUR_DBS".',
      );
    }
  }

  const startedAt = new Date().toISOString();
  const clientByDb: Record<ManagedTursoDbName, Client | undefined> = {
    "hikari-catalog": clients.catalog,
    "hikari-entities": clients.entities,
    "hikari-episodes": clients.episodes,
    "hikari-public-read": clients.publicRead,
  };

  // === FASE 1: Validação completa de presença e schema ANTES de qualquer limpeza ===
  const existingTablesByDb = new Map<ManagedTursoDbName, Set<string>>();
  for (const dbName of targetDbs) {
    const client = clientByDb[dbName];
    if (!client) {
      throw new Error(
        `Limpeza abortada antes de iniciar: cliente ausente para o banco obrigatório "${dbName}".`,
      );
    }
    const existing = await listExistingTables(client);
    const missing = REQUIRED_SCHEMA_TABLES[dbName].filter((t) => !existing.has(t));
    if (missing.length > 0) {
      throw new Error(
        `Limpeza abortada antes de iniciar: schema incompatível em "${dbName}" (tabelas ausentes: ${missing.join(", ")}).`,
      );
    }
    existingTablesByDb.set(dbName, existing);
  }

  // === FASE 2: Snapshot de preservação de fontes e URLs de reprodução ===
  let playbackSnapshot: PlaybackSnapshot | null = null;
  if (targetDbs.includes("hikari-episodes") && clientByDb["hikari-episodes"]) {
    playbackSnapshot = await snapshotPlaybackData(
      clientByDb["hikari-episodes"],
      clientByDb["hikari-catalog"] ?? null,
    );
  }

  // === FASE 3: Execução (DRY-RUN ou transacional por banco) ===
  const dbReports: PerDbCleanupReport[] = [];
  const allTables: TableClearCount[] = [];
  let haltedOnError = false;
  let globalError: string | undefined;

  for (const dbName of targetDbs) {
    const client = clientByDb[dbName]!;
    const existing = existingTablesByDb.get(dbName)!;
    const orderedTables = buildOrderedTablesForDb(
      dbName,
      existing,
      clearLegacyCatalogEntities,
      clearSyncState,
    );

    if (haltedOnError) {
      const untouchedTables: TableClearCount[] = [];
      let untouchedBefore = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        const before = await countTableRows(client, table);
        untouchedBefore += before;
        const entry: TableClearCount = {
          db: dbName,
          table,
          present: true,
          rowsBefore: before,
          rowsDeleted: 0,
          rowsPreserved: before,
          rowsAfter: before,
          preserved: true,
          reason: "execucao_interrompida_apos_falha_anterior",
        };
        untouchedTables.push(entry);
        allTables.push(entry);
      }
      dbReports.push({
        db: dbName,
        status: "not_started",
        transactional: false,
        missingRequiredTables: [],
        totalRowsBefore: untouchedBefore,
        totalRowsDeleted: 0,
        totalRowsPreserved: untouchedBefore,
        totalRowsAfter: untouchedBefore,
        tables: untouchedTables,
      });
      continue;
    }

    if (dryRun) {
      const tables: TableClearCount[] = [];
      let dbBefore = 0;
      let dbPreserved = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) {
          const entry: TableClearCount = {
            db: dbName,
            table,
            present: false,
            rowsBefore: 0,
            rowsDeleted: 0,
            rowsPreserved: 0,
            rowsAfter: 0,
            preserved: false,
            reason: "tabela_ausente",
          };
          tables.push(entry);
          allTables.push(entry);
          continue;
        }
        const rowsBefore = await countTableRows(client, table);
        let rowsPreserved = rowsBefore;
        let reason = "dry_run_nenhuma_exclusao_executada";
        if (dbName === "hikari-episodes" && preservePlaybackSources) {
          if (table === "episode_sources") {
            reason = "fontes_de_reproducao_hikari_preservadas";
          } else if (table === "catalog_episode") {
            const epCols = await getTableColumns(client, "catalog_episode");
            rowsPreserved = await countPreservedEpisodes(client, epCols);
            reason =
              rowsPreserved > 0
                ? "dry_run_episodios_com_video_audio_opening_badges_ou_fontes_serao_preservados"
                : reason;
          } else if (table === "catalog_season") {
            reason =
              "dry_run_temporadas_com_episodios_preservados_serao_mantidas";
          }
        }
        dbBefore += rowsBefore;
        dbPreserved += rowsPreserved;
        const entry: TableClearCount = {
          db: dbName,
          table,
          present: true,
          rowsBefore,
          rowsDeleted: 0,
          rowsPreserved,
          rowsAfter: rowsBefore,
          preserved: true,
          reason,
        };
        tables.push(entry);
        allTables.push(entry);
      }
      dbReports.push({
        db: dbName,
        status: "dry_run",
        transactional: false,
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: 0,
        totalRowsPreserved: dbPreserved,
        totalRowsAfter: dbBefore,
        tables,
      });
      continue;
    }

    // REAL EXECUTE: Interactive write transaction per database
    const tableResults: TableClearCount[] = [];
    const beforeCounts = new Map<string, number>();
    let tx: Transaction | null = null;
    let transactional = false;
    let dbError: string | undefined;

    try {
      for (const table of orderedTables) {
        if (existing.has(table)) {
          beforeCounts.set(table, await countTableRows(client, table));
        }
      }

      if (typeof client.transaction === "function") {
        tx = await client.transaction("write");
        transactional = true;
      }
      const exec: SqlExecutor = tx ?? client;

      for (const table of orderedTables) {
        if (!existing.has(table)) {
          tableResults.push({
            db: dbName,
            table,
            present: false,
            rowsBefore: 0,
            rowsDeleted: 0,
            rowsPreserved: 0,
            rowsAfter: 0,
            preserved: false,
            reason: "tabela_ausente",
          });
          continue;
        }

        const rowsBefore = beforeCounts.get(table) ?? 0;

        if (dbName === "hikari-episodes" && preservePlaybackSources && table === "episode_sources") {
          tableResults.push({
            db: dbName,
            table,
            present: true,
            rowsBefore,
            rowsDeleted: 0,
            rowsPreserved: rowsBefore,
            rowsAfter: rowsBefore,
            preserved: true,
            reason: "fontes_de_reproducao_hikari_preservadas",
          });
          continue;
        }

        await options.onBeforeDeleteTable?.(dbName, table);

        if (dbName === "hikari-episodes" && preservePlaybackSources && table === "catalog_episode") {
          if (rowsBefore > 0) {
            const epCols = await getTableColumns(exec, "catalog_episode");
            const protectionSql = buildEpisodeHasImportantDataSql(epCols);
            await exec.execute(
              `DELETE FROM "catalog_episode" WHERE NOT ${protectionSql}`,
            );
          }
          const rowsAfter = await countTableRows(exec, table);
          const rowsDeleted = Math.max(0, rowsBefore - rowsAfter);
          tableResults.push({
            db: dbName,
            table,
            present: true,
            rowsBefore,
            rowsDeleted,
            rowsPreserved: rowsAfter,
            rowsAfter,
            preserved: rowsAfter > 0,
            ...(rowsAfter > 0
              ? { reason: "episodios_com_video_audio_opening_badges_ou_fontes_preservados" }
              : {}),
          });
          continue;
        }

        if (dbName === "hikari-episodes" && preservePlaybackSources && table === "catalog_season") {
          if (rowsBefore > 0) {
            await exec.execute(
              `DELETE FROM "catalog_season"
               WHERE NOT EXISTS (
                 SELECT 1 FROM "catalog_episode" e
                 WHERE e."animeId" = "catalog_season"."animeId"
                   AND e."seasonNumber" = "catalog_season"."number"
               )`,
            );
          }
          const rowsAfter = await countTableRows(exec, table);
          const rowsDeleted = Math.max(0, rowsBefore - rowsAfter);
          tableResults.push({
            db: dbName,
            table,
            present: true,
            rowsBefore,
            rowsDeleted,
            rowsPreserved: rowsAfter,
            rowsAfter,
            preserved: rowsAfter > 0,
            ...(rowsAfter > 0
              ? { reason: "temporadas_com_episodios_preservados_mantidas" }
              : {}),
          });
          continue;
        }

        if (rowsBefore > 0) {
          const safe = assertSafeIdentifier(table);
          await exec.execute(`DELETE FROM ${safe}`);
        }
        const rowsAfter = await countTableRows(exec, table);
        const rowsDeleted = Math.max(0, rowsBefore - rowsAfter);
        tableResults.push({
          db: dbName,
          table,
          present: true,
          rowsBefore,
          rowsDeleted,
          rowsPreserved: rowsAfter,
          rowsAfter,
          preserved: false,
        });
      }

      if (tx) {
        await tx.commit();
      }

      const dbBefore = tableResults.reduce((acc, t) => acc + t.rowsBefore, 0);
      const dbDeleted = tableResults.reduce((acc, t) => acc + t.rowsDeleted, 0);
      const dbPreserved = tableResults.reduce((acc, t) => acc + t.rowsPreserved, 0);
      const dbAfter = tableResults.reduce((acc, t) => acc + t.rowsAfter, 0);

      allTables.push(...tableResults);
      dbReports.push({
        db: dbName,
        status: "committed",
        transactional,
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: dbDeleted,
        totalRowsPreserved: dbPreserved,
        totalRowsAfter: dbAfter,
        tables: tableResults,
      });
    } catch (error) {
      dbError = error instanceof Error ? error.message : String(error ?? "erro desconhecido");
      let rolledBack = false;
      if (tx) {
        try {
          await tx.rollback();
          rolledBack = true;
        } catch {
          rolledBack = false;
        }
      }

      haltedOnError = true;
      globalError = `Falha ao limpar "${dbName}" (${dbError}). Estado da transação: ${rolledBack ? "rolled_back" : "failed"}.`;

      // Re-count actual persisted state AFTER rollback/failure
      const reconciledTables: TableClearCount[] = [];
      let dbBefore = 0;
      let dbAfter = 0;
      for (const table of orderedTables) {
        if (!existing.has(table)) continue;
        const before = beforeCounts.get(table) ?? 0;
        const after = await countTableRows(client, table).catch(() => before);
        dbBefore += before;
        dbAfter += after;
        reconciledTables.push({
          db: dbName,
          table,
          present: true,
          rowsBefore: before,
          rowsDeleted: Math.max(0, before - after),
          rowsPreserved: after,
          rowsAfter: after,
          preserved: after > 0,
          reason: rolledBack ? "rollback_executado" : "falha_sem_rollback_confirmado",
        });
      }

      allTables.push(...reconciledTables);
      dbReports.push({
        db: dbName,
        status: rolledBack ? "rolled_back" : "failed",
        transactional,
        missingRequiredTables: [],
        totalRowsBefore: dbBefore,
        totalRowsDeleted: Math.max(0, dbBefore - dbAfter),
        totalRowsPreserved: dbAfter,
        totalRowsAfter: dbAfter,
        error: dbError,
        tables: reconciledTables,
      });
    }
  }

  const totalRowsBefore = dbReports.reduce((acc, d) => acc + d.totalRowsBefore, 0);
  const totalRowsDeleted = dbReports.reduce((acc, d) => acc + d.totalRowsDeleted, 0);
  const totalRowsPreserved = dbReports.reduce((acc, d) => acc + d.totalRowsPreserved, 0);
  const totalRowsAfter = dbReports.reduce((acc, d) => acc + d.totalRowsAfter, 0);

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    startedAt,
    finishedAt: new Date().toISOString(),
    crossDatabaseAtomicity: false,
    haltedOnError,
    ...(globalError ? { error: globalError } : {}),
    preservedStructures: [
      "_turso_migrations",
      "schemas_e_tabelas",
      "indices",
      "triggers",
      "catalog_anime_fts",
      ...(preservePlaybackSources
        ? [
            "episode_sources (conteúdo preservado)",
            "catalog_episode com videoUrl..videoUrl5, audio, opening_start/end, badges, hikari_player_episode_id (se presente) ou fontes vinculadas",
          ]
        : []),
    ],
    playbackSnapshot,
    dbReports,
    tables: allTables,
    totalRowsBefore,
    totalRowsDeleted,
    totalRowsPreserved,
    totalRowsAfter,
  };
}
