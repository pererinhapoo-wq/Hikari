import { randomUUID } from "node:crypto";
import type { Client, InStatement } from "@libsql/client/web";
import type {
  CatalogSyncCheckpointStore,
  CatalogSyncCursor,
  CatalogSyncLock,
} from "@/lib/catalog-sync-coordinator.server";
import {
  createReadOnlyClientProxy,
  DryRunMutationBlockedError,
} from "@/lib/kitsu-import/importer.server";

/**
 * Reaproveita exclusivamente a tabela `turso_sync_state` já existente em
 * `src/lib/turso-schema.server.ts` (sem criar novo banco, serviço ou migration).
 *
 * Chaves independentes por fonte e entidade:
 * - Checkpoint: `sync:<source>:<entity>` (ex.: `sync:kitsu:anime`, `sync:taizen:airing-schedule`)
 * - Lock/Lease: `sync-lock:<source>:<entity>`
 */
export const SYNC_DEFAULT_LOCK_LEASE_MS = 120_000;

export function buildSyncCheckpointEntityKey(source: string, entity: string): string {
  const s = source.trim().toLowerCase();
  const e = entity.trim().toLowerCase();
  if (!s || !e) {
    throw new Error("source e entity são obrigatórios para compor a chave de checkpoint.");
  }
  return `sync:${s}:${e}`;
}

export function buildSyncLockEntityKey(source: string, entity: string): string {
  const s = source.trim().toLowerCase();
  const e = entity.trim().toLowerCase();
  if (!s || !e) {
    throw new Error("source e entity são obrigatórios para compor a chave de lock.");
  }
  return `sync-lock:${s}:${e}`;
}

export interface SyncLockSnapshot {
  key: string;
  locked: boolean;
  expired: boolean;
  ownerToken: string | null;
  expiresAtIso: string | null;
}

/**
 * Contrato SQL idêntico ao padrão já comprovado em `acquireFts5BackfillLease`,
 * `renewFts5BackfillLease` e `releaseFts5BackfillLease` (`src/lib/turso-schema.server.ts`).
 *
 * IMPORTANTE: Esta função é PURA — ela apenas monta as instruções parametrizadas
 * para auditoria/revisão e NUNCA executa escrita durante DRY-RUN.
 */
export function buildFutureTursoLockSqlContract(params: {
  lockKey: string;
  ownerToken: string;
  nowMs?: number;
  leaseMs?: number;
}): {
  acquire: InStatement;
  renew: InStatement;
  release: InStatement;
} {
  const nowMs = params.nowMs ?? Date.now();
  const leaseMs = Math.max(1_000, params.leaseMs ?? SYNC_DEFAULT_LOCK_LEASE_MS);
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + leaseMs).toISOString();

  return {
    acquire: {
      sql: `INSERT INTO "turso_sync_state" (
        "entity", "cursor_ts", "cursor_id", "status",
        "last_run_started_at", "last_run_finished_at",
        "total_inserted", "total_updated", "total_skipped", "total_failed",
        "last_error", "updated_at"
      ) VALUES (?, ?, ?, 'locked', ?, NULL, 0, 0, 0, 0, NULL, ?)
      ON CONFLICT("entity") DO UPDATE SET
        "cursor_ts" = excluded."cursor_ts",
        "cursor_id" = excluded."cursor_id",
        "status" = 'locked',
        "last_run_started_at" = excluded."last_run_started_at",
        "last_run_finished_at" = NULL,
        "last_error" = NULL,
        "updated_at" = excluded."updated_at"
      WHERE "turso_sync_state"."status" <> 'locked'
         OR "turso_sync_state"."cursor_ts" IS NULL
         OR "turso_sync_state"."cursor_ts" <= ?
      RETURNING "cursor_id"`,
      args: [params.lockKey, expiresIso, params.ownerToken, nowIso, nowIso, nowIso],
    },
    renew: {
      sql: `UPDATE "turso_sync_state"
      SET "cursor_ts" = ?,
          "updated_at" = ?
      WHERE "entity" = ?
        AND "cursor_id" = ?
        AND "status" = 'locked'`,
      args: [expiresIso, nowIso, params.lockKey, params.ownerToken],
    },
    release: {
      sql: `UPDATE "turso_sync_state"
      SET "status" = 'idle',
          "cursor_id" = NULL,
          "cursor_ts" = NULL,
          "last_run_finished_at" = ?,
          "updated_at" = ?
      WHERE "entity" = ?
        AND "cursor_id" = ?
        AND "status" = 'locked'`,
      args: [nowIso, nowIso, params.lockKey, params.ownerToken],
    },
  };
}

