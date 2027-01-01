import type { Client, InStatement } from "@libsql/client/web";
import {
  planPublicReadReconcile,
  reconcilePublicReadProjections,
  verifyPublicReadProjectionConsistency,
  type PublicReadConsistencyReport,
} from "@/lib/turso-public-read.server";
import {
  KitsuApiClient,
  sanitizeKitsuErrorMessage,
} from "./kitsu-client.server";
import {
  KITSU_UNAVAILABLE_FIELDS,
  KITSU_UNRECONSTRUCTABLE_RELATIONS,
  mapKitsuAnimeBundle,
} from "./mapper";
import { validateFourDbBackupManifest, type FourDbBackupManifest, type FourDbClients } from "./replace-content.server";
import { validateFourDbConsistency } from "./consistency.server";
import {
  findOrphanEpisodeSources,
  reassociatePlaybackSnapshot,
  type PlaybackSnapshot,
} from "./playback-preservation.server";
import type {
  KitsuIncompleteAnimeEntry,
  KitsuImportCheckpoint,
  KitsuImportCoverageReport,
  KitsuImportPartialCommitState,
  KitsuImportReport,
  KitsuImportTableCounts,
  MappedAnimeBundle,
} from "./types";

const WRITE_OR_CONTROL_KEYWORD_REGEX =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|TRUNCATE|CREATE|ATTACH|DETACH|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|GRANT|REVOKE|MERGE)\b/i;

const ALLOWED_SINGLE_READ_STATEMENT_REGEX =
  /^(?:SELECT\b|WITH\s+(?:RECURSIVE\s+)?[a-zA-Z0-9_"`\[\]]+\s+AS\s*\(|PRAGMA\s+(?:table_info|index_list|index_info)\s*\()/i;

export class DryRunMutationBlockedError extends Error {
  constructor(sqlOrOp: string) {
    const label = sqlOrOp.trim().split(/\s+/)[0] ?? "SQL";
    super(`DRY-RUN bloqueou operação não autorizada (${label.toUpperCase()}).`);
    this.name = "DryRunMutationBlockedError";
  }
}

export class PlaybackReassociationPendingError extends Error {
  public readonly blockingIssues: string[];
  public readonly report: KitsuImportReport;

  constructor(blockingIssues: string[], report: KitsuImportReport) {
    super(
      `Importação não concluída devido a pendências de reassociação/fontes (${blockingIssues.join(", ")}). Reconstrução de hikari-public-read bloqueada.`,
    );
    this.name = "PlaybackReassociationPendingError";
    this.blockingIssues = blockingIssues;
    this.report = report;
  }
}

export class ImportIncompleteError extends Error {
  public readonly blockingIssues: string[];
  public readonly report: KitsuImportReport;

  constructor(blockingIssues: string[], report: KitsuImportReport) {
    super(
      `Importação Kitsu incompleta (${blockingIssues.join(", ")}). Checkpoint dos animes pendentes não avançou e hikari-public-read não foi reconstruído.`,
    );
    this.name = "ImportIncompleteError";
    this.blockingIssues = blockingIssues;
    this.report = report;
  }
}

export class PartialImportBlockedError extends Error {
  public readonly partialFlags: string[];

  constructor(partialFlags: string[]) {
    super(
      `Execução real bloqueada: carga definitiva exige catálogo completo do Kitsu. Opções parciais não permitidas em EXECUTE: ${partialFlags.join(", ")}.`,
    );
    this.name = "PartialImportBlockedError";
    this.partialFlags = partialFlags;
  }
}

const MAX_FULL_CATALOG_PAGES = 5000;
const CROSS_DB_ATOMICITY_NOTE =
  "Os quatro bancos Turso são instâncias libSQL independentes sem atomicidade distribuída ACID. Se um banco primário falhar após commit de outro, interromper imediatamente, não reconstruir hikari-public-read e restaurar os bancos confirmados a partir do manifesto de backup verificado.";

/**
 * Remove comentários SQL (-- e /* *\/) e mascara literais de string/identificador
 * para validação estrutural de comandos somente leitura.
 */
function sanitizeSqlForReadOnlyCheck(sql: string): string {
  let out = "";
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment --
    if (ch === "-" && next === "-") {
      while (i < len && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    // Single-quoted string literal
    if (ch === "'") {
      i += 1;
      while (i < len) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      let ident = '"';
      i += 1;
      while (i < len) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          ident += '""';
          i += 2;
          continue;
        }
        if (sql[i] === '"') {
          ident += '"';
          i += 1;
          break;
        }
        ident += sql[i];
        i += 1;
      }
      out += ident;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.trim();
}

/**
 * Permite exclusivamente UMA única instrução pertencente à allowlist de leitura
 * (SELECT, WITH ... SELECT, PRAGMA table_info/index_list/index_info), rejeitando
 * múltiplas instruções (;) e qualquer palavra-chave de escrita/DDL/controle.
 */
export function isExplicitlyAllowedReadOnlySql(sql: string): boolean {
  if (typeof sql !== "string") return false;
  const cleaned = sanitizeSqlForReadOnlyCheck(sql);
  if (!cleaned) return false;

  // Reject multi-statement payloads (allow at most a single trailing semicolon)
  const withoutTrailingSemicolon = cleaned.replace(/;\s*$/, "").trim();
  if (!withoutTrailingSemicolon || withoutTrailingSemicolon.includes(";")) {
    return false;
  }

  if (!ALLOWED_SINGLE_READ_STATEMENT_REGEX.test(withoutTrailingSemicolon)) {
    return false;
  }

  // Mask double-quoted identifiers before scanning for write keywords
  const withoutQuotedIdents = withoutTrailingSemicolon.replace(/"(?:""|[^"])*"/g, " _ident_ ");
  if (WRITE_OR_CONTROL_KEYWORD_REGEX.test(withoutQuotedIdents)) {
    return false;
  }

  if (/^WITH\b/i.test(withoutQuotedIdents) && !/\bSELECT\b/i.test(withoutQuotedIdents)) {
    return false;
  }

  return true;
}

export function assertReadOnlySql(sql: string): void {
  if (!isExplicitlyAllowedReadOnlySql(sql)) {
    throw new DryRunMutationBlockedError(sql);
  }
}

export function assertMutationAllowed(dryRun: boolean, sql: string): void {
  if (dryRun) {
    assertReadOnlySql(sql);
  }
}

/**
 * Porta estrutural somente leitura para DRY-RUN:
 * - execute(): aceita exclusivamente instruções aprovadas por isExplicitlyAllowedReadOnlySql().
 * - batch(), executeMultiple(), transaction(), migrate(): sempre bloqueados com erro.
 */

/** Every write is executed inside a real libSQL write transaction; there is no direct fallback. */
export function createTransactionalClientProxy(client: Client): Client {
  async function executeInTransaction<T>(work: (tx: Awaited<ReturnType<Client["transaction"]>>) => Promise<T>): Promise<T> {
    if (typeof client.transaction !== "function") {
      throw new Error("Escrita bloqueada: client.transaction indisponível.");
    }
    const tx = await client.transaction("write");
    try {
      const result = await work(tx);
      await tx.commit();
      return result;
    } catch (error) {
      try { await tx.rollback(); } catch { /* rollback failure is surfaced by the original error */ }
      throw error;
    }
  }

  return {
    get closed() { return client.closed; },
    get protocol() { return client.protocol; },
    execute: async (stmt: InStatement) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      if (isExplicitlyAllowedReadOnlySql(sql)) return client.execute(stmt);
      return executeInTransaction((tx) => tx.execute(stmt));
    },
    batch: async (statements: InStatement[]) =>
      executeInTransaction(async (tx) => {
        const results = [];
        for (const statement of statements) results.push(await tx.execute(statement));
        return results;
      }),
    executeMultiple: async (sql: string) =>
      executeInTransaction(async (tx) => {
        const txWithMultiple = tx as unknown as { executeMultiple?: (query: string) => Promise<void> };
        if (typeof txWithMultiple.executeMultiple !== "function") {
          throw new Error("Escrita bloqueada: a transação não oferece executeMultiple.");
        }
        await txWithMultiple.executeMultiple(sql);
      }),
    transaction: async () => { throw new Error("Transação direta bloqueada: use execute/batch para manter o controle transacional do importador."); },
    migrate: async () => { throw new Error("Migrações não são permitidas durante importação Kitsu."); },
    sync: async () => { throw new Error("SYNC não é permitido durante importação Kitsu."); },
    reconnect: () => client.reconnect(),
    close: () => client.close(),
  } as unknown as Client;
}

export function createReadOnlyClientProxy(client: Client): Client {
  const blocked = (op: string) => () => {
    throw new DryRunMutationBlockedError(op);
  };
  return {
    get closed() {
      return client.closed;
    },
    get protocol() {
      return client.protocol;
    },
    execute: (stmt: InStatement) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      assertReadOnlySql(sql);
      return client.execute(stmt);
    },
    executeMultiple: blocked("EXECUTE_MULTIPLE"),
    batch: blocked("BATCH"),
    transaction: blocked("TRANSACTION"),
    migrate: blocked("MIGRATE"),
    sync: blocked("SYNC"),
    reconnect: () => client.reconnect(),
    close: () => client.close(),
  } as unknown as Client;
}

