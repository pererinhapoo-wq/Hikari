import type { Sql } from "@/lib/db";
import { getLegacyCoreSql, isLegacyCoreDisabled } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";

export type SocialOutboxEventType =
  | "new_follower"
  | "follow_request"
  | "follow_accept"
  | "unfollow"
  | "cancel_request"
  | "follow_request_rejected";

export type SocialOutboxStatus =
  | "pending"
  | "processing"
  | "processed"
  | "failed";

export interface SocialOutboxEvent {
  id: string;
  eventType: SocialOutboxEventType;
  actorId: string;
  targetUserId: string;
  dedupKey: string;
  payload: Record<string, unknown>;
  status: SocialOutboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string | Date;
  processedAt: string | Date | null;
  nextAttemptAt: string | Date | null;
  lockedAt: string | Date | null;
}

export interface RecordOutboxEventParams {
  eventType: SocialOutboxEventType;
  actorId: string;
  targetUserId: string;
  payload?: Record<string, unknown>;
  dedupKey?: string;
}

export function sanitizeSocialErrorMessage(raw: unknown): string {
  if (!raw) return "Erro desconhecido";
  let message = typeof raw === "string" ? raw : (raw as Error).message || String(raw);
  // Remove stack trace lines if accidentally embedded in message
  message = message.split(/\r?\n/)[0] || "Erro desconhecido";
  // Redact connection strings, passwords, tokens, API keys, or query credentials
  message = message
    .replace(/(postgres(?:ql)?:\/\/[^:]+:)[^@]+(@)/gi, "$1***$2")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, "$1?***")
    .replace(/(Bearer\s+)[a-zA-Z0-9._-]+/gi, "$1***")
    .replace(/((?:password|passwd|pwd|token|secret|api_?key|authorization)=)[^\s;&]+/gi, "$1***");
  return message.slice(0, 500);
}

function sanitizeErrorMessage(raw: unknown): string {
  return sanitizeSocialErrorMessage(raw);
}

export class SocialOutboxConflictError extends Error {
  readonly dedupKey: string;

  constructor(dedupKey: string, message: string) {
    super(message);
    this.name = "SocialOutboxConflictError";
    this.dedupKey = dedupKey;
  }
}

/**
 * Campos mutáveis de apresentação/exibição armazenados no payload da outbox para
 * compor notificações. Alterações nesses metadados (ex.: troca de displayName/nick
 * entre uma tentativa e um retry legítimo) não caracterizam conflito semântico.
 */
export const SOCIAL_OUTBOX_PRESENTATION_METADATA_KEYS = new Set<string>([
  "actorName",
  "ownerName",
  "displayName",
  "nick",
  "actorNick",
  "avatarUrl",
  "actorImage",
]);

function normalizeJsonForComparison(value: unknown): unknown {
  if (value === undefined) {
    return null;
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    return null;
  }
  return JSON.parse(serialized);
}

/**
 * Extrai apenas os campos semânticos do payload da outbox, removendo metadados
 * mutáveis de apresentação (`actorName`, `ownerName`, `displayName`, etc.).
 */
export function extractSemanticOutboxPayload(
  value: unknown,
): Record<string, unknown> {
  const normalized = normalizeJsonForComparison(value);
  if (!normalized || typeof normalized !== "object" || Array.isArray(normalized)) {
    return {};
  }
  const semantic: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(
    normalized as Record<string, unknown>,
  )) {
    if (!SOCIAL_OUTBOX_PRESENTATION_METADATA_KEYS.has(key)) {
      semantic[key] = fieldValue;
    }
  }
  return semantic;
}

function canonicalizeJson(value: unknown): string {
  const normalized = normalizeJsonForComparison(value);
  const sortRecursive = (input: unknown): unknown => {
    if (Array.isArray(input)) {
      return input.map(sortRecursive);
    }
    if (input !== null && typeof input === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(input as Record<string, unknown>).sort()) {
        sorted[key] = sortRecursive((input as Record<string, unknown>)[key]);
      }
      return sorted;
    }
    return input;
  };
  return JSON.stringify(sortRecursive(normalized));
}

