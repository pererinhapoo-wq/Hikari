import crypto from "node:crypto";
import type { Sql } from "@/lib/db";
import { getOperationsSql } from "@/lib/operations-db";
import { getLegacyCoreSql, isLegacyCoreDisabled } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";
import {
  sanitizeSocialErrorMessage,
  SocialOutboxConflictError,
} from "@/lib/social-outbox";
import {
  socialClearFollowRequestsOnBlock,
  inspectLingeringRacedFollows,
  type PreExistingFollowSnapshot,
  type PreExistingFollowsPairSnapshot,
} from "@/lib/social-mutations";
import {
  createSocialOperationId,
  SocialOperationIdValidationError,
} from "@/lib/social-operation-id";

export const CORE_BLOCK_OP_DOMAIN = "hikari-core-block-op-v2";
export const CORE_BLOCK_RECONCILE_OP_DOMAIN = "hikari-core-block-reconcile-op-v1";

export type CoreSocialOutboxStatus =
  | "pending"
  | "processing"
  | "processed"
  | "failed";

export class CoreBlockOutboxLeaseLostError extends Error {
  readonly eventId: string;
  readonly leaseToken: string;

  constructor(eventId: string, leaseToken: string, message?: string) {
    super(
      message ??
        `Lease perdida ao processar evento da outbox CORE "${eventId}" (outro worker assumiu o processamento).`,
    );
    this.name = "CoreBlockOutboxLeaseLostError";
    this.eventId = eventId;
    this.leaseToken = leaseToken;
  }
}

export interface CoreSocialOutboxEvent {
  id: string;
  eventType: "user_blocked";
  blockerId: string;
  blockedId: string;
  blockOperationId: string;
  blockGeneration: number;
  payload: Record<string, unknown>;
  status: CoreSocialOutboxStatus;
  attempts: number;
  lastError: string | null;
  socialResult: Record<string, unknown> | null;
  createdAt: string | Date;
  processedAt: string | Date | null;
  nextAttemptAt: string | Date | null;
  lockedAt: string | Date | null;
  leaseToken?: string | null;
}

function encodeUInt16BE(value: number): Buffer {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16BE(value, 0);
  return buf;
}

function encodeUInt32BE(value: number): Buffer {
  const buf = Buffer.allocUnsafe(4);
  buf.writeUInt32BE(value, 0);
  return buf;
}

function assertBoundedUtf8Id(
  value: unknown,
  label: string,
  maxBytes: number,
): Buffer {
  if (typeof value !== "string") {
    throw new SocialOperationIdValidationError(
      label,
      `${label} deve ser uma string válida.`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed !== value) {
    throw new SocialOperationIdValidationError(
      label,
      `${label} não pode ser vazio nem conter espaços nas extremidades.`,
    );
  }
  const bytes = Buffer.from(trimmed, "utf8");
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new SocialOperationIdValidationError(
      label,
      `${label} deve ter entre 1 e ${maxBytes} bytes UTF-8.`,
    );
  }
  return bytes;
}

/**
 * Deriva `blockOperationId` canônico com prefixo de domínio dedicado e encoding binário
 * length-prefixed (`UINT16_BE(len) || UTF8`) sem ambiguidade estrutural de delimitadores.
 */
export function deriveCoreBlockOperationId(
  blockerId: string,
  clientOperationId: string,
): string {
  const blockerBytes = assertBoundedUtf8Id(blockerId, "blockerId", 64);
  const opBytes = assertBoundedUtf8Id(
    clientOperationId,
    "clientOperationId",
    128,
  );
  const frame = Buffer.concat([
    Buffer.from(CORE_BLOCK_OP_DOMAIN, "utf8"),
    Buffer.from([0x00]),
    encodeUInt16BE(blockerBytes.length),
    blockerBytes,
    encodeUInt16BE(opBytes.length),
    opBytes,
  ]);
  const digest = crypto.createHash("sha256").update(frame).digest("hex");
  return `blk2:${digest}`;
}

export function deriveCoreBlockReconcileOperationId(
  blockerId: string,
  blockedId: string,
  blockGeneration: number,
): string {
  const blockerBytes = assertBoundedUtf8Id(blockerId, "blockerId", 64);
  const blockedBytes = assertBoundedUtf8Id(blockedId, "blockedId", 64);
  if (!Number.isSafeInteger(blockGeneration) || blockGeneration < 1 || blockGeneration > 0xffffffff) {
    throw new SocialOperationIdValidationError(
      "blockGeneration",
      "blockGeneration inválido para reconciliação.",
    );
  }
  const frame = Buffer.concat([
    Buffer.from(CORE_BLOCK_RECONCILE_OP_DOMAIN, "utf8"),
    Buffer.from([0x00]),
    encodeUInt16BE(blockerBytes.length),
    blockerBytes,
    encodeUInt16BE(blockedBytes.length),
    blockedBytes,
    encodeUInt32BE(blockGeneration),
  ]);
  const digest = crypto.createHash("sha256").update(frame).digest("hex");
  return `blkrec1:${digest}`;
}

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

function parsePreExistingFollowSnapshot(
  raw: unknown,
): PreExistingFollowSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.exists !== "boolean" ||
    typeof obj.aggregateVersion !== "number" ||
    !Number.isSafeInteger(obj.aggregateVersion)
  ) {
    return undefined;
  }
  const followOperationId =
    typeof obj.followOperationId === "string"
      ? obj.followOperationId
      : obj.followOperationId === null
        ? null
        : undefined;
  if (followOperationId === undefined) {
    return undefined;
  }
  const followAggregateVersion =
    typeof obj.followAggregateVersion === "number" &&
    Number.isSafeInteger(obj.followAggregateVersion)
      ? obj.followAggregateVersion
      : obj.followAggregateVersion === null ||
          obj.followAggregateVersion === undefined
        ? null
        : undefined;
  if (followAggregateVersion === undefined) {
    return undefined;
  }
  return {
    exists: obj.exists,
    aggregateVersion: obj.aggregateVersion,
    followOperationId,
    followAggregateVersion,
  };
}