/**
 * Contrato SQL futuro para gravação idempotente de checkpoint por fonte e entidade.
 * Função PURA — nunca executada em DRY-RUN.
 */
export function buildFutureTursoCheckpointSqlContract(params: {
  source: string;
  entity: string;
  cursor: CatalogSyncCursor;
  nowMs?: number;
}): InStatement {
  const key = buildSyncCheckpointEntityKey(params.source, params.entity);
  const nowIso = new Date(params.nowMs ?? Date.now()).toISOString();
  return {
    sql: `INSERT INTO "turso_sync_state" (
      "entity", "cursor_ts", "cursor_id", "status", "updated_at"
    ) VALUES (?, ?, ?, 'idle', ?)
    ON CONFLICT("entity") DO UPDATE SET
      "cursor_ts" = excluded."cursor_ts",
      "cursor_id" = excluded."cursor_id",
      "status" = 'idle',
      "updated_at" = excluded."updated_at"`,
    args: [key, params.cursor.updatedAt, params.cursor.id, nowIso],
  };
}

export async function readCheckpointFromTursoSyncState(
  client: Client,
  source: string,
  entity: string,
): Promise<CatalogSyncCursor | null> {
  const ro = createReadOnlyClientProxy(client);
  const key = buildSyncCheckpointEntityKey(source, entity);
  const res = await ro.execute({
    sql: `SELECT "cursor_ts", "cursor_id" FROM "turso_sync_state" WHERE "entity" = ? LIMIT 1`,
    args: [key],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;

  const updatedAt =
    typeof row.cursor_ts === "string" && row.cursor_ts.trim()
      ? row.cursor_ts.trim()
      : null;
  const id =
    typeof row.cursor_id === "string" && row.cursor_id.trim()
      ? row.cursor_id.trim()
      : null;

  if (!updatedAt && !id) return null;
  return { updatedAt, id };
}

export async function inspectLockFromTursoSyncState(
  client: Client,
  lockKey: string,
  nowMs: number = Date.now(),
): Promise<SyncLockSnapshot> {
  const ro = createReadOnlyClientProxy(client);
  const res = await ro.execute({
    sql: `SELECT "status", "cursor_ts", "cursor_id" FROM "turso_sync_state" WHERE "entity" = ? LIMIT 1`,
    args: [lockKey],
  });
  const row = res.rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    return {
      key: lockKey,
      locked: false,
      expired: false,
      ownerToken: null,
      expiresAtIso: null,
    };
  }

  const status = String(row.status ?? "").trim().toLowerCase();
  const expiresAtIso =
    typeof row.cursor_ts === "string" && row.cursor_ts.trim()
      ? row.cursor_ts.trim()
      : null;
  const ownerToken =
    typeof row.cursor_id === "string" && row.cursor_id.trim()
      ? row.cursor_id.trim()
      : null;
  const expiresMs = expiresAtIso ? Date.parse(expiresAtIso) : Number.NaN;
  const expired =
    status === "locked" &&
    (!Number.isFinite(expiresMs) || expiresMs <= nowMs);

  return {
    key: lockKey,
    locked: status === "locked" && !expired,
    expired,
    ownerToken,
    expiresAtIso,
  };
}

/**
 * Cria stores estritamente DRY-RUN:
 * - Leitura permitida apenas via `createReadOnlyClientProxy`.
 * - Qualquer tentativa de `save`, `acquire` com escrita ou `release` lança `DryRunMutationBlockedError`.
 */
export function createDryRunSyncStores(options: {
  client?: Client | null;
  initialCursorOverride?: CatalogSyncCursor | null;
} = {}): {
  checkpoints: CatalogSyncCheckpointStore;
  lock: CatalogSyncLock;
} {
  const roClient = options.client ? createReadOnlyClientProxy(options.client) : null;

  const checkpoints: CatalogSyncCheckpointStore = {
    async load(source: string, entity: string): Promise<CatalogSyncCursor | null> {
      if (options.initialCursorOverride !== undefined) {
        return options.initialCursorOverride;
      }
      if (!roClient) return null;
      return readCheckpointFromTursoSyncState(roClient, source, entity);
    },
    async save(): Promise<void> {
      throw new DryRunMutationBlockedError("SAVE_CHECKPOINT");
    },
  };

  const lock: CatalogSyncLock = {
    async acquire(): Promise<null> {
      throw new DryRunMutationBlockedError("ACQUIRE_SYNC_LOCK");
    },
  };

  return { checkpoints, lock };
}

/**
 * Implementação em memória para testes de concorrência, TTL/expiração,
 * proteção contra liberação/renovação por outro processo e checkpoints isolados.
 */
export interface ExclusiveLockHandle {
  key: string;
  ownerToken: string;
  expiresAtMs: number;
  renew(): Promise<boolean>;
  release(): Promise<boolean>;
}

export class InMemoryExclusiveSyncLock implements CatalogSyncLock {
  private readonly leases = new Map<string, { ownerToken: string; expiresAtMs: number }>();
  private readonly leaseMs: number;
  private readonly nowFn: () => number;

  constructor(options: { leaseMs?: number; nowFn?: () => number } = {}) {
    this.leaseMs = Math.max(1, options.leaseMs ?? SYNC_DEFAULT_LOCK_LEASE_MS);
    this.nowFn = options.nowFn ?? Date.now;
  }

  async tryAcquireHandle(key: string, ownerToken: string = randomUUID()): Promise<ExclusiveLockHandle | null> {
    const now = this.nowFn();
    const existing = this.leases.get(key);
    if (existing && existing.expiresAtMs > now) {
      return null;
    }

    const lease = {
      ownerToken,
      expiresAtMs: now + this.leaseMs,
    };
    this.leases.set(key, lease);

    const renew = async (): Promise<boolean> => {
      const current = this.leases.get(key);
      if (!current || current.ownerToken !== ownerToken) {
        return false;
      }
      const nextExpires = this.nowFn() + this.leaseMs;
      this.leases.set(key, { ownerToken, expiresAtMs: nextExpires });
      return true;
    };

    const release = async (): Promise<boolean> => {
      const current = this.leases.get(key);
      if (!current || current.ownerToken !== ownerToken) {
        return false;
      }
      this.leases.delete(key);
      return true;
    };

    return {
      key,
      ownerToken,
      get expiresAtMs() {
        return lease.expiresAtMs;
      },
      renew,
      release,
    };
  }

  async acquire(key: string): Promise<(() => Promise<void>) | null> {
    const handle = await this.tryAcquireHandle(key);
    if (!handle) return null;
    return async () => {
      await handle.release();
    };
  }

  async releaseByOwner(key: string, ownerToken: string): Promise<boolean> {
    const current = this.leases.get(key);
    if (!current || current.ownerToken !== ownerToken) {
      return false;
    }
    this.leases.delete(key);
    return true;
  }

  async renewByOwner(key: string, ownerToken: string): Promise<boolean> {
    const current = this.leases.get(key);
    if (!current || current.ownerToken !== ownerToken) {
      return false;
    }
    this.leases.set(key, { ownerToken, expiresAtMs: this.nowFn() + this.leaseMs });
    return true;
  }

  inspect(key: string): SyncLockSnapshot {
    const current = this.leases.get(key);
    if (!current) {
      return {
        key,
        locked: false,
        expired: false,
        ownerToken: null,
        expiresAtIso: null,
      };
    }
    const expired = current.expiresAtMs <= this.nowFn();
    return {
      key,
      locked: !expired,
      expired,
      ownerToken: current.ownerToken,
      expiresAtIso: new Date(current.expiresAtMs).toISOString(),
    };
  }
}

export class InMemoryCheckpointStore implements CatalogSyncCheckpointStore {
  private readonly store = new Map<string, CatalogSyncCursor>();

  async load(source: string, entity: string): Promise<CatalogSyncCursor | null> {
    const key = buildSyncCheckpointEntityKey(source, entity);
    const val = this.store.get(key);
    return val ? { ...val } : null;
  }

  async save(
    source: string,
    entity: string,
    cursor: CatalogSyncCursor,
  ): Promise<void> {
    const key = buildSyncCheckpointEntityKey(source, entity);
    this.store.set(key, { ...cursor });
  }

  keys(): string[] {
    return Array.from(this.store.keys()).sort();
  }
}