function summarizePublicReadIssues(
  report: PublicReadConsistencyReport,
): string[] {
  const issues: string[] = [];
  if (report.missingAnimeIds.length > 0) {
    issues.push(`missing_anime:${report.missingAnimeIds.length}`);
  }
  if (report.staleAnimeIds.length > 0) {
    issues.push(`stale_anime:${report.staleAnimeIds.length}`);
  }
  if (report.orphanAnimeIds.length > 0) {
    issues.push(`orphan_anime:${report.orphanAnimeIds.length}`);
  }
  if (report.missingEpisodeIds.length > 0) {
    issues.push(`missing_episode:${report.missingEpisodeIds.length}`);
  }
  if (report.staleEpisodeIds.length > 0) {
    issues.push(`stale_episode:${report.staleEpisodeIds.length}`);
  }
  if (report.orphanEpisodeIds.length > 0) {
    issues.push(`orphan_episode:${report.orphanEpisodeIds.length}`);
  }
  if (report.missingAliasOldIds.length > 0) {
    issues.push(`missing_alias:${report.missingAliasOldIds.length}`);
  }
  if (report.staleAliasOldIds.length > 0) {
    issues.push(`stale_alias:${report.staleAliasOldIds.length}`);
  }
  if (report.orphanAliasOldIds.length > 0) {
    issues.push(`orphan_alias:${report.orphanAliasOldIds.length}`);
  }
  return issues;
}

export interface KitsuFourDbImportOptions {
  /** DRY-RUN é SEMPRE o padrão. Zero mutações SQL serão executadas quando true. */
  dryRun?: boolean;
  /** Confirmação explícita obrigatória quando dryRun=false. */
  confirm?: boolean;
  /** Se fornecido, importa apenas esses IDs Kitsu em vez de varrer /anime paginado. */
  animeIds?: number[];
  /** URL inicial da listagem /anime (para retomada via checkpoint). */
  startPageUrl?: string | null;
  /** Limite máximo de páginas de /anime a buscar nesta execução. */
  maxPages?: number;
  /** Tamanho do lote SQL em batch. */
  batchSize?: number;
  /** Pula importação de entidades (hikari-entities). */
  skipEntities?: boolean;
  /** Pula importação de episódios/temporadas (hikari-episodes). */
  skipEpisodes?: boolean;
  /**
   * @deprecated A reconstrução e validação de hikari-public-read agora é obrigatória
   * e automática em toda execução real (e planejada automaticamente em DRY-RUN quando os clientes estiverem disponíveis).
   */
  rebuildPublicRead?: boolean;
  /** Checkpoint inicial para retomada. */
  initialCheckpoint?: KitsuImportCheckpoint | null;
  /** Caminho informativo do checkpoint para o relatório. */
  checkpointPath?: string | null;
  /** Callback para persistir checkpoint após cada página. */
  onCheckpoint?: (checkpoint: KitsuImportCheckpoint) => Promise<void> | void;
  /** Callback de log estruturado (sem segredos). */
  onLog?: (message: string) => void;
  /** Cliente Kitsu customizado (para testes ou tuning de rate-limit). */
  kitsuClient?: KitsuApiClient;
  /** Clientes dos 4 bancos Turso (opcionais em DRY-RUN quando não quiser checar fontes existentes). */
  dbClients?: Partial<FourDbClients>;
  /** Snapshot prévio de fontes e URLs de reprodução do Hikari para reassociação segura. */
  playbackSnapshot?: PlaybackSnapshot | null;
  /** Manifesto validado dos backups dos quatro bancos. */
  backupManifest?: FourDbBackupManifest | null;
  /** true somente quando o CLI recalculou os hashes dos quatro dumps e evidências. */
  backupFilesVerified?: boolean;
}

function emptyCounts(): KitsuImportTableCounts {
  return {
    hikariCatalog: {
      catalog_anime: 0,
      anime_alias: 0,
      catalog_anime_id_alias: 0,
    },
    hikariEntities: {
      catalog_character: 0,
      catalog_studio: 0,
      catalog_company: 0,
      catalog_person: 0,
      anime_character: 0,
      character_voice_actor: 0,
      anime_studio: 0,
      anime_company: 0,
      anime_staff: 0,
    },
    hikariEpisodes: {
      catalog_season: 0,
      catalog_episode: 0,
      episode_sources_preserved: 0,
    },
    hikariPublicRead: {
      public_anime_projection: 0,
      public_episode_projection: 0,
      public_anime_alias_projection: 0,
    },
  };
}

function emptyCoverage(): KitsuImportCoverageReport {
  return {
    animesTotal: 0,
    animesWithMalId: 0,
    animesWithAnilistId: 0,
    animesWithCover: 0,
    animesWithBanner: 0,
    animesWithSynopsis: 0,
    animesWithSeasonAndYear: 0,
    animesWithCharacters: 0,
    animesWithVoiceActors: 0,
    animesWithStaff: 0,
    animesWithStudios: 0,
    animesWithCompanies: 0,
    animesWithEpisodes: 0,
    externalImageUrlsObserved: 0,
    missingEpisodeAirdates: 0,
    missingEpisodeSynopses: 0,
    unmappedProductionRoles: {},
    unavailableFromKitsu: [...KITSU_UNAVAILABLE_FIELDS],
    unreconstructableRelations: [...KITSU_UNRECONSTRUCTABLE_RELATIONS],
  };
}