export function parsePreExistingFollowsFromPayload(
  rawPayload: unknown,
): PreExistingFollowsPairSnapshot | undefined {
  const payload = parseJsonObject(rawPayload);
  const rawWatermark = payload.preExistingFollows;
  if (!rawWatermark || typeof rawWatermark !== "object" || Array.isArray(rawWatermark)) {
    return undefined;
  }
  const obj = rawWatermark as Record<string, unknown>;
  const outgoing = parsePreExistingFollowSnapshot(obj.outgoing);
  const incoming = parsePreExistingFollowSnapshot(obj.incoming);
  if (!outgoing || !incoming) {
    return undefined;
  }
  return { outgoing, incoming };
}

const activeCoreLockKeysInProcess = new WeakMap<object, Set<string>>();

/**
 * Executa operação sob advisory lock não bloqueante por chave no CORE:
 * - Usa proteção in-process por instância `Sql` para impedir sobreposição no mesmo processo (incl. PGlite).
 * - Quando executado contra o pool Neon padrão (`!hasCustomCoreOverride`), segura `pg_try_advisory_lock`
 *   em um único `PoolClient` dedicado para evitar vazamento de session lock entre conexões do pool.
 */
export async function tryWithCoreAdvisoryLock<T>(
  coreSql: Sql,
  lockName: string,
  hasCustomCoreOverride: boolean,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  let activeSet = activeCoreLockKeysInProcess.get(coreSql as unknown as object);
  if (!activeSet) {
    activeSet = new Set<string>();
    activeCoreLockKeysInProcess.set(coreSql as unknown as object, activeSet);
  }
  if (activeSet.has(lockName)) {
    return { acquired: false };
  }
  activeSet.add(lockName);

  let dedicatedClient: import("pg").PoolClient | null = null;
  let pgLockAcquired = false;

  try {
    const g = globalThis as typeof globalThis & {
      __pgPool__?: import("pg").Pool;
    };
    if (!hasCustomCoreOverride && g.__pgPool__) {
      dedicatedClient = await g.__pgPool__.connect();
      const lockRes = await dedicatedClient.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS "locked"',
        ["hikari_core_lock", lockName],
      );
      pgLockAcquired = Boolean(lockRes.rows[0]?.locked);
      if (!pgLockAcquired) {
        return { acquired: false };
      }
    } else {
      const lockRes = await coreSql<{ locked: boolean }>`
        SELECT pg_try_advisory_lock(hashtext('hikari_core_lock'), hashtext(${lockName})) AS "locked"
      `;
      pgLockAcquired = Boolean(lockRes[0]?.locked);
      if (!pgLockAcquired) {
        return { acquired: false };
      }
    }

    const value = await fn();
    return { acquired: true, value };
  } finally {
    activeSet.delete(lockName);
    if (dedicatedClient) {
      if (pgLockAcquired) {
        await dedicatedClient
          .query('SELECT pg_advisory_unlock(hashtext($1), hashtext($2))', [
            "hikari_core_lock",
            lockName,
          ])
          .catch(() => {});
      }
      dedicatedClient.release();
    } else if (pgLockAcquired) {
      await coreSql`
        SELECT pg_advisory_unlock(hashtext('hikari_core_lock'), hashtext(${lockName}))
      `.catch(() => {});
    }
  }
}

async function runInCoreTx<T>(
  coreSql: Sql,
  fn: (tx: Sql) => Promise<T>,
): Promise<T> {
  if (typeof coreSql.transaction === "function") {
    return coreSql.transaction(fn);
  }
  return fn(coreSql);
}

/**
 * Persiste `user_block`, incrementa geração monotônica do par `(blockerId, blockedId)`,
 * grava evento na `core_social_outbox_events` na mesma transação no banco CORE;
 * a limpeza das notificações ocorre depois do commit, no banco OPERATIONS.
 * Garante idempotência para mesmo `(blockerId, targetId, operationId)` e lança conflito
 * 409 se a mesma `operationId` for reutilizada para outro usuário alvo.
 */
export async function recordCoreBlockWithOutboxInCoreTx(
  coreSql: Sql,
  params: {
    blockerId: string;
    targetId: string;
    operationId?: string;
    preExistingFollows?: PreExistingFollowsPairSnapshot;
  },
): Promise<{
  event: CoreSocialOutboxEvent;
  replayed: boolean;
}> {
  const blockerId = params.blockerId.trim();
  const targetId = params.targetId.trim();
  const clientOperationId = params.operationId;
  const blockOperationId = clientOperationId
    ? deriveCoreBlockOperationId(blockerId, clientOperationId)
    : createSocialOperationId();

  const result = await runInCoreTx(coreSql, async (tx) => {
    if (clientOperationId !== undefined) {
      const existingRows = await tx<CoreSocialOutboxEvent>`
        SELECT
          "id",
          "eventType",
          "blockerId",
          "blockedId",
          "blockOperationId",
          "blockGeneration",
          "payload",
          "status",
          "attempts",
          "lastError",
          "socialResult",
          "createdAt",
          "processedAt",
          "nextAttemptAt",
          "lockedAt",
          "leaseToken"::text AS "leaseToken"
        FROM "core_social_outbox_events"
        WHERE "blockOperationId" = ${blockOperationId}
        LIMIT 1
      `;

      const existing = existingRows[0];
      if (existing) {
        if (existing.blockerId !== blockerId || existing.blockedId !== targetId) {
          throw new SocialOutboxConflictError(
            blockOperationId,
            "Idempotency-Key já utilizado para outro bloqueio incompatível.",
          );
        }
        return {
          event: {
            ...existing,
            blockGeneration: Number(existing.blockGeneration),
            payload: parseJsonObject(existing.payload),
            socialResult: existing.socialResult
              ? parseJsonObject(existing.socialResult)
              : null,
          },
          replayed: true,
        };
      }
    }

    await tx`
      INSERT INTO "user_block" ("blockerId", "blockedId", "createdAt")
      VALUES (${blockerId}, ${targetId}, current_timestamp)
      ON CONFLICT ("blockerId", "blockedId") DO NOTHING
    `;

    const genRows = await tx<{ generation: string | number }>`
      INSERT INTO "user_block_generations" (
        "blockerId",
        "blockedId",
        "generation",
        "active",
        "updatedAt"
      )
      VALUES (${blockerId}, ${targetId}, 1, true, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO UPDATE SET
        "generation" = "user_block_generations"."generation" + 1,
        "active" = true,
        "updatedAt" = clock_timestamp()
      RETURNING "generation"
    `;
    const blockGeneration = Number(genRows[0]?.generation ?? 1);

    const payloadObj: Record<string, unknown> = {
      ...(clientOperationId ? { clientOperationId } : {}),
      ...(params.preExistingFollows
        ? { preExistingFollows: params.preExistingFollows }
        : {}),
    };

    const inserted = await tx<CoreSocialOutboxEvent>`
      INSERT INTO "core_social_outbox_events" (
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "createdAt"
      ) VALUES (
        'user_blocked',
        ${blockerId},
        ${targetId},
        ${blockOperationId},
        ${blockGeneration},
        ${JSON.stringify(payloadObj)}::jsonb,
        'pending',
        0,
        clock_timestamp()
      )
      RETURNING
        "id",
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "lastError",
        "socialResult",
        "createdAt",
        "processedAt",
        "nextAttemptAt",
        "lockedAt",
        "leaseToken"::text AS "leaseToken"
    `;

    const row = inserted[0];
    return {
      event: {
        ...row,
        blockGeneration: Number(row.blockGeneration),
        payload: parseJsonObject(row.payload),
        socialResult: null,
      },
      replayed: false,
    };
  });

  if (!result.replayed) {
    try {
      const operationsSql = process.env.NODE_ENV === "test" ? coreSql : await getOperationsSql();
      await operationsSql`
        DELETE FROM "notification"
        WHERE ("userId" = ${blockerId} AND "actorId" = ${targetId})
           OR ("userId" = ${targetId} AND "actorId" = ${blockerId})
      `;
    } catch {
      // O bloqueio já foi confirmado no CORE; falha de limpeza não o reverte.
    }
  }

  return result;
}

