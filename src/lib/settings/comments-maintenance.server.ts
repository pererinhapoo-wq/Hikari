import type { Sql } from "@/lib/db";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import {
  CommentsMaintenanceBlockedError,
  DEFAULT_COMMENTS_MAINTENANCE_MESSAGE,
  buildCommentsMaintenanceResponse,
  type CommentsMaintenanceReason,
  type CommentsMaintenanceState,
} from "./maintenance-guard";

export {
  CommentsMaintenanceBlockedError,
  DEFAULT_COMMENTS_MAINTENANCE_MESSAGE,
  buildCommentsMaintenanceResponse,
  type CommentsMaintenanceReason,
  type CommentsMaintenanceState,
};

export type SqlQueryClient = Pick<Sql, "query">;
export type CoreSqlOrLoader = SqlQueryClient | (() => Promise<SqlQueryClient>);

export interface CommentsMaintenancePermit {
  readonly checkedAt: number;
}

const verifiedPermits = new WeakSet<CommentsMaintenancePermit>();
const inFlightBySql = new WeakMap<object, Promise<CommentsMaintenanceState>>();
const MAX_PERMIT_AGE_MS = 5_000;

function isWeakKey(value: unknown): value is object {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function")
  );
}

function issuePermit(): CommentsMaintenancePermit {
  const permit: CommentsMaintenancePermit = { checkedAt: Date.now() };
  verifiedPermits.add(permit);
  return permit;
}

export function isValidCommentsMaintenancePermit(
  permit?: CommentsMaintenancePermit | null,
): permit is CommentsMaintenancePermit {
  if (!permit || !verifiedPermits.has(permit)) {
    return false;
  }
  if (Date.now() - permit.checkedAt > MAX_PERMIT_AGE_MS) {
    verifiedPermits.delete(permit);
    return false;
  }
  return true;
}

function parseMaintenanceModeValue(rawValue: unknown): boolean | null {
  if (typeof rawValue === "boolean") {
    return rawValue;
  }
  if (typeof rawValue !== "string") {
    return null;
  }

  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "boolean") {
      return parsed;
    }
    if (typeof parsed === "string") {
      const normalized = parsed.trim().toLowerCase();
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    }
    return null;
  } catch {
    const normalized = trimmed.toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
    return null;
  }
}

function parseMaintenanceMessageValue(rawValue: unknown): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string" && parsed.trim()) {
      return parsed.trim();
    }
    return null;
  } catch {
    return trimmed;
  }
}

function buildFailClosedState(
  reason: Exclude<CommentsMaintenanceReason, "ok" | "maintenance_mode">,
  message = DEFAULT_COMMENTS_MAINTENANCE_MESSAGE,
): CommentsMaintenanceState {
  return {
    active: false,
    blocked: true,
    failClosed: true,
    message,
    reason,
    checkedAt: Date.now(),
  };
}

async function queryMaintenanceStateFromCoreSql(
  coreSql: SqlQueryClient,
): Promise<CommentsMaintenanceState> {
  try {
    const rawResult = await coreSql.query<{ key: string; value: unknown }>(
      `SELECT "key", "value" FROM "admin_settings" WHERE "key" = ANY($1::text[]);`,
      [["maintenance_mode", "maintenance_message"]],
    );

    const rows: Array<{ key?: unknown; value?: unknown }> | null =
      Array.isArray(rawResult)
        ? rawResult
        : rawResult &&
            typeof rawResult === "object" &&
            Array.isArray((rawResult as { rows?: unknown }).rows)
          ? (rawResult as { rows: Array<{ key?: unknown; value?: unknown }> }).rows
          : null;

    if (!rows) {
      return buildFailClosedState("core_query_failed");
    }

    let hasModeRow = false;
    let rawModeValue: unknown;
    let customMessage: string | null = null;

    for (const row of rows) {
      if (row?.key === "maintenance_mode") {
        hasModeRow = true;
        rawModeValue = row.value;
      } else if (row?.key === "maintenance_message") {
        customMessage = parseMaintenanceMessageValue(row.value);
      }
    }

    const message = customMessage || DEFAULT_COMMENTS_MAINTENANCE_MESSAGE;

    if (!hasModeRow) {
      return {
        active: false,
        blocked: false,
        failClosed: false,
        message,
        reason: "ok",
        checkedAt: Date.now(),
      };
    }

    const parsedMode = parseMaintenanceModeValue(rawModeValue);
    if (parsedMode === null) {
      return buildFailClosedState("invalid_maintenance_value", message);
    }

    if (parsedMode) {
      return {
        active: true,
        blocked: true,
        failClosed: false,
        message,
        reason: "maintenance_mode",
        checkedAt: Date.now(),
      };
    }

    return {
      active: false,
      blocked: false,
      failClosed: false,
      message,
      reason: "ok",
      checkedAt: Date.now(),
    };
  } catch (err) {
    console.warn(
      "[comments-maintenance] Falha ao consultar maintenance_mode no CORE (fail-closed ativo):",
      err instanceof Error ? err.message : String(err),
    );
    return buildFailClosedState("core_query_failed");
  }
}

