import { createFileRoute } from "@tanstack/react-router";
import { AdminGuardError, requireAdminUser } from "@/lib/auth/admin-guard";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import type { Sql } from "@/lib/db";
import { getEpisodeSql, isEpisodeDatabaseConfigured } from "@/lib/episode-db";

export interface EpisodeDbHealthError {
  check: string;
  code: string;
  message: string;
}

export interface EpisodeDbHealthReport {
  ok: boolean;
  configured: boolean;
  connected: boolean;
  tables: {
    catalog_anime: boolean;
    catalog_episode: boolean;
  };
  columns: {
    catalog_anime: {
      show_in_recent: boolean;
    };
    catalog_episode: {
      animeId: boolean;
      seasonNumber: boolean;
      number: boolean;
      audio: boolean;
      hikari_player_episode_id: boolean;
      thumbnail: boolean;
      updatedAt: boolean;
    };
  };
  indexes: {
    catalog_anime_primary_key: boolean;
    catalog_episode_primary_key: boolean;
    catalog_episode_slot_unique: boolean;
  };
  errors: EpisodeDbHealthError[];
  checkedAt: string;
}

export interface EpisodeDbHealthDeps {
  assertSameSite?: () => void;
  requireAdmin?: (request: Request) => Promise<string>;
  isConfigured?: () => boolean;
  getEpisodeSql?: () => Promise<Sql>;
}

const REQUIRED_TABLES = ["catalog_anime", "catalog_episode"] as const;

const REQUIRED_ANIME_COLUMNS = ["show_in_recent"] as const;

const REQUIRED_EPISODE_COLUMNS = [
  "animeId",
  "seasonNumber",
  "number",
  "audio",
  "hikari_player_episode_id",
  "thumbnail",
  "updatedAt",
] as const;

const SLOT_KEY_COLUMNS = ["animeId", "seasonNumber", "number"] as const;

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
} as const;

function createEmptyReport(checkedAt: string, configured: boolean): EpisodeDbHealthReport {
  return {
    ok: false,
    configured,
    connected: false,
    tables: {
      catalog_anime: false,
      catalog_episode: false,
    },
    columns: {
      catalog_anime: {
        show_in_recent: false,
      },
      catalog_episode: {
        animeId: false,
        seasonNumber: false,
        number: false,
        audio: false,
        hikari_player_episode_id: false,
        thumbnail: false,
        updatedAt: false,
      },
    },
    indexes: {
      catalog_anime_primary_key: false,
      catalog_episode_primary_key: false,
      catalog_episode_slot_unique: false,
    },
    errors: [],
    checkedAt,
  };
}

/**
 * Classifica erros do PostgreSQL sem retornar URLs, hosts, usuários, senhas ou SQL bruto.
 */
function classifySafeDbError(err: unknown): { code: string; message: string } {
  const pgCode =
    err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "";
  const rawMessage = err instanceof Error ? err.message : "";
  const lower = rawMessage.toLowerCase();

  if (pgCode === "28P01" || pgCode === "28000" || lower.includes("password authentication failed")) {
    return {
      code: "AUTH_FAILED",
      message: "Falha de autenticação no banco de episódios.",
    };
  }
  if (pgCode === "42501" || lower.includes("permission denied")) {
    return {
      code: "INSUFFICIENT_PRIVILEGE",
      message: "Permissão insuficiente para consultar o catálogo do banco de episódios.",
    };
  }
  if (pgCode === "42P01") {
    return {
      code: "UNDEFINED_TABLE",
      message: "Tabela esperada não encontrada no banco de episódios.",
    };
  }
  if (pgCode === "42703") {
    return {
      code: "UNDEFINED_COLUMN",
      message: "Coluna esperada não encontrada no banco de episódios.",
    };
  }
  if (pgCode === "ETIMEDOUT" || lower.includes("timeout")) {
    return {
      code: "CONNECTION_TIMEOUT",
      message: "Tempo esgotado ao conectar ao banco de episódios.",
    };
  }
  if (pgCode === "ECONNREFUSED" || lower.includes("connection refused")) {
    return {
      code: "CONNECTION_REFUSED",
      message: "Conexão recusada pelo banco de episódios.",
    };
  }
  if (pgCode === "ENOTFOUND" || pgCode === "EAI_AGAIN" || lower.includes("getaddrinfo")) {
    return {
      code: "DNS_RESOLUTION_FAILED",
      message: "Não foi possível resolver o endereço do banco de episódios.",
    };
  }
  if (lower.includes("ssl") || lower.includes("tls") || lower.includes("certificate")) {
    return {
      code: "SSL_ERROR",
      message: "Falha de negociação SSL/TLS com o banco de episódios.",
    };
  }
  if (pgCode === "53300" || lower.includes("too many connections") || lower.includes("compute time quota")) {
    return {
      code: "DATABASE_CAPACITY_LIMIT",
      message: "Banco de episódios temporariamente indisponível por limite de conexão ou cota.",
    };
  }
  return {
    code: "DATABASE_UNAVAILABLE",
    message: "Não foi possível concluir a verificação no banco de episódios.",
  };
}