/**
 * Remove `user_block` e marca a geração em `user_block_generations` como `active = false`
 * preservando o contador monotônico `generation` (e mantendo `user_follow` no SOCIAL).
 */
export async function recordCoreUnblockInCoreTx(
  coreSql: Sql,
  params: { blockerId: string; targetId: string },
): Promise<{ generation: number; active: false }> {
  const blockerId = params.blockerId.trim();
  const targetId = params.targetId.trim();

  return runInCoreTx(coreSql, async (tx) => {
    await tx`
      DELETE FROM "user_block"
      WHERE "blockerId" = ${blockerId}
        AND "blockedId" = ${targetId}
    `;

    const rows = await tx<{ generation: string | number }>`
      INSERT INTO "user_block_generations" (
        "blockerId",
        "blockedId",
        "generation",
        "active",
        "updatedAt"
      )
      VALUES (${blockerId}, ${targetId}, 0, false, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO UPDATE SET
        "active" = false,
        "updatedAt" = clock_timestamp()
      RETURNING "generation"
    `;

    return {
      generation: Number(rows[0]?.generation ?? 0),
      active: false as const,
    };
  });
}

async function isCoreBlockOutboxEventStale(
  coreSql: Sql,
  event: CoreSocialOutboxEvent,
): Promise<{ stale: boolean; reason?: string }> {
  const rows = await coreSql<{
    generation: string | number;
    active: boolean;
    blockExists: boolean;
  }>`
    SELECT
      g."generation",
      g."active",
      EXISTS (
        SELECT 1 FROM "user_block" b
        WHERE b."blockerId" = ${event.blockerId}
          AND b."blockedId" = ${event.blockedId}
      ) AS "blockExists"
    FROM "user_block_generations" g
    WHERE g."blockerId" = ${event.blockerId}
      AND g."blockedId" = ${event.blockedId}
    LIMIT 1
  `;

  const row = rows[0];
  if (!row || !row.blockExists || !row.active) {
    return {
      stale: true,
      reason: "block_no_longer_active",
    };
  }

  const currentGeneration = Number(row.generation);
  if (currentGeneration > Number(event.blockGeneration)) {
    return {
      stale: true,
      reason: `superseded_by_generation_${currentGeneration}`,
    };
  }

  return { stale: false };
}

async function executeLockedCoreBlockOutboxEvent(
  coreSql: Sql,
  event: CoreSocialOutboxEvent,
  leaseToken: string,
  options: { socialSqlOverride?: Sql },
): Promise<{ skippedObsolete: boolean; socialResult: Record<string, unknown> }> {
  const staleCheck = await isCoreBlockOutboxEventStale(coreSql, event);
  if (staleCheck.stale) {
    const obsoleteResult = {
      skippedObsolete: true,
      reason: staleCheck.reason ?? "obsolete",
      blockGeneration: Number(event.blockGeneration),
    };
    const finalized = await coreSql<{ id: string }>`
      UPDATE "core_social_outbox_events"
      SET
        "status" = 'processed',
        "socialResult" = ${JSON.stringify(obsoleteResult)}::jsonb,
        "processedAt" = clock_timestamp(),
        "lockedAt" = NULL,
        "leaseToken" = NULL,
        "lastError" = NULL
      WHERE "id" = ${event.id}
        AND "status" = 'processing'
        AND "leaseToken" = ${leaseToken}::uuid
      RETURNING "id"
    `;
    if (finalized.length === 0) {
      throw new CoreBlockOutboxLeaseLostError(event.id, leaseToken);
    }
    return { skippedObsolete: true, socialResult: obsoleteResult };
  }

  const parsedPayload = parseJsonObject(event.payload);
  const clientOperationId =
    typeof parsedPayload.clientOperationId === "string"
      ? parsedPayload.clientOperationId
      : undefined;
  const preExistingFollows = parsePreExistingFollowsFromPayload(parsedPayload);

  const cleanupResult = await socialClearFollowRequestsOnBlock({
    blockerId: event.blockerId,
    targetUserId: event.blockedId,
    operationId: clientOperationId,
    internalOperationIdForLedger: event.blockOperationId,
    blockGeneration: Number(event.blockGeneration),
    preExistingFollows,
    coreSqlOverride: coreSql,
    socialSqlOverride: options.socialSqlOverride,
  });

  const socialResult = {
    outgoingCancelled: cleanupResult.outgoingCancelled,
    incomingRejected: cleanupResult.incomingRejected,
    compensatedOutgoingFollow: Boolean(cleanupResult.compensatedOutgoingFollow),
    compensatedIncomingFollow: Boolean(cleanupResult.compensatedIncomingFollow),
    outboxEventIds: cleanupResult.outboxEventIds,
    replayed: Boolean(cleanupResult.replayed),
    skippedObsolete: Boolean(cleanupResult.skippedObsolete),
    skippedStaleFence: Boolean(cleanupResult.skippedStaleFence),
    blockGeneration: Number(event.blockGeneration),
  };

  const finalized = await coreSql<{ id: string }>`
    UPDATE "core_social_outbox_events"
    SET
      "status" = 'processed',
      "socialResult" = ${JSON.stringify(socialResult)}::jsonb,
      "processedAt" = clock_timestamp(),
      "lockedAt" = NULL,
      "leaseToken" = NULL,
      "lastError" = NULL
    WHERE "id" = ${event.id}
      AND "status" = 'processing'
      AND "leaseToken" = ${leaseToken}::uuid
    RETURNING "id"
  `;
  if (finalized.length === 0) {
    throw new CoreBlockOutboxLeaseLostError(event.id, leaseToken);
  }

  return {
    skippedObsolete: Boolean(cleanupResult.skippedObsolete),
    socialResult,
  };
}