function buildCatalogStatements(bundle: MappedAnimeBundle, nowIso: string): InStatement[] {
  const a = bundle.anime;
  const statements: InStatement[] = [
    {
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "titleRomaji", "titleEnglish", "titleNative",
        "cover", "banner", "synopsis",
        "format", "status", "episodesCount", "year", "season",
        "genres", "trailerId", "title_norm", "search_blob",
        "hidden", "score", "popularity", "trending",
        "country_of_origin", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("id") DO UPDATE SET
        "title" = COALESCE(NULLIF(trim("catalog_anime"."title"), ''), excluded."title"),
        "anilistId" = COALESCE("catalog_anime"."anilistId", excluded."anilistId"),
        "malId" = COALESCE("catalog_anime"."malId", excluded."malId"),
        "kitsuId" = COALESCE("catalog_anime"."kitsuId", excluded."kitsuId"),
        "titleRomaji" = COALESCE(NULLIF(trim("catalog_anime"."titleRomaji"), ''), excluded."titleRomaji"),
        "titleEnglish" = COALESCE(NULLIF(trim("catalog_anime"."titleEnglish"), ''), excluded."titleEnglish"),
        "titleNative" = COALESCE(NULLIF(trim("catalog_anime"."titleNative"), ''), excluded."titleNative"),
        "cover" = COALESCE(NULLIF(trim("catalog_anime"."cover"), ''), excluded."cover"),
        "banner" = COALESCE(NULLIF(trim("catalog_anime"."banner"), ''), excluded."banner"),
        "synopsis" = COALESCE(NULLIF(trim("catalog_anime"."synopsis"), ''), excluded."synopsis"),
        "format" = COALESCE(NULLIF(trim("catalog_anime"."format"), ''), excluded."format"),
        "status" = COALESCE(NULLIF(trim("catalog_anime"."status"), ''), excluded."status"),
        "episodesCount" = COALESCE("catalog_anime"."episodesCount", excluded."episodesCount"),
        "year" = COALESCE("catalog_anime"."year", excluded."year"),
        "season" = COALESCE(NULLIF(trim("catalog_anime"."season"), ''), excluded."season"),
        "genres" = CASE
          WHEN "catalog_anime"."genres" IS NOT NULL AND trim("catalog_anime"."genres") NOT IN ('', '[]') THEN "catalog_anime"."genres"
          ELSE excluded."genres"
        END,
        "trailerId" = COALESCE(NULLIF(trim("catalog_anime"."trailerId"), ''), excluded."trailerId"),
        "title_norm" = COALESCE(NULLIF(trim("catalog_anime"."title_norm"), ''), excluded."title_norm"),
        "search_blob" = COALESCE(NULLIF(trim("catalog_anime"."search_blob"), ''), excluded."search_blob"),
        "hidden" = "catalog_anime"."hidden",
        "score" = COALESCE("catalog_anime"."score", excluded."score"),
        "popularity" = COALESCE("catalog_anime"."popularity", excluded."popularity"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        (NULLIF(trim("catalog_anime"."title"), '') IS NULL AND NULLIF(trim(excluded."title"), '') IS NOT NULL)
        OR ("catalog_anime"."anilistId" IS NULL AND excluded."anilistId" IS NOT NULL)
        OR ("catalog_anime"."malId" IS NULL AND excluded."malId" IS NOT NULL)
        OR ("catalog_anime"."kitsuId" IS NULL AND excluded."kitsuId" IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."titleRomaji"), '') IS NULL AND NULLIF(trim(excluded."titleRomaji"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."titleEnglish"), '') IS NULL AND NULLIF(trim(excluded."titleEnglish"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."titleNative"), '') IS NULL AND NULLIF(trim(excluded."titleNative"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."cover"), '') IS NULL AND NULLIF(trim(excluded."cover"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."banner"), '') IS NULL AND NULLIF(trim(excluded."banner"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."synopsis"), '') IS NULL AND NULLIF(trim(excluded."synopsis"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."format"), '') IS NULL AND NULLIF(trim(excluded."format"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."status"), '') IS NULL AND NULLIF(trim(excluded."status"), '') IS NOT NULL)
        OR ("catalog_anime"."episodesCount" IS NULL AND excluded."episodesCount" IS NOT NULL)
        OR ("catalog_anime"."year" IS NULL AND excluded."year" IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."season"), '') IS NULL AND NULLIF(trim(excluded."season"), '') IS NOT NULL)
        OR (( "catalog_anime"."genres" IS NULL OR trim("catalog_anime"."genres") IN ('', '[]')) AND excluded."genres" IS NOT NULL AND trim(excluded."genres") NOT IN ('', '[]'))
        OR (NULLIF(trim("catalog_anime"."trailerId"), '') IS NULL AND NULLIF(trim(excluded."trailerId"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."title_norm"), '') IS NULL AND NULLIF(trim(excluded."title_norm"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_anime"."search_blob"), '') IS NULL AND NULLIF(trim(excluded."search_blob"), '') IS NOT NULL)
        OR ("catalog_anime"."score" IS NULL AND excluded."score" IS NOT NULL)
        OR ("catalog_anime"."popularity" IS NULL AND excluded."popularity" IS NOT NULL)`,
      args: [
        a.id,
        a.title,
        a.anilistId,
        a.malId,
        a.kitsuId,
        a.titleRomaji,
        a.titleEnglish,
        a.titleNative,
        a.cover,
        a.banner,
        a.synopsis,
        a.format,
        a.status,
        a.episodesCount,
        a.year,
        a.season,
        JSON.stringify(a.genres),
        a.trailerId,
        a.title_norm,
        a.search_blob,
        a.hidden,
        a.score,
        a.popularity,
        a.trending,
        a.country_of_origin,
        nowIso,
        nowIso,
      ],
    },
  ];

  for (const alias of bundle.aliases) {
    statements.push({
      sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
        VALUES (?, ?, ?)
        ON CONFLICT("anime_id", "alias_norm") DO UPDATE SET
          "alias" = COALESCE(NULLIF(trim("anime_alias"."alias"), ''), excluded."alias")`,
      args: [alias.anime_id, alias.alias, alias.alias_norm],
    });
  }

  for (const idAlias of bundle.idAliases) {
    statements.push({
      sql: `INSERT INTO "catalog_anime_id_alias" (
        "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
        "title_norm", "format", "year", "is_dubbed", "created_at", "updated_at"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("old_id") DO UPDATE SET
        "current_id" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."current_id"), ''), excluded."current_id"),
        "anilist_id" = COALESCE("catalog_anime_id_alias"."anilist_id", excluded."anilist_id"),
        "mal_id" = COALESCE("catalog_anime_id_alias"."mal_id", excluded."mal_id"),
        "kitsu_id" = COALESCE("catalog_anime_id_alias"."kitsu_id", excluded."kitsu_id"),
        "title_norm" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."title_norm"), ''), excluded."title_norm"),
        "format" = COALESCE(NULLIF(trim("catalog_anime_id_alias"."format"), ''), excluded."format"),
        "year" = COALESCE("catalog_anime_id_alias"."year", excluded."year"),
        "updated_at" = excluded."updated_at"`,
      args: [
        idAlias.old_id,
        idAlias.current_id,
        idAlias.anilist_id,
        idAlias.mal_id,
        idAlias.kitsu_id,
        idAlias.title_norm,
        idAlias.format,
        idAlias.year,
        idAlias.is_dubbed,
        nowIso,
        nowIso,
      ],
    });
  }

  return statements;
}

export function buildKitsuEntityStatements(bundle: MappedAnimeBundle, nowIso = new Date().toISOString()): InStatement[] {
  const statements: InStatement[] = [];

  for (const ch of bundle.characters) {
    statements.push({
      sql: `INSERT INTO "catalog_character" (
        "id", "name", "nativeName", "imageUrl", "description", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("id") DO UPDATE SET
        "name" = COALESCE(NULLIF(trim("catalog_character"."name"), ''), excluded."name"),
        "nativeName" = COALESCE(NULLIF(trim("catalog_character"."nativeName"), ''), excluded."nativeName"),
        "imageUrl" = COALESCE(NULLIF(trim("catalog_character"."imageUrl"), ''), excluded."imageUrl"),
        "description" = COALESCE(NULLIF(trim("catalog_character"."description"), ''), excluded."description"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        (NULLIF(trim("catalog_character"."name"), '') IS NULL AND NULLIF(trim(excluded."name"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_character"."nativeName"), '') IS NULL AND NULLIF(trim(excluded."nativeName"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_character"."imageUrl"), '') IS NULL AND NULLIF(trim(excluded."imageUrl"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_character"."description"), '') IS NULL AND NULLIF(trim(excluded."description"), '') IS NOT NULL)`,
      args: [ch.id, ch.name, ch.nativeName, ch.imageUrl, ch.description, nowIso, nowIso],
    });
  }

  for (const p of bundle.people) {
    statements.push({
      sql: `INSERT INTO "catalog_person" (
        "id", "name", "nativeName", "imageUrl", "biography", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("id") DO UPDATE SET
        "name" = COALESCE(NULLIF(trim("catalog_person"."name"), ''), excluded."name"),
        "nativeName" = COALESCE(NULLIF(trim("catalog_person"."nativeName"), ''), excluded."nativeName"),
        "imageUrl" = COALESCE(NULLIF(trim("catalog_person"."imageUrl"), ''), excluded."imageUrl"),
        "biography" = COALESCE(NULLIF(trim("catalog_person"."biography"), ''), excluded."biography"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        (NULLIF(trim("catalog_person"."name"), '') IS NULL AND NULLIF(trim(excluded."name"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_person"."nativeName"), '') IS NULL AND NULLIF(trim(excluded."nativeName"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_person"."imageUrl"), '') IS NULL AND NULLIF(trim(excluded."imageUrl"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_person"."biography"), '') IS NULL AND NULLIF(trim(excluded."biography"), '') IS NOT NULL)`,
      args: [p.id, p.name, p.nativeName, p.imageUrl, p.biography, nowIso, nowIso],
    });
  }

  for (const st of bundle.studios) {
    // UNIQUE("name") can collide across Kitsu producer IDs sharing the exact same name;
    // update by conflict safely without losing links.
    statements.push({
      sql: `INSERT INTO "catalog_studio" (
        "id", "name", "logoUrl", "establishedYear", "description", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("name") DO UPDATE SET
        "logoUrl" = COALESCE("catalog_studio"."logoUrl", excluded."logoUrl"),
        "establishedYear" = COALESCE("catalog_studio"."establishedYear", excluded."establishedYear"),
        "description" = COALESCE("catalog_studio"."description", excluded."description"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        ("catalog_studio"."logoUrl" IS NULL AND excluded."logoUrl" IS NOT NULL)
        OR ("catalog_studio"."establishedYear" IS NULL AND excluded."establishedYear" IS NOT NULL)
        OR ("catalog_studio"."description" IS NULL AND excluded."description" IS NOT NULL)`,
      args: [st.id, st.name, st.logoUrl, st.establishedYear, st.description, nowIso, nowIso],
    });
  }

  for (const comp of bundle.companies) {
    statements.push({
      sql: `INSERT INTO "catalog_company" (
        "id", "name", "logoUrl", "website", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT("name") DO UPDATE SET
        "logoUrl" = COALESCE("catalog_company"."logoUrl", excluded."logoUrl"),
        "website" = COALESCE("catalog_company"."website", excluded."website"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        ("catalog_company"."logoUrl" IS NULL AND excluded."logoUrl" IS NOT NULL)
        OR ("catalog_company"."website" IS NULL AND excluded."website" IS NOT NULL)`,
      args: [comp.id, comp.name, comp.logoUrl, comp.website, nowIso, nowIso],
    });
  }

  const charIds = new Set(bundle.characters.map((c) => c.id));
  const personIds = new Set(bundle.people.map((p) => p.id));
  const studioById = new Map(bundle.studios.map((s) => [s.id, s]));
  const companyById = new Map(bundle.companies.map((c) => [c.id, c]));

  for (const rel of bundle.animeCharacters) {
    if (!charIds.has(rel.characterId)) continue;
    statements.push({
      sql: `INSERT INTO "anime_character" ("animeId", "characterId", "role", "createdAt")
        VALUES (?, ?, ?, ?)
        ON CONFLICT("animeId", "characterId") DO UPDATE SET
          "role" = COALESCE(NULLIF(trim("anime_character"."role"), ''), excluded."role")`,
      args: [rel.animeId, rel.characterId, rel.role, nowIso],
    });
  }

  for (const va of bundle.voiceActors) {
    if (!charIds.has(va.characterId) || !personIds.has(va.personId)) continue;
    statements.push({
      sql: `INSERT INTO "character_voice_actor" (
        "animeId", "characterId", "personId", "language", "createdAt"
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT("animeId", "characterId", "personId", "language") DO NOTHING`,
      args: [va.animeId, va.characterId, va.personId, va.language, nowIso],
    });
  }

  for (const rel of bundle.animeStudios) {
    const studio = studioById.get(rel.studioId);
    if (!studio) continue;
    statements.push({
      sql: `INSERT INTO "anime_studio" ("animeId", "studioId", "isMain", "createdAt")
        SELECT ?, s."id", ?, ?
        FROM "catalog_studio" s
        WHERE s."name" = ?
        ON CONFLICT("animeId", "studioId") DO UPDATE SET
          "isMain" = MAX("anime_studio"."isMain", excluded."isMain")`,
      args: [rel.animeId, rel.isMain, nowIso, studio.name],
    });
  }

  for (const rel of bundle.animeCompanies) {
    const company = companyById.get(rel.companyId);
    if (!company) continue;
    statements.push({
      sql: `INSERT INTO "anime_company" ("animeId", "companyId", "role", "createdAt")
        SELECT ?, c."id", ?, ?
        FROM "catalog_company" c
        WHERE c."name" = ?
        ON CONFLICT("animeId", "companyId", "role") DO NOTHING`,
      args: [rel.animeId, rel.role, nowIso, company.name],
    });
  }

  for (const st of bundle.staff) {
    if (!personIds.has(st.personId)) continue;
    statements.push({
      sql: `INSERT INTO "anime_staff" ("animeId", "personId", "role", "createdAt")
        VALUES (?, ?, ?, ?)
        ON CONFLICT("animeId", "personId", "role") DO NOTHING`,
      args: [st.animeId, st.personId, st.role, nowIso],
    });
  }

  return statements;
}