export async function findExistingSocialOutboxEventOrThrowConflict(
  tx: Sql,
  params: {
    eventType: SocialOutboxEventType;
    actorId: string;
    targetUserId: string;
    dedupKey: string;
    payload?: Record<string, unknown>;
  },
): Promise<SocialOutboxEvent | null> {
  const actorId = params.actorId.trim();
  const targetUserId = params.targetUserId.trim();
  const payload = params.payload ?? {};

  const existingRows = await tx<SocialOutboxEvent>`
    SELECT
      "id",
      "eventType",
      "actorId",
      "targetUserId",
      "dedupKey",
      "payload",
      "status",
      "attempts",
      "lastError",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt"
    FROM "social_outbox_events"
    WHERE "dedupKey" = ${params.dedupKey}
    LIMIT 1
  `;

  const existing = existingRows[0];
  if (!existing) {
    return null;
  }

  const existingPayloadRaw =
    typeof existing.payload === "string"
      ? JSON.parse(existing.payload)
      : (existing.payload ?? {});

  const existingSemanticPayload = extractSemanticOutboxPayload(existingPayloadRaw);
  const incomingSemanticPayload = extractSemanticOutboxPayload(payload);

  const mismatchedFields: string[] = [];
  if (existing.eventType !== params.eventType) mismatchedFields.push("eventType");
  if (existing.actorId !== actorId) mismatchedFields.push("actorId");
  if (existing.targetUserId !== targetUserId) mismatchedFields.push("targetUserId");
  if (
    canonicalizeJson(existingSemanticPayload) !==
    canonicalizeJson(incomingSemanticPayload)
  ) {
    mismatchedFields.push("payload");
  }

  if (mismatchedFields.length > 0) {
    throw new SocialOutboxConflictError(
      params.dedupKey,
      `Conflito de dedupKey "${params.dedupKey}" com conteúdo incompatível (${mismatchedFields.join(", ")}).`,
    );
  }

  return existing;
}

/**
 * Record a social event in the SOCIAL outbox within the same transaction that mutated social state.
 * Preserves historical records on `dedupKey` conflict: idempotent only when
 * `eventType`, `actorId`, `targetUserId`, and `payload` match exactly; otherwise throws `SocialOutboxConflictError`.
 */
export async function recordSocialOutboxEvent(
  tx: Sql,
  params: RecordOutboxEventParams,
): Promise<SocialOutboxEvent> {
  const actorId = params.actorId.trim();
  const targetUserId = params.targetUserId.trim();
  if (!actorId || !targetUserId) {
    throw new Error(
      "actorId e targetUserId são obrigatórios para registrar evento na social_outbox_events.",
    );
  }
  const eventType = params.eventType;
  const payload = params.payload ?? {};

  const dedupKey =
    params.dedupKey?.trim() ||
    `${eventType}:${actorId}:${targetUserId}:${globalThis.crypto.randomUUID()}`;

  const inserted = await tx<SocialOutboxEvent>`
    INSERT INTO "social_outbox_events" (
      "eventType",
      "actorId",
      "targetUserId",
      "dedupKey",
      "payload",
      "status",
      "attempts",
      "createdAt"
    )
    VALUES (
      ${eventType},
      ${actorId},
      ${targetUserId},
      ${dedupKey},
      ${JSON.stringify(payload)}::jsonb,
      'pending',
      0,
      NOW()
    )
    ON CONFLICT ("dedupKey") DO NOTHING
    RETURNING
      "id",
      "eventType",
      "actorId",
      "targetUserId",
      "dedupKey",
      "payload",
      "status",
      "attempts",
      "lastError",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt"
  `;

  const event = inserted.length > 0 ? inserted[0] : (await findExistingSocialOutboxEventOrThrowConflict(tx, {
    eventType,
    actorId,
    targetUserId,
    dedupKey,
    payload,
  }));

  if (!event) {
    throw new Error(
      `Conflito de dedupKey "${dedupKey}" na social_outbox_events, porém o registro original não foi encontrado.`,
    );
  }

  return event;
}

/**
 * Check if the state in SOCIAL still requires the notification to be dispatched,
 * preventing stale events from surfacing (e.g. follow followed by unfollow).
 */