export async function dispatchCoreBlockOutboxEventById(
  eventId: string,
  options: {
    coreSqlOverride?: Sql;
    socialSqlOverride?: Sql;
    throwOnError?: boolean;
  } = {},
): Promise<{
  dispatched: boolean;
  skippedObsolete: boolean;
  leaseLost?: boolean;
  status: CoreSocialOutboxStatus | "missing";
  socialResult?: Record<string, unknown>;
}> {
  if (!options.coreSqlOverride && isLegacyCoreDisabled()) {
    return {
      dispatched: false,
      skippedObsolete: false,
      status: "missing",
    };
  }
  const coreSql =
    options.coreSqlOverride ??
    (await getLegacyCoreSql("Outbox de bloqueios"));
  const leaseToken = createSocialOperationId();

  const locked = await coreSql<CoreSocialOutboxEvent>`
    UPDATE "core_social_outbox_events"
    SET
      "status" = 'processing',
      "lockedAt" = clock_timestamp(),
      "leaseToken" = ${leaseToken}::uuid
    WHERE "id" = ${eventId}
      AND (
        (
          "status" IN ('pending', 'failed')
          AND ("lockedAt" IS NULL OR "lockedAt" < clock_timestamp() - INTERVAL '5 minutes')
        )
        OR (
          "status" = 'processing'
          AND "lockedAt" IS NOT NULL
          AND "lockedAt" < clock_timestamp() - INTERVAL '5 minutes'
        )
      )
    RETURNING
      "id",
      "eventType",
      "blockerId",
      "blockedId",
      "blockOperationId",
      "blockGeneration",
      "payload",
      "status",
      "attempts",
      "lastError",
      "socialResult",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt",
      "leaseToken"::text AS "leaseToken"
  `;

  if (locked.length === 0) {
    const existingRows = await coreSql<{
      status: CoreSocialOutboxStatus;
      socialResult: Record<string, unknown> | null;
    }>`
      SELECT "status", "socialResult"
      FROM "core_social_outbox_events"
      WHERE "id" = ${eventId}
      LIMIT 1
    `;
    const existing = existingRows[0];
    if (!existing) {
      return {
        dispatched: false,
        skippedObsolete: false,
        leaseLost: false,
        status: "missing",
      };
    }
    return {
      dispatched: existing.status === "processed",
      skippedObsolete: Boolean(
        existing.socialResult &&
          parseJsonObject(existing.socialResult).skippedObsolete,
      ),
      leaseLost: false,
      status: existing.status,
      socialResult: existing.socialResult
        ? parseJsonObject(existing.socialResult)
        : undefined,
    };
  }

  const event: CoreSocialOutboxEvent = {
    ...locked[0],
    blockGeneration: Number(locked[0].blockGeneration),
    payload: parseJsonObject(locked[0].payload),
    leaseToken: locked[0].leaseToken ?? leaseToken,
  };

  try {
    const res = await executeLockedCoreBlockOutboxEvent(
      coreSql,
      event,
      leaseToken,
      {
        socialSqlOverride: options.socialSqlOverride,
      },
    );
    return {
      dispatched: !res.skippedObsolete,
      skippedObsolete: res.skippedObsolete,
      leaseLost: false,
      status: "processed",
      socialResult: res.socialResult,
    };
  } catch (err) {
    if (err instanceof CoreBlockOutboxLeaseLostError) {
      if (options.throwOnError) {
        throw err;
      }
      const currentRows = await coreSql<{ status: CoreSocialOutboxStatus }>`
        SELECT "status" FROM "core_social_outbox_events"
        WHERE "id" = ${event.id}
        LIMIT 1
      `;
      return {
        dispatched: false,
        skippedObsolete: false,
        leaseLost: true,
        status: currentRows[0]?.status ?? "missing",
      };
    }

    const sanitizedError = sanitizeSocialErrorMessage(err);
    const nextAttempt = Number(event.attempts ?? 0) + 1;
    const backoffSeconds = Math.min(3600, Math.pow(2, nextAttempt) * 10);
    const isPermanentFailure = nextAttempt >= 8;

    const updatedRetry = await coreSql<{ id: string }>`
      UPDATE "core_social_outbox_events"
      SET
        "status" = ${isPermanentFailure ? "failed" : "pending"},
        "attempts" = ${nextAttempt},
        "lastError" = ${sanitizedError},
        "nextAttemptAt" = clock_timestamp() + (${backoffSeconds} || ' seconds')::interval,
        "lockedAt" = NULL,
        "leaseToken" = NULL
      WHERE "id" = ${event.id}
        AND "status" = 'processing'
        AND "leaseToken" = ${leaseToken}::uuid
      RETURNING "id"
    `;

    if (updatedRetry.length === 0) {
      const leaseErr = new CoreBlockOutboxLeaseLostError(event.id, leaseToken);
      if (options.throwOnError) {
        throw leaseErr;
      }
      const currentRows = await coreSql<{ status: CoreSocialOutboxStatus }>`
        SELECT "status" FROM "core_social_outbox_events"
        WHERE "id" = ${event.id}
        LIMIT 1
      `;
      return {
        dispatched: false,
        skippedObsolete: false,
        leaseLost: true,
        status: currentRows[0]?.status ?? "missing",
      };
    }

    if (options.throwOnError) {
      throw err;
    }

    return {
      dispatched: false,
      skippedObsolete: false,
      leaseLost: false,
      status: isPermanentFailure ? "failed" : "pending",
    };
  }
}