/**
 * Consulta diretamente no CORE (`admin_settings.maintenance_mode`) se as escritas
 * nas 4 tabelas do domínio COMMENTS devem ser bloqueadas.
 *
 * - Fail-closed: qualquer falha ao resolver ou consultar o CORE bloqueia escritas.
 * - Zero cache TTL entre requisições: mudanças de `maintenance_mode` entram em vigor
 *   imediatamente, usando apenas coalescência in-flight para chamadas simultâneas
 *   na mesma instância `Sql`.
 */
export async function readCommentsMaintenanceState(
  coreSqlOrLoader: CoreSqlOrLoader = getHikariAdminSql,
): Promise<CommentsMaintenanceState> {
  let coreSql: SqlQueryClient;
  try {
    coreSql =
      typeof coreSqlOrLoader === "function" && !("query" in coreSqlOrLoader)
        ? await coreSqlOrLoader()
        : (coreSqlOrLoader as SqlQueryClient);
  } catch (err) {
    console.warn(
      "[comments-maintenance] Falha ao obter conexão do CORE (fail-closed ativo):",
      err instanceof Error ? err.message : String(err),
    );
    return buildFailClosedState("core_unavailable");
  }

  if (!coreSql || typeof coreSql.query !== "function") {
    return buildFailClosedState("core_unavailable");
  }

  if (isWeakKey(coreSql)) {
    const existingFlight = inFlightBySql.get(coreSql);
    if (existingFlight) {
      return existingFlight;
    }
  }

  let flightRef: Promise<CommentsMaintenanceState> | null = null;
  const flight = (async () => {
    try {
      return await queryMaintenanceStateFromCoreSql(coreSql);
    } finally {
      if (isWeakKey(coreSql) && inFlightBySql.get(coreSql) === flightRef) {
        inFlightBySql.delete(coreSql);
      }
    }
  })();

  flightRef = flight;
  if (isWeakKey(coreSql)) {
    inFlightBySql.set(coreSql, flight);
  }

  return flight;
}

export async function assertCommentsWritesAllowed(
  coreSqlOrLoader: CoreSqlOrLoader = getHikariAdminSql,
  options?: {
    permit?: CommentsMaintenancePermit | null;
  },
): Promise<CommentsMaintenancePermit> {
  if (isValidCommentsMaintenancePermit(options?.permit)) {
    return options.permit;
  }

  const state = await readCommentsMaintenanceState(coreSqlOrLoader);
  if (state.blocked) {
    throw new CommentsMaintenanceBlockedError(state.message, {
      failClosed: state.failClosed,
      reason: state.reason,
    });
  }

  return issuePermit();
}

export async function isCommentsWritesBlocked(
  coreSqlOrLoader: CoreSqlOrLoader = getHikariAdminSql,
  options?: {
    permit?: CommentsMaintenancePermit | null;
  },
): Promise<boolean> {
  if (isValidCommentsMaintenancePermit(options?.permit)) {
    return false;
  }

  const state = await readCommentsMaintenanceState(coreSqlOrLoader);
  return state.blocked;
}