async function isSocialEventStillApplicable(
  socialSql: Sql,
  event: SocialOutboxEvent,
): Promise<boolean> {
  const { eventType, actorId, targetUserId } = event;

  if (eventType === "new_follower") {
    // Only dispatch new_follower if actorId is CURRENTLY following targetUserId in SOCIAL
    const check = await socialSql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${actorId} AND "followingId" = ${targetUserId}
      ) AS "exists"
    `;
    return Boolean(check[0]?.exists);
  }

  if (eventType === "follow_request") {
    // Only dispatch follow_request if request is CURRENTLY pending in SOCIAL
    const check = await socialSql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow_request"
        WHERE "requesterId" = ${actorId}
          AND "targetId" = ${targetUserId}
          AND "status" = 'pending'
      ) AS "exists"
    `;
    return Boolean(check[0]?.exists);
  }

  if (eventType === "follow_accept") {
    // In follow_accept: actorId accepted targetUserId's request.
    // Ensure targetUserId is CURRENTLY following actorId in SOCIAL.
    const check = await socialSql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${targetUserId} AND "followingId" = ${actorId}
      ) AS "exists"
    `;
    return Boolean(check[0]?.exists);
  }

  // Deletions / cancellations are always applicable to ensure cleanup
  return true;
}

/**
 * Dispatch single event to CORE with idempotency and obsolescence guards.
 */
async function dispatchEventToCore(
  coreSql: Sql,
  socialSql: Sql,
  event: SocialOutboxEvent,
): Promise<{ success: boolean; skippedObsolete?: boolean; error?: string }> {
  const isApplicable = await isSocialEventStillApplicable(socialSql, event);
  if (!isApplicable) {
    return { success: true, skippedObsolete: true };
  }

  const { eventType, actorId, targetUserId, payload } = event;

  switch (eventType) {
    case "new_follower": {
      const actorName =
        typeof payload?.actorName === "string" && payload.actorName.trim()
          ? payload.actorName.trim()
          : "Um usuário";
      const { executeCreateNotification } = await import("@/lib/notification-create.server");
      await executeCreateNotification(coreSql, {
        userId: targetUserId,
        actorId,
        type: "new_follower",
        message: `${actorName} começou a seguir você.`,
      }, socialSql);
      return { success: true };
    }

    case "follow_request": {
      const actorName =
        typeof payload?.actorName === "string" && payload.actorName.trim()
          ? payload.actorName.trim()
          : "Um usuário";
      const { executeCreateNotification } = await import("@/lib/notification-create.server");
      await executeCreateNotification(coreSql, {
        userId: targetUserId,
        actorId,
        type: "follow_request",
        message: `${actorName} solicitou para seguir você.`,
      }, socialSql);
      return { success: true };
    }

    case "follow_accept": {
      const actorName =
        typeof payload?.actorName === "string" && payload.actorName.trim()
          ? payload.actorName.trim()
          : "Um usuário";
      const { executeCreateNotification } = await import("@/lib/notification-create.server");
      // Create acceptance notification for the requester (targetUserId)
      await executeCreateNotification(coreSql, {
        userId: targetUserId,
        actorId,
        type: "follow_accept",
        message: `${actorName} aceitou sua solicitação para seguir.`,
      }, socialSql);
      // Clean up the initial follow_request notification in CORE
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${actorId}
          AND "actorId" = ${targetUserId}
          AND "type" = 'follow_request'
      `;
      return { success: true };
    }

    case "unfollow": {
      // Remove follow notification from target user's feed
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${targetUserId}
          AND "actorId" = ${actorId}
          AND "type" IN ('new_follower', 'follow_accept')
      `;
      return { success: true };
    }

    case "cancel_request": {
      // Remove follow_request notification from target user's feed
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${targetUserId}
          AND "actorId" = ${actorId}
          AND "type" = 'follow_request'
      `;
      return { success: true };
    }

    case "follow_request_rejected": {
      // Actor rejected target's request: remove pending follow_request notification from actor's feed
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${actorId}
          AND "actorId" = ${targetUserId}
          AND "type" = 'follow_request'
      `;
      return { success: true };
    }

    default:
      return { success: true };
  }
}

/**
 * Process a batch of pending or retriable social outbox events.
 * Uses SELECT FOR UPDATE SKIP LOCKED to prevent concurrent processing.
 */
export async function processSocialOutboxBatch(options: {
  limit?: number;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
} = {}): Promise<{
  processed: number;
  failed: number;
  skippedObsolete: number;
  errors: string[];
}> {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  if (!options.coreSqlOverride && isLegacyCoreDisabled()) {
    return {
      processed: 0,
      failed: 0,
      skippedObsolete: 0,
      errors: [
        "Neon CORE legado (DATABASE_URL) desativado operacionalmente; fila social-outbox pausada sem tentativa de conexão.",
      ],
    };
  }
  const coreSql =
    options.coreSqlOverride ??
    (await getLegacyCoreSql("Fila social-outbox"));
  const socialSql = options.socialSqlOverride ?? (await getSocialSql());

  // 1. Lock candidate events for processing
  const lockedEvents = await socialSql<SocialOutboxEvent>`
    UPDATE "social_outbox_events"
    SET
      "status" = 'processing',
      "lockedAt" = NOW()
    WHERE "id" IN (
      SELECT "id"
      FROM "social_outbox_events"
      WHERE "status" IN ('pending', 'failed')
        AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= NOW())
        AND ("lockedAt" IS NULL OR "lockedAt" < NOW() - INTERVAL '5 minutes')
      ORDER BY "createdAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING
      "id",
      "eventType",
      "actorId",
      "targetUserId",
      "dedupKey",
      "payload",
      "status",
      "attempts",
      "lastError",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt"
  `;

  if (lockedEvents.length === 0) {
    return { processed: 0, failed: 0, skippedObsolete: 0, errors: [] };
  }

  let processedCount = 0;
  let failedCount = 0;
  let skippedObsoleteCount = 0;
  const errors: string[] = [];

  for (const event of lockedEvents) {
    try {
      const result = await dispatchEventToCore(coreSql, socialSql, event);

      if (result.skippedObsolete) {
        skippedObsoleteCount += 1;
      }

      // Mark as processed in SOCIAL
      await socialSql`
        UPDATE "social_outbox_events"
        SET
          "status" = 'processed',
          "processedAt" = NOW(),
          "lockedAt" = NULL,
          "lastError" = NULL
        WHERE "id" = ${event.id}
      `;
      processedCount += 1;
    } catch (err) {
      failedCount += 1;
      const sanitizedError = sanitizeErrorMessage(err);
      errors.push(`Event ${event.id} (${event.eventType}): ${sanitizedError}`);

      const nextAttempt = event.attempts + 1;
      const backoffSeconds = Math.min(3600, Math.pow(2, nextAttempt) * 10);
      const isPermanentFailure = nextAttempt >= 8;

      await socialSql`
        UPDATE "social_outbox_events"
        SET
          "status" = ${isPermanentFailure ? "failed" : "pending"},
          "attempts" = ${nextAttempt},
          "lastError" = ${sanitizedError},
          "nextAttemptAt" = NOW() + (${backoffSeconds} || ' seconds')::interval,
          "lockedAt" = NULL
        WHERE "id" = ${event.id}
      `;
    }
  }

  return {
    processed: processedCount,
    failed: failedCount,
    skippedObsolete: skippedObsoleteCount,
    errors,
  };
}

/**
 * Dispatch a single event immediately after a transaction commits.
 * Non-blocking: fail-open if CORE is transiently unavailable.
 */
export async function dispatchSocialOutboxEventImmediately(
  eventId: string,
  options: {
    coreSqlOverride?: Sql;
    socialSqlOverride?: Sql;
  } = {},
): Promise<boolean> {
  if (!options.coreSqlOverride && isLegacyCoreDisabled()) {
    return false;
  }
  const socialSql = options.socialSqlOverride ?? (await getSocialSql());
  const coreSql =
    options.coreSqlOverride ??
    (await getLegacyCoreSql("Fila social-outbox"));

  // Try to lock single event
  const rows = await socialSql<SocialOutboxEvent>`
    UPDATE "social_outbox_events"
    SET
      "status" = 'processing',
      "lockedAt" = NOW()
    WHERE "id" = ${eventId}
      AND "status" IN ('pending', 'failed')
      AND ("lockedAt" IS NULL OR "lockedAt" < NOW() - INTERVAL '5 minutes')
    RETURNING
      "id",
      "eventType",
      "actorId",
      "targetUserId",
      "dedupKey",
      "payload",
      "status",
      "attempts",
      "lastError",
      "createdAt",
      "processedAt",
      "nextAttemptAt",
      "lockedAt"
  `;

  if (rows.length === 0) return false;
  const event = rows[0];

  try {
    await dispatchEventToCore(coreSql, socialSql, event);
    await socialSql`
      UPDATE "social_outbox_events"
      SET
        "status" = 'processed',
        "processedAt" = NOW(),
        "lockedAt" = NULL,
        "lastError" = NULL
      WHERE "id" = ${event.id}
    `;
    return true;
  } catch (err) {
    const sanitizedError = sanitizeErrorMessage(err);
    const nextAttempt = event.attempts + 1;
    const backoffSeconds = 30;
    await socialSql`
      UPDATE "social_outbox_events"
      SET
        "status" = 'pending',
        "attempts" = ${nextAttempt},
        "lastError" = ${sanitizedError},
        "nextAttemptAt" = NOW() + (${backoffSeconds} || ' seconds')::interval,
        "lockedAt" = NULL
      WHERE "id" = ${event.id}
    `;
    return false;
  }
}

/**
 * Recover locks that have been abandoned (e.g. process was killed midway).
 */
export async function recoverStaleOutboxLocks(
  maxAgeMinutes = 5,
  socialSqlOverride?: Sql,
): Promise<number> {
  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const rows = await socialSql<{ count: string }>`
    WITH recovered AS (
      UPDATE "social_outbox_events"
      SET
        "status" = 'pending',
        "lockedAt" = NULL
      WHERE "status" = 'processing'
        AND "lockedAt" < NOW() - (${maxAgeMinutes} || ' minutes')::interval
      RETURNING 1
    )
    SELECT count(*)::text as count FROM recovered
  `;
  return Number(rows[0]?.count ?? "0");
}

/**
 * Returns diagnostic metrics about the social outbox queue.
 */
export async function getSocialOutboxMetrics(
  socialSqlOverride?: Sql,
): Promise<{
  pending: number;
  processing: number;
  failed: number;
  processed: number;
}> {
  const socialSql = socialSqlOverride ?? (await getSocialSql());
  const rows = await socialSql<{ status: string; count: string }>`
    SELECT "status", count(*)::text as count
    FROM "social_outbox_events"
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