export async function processCoreBlockOutboxBatch(
  options: {
    limit?: number;
    coreSqlOverride?: Sql;
    socialSqlOverride?: Sql;
  } = {},
): Promise<{
  processed: number;
  failed: number;
  skippedObsolete: number;
  leaseLostCount: number;
  errors: string[];
}> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  if (!options.coreSqlOverride && isLegacyCoreDisabled()) {
    return {
      processed: 0,
      failed: 0,
      skippedObsolete: 0,
      leaseLostCount: 0,
      errors: [
        "Neon CORE legado (DATABASE_URL) desativado operacionalmente; outbox de bloqueios pausada.",
      ],
    };
  }
  const coreSql =
    options.coreSqlOverride ??
    (await getLegacyCoreSql("Outbox de bloqueios"));

  const lockedEvents = await coreSql<CoreSocialOutboxEvent>`
    UPDATE "core_social_outbox_events"
    SET
      "status" = 'processing',
      "lockedAt" = clock_timestamp(),
      "leaseToken" = gen_random_uuid()
    WHERE "id" IN (
      SELECT "id"
      FROM "core_social_outbox_events"
      WHERE (
        (
          "status" IN ('pending', 'failed')
          AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= clock_timestamp())
          AND ("lockedAt" IS NULL OR "lockedAt" < clock_timestamp() - INTERVAL '5 minutes')
        )
        OR (
          "status" = 'processing'
          AND "lockedAt" IS NOT NULL
          AND "lockedAt" < clock_timestamp() - INTERVAL '5 minutes'
        )
      )
      ORDER BY "createdAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING
      "id",
      "eventType",
      "blockerId",
      "blockedId",
      "blockOperationId",
      "blockGeneration",
      "payload",
      "status",
      "attempts",
      "lastError",
      "socialResult",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt",
      "leaseToken"::text AS "leaseToken"
  `;

  if (lockedEvents.length === 0) {
    return {
      processed: 0,
      failed: 0,
      skippedObsolete: 0,
      leaseLostCount: 0,
      errors: [],
    };
  }

  let processed = 0;
  let failed = 0;
  let skippedObsolete = 0;
  let leaseLostCount = 0;
  const errors: string[] = [];

  for (const rawEvent of lockedEvents) {
    const leaseToken = rawEvent.leaseToken ?? "";
    const event: CoreSocialOutboxEvent = {
      ...rawEvent,
      blockGeneration: Number(rawEvent.blockGeneration),
      payload: parseJsonObject(rawEvent.payload),
      leaseToken,
    };

    try {
      const res = await executeLockedCoreBlockOutboxEvent(
        coreSql,
        event,
        leaseToken,
        {
          socialSqlOverride: options.socialSqlOverride,
        },
      );
      if (res.skippedObsolete) {
        skippedObsolete += 1;
      }
      processed += 1;
    } catch (err) {
      if (err instanceof CoreBlockOutboxLeaseLostError) {
        leaseLostCount += 1;
        errors.push(`CoreBlockOutbox ${event.id}: lease_lost`);
        continue;
      }

      failed += 1;
      const sanitizedError = sanitizeSocialErrorMessage(err);
      errors.push(`CoreBlockOutbox ${event.id}: ${sanitizedError}`);

      const nextAttempt = Number(event.attempts ?? 0) + 1;
      const backoffSeconds = Math.min(3600, Math.pow(2, nextAttempt) * 10);
      const isPermanentFailure = nextAttempt >= 8;

      const updatedRetry = await coreSql<{ id: string }>`
        UPDATE "core_social_outbox_events"
        SET
          "status" = ${isPermanentFailure ? "failed" : "pending"},
          "attempts" = ${nextAttempt},
          "lastError" = ${sanitizedError},
          "nextAttemptAt" = clock_timestamp() + (${backoffSeconds} || ' seconds')::interval,
          "lockedAt" = NULL,
          "leaseToken" = NULL
        WHERE "id" = ${event.id}
          AND "status" = 'processing'
          AND "leaseToken" = ${leaseToken}::uuid
        RETURNING "id"
      `;

      if (updatedRetry.length === 0) {
        leaseLostCount += 1;
      }
    }
  }

  return { processed, failed, skippedObsolete, leaseLostCount, errors };
}

export async function recoverStaleCoreBlockOutboxLocks(
  maxAgeMinutes = 5,
  coreSqlOverride?: Sql,
): Promise<number> {
  if (!coreSqlOverride && isLegacyCoreDisabled()) {
    return 0;
  }
  const coreSql =
    coreSqlOverride ?? (await getLegacyCoreSql("Outbox de bloqueios"));
  const rows = await coreSql<{ count: string }>`
    WITH recovered AS (
      UPDATE "core_social_outbox_events"
      SET
        "status" = 'pending',
        "lockedAt" = NULL,
        "leaseToken" = NULL
      WHERE "status" = 'processing'
        AND "lockedAt" < clock_timestamp() - (${maxAgeMinutes} || ' minutes')::interval
      RETURNING 1
    )
    SELECT count(*)::text AS count FROM recovered
  `;
  return Number(rows[0]?.count ?? "0");
}

export async function getCoreBlockOutboxMetrics(
  coreSqlOverride?: Sql,
): Promise<{
  pending: number;
  processing: number;
  failed: number;
  processed: number;
}> {
  if (!coreSqlOverride && isLegacyCoreDisabled()) {
    return {
      pending: 0,
      processing: 0,
      failed: 0,
      processed: 0,
    };
  }
  const coreSql =
    coreSqlOverride ?? (await getLegacyCoreSql("Outbox de bloqueios"));
  const rows = await coreSql<{ status: string; count: string }>`
    SELECT "status", count(*)::text AS count
    FROM "core_social_outbox_events"
    GROUP BY "status"
  `;

  const counts: Record<string, number> = {
    pending: 0,
    processing: 0,
    failed: 0,
    processed: 0,
  };

  for (const r of rows) {
    if (r.status in counts) {
      counts[r.status] = Number(r.count || "0");
    }
  }

  return {
    pending: counts.pending,
    processing: counts.processing,
    failed: counts.failed,
    processed: counts.processed,
  };
}

/**
 * Reconciliador seguro: reconstrói evento ausente de outbox para um `user_block` ativo
 * no CORE SEM tocar na tabela `user_block` e preservando a geração existente quando
 * `user_block_generations.active = true` já estiver ativa.
 */