function buildEpisodeStatements(bundle: MappedAnimeBundle, nowIso: string): InStatement[] {
  const statements: InStatement[] = [];

  for (const season of bundle.seasons) {
    statements.push({
      sql: `INSERT INTO "catalog_season" ("animeId", "number", "title", "position", "createdAt")
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT("animeId", "number") DO UPDATE SET
          "title" = COALESCE(NULLIF(trim("catalog_season"."title"), ''), excluded."title"),
          "position" = COALESCE("catalog_season"."position", excluded."position")
        WHERE
          (NULLIF(trim("catalog_season"."title"), '') IS NULL AND NULLIF(trim(excluded."title"), '') IS NOT NULL)
          OR ("catalog_season"."position" IS NULL AND excluded."position" IS NOT NULL)`,
      args: [season.animeId, season.number, season.title, season.position, nowIso],
    });
  }

  // NEVER writes fake videoUrl* or overwrites existing playable URLs / audio / badges / openings!
  for (const ep of bundle.episodes) {
    statements.push({
      sql: `INSERT INTO "catalog_episode" (
        "id", "animeId", "seasonNumber", "number",
        "title", "duration", "synopsis", "thumbnail",
        "published", "publishedAt", "createdAt", "updatedAt"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT("animeId", "seasonNumber", "number") DO UPDATE SET
        "thumbnail" = COALESCE(NULLIF(trim("catalog_episode"."thumbnail"), ''), excluded."thumbnail"),
        "title" = COALESCE(NULLIF(trim("catalog_episode"."title"), ''), excluded."title"),
        "duration" = COALESCE(NULLIF(trim("catalog_episode"."duration"), ''), excluded."duration"),
        "synopsis" = COALESCE(NULLIF(trim("catalog_episode"."synopsis"), ''), excluded."synopsis"),
        "publishedAt" = COALESCE("catalog_episode"."publishedAt", excluded."publishedAt"),
        "updatedAt" = excluded."updatedAt"
      WHERE
        (NULLIF(trim("catalog_episode"."thumbnail"), '') IS NULL AND NULLIF(trim(excluded."thumbnail"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_episode"."title"), '') IS NULL AND NULLIF(trim(excluded."title"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_episode"."duration"), '') IS NULL AND NULLIF(trim(excluded."duration"), '') IS NOT NULL)
        OR (NULLIF(trim("catalog_episode"."synopsis"), '') IS NULL AND NULLIF(trim(excluded."synopsis"), '') IS NOT NULL)
        OR ("catalog_episode"."publishedAt" IS NULL AND excluded."publishedAt" IS NOT NULL)`,
      args: [
        ep.id,
        ep.animeId,
        ep.seasonNumber,
        ep.number,
        ep.title,
        ep.duration,
        ep.synopsis,
        ep.thumbnail,
        ep.published,
        ep.publishedAt,
        nowIso,
        nowIso,
      ],
    });
  }

  return statements;
}

async function runStatementsChunked(
  client: Client,
  statements: InStatement[],
  batchSize: number,
  dryRun: boolean,
): Promise<number> {
  if (statements.length === 0) return 0;
  for (const stmt of statements) {
    const sql = typeof stmt === "string" ? stmt : stmt.sql;
    assertMutationAllowed(dryRun, sql);
  }
  if (dryRun) return 0;

  let executed = 0;
  for (let i = 0; i < statements.length; i += batchSize) {
    const chunk = statements.slice(i, i + batchSize);
    await client.batch(chunk, "write");
    executed += chunk.length;
  }
  return executed;
}

function accumulateCoverage(
  coverage: KitsuImportCoverageReport,
  bundle: MappedAnimeBundle,
): void {
  coverage.animesTotal += 1;
  if (bundle.coverage.hasMalId) coverage.animesWithMalId += 1;
  if (bundle.coverage.hasAnilistId) coverage.animesWithAnilistId += 1;
  if (bundle.coverage.hasCover) coverage.animesWithCover += 1;
  if (bundle.coverage.hasBanner) coverage.animesWithBanner += 1;
  if (bundle.coverage.hasSynopsis) coverage.animesWithSynopsis += 1;
  if (bundle.coverage.hasSeasonAndYear) coverage.animesWithSeasonAndYear += 1;
  if (bundle.animeCharacters.length > 0) coverage.animesWithCharacters += 1;
  if (bundle.voiceActors.length > 0) coverage.animesWithVoiceActors += 1;
  if (bundle.staff.length > 0) coverage.animesWithStaff += 1;
  if (bundle.animeStudios.length > 0) coverage.animesWithStudios += 1;
  if (bundle.animeCompanies.length > 0) coverage.animesWithCompanies += 1;
  if (bundle.episodes.length > 0) coverage.animesWithEpisodes += 1;
  coverage.externalImageUrlsObserved += bundle.coverage.externalImageUrls;
  coverage.missingEpisodeAirdates += bundle.coverage.missingEpisodeAirdates;
  coverage.missingEpisodeSynopses += bundle.coverage.missingEpisodeSynopses;

  for (const role of bundle.coverage.unmappedProductionRoles) {
    coverage.unmappedProductionRoles[role] =
      (coverage.unmappedProductionRoles[role] ?? 0) + 1;
  }
}