function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function isTruthyPgBool(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === 1 || value === "1";
}

function hasExactColumns(cols: string[], expected: readonly string[]): boolean {
  if (cols.length !== expected.length) return false;
  const set = new Set(cols);
  return expected.every((col) => set.has(col));
}

function hasCoalesceAudioEmptyExpr(indexExprs: unknown): boolean {
  if (typeof indexExprs !== "string") return false;
  const normalized = indexExprs.replace(/\s+/g, "").toLowerCase();
  return (
    normalized === `coalesce("audio",''::text)` ||
    normalized === `coalesce(audio,''::text)` ||
    normalized === `coalesce("audio",'')` ||
    normalized === `coalesce(audio,'')`
  );
}

function jsonWithNoStore(body: EpisodeDbHealthReport | { error: string }, status: number): Response {
  return Response.json(body, {
    status,
    headers: NO_STORE_HEADERS,
  });
}

export async function handleEpisodeDbHealthGet(
  request: Request,
  deps?: EpisodeDbHealthDeps,
): Promise<Response> {
  const checkedAt = new Date().toISOString();

  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    await (deps?.requireAdmin ?? requireAdminUser)(request);
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return jsonWithNoStore({ error: "Origem cruzada não permitida." }, err.status);
    }
    if (err instanceof AdminGuardError) {
      return jsonWithNoStore({ error: err.message }, err.status);
    }
    return jsonWithNoStore({ error: "Erro ao validar autorização administrativa." }, 500);
  }

  const configured = (deps?.isConfigured ?? isEpisodeDatabaseConfigured)();
  const report = createEmptyReport(checkedAt, configured);

  if (!configured) {
    report.errors.push({
      check: "configuration",
      code: "EPISODE_DB_UNCONFIGURED",
      message: "Variável HIKARI_EPISODE_DATABASE_URL não está configurada neste ambiente.",
    });
    return jsonWithNoStore(report, 503);
  }

  let sql: Sql;
  try {
    sql = await (deps?.getEpisodeSql ?? getEpisodeSql)();
    await sql.query<{ ok: number }>(`SELECT 1 AS ok;`);
    report.connected = true;
  } catch (err) {
    const safeErr = classifySafeDbError(err);
    report.connected = false;
    report.errors.push({
      check: "connection",
      code: safeErr.code,
      message: safeErr.message,
    });
    return jsonWithNoStore(report, 503);
  }

  // 1. Verificar existência das tabelas em public (information_schema)
  try {
    const tableRows = await sql.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[]);`,
      [[...REQUIRED_TABLES]],
    );
    const existingTables = new Set(tableRows.map((row) => row.table_name));
    report.tables.catalog_anime = existingTables.has("catalog_anime");
    report.tables.catalog_episode = existingTables.has("catalog_episode");

    for (const tableName of REQUIRED_TABLES) {
      if (!existingTables.has(tableName)) {
        report.errors.push({
          check: `table:${tableName}`,
          code: "MISSING_TABLE",
          message: `Tabela obrigatória "${tableName}" não encontrada.`,
        });
      }
    }
  } catch (err) {
    const safeErr = classifySafeDbError(err);
    report.errors.push({
      check: "tables",
      code: safeErr.code,
      message: safeErr.message,
    });
  }

  // 2. Verificar existência das colunas necessárias em public (information_schema)
  try {
    const columnRows = await sql.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = ANY($1::text[]);`,
      [[...REQUIRED_TABLES]],
    );
    const columnsByTable = new Map<string, Set<string>>();
    for (const row of columnRows) {
      let set = columnsByTable.get(row.table_name);
      if (!set) {
        set = new Set<string>();
        columnsByTable.set(row.table_name, set);
      }
      set.add(row.column_name);
    }

    const animeCols = columnsByTable.get("catalog_anime") ?? new Set<string>();
    for (const col of REQUIRED_ANIME_COLUMNS) {
      const exists = animeCols.has(col);
      report.columns.catalog_anime[col] = exists;
      if (report.tables.catalog_anime && !exists) {
        report.errors.push({
          check: `column:catalog_anime.${col}`,
          code: "MISSING_COLUMN",
          message: `Coluna obrigatória "catalog_anime.${col}" não encontrada.`,
        });
      }
    }

    const episodeCols = columnsByTable.get("catalog_episode") ?? new Set<string>();
    for (const col of REQUIRED_EPISODE_COLUMNS) {
      const exists = episodeCols.has(col);
      report.columns.catalog_episode[col] = exists;
      if (report.tables.catalog_episode && !exists) {
        report.errors.push({
          check: `column:catalog_episode.${col}`,
          code: "MISSING_COLUMN",
          message: `Coluna obrigatória "catalog_episode.${col}" não encontrada.`,
        });
      }
    }
  } catch (err) {
    const safeErr = classifySafeDbError(err);
    report.errors.push({
      check: "columns",
      code: safeErr.code,
      message: safeErr.message,
    });
  }

  // 3. Verificar índices e constraints via pg_catalog (sem alterar registros)
  try {
    const indexRows = await sql.query<{
      table_name: string;
      is_unique: unknown;
      is_primary: unknown;
      is_valid: unknown;
      is_partial: unknown;
      columns: unknown;
      index_exprs: unknown;
    }>(
      `SELECT
         c.relname AS table_name,
         i.indisunique AS is_unique,
         i.indisprimary AS is_primary,
         i.indisvalid AS is_valid,
         (i.indpred IS NOT NULL) AS is_partial,
         ARRAY(
           SELECT a.attname::text
           FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_catalog.pg_attribute a
             ON a.attrelid = c.oid AND a.attnum = k.attnum
           WHERE k.attnum > 0
           ORDER BY k.ord
         ) AS columns,
         pg_catalog.pg_get_expr(i.indexprs, i.indrelid) AS index_exprs
       FROM pg_catalog.pg_index i
       JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = ANY($1::text[]);`,
      [[...REQUIRED_TABLES]],
    );

    for (const row of indexRows) {
      const cols = toStringArray(row.columns);
      const isValid = isTruthyPgBool(row.is_valid);
      const isUnique = isTruthyPgBool(row.is_unique);
      const isPrimary = isTruthyPgBool(row.is_primary);
      const isPartial = isTruthyPgBool(row.is_partial);

      if (!isValid) continue;

      if (row.table_name === "catalog_anime" && isPrimary) {
        report.indexes.catalog_anime_primary_key = true;
      }
      if (row.table_name === "catalog_episode") {
        if (isPrimary) {
          report.indexes.catalog_episode_primary_key = true;
        }
        if (
          isUnique &&
          !isPartial &&
          hasExactColumns(cols, SLOT_KEY_COLUMNS) &&
          hasCoalesceAudioEmptyExpr(row.index_exprs)
        ) {
          report.indexes.catalog_episode_slot_unique = true;
        }
      }
    }

    if (report.tables.catalog_anime && !report.indexes.catalog_anime_primary_key) {
      report.errors.push({
        check: "index:catalog_anime_primary_key",
        code: "MISSING_INDEX",
        message: "Chave primária de \"catalog_anime\" não encontrada.",
      });
    }
    if (report.tables.catalog_episode && !report.indexes.catalog_episode_primary_key) {
      report.errors.push({
        check: "index:catalog_episode_primary_key",
        code: "MISSING_INDEX",
        message: "Chave primária de \"catalog_episode\" não encontrada.",
      });
    }
    if (report.tables.catalog_episode && !report.indexes.catalog_episode_slot_unique) {
      report.errors.push({
        check: "index:catalog_episode_slot_unique",
        code: "MISSING_INDEX",
        message:
          "Índice UNIQUE não parcial em catalog_episode (\"animeId\", \"seasonNumber\", \"number\", (COALESCE(\"audio\", ''))) não encontrado.",
      });
    }
  } catch (err) {
    const safeErr = classifySafeDbError(err);
    report.errors.push({
      check: "indexes",
      code: safeErr.code,
      message: safeErr.message,
    });
  }

  report.ok =
    report.configured &&
    report.connected &&
    report.tables.catalog_anime &&
    report.tables.catalog_episode &&
    report.columns.catalog_anime.show_in_recent &&
    report.columns.catalog_episode.animeId &&
    report.columns.catalog_episode.seasonNumber &&
    report.columns.catalog_episode.number &&
    report.columns.catalog_episode.audio &&
    report.columns.catalog_episode.hikari_player_episode_id &&
    report.columns.catalog_episode.thumbnail &&
    report.columns.catalog_episode.updatedAt &&
    report.indexes.catalog_anime_primary_key &&
    report.indexes.catalog_episode_primary_key &&
    report.indexes.catalog_episode_slot_unique &&
    report.errors.length === 0;

  return jsonWithNoStore(report, 200);
}

export const Route = createFileRoute("/api/admin/episode-db-health")({
  server: {
    handlers: {
      GET: async ({ request }) => handleEpisodeDbHealthGet(request),
    },
  },
});