export async function reconstructMissingCoreBlockOutboxInCoreTx(
  coreSql: Sql,
  params: { blockerId: string; targetId: string },
): Promise<CoreSocialOutboxEvent | null> {
  const blockerId = params.blockerId.trim();
  const targetId = params.targetId.trim();

  return runInCoreTx(coreSql, async (tx) => {
    const blockCheck = await tx<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_block"
        WHERE "blockerId" = ${blockerId} AND "blockedId" = ${targetId}
      ) AS "exists"
    `;
    if (!blockCheck[0]?.exists) {
      return null;
    }

    const genRows = await tx<{
      generation: string | number;
      active: boolean;
    }>`
      SELECT "generation", "active"
      FROM "user_block_generations"
      WHERE "blockerId" = ${blockerId}
        AND "blockedId" = ${targetId}
      FOR UPDATE
    `;

    const existingGen = genRows[0];
    let targetGeneration: number;

    if (existingGen && existingGen.active && Number(existingGen.generation) >= 1) {
      // Preserva geração ativa sem inflar counter
      targetGeneration = Number(existingGen.generation);
    } else if (!existingGen || Number(existingGen.generation) <= 0) {
      // Bloqueio legado sem generation registrada: inicializa generation = 1
      await tx`
        INSERT INTO "user_block_generations" (
          "blockerId", "blockedId", "generation", "active", "updatedAt"
        )
        VALUES (${blockerId}, ${targetId}, 1, true, clock_timestamp())
        ON CONFLICT ("blockerId", "blockedId") DO UPDATE SET
          "generation" = CASE
            WHEN "user_block_generations"."generation" <= 0 THEN 1
            ELSE "user_block_generations"."generation"
          END,
          "active" = true,
          "updatedAt" = clock_timestamp()
      `;
      const refreshed = await tx<{ generation: string | number }>`
        SELECT "generation" FROM "user_block_generations"
        WHERE "blockerId" = ${blockerId} AND "blockedId" = ${targetId}
        LIMIT 1
      `;
      targetGeneration = Number(refreshed[0]?.generation ?? 1);
    } else {
      // user_block existe após um unblock anterior (active = false com generation >= 1)
      const prevGen = Number(existingGen.generation);
      const hasProcessedForPrev = await tx<{ exists: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM "core_social_outbox_events"
          WHERE "blockerId" = ${blockerId}
            AND "blockedId" = ${targetId}
            AND "blockGeneration" = ${prevGen}
            AND "status" = 'processed'
        ) AS "exists"
      `;
      targetGeneration = hasProcessedForPrev[0]?.exists ? prevGen + 1 : prevGen;
      await tx`
        UPDATE "user_block_generations"
        SET
          "generation" = ${targetGeneration},
          "active" = true,
          "updatedAt" = clock_timestamp()
        WHERE "blockerId" = ${blockerId}
          AND "blockedId" = ${targetId}
      `;
    }

    const existingOutbox = await tx<CoreSocialOutboxEvent>`
      SELECT
        "id",
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "lastError",
        "socialResult",
        "createdAt",
        "processedAt",
        "nextAttemptAt",
        "lockedAt",
        "leaseToken"::text AS "leaseToken"
      FROM "core_social_outbox_events"
      WHERE "blockerId" = ${blockerId}
        AND "blockedId" = ${targetId}
        AND "blockGeneration" = ${targetGeneration}
      ORDER BY "createdAt" ASC
      LIMIT 1
    `;

    if (existingOutbox[0]) {
      const row = existingOutbox[0];
      return {
        ...row,
        blockGeneration: Number(row.blockGeneration),
        payload: parseJsonObject(row.payload),
        socialResult: row.socialResult
          ? parseJsonObject(row.socialResult)
          : null,
      };
    }

    const reconcileOpId = deriveCoreBlockReconcileOperationId(
      blockerId,
      targetId,
      targetGeneration,
    );

    const inserted = await tx<CoreSocialOutboxEvent>`
      INSERT INTO "core_social_outbox_events" (
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "createdAt"
      ) VALUES (
        'user_blocked',
        ${blockerId},
        ${targetId},
        ${reconcileOpId},
        ${targetGeneration},
        ${JSON.stringify({ reconstructedByReconcile: true })}::jsonb,
        'pending',
        0,
        clock_timestamp()
      )
      ON CONFLICT ("blockOperationId") DO NOTHING
      RETURNING
        "id",
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "lastError",
        "socialResult",
        "createdAt",
        "processedAt",
        "nextAttemptAt",
        "lockedAt",
        "leaseToken"::text AS "leaseToken"
    `;

    if (inserted[0]) {
      const row = inserted[0];
      return {
        ...row,
        blockGeneration: Number(row.blockGeneration),
        payload: parseJsonObject(row.payload),
        socialResult: null,
      };
    }

    const fallbackRows = await tx<CoreSocialOutboxEvent>`
      SELECT
        "id",
        "eventType",
        "blockerId",
        "blockedId",
        "blockOperationId",
        "blockGeneration",
        "payload",
        "status",
        "attempts",
        "lastError",
        "socialResult",
        "createdAt",
        "processedAt",
        "nextAttemptAt",
        "lockedAt",
        "leaseToken"::text AS "leaseToken"
      FROM "core_social_outbox_events"
      WHERE "blockOperationId" = ${reconcileOpId}
      LIMIT 1
    `;
    const row = fallbackRows[0];
    return row
      ? {
          ...row,
          blockGeneration: Number(row.blockGeneration),
          payload: parseJsonObject(row.payload),
          socialResult: row.socialResult
            ? parseJsonObject(row.socialResult)
            : null,
        }
      : null;
  });
}

/**
 * Reconcilia e audita divergências entre bloqueios ativos no CORE (`user_block`),
 * eventos da `core_social_outbox_events`, solicitações pendentes residuais no SOCIAL
 * e eventuais vínculos `user_follow` criados em janela de corrida block × follow.
 * Possui paginação limitada (`blockScanLimit`/`outboxBatchLimit`) e guarda de
 * concorrência via advisory lock no CORE para evitar execuções sobrepostas.
 */