export async function runKitsuFourDbImport(
  options: KitsuFourDbImportOptions = {},
): Promise<KitsuImportReport> {
  const dryRun = options.dryRun !== false;
  const confirm = options.confirm === true;
  if (!dryRun && !confirm) {
    throw new Error(
      "Importação real bloqueada: exige dryRun=false e confirm=true. O modo padrão é DRY-RUN.",
    );
  }

  if (options.maxPages !== undefined) {
    if (!Number.isSafeInteger(options.maxPages) || options.maxPages <= 0) {
      throw new Error(`Parâmetro maxPages inválido: ${String(options.maxPages)}.`);
    }
  }
  if (options.batchSize !== undefined) {
    if (!Number.isSafeInteger(options.batchSize) || options.batchSize <= 0) {
      throw new Error(`Parâmetro batchSize inválido: ${String(options.batchSize)}.`);
    }
  }
  if (options.animeIds !== undefined) {
    if (options.animeIds.length === 0) {
      throw new Error("Parâmetro animeIds inválido: lista vazia.");
    }
    for (const id of options.animeIds) {
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error(`Parâmetro animeIds inválido: "${String(id)}" não é um ID Kitsu positivo.`);
      }
    }
  }

  const partialFlags: string[] = [];
  if (options.skipEntities) partialFlags.push("skipEntities");
  // skipEpisodes é um modo completo de catálogo: episódios não fazem parte desta carga.
  if (options.maxPages !== undefined) partialFlags.push(`maxPages=${options.maxPages}`);
  if (options.animeIds !== undefined) partialFlags.push("animeIds");
  const isPartialRun = partialFlags.length > 0;

  if (!dryRun && isPartialRun) {
    throw new PartialImportBlockedError(partialFlags);
  }
  if (!dryRun && options.initialCheckpoint?.partial === true) {
    throw new PartialImportBlockedError(["checkpoint_marcado_como_parcial"]);
  }

  const rawClients = options.dbClients ?? {};
  // Separação estrutural: em DRY-RUN TODOS os clientes são encapsulados em proxy somente leitura.
  const clients: Partial<FourDbClients> = dryRun
    ? {
        ...(rawClients.catalog ? { catalog: createReadOnlyClientProxy(rawClients.catalog) } : {}),
        ...(rawClients.entities ? { entities: createReadOnlyClientProxy(rawClients.entities) } : {}),
        ...(rawClients.episodes ? { episodes: createReadOnlyClientProxy(rawClients.episodes) } : {}),
        ...(rawClients.publicRead ? { publicRead: createReadOnlyClientProxy(rawClients.publicRead) } : {}),
      }
    : {
        ...(rawClients.catalog ? { catalog: createTransactionalClientProxy(rawClients.catalog) } : {}),
        ...(rawClients.entities ? { entities: createTransactionalClientProxy(rawClients.entities) } : {}),
        ...(rawClients.episodes ? { episodes: createTransactionalClientProxy(rawClients.episodes) } : {}),
        ...(rawClients.publicRead ? { publicRead: createTransactionalClientProxy(rawClients.publicRead) } : {}),
      };

  if (!dryRun) {
    const backupValidation = validateFourDbBackupManifest(options.backupManifest);
    if (!backupValidation.valid || options.backupFilesVerified !== true) {
      throw new Error(
        `Importação bloqueada antes de qualquer escrita: manifesto/arquivos de backup não verificados. ${[
          ...backupValidation.errors,
          ...(options.backupFilesVerified === true ? [] : ["SHA-256 dos quatro dumps e evidências não foi verificado pelo CLI"]),
        ].join("; ")}`,
      );
    }
    const requiredClients: Array<[keyof FourDbClients, Client | undefined]> = [
      ["catalog", rawClients.catalog],
      ["entities", rawClients.entities],
      ["episodes", rawClients.episodes],
      ["publicRead", rawClients.publicRead],
    ];
    const dbNames: Record<keyof FourDbClients, string> = {
      catalog: "hikari-catalog",
      entities: "hikari-entities",
      episodes: "hikari-episodes",
      publicRead: "hikari-public-read",
    };
    for (const [db, client] of requiredClients) {
      const dbName = dbNames[db];
      if (!client) throw new Error(`Importação bloqueada: cliente ausente para ${dbName}.`);
      if (typeof client.transaction !== "function") {
        throw new Error(`Importação bloqueada: ${dbName} não oferece client.transaction. Nenhuma escrita foi iniciada.`);
      }
      const probe = await client.transaction("write");
      if (typeof probe.commit !== "function" || typeof probe.rollback !== "function" || typeof probe.execute !== "function") {
        try { await probe.rollback(); } catch { /* ignore probe cleanup */ }
        throw new Error(`Importação bloqueada: transação inválida em ${dbName}.`);
      }
      await probe.rollback();
    }
  }

  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const batchSize = Math.max(1, Math.min(200, options.batchSize ?? 50));
  const kitsu = options.kitsuClient ?? new KitsuApiClient();
  const log = options.onLog ?? (() => {});

  const kitsuStatsBefore = kitsu.getStats();
  const counts = emptyCounts();
  const coverage = emptyCoverage();
  const anomalies: string[] = [];
  const failedAnimes: Array<{ kitsuId: number; error: string }> = [];
  const pendingAnimesById = new Map<string, KitsuIncompleteAnimeEntry>();
  const truncatedAnimeIds = new Set<string>();
  const identifierConflictIds = new Set<string>();
  const missingRequestedIds: number[] = [];
  let listPaginationIncomplete = false;
  const seenCharIds = new Set<string>();
  const seenPersonIds = new Set<string>();
  const seenStudioNames = new Set<string>();
  const seenCompanyNames = new Set<string>();
  const canonicalEpisodeIds = new Set<string>();

  const checkpoint: KitsuImportCheckpoint = options.initialCheckpoint
    ? {
        ...options.initialCheckpoint,
        processedAnimeIds: [...options.initialCheckpoint.processedAnimeIds],
        incompleteAnimeIds: options.initialCheckpoint.incompleteAnimeIds
          ? options.initialCheckpoint.incompleteAnimeIds.map((entry) => ({
              ...entry,
              reasons: [...entry.reasons],
            }))
          : [],
        partial: isPartialRun || Boolean(options.initialCheckpoint.partial),
        partialCommitState: options.initialCheckpoint.partialCommitState ?? null,
      }
    : {
        version: 1,
        startedAt,
        updatedAt: startedAt,
        nextPageUrl: options.startPageUrl ?? null,
        pagesCompleted: 0,
        processedAnimeIds: [],
        incompleteAnimeIds: [],
        partial: isPartialRun,
        partialCommitState: null,
        completed: false,
      };
  let partialCommitState: KitsuImportPartialCommitState | null =
    checkpoint.partialCommitState ?? null;

  // Garante que qualquer anime registrado como incompleto no checkpoint seja SEMPRE reprocessado na retomada.
  const incompleteFromCheckpoint = new Set(
    (checkpoint.incompleteAnimeIds ?? []).map((entry) => entry.canonicalId),
  );
  const processedSet = new Set(
    checkpoint.processedAnimeIds.filter((id) => !incompleteFromCheckpoint.has(id)),
  );
  checkpoint.processedAnimeIds = Array.from(processedSet);

  for (const prev of checkpoint.incompleteAnimeIds ?? []) {
    pendingAnimesById.set(prev.canonicalId, prev);
  }

  let pagesFetched = 0;
  let animesProcessed = 0;
  let animesSkippedFromCheckpoint = 0;
  let mutationsAttempted = 0;
  let mutationsExecuted = 0;

  function recordIncompleteAnime(
    kitsuId: number,
    canonicalId: string,
    reasons: string[],
    isTruncated: boolean,
  ): void {
    const entry: KitsuIncompleteAnimeEntry = {
      kitsuId,
      canonicalId,
      reasons: Array.from(new Set(reasons)),
    };
    pendingAnimesById.set(canonicalId, entry);
    if (isTruncated) {
      truncatedAnimeIds.add(canonicalId);
    }
    processedSet.delete(canonicalId);
    checkpoint.processedAnimeIds = Array.from(processedSet);
    checkpoint.incompleteAnimeIds = Array.from(pendingAnimesById.values());
  }

  function clearIncompleteAnime(canonicalId: string): void {
    pendingAnimesById.delete(canonicalId);
    truncatedAnimeIds.delete(canonicalId);
    checkpoint.incompleteAnimeIds = Array.from(pendingAnimesById.values());
  }

  async function processSingleAnime(
    item: Awaited<ReturnType<KitsuApiClient["fetchAnimeById"]>>["item"],
    included: Awaited<ReturnType<KitsuApiClient["fetchAnimeById"]>>["included"],
  ): Promise<void> {
    if (!item?.id) return;
    const kitsuId = Number(item.id);
    if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0) {
      anomalies.push(`Anime com ID Kitsu inválido ignorado: ${String(item.id)}`);
      return;
    }

    const canonicalId = `kitsu-${kitsuId}`;
    if (processedSet.has(canonicalId)) {
      animesSkippedFromCheckpoint += 1;
      return;
    }

    try {
      const [charsRes, staffRes, prodRes, epsRes] = await Promise.all([
        options.skipEntities
          ? Promise.resolve(null)
          : kitsu.fetchAnimeCharacters(kitsuId),
        options.skipEntities
          ? Promise.resolve(null)
          : kitsu.fetchAnimeStaff(kitsuId),
        options.skipEntities
          ? Promise.resolve(null)
          : kitsu.fetchAnimeProductions(kitsuId),
        options.skipEpisodes
          ? Promise.resolve(null)
          : kitsu.fetchAnimeEpisodes(kitsuId),
      ]);

      pagesFetched +=
        (charsRes?.pagesFetched ?? 0) +
        (staffRes?.pagesFetched ?? 0) +
        (prodRes?.pagesFetched ?? 0) +
        (epsRes?.pagesFetched ?? 0);

      // Qualquer truncamento, resposta incompleta ou relação obrigatória ausente bloqueia ESTE anime!
      const animeBlockingReasons: string[] = [];
      let animeTruncated = false;

      if (!options.skipEntities) {
        for (const [label, res] of [
          ["characters", charsRes],
          ["staff", staffRes],
          ["productions", prodRes],
        ] as const) {
          if (!res) {
            animeBlockingReasons.push(`missing_required_relation:${label}`);
            continue;
          }
          if (res.maxPagesReachedWithoutEndConfirmation) {
            animeBlockingReasons.push(`max_pages_without_end_confirmation:${label}`);
            animeTruncated = true;
          }
          if (res.truncated) {
            animeBlockingReasons.push(`truncated_pagination:${label}`);
            animeTruncated = true;
          }
          if (res.incompleteResponse) {
            animeBlockingReasons.push(`incomplete_response:${label}`);
          }
        }
      }

      if (!options.skipEpisodes) {
        if (!epsRes) {
          animeBlockingReasons.push("missing_required_relation:episodes");
        } else {
          if (epsRes.maxPagesReachedWithoutEndConfirmation) {
            animeBlockingReasons.push("max_pages_without_end_confirmation:episodes");
            animeTruncated = true;
          }
          if (epsRes.truncated) {
            animeBlockingReasons.push("truncated_pagination:episodes");
            animeTruncated = true;
          }
          if (epsRes.incompleteResponse) {
            animeBlockingReasons.push("incomplete_response:episodes");
          }
        }
      }

      if (animeBlockingReasons.length > 0) {
        recordIncompleteAnime(kitsuId, canonicalId, animeBlockingReasons, animeTruncated);
        anomalies.push(
          `Anime ${canonicalId} bloqueado (incompleto; checkpoint não avançado): ${animeBlockingReasons.join(", ")}`,
        );
        return;
      }

      // Verifica conflito de identificadores em hikari-catalog antes de gravar
      if (clients.catalog) {
        const conflictCheck = await clients.catalog.execute({
          sql: `SELECT "id", "kitsuId" FROM "catalog_anime" WHERE "id" = ? OR "kitsuId" = ?`,
          args: [canonicalId, kitsuId],
        });
        const conflicts = conflictCheck.rows.filter((raw) => {
          const r = raw as Record<string, unknown>;
          const rowId = String(r.id ?? "");
          const rowKitsuId = Number(r.kitsuId);
          return (
            (rowId === canonicalId && Number.isSafeInteger(rowKitsuId) && rowKitsuId > 0 && rowKitsuId !== kitsuId) ||
            (rowKitsuId === kitsuId && rowId !== canonicalId)
          );
        });
        if (conflicts.length > 0) {
          const reason = `identifier_conflict:${canonicalId}`;
          identifierConflictIds.add(canonicalId);
          recordIncompleteAnime(kitsuId, canonicalId, [reason], false);
          anomalies.push(
            `Conflito de identificador para ${canonicalId}: registros divergentes encontrados em catalog_anime.`,
          );
          return;
        }
      }

      const bundle = mapKitsuAnimeBundle({
        anime: item,
        animeIncluded: included,
        charactersData: charsRes?.data ?? [],
        charactersIncluded: charsRes?.included ?? [],
        staffData: staffRes?.data ?? [],
        staffIncluded: staffRes?.included ?? [],
        productionsData: prodRes?.data ?? [],
        productionsIncluded: prodRes?.included ?? [],
        episodesData: epsRes?.episodes ?? [],
      });

      for (const ep of bundle.episodes) {
        canonicalEpisodeIds.add(ep.id);
      }

      const nowIso = new Date().toISOString();
      const catalogStmts = buildCatalogStatements(bundle, nowIso);
      const entityStmts = options.skipEntities ? [] : buildEntityStatements(bundle, nowIso);
      const episodeStmts = options.skipEpisodes ? [] : buildEpisodeStatements(bundle, nowIso);

      mutationsAttempted += catalogStmts.length + entityStmts.length + episodeStmts.length;

      if (!dryRun) {
        const committedDbs: string[] = [];
        let activeDb = "hikari-catalog";
        try {
          mutationsExecuted += await runStatementsChunked(
            clients.catalog!,
            catalogStmts,
            batchSize,
            false,
          );
          committedDbs.push("hikari-catalog");

          if (!options.skipEntities && entityStmts.length > 0) {
            activeDb = "hikari-entities";
            mutationsExecuted += await runStatementsChunked(
              clients.entities!,
              entityStmts,
              batchSize,
              false,
            );
            committedDbs.push("hikari-entities");
          }

          if (!options.skipEpisodes && episodeStmts.length > 0) {
            activeDb = "hikari-episodes";
            mutationsExecuted += await runStatementsChunked(
              clients.episodes!,
              episodeStmts,
              batchSize,
              false,
            );
            committedDbs.push("hikari-episodes");
          }
          if (partialCommitState?.animeId === canonicalId) {
            partialCommitState = null;
            checkpoint.partialCommitState = null;
          }
        } catch (writeErr) {
          const writeMsg = sanitizeKitsuErrorMessage(writeErr);
          if (committedDbs.length > 0) {
            partialCommitState = {
              animeId: canonicalId,
              committedDbs,
              failedDb: activeDb,
              error: writeMsg,
            };
            checkpoint.partialCommitState = partialCommitState;
            anomalies.push(
              `COMMIT PARCIAL DETECTADO em ${canonicalId}: confirmados=[${committedDbs.join(", ")}], falha_em=${activeDb} (${writeMsg}). Restaurar a partir do manifesto de backup ou reprocessar após corrigir a falha.`,
            );
          }
          throw writeErr;
        }
      }

      // Accumulate dry-run / executed table estimates
      counts.hikariCatalog.catalog_anime += 1;
      counts.hikariCatalog.anime_alias += bundle.aliases.length;
      counts.hikariCatalog.catalog_anime_id_alias += bundle.idAliases.length;

      for (const c of bundle.characters) seenCharIds.add(c.id);
      for (const p of bundle.people) seenPersonIds.add(p.id);
      for (const s of bundle.studios) seenStudioNames.add(s.name.toLowerCase());
      for (const c of bundle.companies) seenCompanyNames.add(c.name.toLowerCase());
      counts.hikariEntities.catalog_character = seenCharIds.size;
      counts.hikariEntities.catalog_person = seenPersonIds.size;
      counts.hikariEntities.catalog_studio = seenStudioNames.size;
      counts.hikariEntities.catalog_company = seenCompanyNames.size;
      counts.hikariEntities.anime_character += bundle.animeCharacters.length;
      counts.hikariEntities.character_voice_actor += bundle.voiceActors.length;
      counts.hikariEntities.anime_studio += bundle.animeStudios.length;
      counts.hikariEntities.anime_company += bundle.animeCompanies.length;
      counts.hikariEntities.anime_staff += bundle.staff.length;

      counts.hikariEpisodes.catalog_season += bundle.seasons.length;
      counts.hikariEpisodes.catalog_episode += bundle.episodes.length;

      counts.hikariPublicRead.public_anime_projection += 1;
      counts.hikariPublicRead.public_episode_projection += bundle.episodes.length;
      counts.hikariPublicRead.public_anime_alias_projection += bundle.idAliases.length;

      accumulateCoverage(coverage, bundle);
      for (const w of bundle.warnings) {
        anomalies.push(`${canonicalId}: ${w}`);
      }

      clearIncompleteAnime(canonicalId);
      processedSet.add(canonicalId);
      checkpoint.processedAnimeIds = Array.from(processedSet);
      animesProcessed += 1;
      log(
        `[kitsu-import:${dryRun ? "DRY_RUN" : "EXECUTE"}] ${canonicalId} (${bundle.anime.title}) chars=${bundle.animeCharacters.length} va=${bundle.voiceActors.length} staff=${bundle.staff.length} studios=${bundle.animeStudios.length} companies=${bundle.animeCompanies.length} eps=${bundle.episodes.length}`,
      );
    } catch (error) {
      const msg = sanitizeKitsuErrorMessage(error);
      failedAnimes.push({ kitsuId, error: msg });
      recordIncompleteAnime(kitsuId, canonicalId, [`fetch_or_write_failure:${msg}`], false);
      anomalies.push(`Falha ao importar kitsu-${kitsuId}: ${msg}`);
    }
  }

  // Count existing Hikari playback sources (read-only) so report proves preservation
  if (clients.episodes) {
    try {
      const res = await clients.episodes.execute(
        'SELECT COUNT(*) AS cnt FROM "episode_sources"',
      );
      counts.hikariEpisodes.episode_sources_preserved = Number(
        (res.rows[0] as Record<string, unknown> | undefined)?.cnt ?? 0,
      );
    } catch {
      // Ignore if episode_sources table not yet present in dry-run check
    }
  }

  if (options.animeIds && options.animeIds.length > 0) {
    for (const id of options.animeIds) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const canonicalId = `kitsu-${id}`;
      if (processedSet.has(canonicalId)) {
        animesSkippedFromCheckpoint += 1;
        continue;
      }
      try {
        const { item, included } = await kitsu.fetchAnimeById(id);
        pagesFetched += 1;
        if (!item) {
          missingRequestedIds.push(id);
          recordIncompleteAnime(id, canonicalId, ["anime_not_found_in_kitsu"], false);
          anomalies.push(`Anime kitsu-${id} não encontrado no Kitsu.`);
          continue;
        }
        await processSingleAnime(item, included);
      } catch (error) {
        const msg = sanitizeKitsuErrorMessage(error);
        failedAnimes.push({ kitsuId: id, error: msg });
        recordIncompleteAnime(id, canonicalId, [`fetch_anime_failed:${msg}`], false);
        anomalies.push(`Falha ao consultar kitsu-${id}: ${msg}`);
      }
    }
    checkpoint.nextPageUrl = null;
    checkpoint.partial = true;
    checkpoint.completed = false;
    checkpoint.updatedAt = new Date().toISOString();
    await options.onCheckpoint?.(checkpoint);
  } else {
    const maxPages =
      options.maxPages !== undefined
        ? Math.max(1, options.maxPages)
        : MAX_FULL_CATALOG_PAGES;
    let nextUrl: string | undefined = checkpoint.nextPageUrl ?? undefined;
    const visitedPageUrls = new Set<string>();

    for (let page = 0; page < maxPages; page += 1) {
      const visitKey = nextUrl ?? "__INITIAL_PAGE__";
      if (visitedPageUrls.has(visitKey)) {
        listPaginationIncomplete = true;
        anomalies.push(
          `Ciclo detectado na paginação da listagem /anime em ${visitKey}.`,
        );
        break;
      }
      visitedPageUrls.add(visitKey);

      const pageRes = await kitsu.fetchAnimePage(nextUrl);
      pagesFetched += 1;
      if (pageRes.incompleteResponse) {
        listPaginationIncomplete = true;
        anomalies.push(
          "Paginação da listagem /anime incompleta: página cheia sem links.next explícito.",
        );
      }

      for (const item of pageRes.items) {
        await processSingleAnime(item, pageRes.included);
      }

      checkpoint.pagesCompleted += 1;
      checkpoint.nextPageUrl = pageRes.nextUrl;
      checkpoint.partial = isPartialRun;
      checkpoint.completed =
        !isPartialRun &&
        !pageRes.nextUrl &&
        !listPaginationIncomplete &&
        pendingAnimesById.size === 0 &&
        failedAnimes.length === 0 &&
        !partialCommitState;
      checkpoint.updatedAt = new Date().toISOString();
      await options.onCheckpoint?.(checkpoint);

      if (!pageRes.nextUrl) break;
      nextUrl = pageRes.nextUrl;
    }

    if (checkpoint.nextPageUrl) {
      listPaginationIncomplete = true;
      if (options.maxPages === undefined && pagesFetched >= MAX_FULL_CATALOG_PAGES) {
        anomalies.push(
          `Limite de segurança de ${MAX_FULL_CATALOG_PAGES} páginas atingido sem confirmação de fim (links.next !== null).`,
        );
      }
    }
  }

  let publicReadPlanned: KitsuImportReport["publicReadPlanned"] = null;
  let publicReadReconciled = false;
  let publicReadConsistent = false;
  let publicReadConsistencyIssues: string[] = [];
  let playbackReassociation: KitsuImportReport["playbackReassociation"] = null;
  let orphanEpisodeSourceIds: string[] = [];
  const blockingIssues: string[] = [];
  const playbackBlockingIssues: string[] = [];

  if (clients.episodes && !options.skipEpisodes) {
    if (options.playbackSnapshot) {
      const reReport = await reassociatePlaybackSnapshot(options.playbackSnapshot, {
        episodesClient: clients.episodes,
        catalogClient: clients.catalog ?? null,
        canonicalEpisodeIds:
          canonicalEpisodeIds.size > 0 ? canonicalEpisodeIds : undefined,
        dryRun,
      });
      playbackReassociation = {
        matchedByExactId: reReport.matchedByExactId,
        matchedByAnimeSeasonNumber: reReport.matchedByAnimeSeasonNumber,
        matchedByKitsuIdSeasonNumber: reReport.matchedByKitsuIdSeasonNumber,
        sourcesReassociated: reReport.sourcesReassociated,
        sourcesRecreated: reReport.sourcesRecreated,
        sourcesMaintained: reReport.sourcesMaintained,
        sourcesSkippedUnresolved: reReport.sourcesSkippedUnresolved,
        episodesRestored: reReport.episodesRestored,
        ambiguousCount: reReport.ambiguousMatches.length,
        ambiguous: reReport.ambiguousMatches,
        pendingCount: reReport.pendingReassociation.length,
        pending: reReport.pendingReassociation,
      };
      orphanEpisodeSourceIds = reReport.orphanEpisodeSourceIds;
      for (const p of reReport.pendingReassociation) {
        anomalies.push(
          `Pendência de reassociação (${p.kind} ${p.id}): ${p.reason}`,
        );
      }
      if (!reReport.ok) playbackBlockingIssues.push("reassociation_not_ok");
      if (reReport.ambiguousMatches.length > 0) {
        playbackBlockingIssues.push(`ambiguous_matches:${reReport.ambiguousMatches.length}`);
      }
      if (reReport.pendingReassociation.length > 0) {
        playbackBlockingIssues.push(
          `pending_reassociation:${reReport.pendingReassociation.length}`,
        );
      }
      if (reReport.sourcesSkippedUnresolved > 0) {
        playbackBlockingIssues.push(
          `skipped_unresolved_sources:${reReport.sourcesSkippedUnresolved}`,
        );
      }
    } else {
      orphanEpisodeSourceIds = await findOrphanEpisodeSources(
        clients.episodes,
        clients.catalog ?? null,
      );
    }

    if (orphanEpisodeSourceIds.length > 0) {
      playbackBlockingIssues.push(
        `orphan_episode_sources:${orphanEpisodeSourceIds.length}`,
      );
      anomalies.push(
        `Fontes órfãs detectadas em episode_sources: ${orphanEpisodeSourceIds.length} (${orphanEpisodeSourceIds.slice(0, 10).join(", ")})`,
      );
    }
  }

  const pendingAnimes = Array.from(pendingAnimesById.values());
  const kitsuStatsAfter = kitsu.getStats();
  const recoveredFailures = Math.max(
    0,
    kitsuStatsAfter.recoveredFailures - kitsuStatsBefore.recoveredFailures,
  );
  const unrecoveredFailures = Math.max(
    0,
    kitsuStatsAfter.unrecoveredFailures - kitsuStatsBefore.unrecoveredFailures,
  );

  const hasPlaybackBlockingIssues = playbackBlockingIssues.length > 0;
  const hasIncompleteAnimes =
    pendingAnimes.length > 0 ||
    failedAnimes.length > 0 ||
    truncatedAnimeIds.size > 0 ||
    identifierConflictIds.size > 0 ||
    missingRequestedIds.length > 0 ||
    listPaginationIncomplete;

  blockingIssues.push(...playbackBlockingIssues);
  if (isPartialRun) {
    blockingIssues.push(`partial_run_cannot_be_completed:${partialFlags.join(",")}`);
  }
  if (partialCommitState) {
    blockingIssues.push(`partial_cross_db_commit:${partialCommitState.failedDb}`);
  }
  if (pendingAnimes.length > 0) {
    blockingIssues.push(`incomplete_animes:${pendingAnimes.length}`);
  }
  if (truncatedAnimeIds.size > 0) {
    blockingIssues.push(`truncated_animes:${truncatedAnimeIds.size}`);
  }
  if (failedAnimes.length > 0) {
    blockingIssues.push(`failed_animes:${failedAnimes.length}`);
  }
  if (identifierConflictIds.size > 0) {
    blockingIssues.push(`identifier_conflicts:${identifierConflictIds.size}`);
  }
  if (listPaginationIncomplete) {
    blockingIssues.push("list_pagination_incomplete");
  }

  // Em EXECUTE com qualquer pendência de reassociação/órfão/ambiguidade ou anime incompleto:
  // NÃO promover Public Read e NÃO declarar a importação concluída!
  if (!dryRun && (hasPlaybackBlockingIssues || hasIncompleteAnimes || partialCommitState !== null)) {
    checkpoint.completed = false;
    checkpoint.updatedAt = new Date().toISOString();
    await options.onCheckpoint?.(checkpoint);

    const finishedAtMs = Date.now();
    const blockedReport: KitsuImportReport = {
      mode: "EXECUTE",
      startedAt,
      finishedAt: new Date(finishedAtMs).toISOString(),
      durationMs: finishedAtMs - startedAtMs,
      source: "https://kitsu.io/api/edge",
      pagesFetched,
      animesProcessed,
      animesPending: pendingAnimes.length,
      animesWithTruncatedPagination: truncatedAnimeIds.size,
      pendingAnimes,
      animesSkippedFromCheckpoint,
      failedAnimes,
      recoveredFailures,
      unrecoveredFailures,
      mutationsAttempted,
      mutationsExecuted,
      isPartial: isPartialRun,
      crossDatabaseAtomicity: false,
      crossDatabaseAtomicityNote: CROSS_DB_ATOMICITY_NOTE,
      partialCommitState,
      counts,
      actualDbCounts: null,
      consistencyOk: false,
      consistencyIssues: ["blocked_before_post_import_consistency"],
      coverage,
      anomalies,
      checkpointPath: options.checkpointPath ?? null,
      completed: false,
      ok: false,
      blockingIssues,
      publicReadPlanned: null,
      publicReadReconciled: false,
      publicReadConsistent: false,
      publicReadConsistencyIssues: [
        hasIncompleteAnimes
          ? "blocked_by_incomplete_kitsu_import"
          : "blocked_by_playback_pending_issues",
      ],
      playbackReassociation,
      orphanEpisodeSourceIds,
    };
    if (hasPlaybackBlockingIssues && !hasIncompleteAnimes && !partialCommitState) {
      throw new PlaybackReassociationPendingError(blockingIssues, blockedReport);
    }
    throw new ImportIncompleteError(blockingIssues, blockedReport);
  }

  // Reconstrução e validação OBRIGATÓRIA de hikari-public-read (automática em EXECUTE somente quando completa!)
  if (clients.catalog && clients.episodes && clients.publicRead) {
    if (dryRun) {
      const plan = await planPublicReadReconcile({
        catalogClientOverride: clients.catalog,
        episodesClientOverride: clients.episodes,
        publicReadClientOverride: clients.publicRead,
        bypassReadinessCache: true,
      });
      publicReadPlanned = {
        animeInserts: plan.animeInserts,
        animeUpdates: plan.animeUpdates,
        animeDeletes: plan.animeDeletes,
        episodeInserts: plan.episodeInserts,
        episodeUpdates: plan.episodeUpdates,
        episodeDeletes: plan.episodeDeletes,
        aliasInserts: plan.aliasInserts,
        aliasUpdates: plan.aliasUpdates,
        aliasDeletes: plan.aliasDeletes,
      };
      publicReadConsistent = plan.consistency.ok;
      publicReadConsistencyIssues = summarizePublicReadIssues(plan.consistency);
    } else {
      const publicReadRaw = rawClients.publicRead;
      if (!publicReadRaw || typeof publicReadRaw.transaction !== "function") {
        throw new Error("Public Read bloqueado: transação real indisponível.");
      }
      const publicReadTx = await publicReadRaw.transaction("write");
      const publicReadTxClient = {
        get closed() { return publicReadRaw.closed; },
        get protocol() { return publicReadRaw.protocol; },
        execute: (stmt: InStatement) => publicReadTx.execute(stmt),
        batch: async (statements: InStatement[]) => {
          const results = [];
          for (const statement of statements) results.push(await publicReadTx.execute(statement));
          return results;
        },
        executeMultiple: async (sql: string) => {
          const txWithMultiple = publicReadTx as unknown as { executeMultiple?: (query: string) => Promise<void> };
          if (typeof txWithMultiple.executeMultiple !== "function") {
            throw new Error("Public Read bloqueado: transação sem executeMultiple.");
          }
          await txWithMultiple.executeMultiple(sql);
        },
        close: () => publicReadRaw.close(),
      } as unknown as Client;
      try {
        await reconcilePublicReadProjections({
          catalogClientOverride: clients.catalog,
          episodesClientOverride: clients.episodes,
          publicReadClientOverride: publicReadTxClient,
          bypassReadinessCache: true,
        });
        const consistency = await verifyPublicReadProjectionConsistency({
          catalogClientOverride: clients.catalog,
          episodesClientOverride: clients.episodes,
          publicReadClientOverride: publicReadTxClient,
          bypassReadinessCache: true,
        });
        publicReadConsistent = consistency.ok;
        publicReadConsistencyIssues = summarizePublicReadIssues(consistency);
        if (!consistency.ok) {
          throw new Error(
            `Validação pós-reconstrução de hikari-public-read falhou (${publicReadConsistencyIssues.join(", ")}).`,
          );
        }
        await publicReadTx.commit();
        publicReadReconciled = true;
      } catch (error) {
        try { await publicReadTx.rollback(); } catch { /* preserve original error */ }
        throw error;
      }
    }
  }

  // Validação completa pós-importação nos 4 bancos (contagens reais, órfãos, aliases, FTS5 e projeções públicas)
  let actualDbCounts: KitsuImportReport["actualDbCounts"] = null;
  let consistencyOk: boolean | null = null;
  const consistencyIssues: string[] = [];

  if (!dryRun && rawClients.catalog && rawClients.entities && rawClients.episodes && rawClients.publicRead) {
    try {
      const consistency = await validateFourDbConsistency(
        {
          catalog: rawClients.catalog,
          entities: rawClients.entities,
          episodes: rawClients.episodes,
          publicRead: rawClients.publicRead,
        },
        { checkFts5InternalIntegrity: true },
      );
      actualDbCounts = consistency.counts;
      consistencyOk = consistency.ok;
      if (Object.keys(consistency.legacyEntityRowsInCatalog).length > 0) {
        consistencyIssues.push(
          `legacy_entity_rows_in_catalog:${JSON.stringify(consistency.legacyEntityRowsInCatalog)}`,
        );
      }
      if (consistency.orphanEntityAnimeIds.length > 0) {
        consistencyIssues.push(`orphan_entity_anime_ids:${consistency.orphanEntityAnimeIds.length}`);
      }
      if (consistency.orphanEpisodeAnimeIds.length > 0) {
        consistencyIssues.push(`orphan_episode_anime_ids:${consistency.orphanEpisodeAnimeIds.length}`);
      }
      if (consistency.orphanSeasonAnimeIds.length > 0) {
        consistencyIssues.push(`orphan_season_anime_ids:${consistency.orphanSeasonAnimeIds.length}`);
      }
      if (consistency.orphanEpisodeSourceIds.length > 0) {
        consistencyIssues.push(`orphan_episode_sources:${consistency.orphanEpisodeSourceIds.length}`);
      }
      if (consistency.orphanAnimeAliasIds.length > 0) {
        consistencyIssues.push(`orphan_anime_aliases:${consistency.orphanAnimeAliasIds.length}`);
      }
      if (consistency.orphanIdAliasCurrentIds.length > 0) {
        consistencyIssues.push(`orphan_id_aliases:${consistency.orphanIdAliasCurrentIds.length}`);
      }
      if (consistency.orphanAnimeCharacterIds.length > 0) {
        consistencyIssues.push(`orphan_anime_character:${consistency.orphanAnimeCharacterIds.length}`);
      }
      if (consistency.orphanVoiceActorRefs.length > 0) {
        consistencyIssues.push(`orphan_voice_actor:${consistency.orphanVoiceActorRefs.length}`);
      }
      if (consistency.orphanAnimeStudioIds.length > 0) {
        consistencyIssues.push(`orphan_anime_studio:${consistency.orphanAnimeStudioIds.length}`);
      }
      if (consistency.orphanAnimeCompanyIds.length > 0) {
        consistencyIssues.push(`orphan_anime_company:${consistency.orphanAnimeCompanyIds.length}`);
      }
      if (consistency.orphanAnimeStaffPersonIds.length > 0) {
        consistencyIssues.push(`orphan_anime_staff:${consistency.orphanAnimeStaffPersonIds.length}`);
      }
      if (consistency.orphanEpisodeSeasonKeys.length > 0) {
        consistencyIssues.push(`orphan_episode_seasons:${consistency.orphanEpisodeSeasonKeys.length}`);
      }
      if (consistency.missingFtsAnimeIds.length > 0) {
        consistencyIssues.push(`missing_fts5_animes:${consistency.missingFtsAnimeIds.length}`);
      }
      if (consistency.orphanFtsAnimeIds.length > 0) {
        consistencyIssues.push(`orphan_fts5_animes:${consistency.orphanFtsAnimeIds.length}`);
      }
      if (consistency.duplicateFtsAnimeIds.length > 0) {
        consistencyIssues.push(`duplicate_fts5_animes:${consistency.duplicateFtsAnimeIds.length}`);
      }
      if (!consistency.fts5Integrity.ok) {
        consistencyIssues.push(`fts5_integrity_failed:${consistency.fts5Integrity.error ?? "unknown"}`);
      }
      if (!consistency.publicReadConsistent) {
        consistencyIssues.push(...consistency.publicReadIssues);
      }
      if (consistencyIssues.length > 0) {
        blockingIssues.push(...consistencyIssues);
      }
    } catch (err) {
      consistencyOk = false;
      const msg = err instanceof Error ? err.message : String(err);
      consistencyIssues.push(`consistency_validation_error:${msg}`);
      blockingIssues.push(`consistency_validation_error:${msg}`);
    }
  }

  const finishedAtMs = Date.now();
  const isCompleted =
    !isPartialRun &&
    checkpoint.completed &&
    !hasPlaybackBlockingIssues &&
    !hasIncompleteAnimes &&
    !partialCommitState &&
    (dryRun ? true : consistencyOk !== false);
  const isOk =
    !hasPlaybackBlockingIssues &&
    !hasIncompleteAnimes &&
    !partialCommitState &&
    (dryRun ? true : publicReadConsistent && consistencyOk !== false);

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    startedAt,
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: finishedAtMs - startedAtMs,
    source: "https://kitsu.io/api/edge",
    pagesFetched,
    animesProcessed,
    animesPending: pendingAnimes.length,
    animesWithTruncatedPagination: truncatedAnimeIds.size,
    pendingAnimes,
    animesSkippedFromCheckpoint,
    failedAnimes,
    recoveredFailures,
    unrecoveredFailures,
    mutationsAttempted,
    mutationsExecuted,
    isPartial: isPartialRun,
    crossDatabaseAtomicity: false,
    crossDatabaseAtomicityNote: CROSS_DB_ATOMICITY_NOTE,
    partialCommitState,
    counts,
    actualDbCounts,
    consistencyOk,
    consistencyIssues,
    coverage,
    anomalies,
    checkpointPath: options.checkpointPath ?? null,
    completed: isCompleted,
    ok: isOk,
    blockingIssues,
    publicReadPlanned,
    publicReadReconciled,
    publicReadConsistent,
    publicReadConsistencyIssues,
    playbackReassociation,
    orphanEpisodeSourceIds,
  };
}