export async function reconcileCoreBlockOutbox(
  options: {
    coreSqlOverride?: Sql;
    socialSqlOverride?: Sql;
    autoRepair?: boolean;
    staleLockMinutes?: number;
    blockScanLimit?: number;
    blockScanOffset?: number;
    outboxBatchLimit?: number;
  } = {},
): Promise<{
  inSync: boolean;
  skippedConcurrentRun?: boolean;
  recoveredLocks: number;
  pendingOutboxCount: number;
  failedOutboxCount: number;
  activeBlocksMissingProcessedCleanup: Array<{
    blockerId: string;
    blockedId: string;
    generation: number;
  }>;
  lingeringSocialRequestsCount: number;
  lingeringRacedFollowsCount: number;
  repairedCount: number;
}> {
  if (!options.coreSqlOverride && isLegacyCoreDisabled()) {
    return {
      inSync: false,
      skippedConcurrentRun: false,
      recoveredLocks: 0,
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      activeBlocksMissingProcessedCleanup: [],
      lingeringSocialRequestsCount: 0,
      lingeringRacedFollowsCount: 0,
      repairedCount: 0,
    };
  }
  const coreSql =
    options.coreSqlOverride ??
    (await getLegacyCoreSql("Reconciliação de bloqueios"));
  const socialSql = options.socialSqlOverride ?? (await getSocialSql());
  const staleLockMinutes = options.staleLockMinutes ?? 5;
  const autoRepair = Boolean(options.autoRepair);
  const blockScanLimit = Math.max(1, Math.min(options.blockScanLimit ?? 50, 200));
  const blockScanOffset = Math.max(0, Math.floor(options.blockScanOffset ?? 0));
  const outboxBatchLimit = Math.max(
    1,
    Math.min(options.outboxBatchLimit ?? 50, 100),
  );

  const lockedRun = await tryWithCoreAdvisoryLock(
    coreSql,
    "reconcile_core_block_outbox",
    options.coreSqlOverride !== undefined,
    async () => {
      let recoveredLocks = 0;
      let repairedCount = 0;

      if (autoRepair) {
        recoveredLocks = await recoverStaleCoreBlockOutboxLocks(
          staleLockMinutes,
          coreSql,
        );
        const batch = await processCoreBlockOutboxBatch({
          limit: outboxBatchLimit,
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
        repairedCount += batch.processed;
      }

      const [metrics, missingCleanup, activeBlocks] = await Promise.all([
        getCoreBlockOutboxMetrics(coreSql),
        coreSql<{
          blockerId: string;
          blockedId: string;
          generation: string | number;
        }>`
          SELECT
            b."blockerId",
            b."blockedId",
            coalesce(g."generation", 0)::bigint AS "generation"
          FROM "user_block" b
          LEFT JOIN "user_block_generations" g
            ON g."blockerId" = b."blockerId" AND g."blockedId" = b."blockedId"
          WHERE coalesce(g."active", false) = false
             OR NOT EXISTS (
            SELECT 1 FROM "core_social_outbox_events" e
            WHERE e."blockerId" = b."blockerId"
              AND e."blockedId" = b."blockedId"
              AND e."blockGeneration" = coalesce(g."generation", 0)
              AND e."status" = 'processed'
          )
          ORDER BY b."createdAt" DESC, b."blockerId" ASC, b."blockedId" ASC
          LIMIT ${blockScanLimit}
          OFFSET ${blockScanOffset}
        `,
        coreSql<{
          blockerId: string;
          blockedId: string;
          generation: string | number | null;
          active: boolean | null;
        }>`
          SELECT
            b."blockerId",
            b."blockedId",
            g."generation",
            g."active"
          FROM "user_block" b
          LEFT JOIN "user_block_generations" g
            ON g."blockerId" = b."blockerId" AND g."blockedId" = b."blockedId"
          ORDER BY b."createdAt" DESC, b."blockerId" ASC, b."blockedId" ASC
          LIMIT ${blockScanLimit}
          OFFSET ${blockScanOffset}
        `,
      ]);

      let lingeringSocialRequestsCount = 0;
      let lingeringRacedFollowsCount = 0;
      const normalizedMissing = missingCleanup.map((m) => ({
        blockerId: m.blockerId,
        blockedId: m.blockedId,
        generation: Number(m.generation),
      }));

      if (autoRepair) {
        for (const pair of normalizedMissing) {
          const existingPendingRows = await coreSql<{ id: string }>`
            SELECT "id"
            FROM "core_social_outbox_events"
            WHERE "blockerId" = ${pair.blockerId}
              AND "blockedId" = ${pair.blockedId}
              AND "blockGeneration" = ${pair.generation}
              AND "status" IN ('pending', 'failed', 'processing')
            ORDER BY "createdAt" ASC
            LIMIT 1
          `;

          if (existingPendingRows[0]) {
            const res = await dispatchCoreBlockOutboxEventById(
              existingPendingRows[0].id,
              {
                coreSqlOverride: coreSql,
                socialSqlOverride: socialSql,
              },
            );
            if (res.dispatched || res.skippedObsolete) {
              repairedCount += 1;
            }
          } else {
            const reconstructed = await reconstructMissingCoreBlockOutboxInCoreTx(
              coreSql,
              {
                blockerId: pair.blockerId,
                targetId: pair.blockedId,
              },
            );
            if (reconstructed && reconstructed.status !== "processed") {
              const res = await dispatchCoreBlockOutboxEventById(
                reconstructed.id,
                {
                  coreSqlOverride: coreSql,
                  socialSqlOverride: socialSql,
                },
              );
              if (res.dispatched || res.skippedObsolete) {
                repairedCount += 1;
              }
            }
          }
        }
      }

      const loadPreExistingFollowsForPair = async (
        blockerId: string,
        blockedId: string,
        blockGeneration: number | undefined,
      ): Promise<PreExistingFollowsPairSnapshot | undefined> => {
        if (blockGeneration === undefined) {
          return undefined;
        }
        const outboxPayloadRows = await coreSql<{ payload: unknown }>`
          SELECT "payload"
          FROM "core_social_outbox_events"
          WHERE "blockerId" = ${blockerId}
            AND "blockedId" = ${blockedId}
            AND "blockGeneration" = ${blockGeneration}
          ORDER BY "createdAt" DESC
          LIMIT 1
        `;
        return outboxPayloadRows[0]
          ? parsePreExistingFollowsFromPayload(outboxPayloadRows[0].payload)
          : undefined;
      };

      for (const pair of activeBlocks) {
        const reqRows = await socialSql<{ count: string | number }>`
          SELECT count(*)::bigint AS count
          FROM "user_follow_request"
          WHERE "status" = 'pending'
            AND (
              ("requesterId" = ${pair.blockerId} AND "targetId" = ${pair.blockedId})
              OR ("requesterId" = ${pair.blockedId} AND "targetId" = ${pair.blockerId})
            )
        `;
        const reqCount = Number(reqRows[0]?.count ?? 0);

        const currentCoreGen = await coreSql<{
          generation: string | number;
          active: boolean;
        }>`
          SELECT "generation", "active"
          FROM "user_block_generations"
          WHERE "blockerId" = ${pair.blockerId}
            AND "blockedId" = ${pair.blockedId}
          LIMIT 1
        `;
        const genNum =
          currentCoreGen[0] &&
          currentCoreGen[0].active &&
          Number(currentCoreGen[0].generation) >= 1
            ? Number(currentCoreGen[0].generation)
            : pair.active &&
                pair.generation !== null &&
                Number(pair.generation) >= 1
              ? Number(pair.generation)
              : undefined;

        const preExistingFollows = await loadPreExistingFollowsForPair(
          pair.blockerId,
          pair.blockedId,
          genNum,
        );

        const racedAudit =
          genNum !== undefined
            ? await inspectLingeringRacedFollows(socialSql, {
                blockerId: pair.blockerId,
                targetUserId: pair.blockedId,
                blockGeneration: genNum,
                preExistingFollows,
              })
            : { outgoingRaced: false, incomingRaced: false, count: 0 };

        if (reqCount > 0 || racedAudit.count > 0) {
          if (autoRepair) {
            // Caso B: limpa solicitações residuais e/ou follows de corrida diretamente no SOCIAL
            // usando a geração ativa existente, sem incrementar `user_block_generations.generation`.
            const cleanupRes = await socialClearFollowRequestsOnBlock({
              blockerId: pair.blockerId,
              targetUserId: pair.blockedId,
              internalOperationIdForLedger: createSocialOperationId(),
              blockGeneration: genNum,
              allowReconcileSameGeneration: true,
              preExistingFollows,
              coreSqlOverride: coreSql,
              socialSqlOverride: socialSql,
            });
            if (
              cleanupRes.outgoingCancelled ||
              cleanupRes.incomingRejected ||
              cleanupRes.compensatedOutgoingFollow ||
              cleanupRes.compensatedIncomingFollow
            ) {
              repairedCount += 1;
            }
          } else {
            lingeringSocialRequestsCount += reqCount;
            lingeringRacedFollowsCount += racedAudit.count;
          }
        }
      }

      const finalMetrics = autoRepair
        ? await getCoreBlockOutboxMetrics(coreSql)
        : metrics;

      const finalMissing = autoRepair
        ? (
            await coreSql<{
              blockerId: string;
              blockedId: string;
              generation: string | number;
            }>`
              SELECT
                b."blockerId",
                b."blockedId",
                coalesce(g."generation", 0)::bigint AS "generation"
              FROM "user_block" b
              LEFT JOIN "user_block_generations" g
                ON g."blockerId" = b."blockerId" AND g."blockedId" = b."blockedId"
              WHERE coalesce(g."active", false) = false
                 OR NOT EXISTS (
                SELECT 1 FROM "core_social_outbox_events" e
                WHERE e."blockerId" = b."blockerId"
                  AND e."blockedId" = b."blockedId"
                  AND e."blockGeneration" = coalesce(g."generation", 0)
                  AND e."status" = 'processed'
              )
              ORDER BY b."createdAt" DESC, b."blockerId" ASC, b."blockedId" ASC
              LIMIT ${blockScanLimit}
              OFFSET ${blockScanOffset}
            `
          ).map((m) => ({
            blockerId: m.blockerId,
            blockedId: m.blockedId,
            generation: Number(m.generation),
          }))
        : normalizedMissing;

      if (autoRepair) {
        for (const pair of activeBlocks) {
          const remainingRows = await socialSql<{ count: string | number }>`
            SELECT count(*)::bigint AS count
            FROM "user_follow_request"
            WHERE "status" = 'pending'
              AND (
                ("requesterId" = ${pair.blockerId} AND "targetId" = ${pair.blockedId})
                OR ("requesterId" = ${pair.blockedId} AND "targetId" = ${pair.blockerId})
              )
          `;
          lingeringSocialRequestsCount += Number(remainingRows[0]?.count ?? 0);

          const genRows = await coreSql<{
            generation: string | number;
            active: boolean;
          }>`
            SELECT "generation", "active"
            FROM "user_block_generations"
            WHERE "blockerId" = ${pair.blockerId}
              AND "blockedId" = ${pair.blockedId}
            LIMIT 1
          `;
          const genNum =
            genRows[0] && genRows[0].active && Number(genRows[0].generation) >= 1
              ? Number(genRows[0].generation)
              : undefined;
          if (genNum !== undefined) {
            const preExistingFollows = await loadPreExistingFollowsForPair(
              pair.blockerId,
              pair.blockedId,
              genNum,
            );
            const remainingRaced = await inspectLingeringRacedFollows(
              socialSql,
              {
                blockerId: pair.blockerId,
                targetUserId: pair.blockedId,
                blockGeneration: genNum,
                preExistingFollows,
              },
            );
            lingeringRacedFollowsCount += remainingRaced.count;
          }
        }
      }

      return {
        inSync:
          finalMetrics.pending === 0 &&
          finalMetrics.failed === 0 &&
          finalMissing.length === 0 &&
          lingeringSocialRequestsCount === 0 &&
          lingeringRacedFollowsCount === 0,
        recoveredLocks,
        pendingOutboxCount: finalMetrics.pending,
        failedOutboxCount: finalMetrics.failed,
        activeBlocksMissingProcessedCleanup: finalMissing,
        lingeringSocialRequestsCount,
        lingeringRacedFollowsCount,
        repairedCount,
      };
    },
  );

  if (!lockedRun.acquired) {
    return {
      inSync: true,
      skippedConcurrentRun: true,
      recoveredLocks: 0,
      pendingOutboxCount: 0,
      failedOutboxCount: 0,
      activeBlocksMissingProcessedCleanup: [],
      lingeringSocialRequestsCount: 0,
      lingeringRacedFollowsCount: 0,
      repairedCount: 0,
    };
  }

  return lockedRun.value;
}
