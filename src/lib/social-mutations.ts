import type { Sql } from "@/lib/db";
import { getLegacyCoreSql } from "@/lib/db";
import {
  assertTransactionalSocialOverride,
  getSocialSql,
  withSocialTransaction,
} from "@/lib/social-db";
import {
  fetchProfileIdentityByUserId,
  fetchProfileMapByUserIds,
} from "@/lib/profile-db";
import {
  findExistingSocialOutboxEventOrThrowConflict,
  recordSocialOutboxEvent,
  dispatchSocialOutboxEventImmediately,
  SocialOutboxConflictError,
} from "@/lib/social-outbox";
import {
  createSocialOperationId,
  validateSocialOperationId,
} from "@/lib/social-operation-id";
import {
  appendSocialLedgerEventInTx,
  claimSocialOperationInTx,
  computeRequestFingerprint,
  deriveScopedLedgerOperationId,
  finalizeSocialOperationInTx,
  formatRelationshipAggregateId,
  lockSocialAggregatesInTx,
  reserveAggregateVersionInTx,
} from "@/lib/social-ledger";
import {
  getBlockedUserIds,
  socialCountFollowers,
  socialIsFollowing,
} from "@/lib/social-queries";

export class SocialMutationError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "SocialMutationError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class SocialBadRequestError extends SocialMutationError {
  constructor(message: string, code = "INVALID_INPUT") {
    super(400, code, message);
    this.name = "SocialBadRequestError";
  }
}

export class SocialUnauthorizedError extends SocialMutationError {
  constructor(message: string, code = "UNAUTHENTICATED") {
    super(401, code, message);
    this.name = "SocialUnauthorizedError";
  }
}

export class SocialForbiddenError extends SocialMutationError {
  constructor(message: string, code = "FORBIDDEN") {
    super(403, code, message);
    this.name = "SocialForbiddenError";
  }
}

export class SocialNotFoundError extends SocialMutationError {
  constructor(message: string, code = "NOT_FOUND") {
    super(404, code, message);
    this.name = "SocialNotFoundError";
  }
}

export class SocialSemanticError extends SocialMutationError {
  constructor(message: string, code = "SEMANTICALLY_INVALID") {
    super(422, code, message);
    this.name = "SocialSemanticError";
  }
}

export interface FollowMutationResult {
  status: "none" | "following" | "requested";
  following: boolean;
  hasPendingRequest: boolean;
  followersCount: number;
  replayed?: boolean;
  message?: string;
}

export interface BlockFollowRequestCleanupResult {
  outgoingCancelled: boolean;
  incomingRejected: boolean;
  compensatedOutgoingFollow?: boolean;
  compensatedIncomingFollow?: boolean;
  outboxEventIds: string[];
  replayed?: boolean;
  skippedObsolete?: boolean;
  skippedStaleFence?: boolean;
}

export interface PreExistingFollowSnapshot {
  exists: boolean;
  aggregateVersion: number;
  followOperationId: string | null;
  followAggregateVersion: number | null;
}

export interface PreExistingFollowsPairSnapshot {
  outgoing: PreExistingFollowSnapshot;
  incoming: PreExistingFollowSnapshot;
}

export interface SocialPostCommitEffects {
  outboxEventIds: string[];
  deleteNotifications: Array<{
    userId: string;
    actorId: string;
    types: string[];
  }>;
}

export type SocialMutationOperationKind =
  | "follow_public"
  | "follow_private"
  | "unfollow_relationship"
  | "unfollow_cancel_request"
  | "cancel_request"
  | "accept_request"
  | "reject_request"
  | "remove_follower"
  | "block_cancel_request"
  | "block_reject_request"
  | "block_compensate_outgoing_follow"
  | "block_compensate_incoming_follow";

const ALL_SOCIAL_MUTATION_OPERATIONS = new Set<SocialMutationOperationKind>([
  "follow_public",
  "follow_private",
  "unfollow_relationship",
  "unfollow_cancel_request",
  "cancel_request",
  "accept_request",
  "reject_request",
  "remove_follower",
  "block_cancel_request",
  "block_reject_request",
  "block_compensate_outgoing_follow",
  "block_compensate_incoming_follow",
]);

export interface ParsedSocialOperationDedupKey {
  operation: SocialMutationOperationKind;
  callerId: string;
  targetUserId: string;
  operationId: string;
  dedupKey: string;
}

/**
 * Derive a deterministic, transition-scoped `dedupKey` when the caller supplies
 * an explicit `operationId`. Validates strictly via `validateSocialOperationId`
 * without mutating the supplied value. Avoids permanent `(eventType, actorId, targetUserId)`
 * locks so future cycles (follow -> unfollow -> follow) remain valid.
 */
export function buildSocialOperationDedupKey(params: {
  operation: SocialMutationOperationKind;
  actorId: string;
  targetUserId: string;
  operationId?: string;
}): string | undefined {
  const validatedOperationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );
  if (validatedOperationId === undefined) {
    return undefined;
  }
  return `${params.operation}:${params.actorId.trim()}:${params.targetUserId.trim()}:op:${validatedOperationId}`;
}

export function parseSocialOperationDedupKeyForCaller(
  dedupKey: string,
  callerId: string,
  operationId: string,
): ParsedSocialOperationDedupKey | null {
  const opSuffix = `:op:${operationId}`;
  if (!dedupKey.endsWith(opSuffix)) {
    return null;
  }
  const firstColon = dedupKey.indexOf(":");
  if (firstColon <= 0) {
    return null;
  }
  const operation = dedupKey.slice(0, firstColon) as SocialMutationOperationKind;
  if (!ALL_SOCIAL_MUTATION_OPERATIONS.has(operation)) {
    return null;
  }
  const rest = dedupKey.slice(firstColon + 1, dedupKey.length - opSuffix.length);
  const callerPrefix = `${callerId}:`;
  if (!rest.startsWith(callerPrefix)) {
    return null;
  }
  const targetUserId = rest.slice(callerPrefix.length);
  if (!targetUserId) {
    return null;
  }
  return {
    operation,
    callerId,
    targetUserId,
    operationId,
    dedupKey,
  };
}

export async function acquireSocialOperationAdvisoryLock(
  tx: Sql,
  callerId: string,
  operationId?: string,
): Promise<void> {
  if (operationId === undefined) {
    return;
  }
  const lockScope = `social_op_actor:${callerId.trim()}`;
  await tx`
    SELECT pg_advisory_xact_lock(
      hashtext(${lockScope}),
      hashtext(${operationId})
    )
  `;
}

export interface CallerOperationMatch {
  parsed: ParsedSocialOperationDedupKey;
  event: Awaited<
    ReturnType<typeof findExistingSocialOutboxEventOrThrowConflict>
  > & {};
}

export async function findCallerSocialOperationsByOperationIdInTx(
  tx: Sql,
  callerId: string,
  operationId: string,
): Promise<{ parsed: ParsedSocialOperationDedupKey; dedupKey: string }[]> {
  const cleanCallerId = callerId.trim();
  const pattern = `%:op:${operationId}`;
  const rows = await tx<{ dedupKey: string }>`
    SELECT "dedupKey"
    FROM "social_outbox_events"
    WHERE "actorId" = ${cleanCallerId}
      AND "dedupKey" LIKE ${pattern}
  `;

  const matches: { parsed: ParsedSocialOperationDedupKey; dedupKey: string }[] =
    [];
  for (const row of rows) {
    const parsed = parseSocialOperationDedupKeyForCaller(
      row.dedupKey,
      cleanCallerId,
      operationId,
    );
    if (parsed) {
      matches.push({ parsed, dedupKey: row.dedupKey });
    }
  }
  return matches;
}

async function assertNoConflictingSocialOperationInTx(
  tx: Sql,
  params: {
    callerId: string;
    targetUserId: string;
    operationId?: string;
    allowedOperations: readonly SocialMutationOperationKind[];
    requestedDedupKey?: string;
  },
): Promise<{ parsed: ParsedSocialOperationDedupKey; dedupKey: string }[]> {
  if (params.operationId === undefined) {
    return [];
  }
  const cleanCallerId = params.callerId.trim();
  const cleanTargetId = params.targetUserId.trim();
  const allowedSet = new Set<SocialMutationOperationKind>(
    params.allowedOperations,
  );
  const fallbackKey =
    params.requestedDedupKey ??
    `${params.allowedOperations[0]}:${cleanCallerId}:${cleanTargetId}:op:${params.operationId}`;

  const matches = await findCallerSocialOperationsByOperationIdInTx(
    tx,
    cleanCallerId,
    params.operationId,
  );

  for (const match of matches) {
    if (match.parsed.targetUserId !== cleanTargetId) {
      throw new SocialOutboxConflictError(
        fallbackKey,
        "Idempotency-Key já utilizado para outro destinatário.",
      );
    }
    if (!allowedSet.has(match.parsed.operation)) {
      throw new SocialOutboxConflictError(
        fallbackKey,
        "Idempotency-Key já utilizado em uma ação incompatível.",
      );
    }
  }

  return matches;
}

async function executeInSocialTx<T>(
  socialSqlOverride: Sql | undefined,
  existingTx: Sql | undefined,
  fn: (tx: Sql) => Promise<T>,
): Promise<T> {
  if (existingTx) {
    return fn(existingTx);
  }
  return withSocialTransaction(fn, socialSqlOverride);
}

async function readCurrentRelationshipStateInTx(
  tx: Sql,
  followerId: string,
  followingId: string,
): Promise<{ isFollowing: boolean; hasPendingRequest: boolean }> {
  const rows = await tx<{ isFollowing: boolean; hasPendingRequest: boolean }>`
    SELECT
      EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${followerId} AND "followingId" = ${followingId}
      ) AS "isFollowing",
      EXISTS (
        SELECT 1 FROM "user_follow_request"
        WHERE "requesterId" = ${followerId}
          AND "targetId" = ${followingId}
          AND "status" = 'pending'
      ) AS "hasPendingRequest"
  `;

  return {
    isFollowing: Boolean(rows[0]?.isFollowing),
    hasPendingRequest: Boolean(rows[0]?.hasPendingRequest),
  };
}

function resolveLedgerOperationId(
  callerId: string,
  clientOperationId?: string,
): string {
  if (clientOperationId !== undefined) {
    return deriveScopedLedgerOperationId(callerId, clientOperationId);
  }
  return createSocialOperationId();
}

function fencePairKey(blockerId: string, blockedId: string): string {
  return `${blockerId}\0${blockedId}`;
}

async function lockAndReadSocialBlockFencesInTx(
  tx: Sql,
  pairs: ReadonlyArray<{ blockerId: string; blockedId: string }>,
): Promise<Map<string, { lastProcessedGeneration: number; active: boolean }>> {
  const uniqueMap = new Map<string, { blockerId: string; blockedId: string }>();
  for (const p of pairs) {
    const blockerId = p.blockerId.trim();
    const blockedId = p.blockedId.trim();
    if (!blockerId || !blockedId || blockerId === blockedId) continue;
    const key = fencePairKey(blockerId, blockedId);
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, { blockerId, blockedId });
    }
  }

  const sorted = Array.from(uniqueMap.entries()).sort((a, b) =>
    Buffer.compare(Buffer.from(a[0], "utf8"), Buffer.from(b[0], "utf8")),
  );

  const result = new Map<
    string,
    { lastProcessedGeneration: number; active: boolean }
  >();

  if (sorted.length === 0) return result;

  if (sorted.length === 2) {
    const [, p0] = sorted[0];
    const [, p1] = sorted[1];
    await tx`
      INSERT INTO "social_block_fences" (
        "blockerId",
        "blockedId",
        "lastProcessedGeneration",
        "active",
        "updatedAt"
      )
      VALUES
        (${p0.blockerId}, ${p0.blockedId}, 0, false, clock_timestamp()),
        (${p1.blockerId}, ${p1.blockedId}, 0, false, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO NOTHING
    `;
    const rows = await tx<{
      blockerId: string;
      blockedId: string;
      lastProcessedGeneration: string | number;
      active: boolean;
    }>`
      SELECT "blockerId", "blockedId", "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE ("blockerId" = ${p0.blockerId} AND "blockedId" = ${p0.blockedId})
         OR ("blockerId" = ${p1.blockerId} AND "blockedId" = ${p1.blockedId})
      ORDER BY "blockerId", "blockedId"
      FOR UPDATE
    `;
    for (const r of rows) {
      result.set(fencePairKey(r.blockerId, r.blockedId), {
        lastProcessedGeneration: Number(r.lastProcessedGeneration ?? 0),
        active: Boolean(r.active),
      });
    }
    return result;
  }

  for (const [key, pair] of sorted) {
    await tx`
      INSERT INTO "social_block_fences" (
        "blockerId",
        "blockedId",
        "lastProcessedGeneration",
        "active",
        "updatedAt"
      )
      VALUES (${pair.blockerId}, ${pair.blockedId}, 0, false, clock_timestamp())
      ON CONFLICT ("blockerId", "blockedId") DO NOTHING
    `;
    const rows = await tx<{
      lastProcessedGeneration: string | number;
      active: boolean;
    }>`
      SELECT "lastProcessedGeneration", "active"
      FROM "social_block_fences"
      WHERE "blockerId" = ${pair.blockerId}
        AND "blockedId" = ${pair.blockedId}
      FOR UPDATE
    `;
    result.set(key, {
      lastProcessedGeneration: Number(rows[0]?.lastProcessedGeneration ?? 0),
      active: Boolean(rows[0]?.active),
    });
  }

  return result;
}

async function readLiveCoreBlockStatesCombined(
  coreSql: Sql,
  userA: string,
  userB: string,
): Promise<{
  fwd: { blockExists: boolean; generation: number | null; active: boolean };
  rev: { blockExists: boolean; generation: number | null; active: boolean };
}> {
  const rows = await coreSql<{
    blockerId: string;
    blockedId: string;
    blockExists: boolean;
    generation: string | number | null;
    active: boolean | null;
  }>`
    SELECT
      p."blockerId",
      p."blockedId",
      EXISTS (
        SELECT 1 FROM "user_block" b
        WHERE b."blockerId" = p."blockerId" AND b."blockedId" = p."blockedId"
      ) AS "blockExists",
      (
        SELECT g."generation" FROM "user_block_generations" g
        WHERE g."blockerId" = p."blockerId" AND g."blockedId" = p."blockedId"
        LIMIT 1
      ) AS "generation",
      (
        SELECT g."active" FROM "user_block_generations" g
        WHERE g."blockerId" = p."blockerId" AND g."blockedId" = p."blockedId"
        LIMIT 1
      ) AS "active"
    FROM (
      SELECT ${userA} AS "blockerId", ${userB} AS "blockedId"
      UNION ALL
      SELECT ${userB} AS "blockerId", ${userA} AS "blockedId"
    ) p
  `;

  let fwd = { blockExists: false, generation: null as number | null, active: false };
  let rev = { blockExists: false, generation: null as number | null, active: false };

  for (const r of rows) {
    const item = {
      blockExists: Boolean(r.blockExists),
      generation:
        r.generation !== null && r.generation !== undefined ? Number(r.generation) : null,
      active: Boolean(r.active),
    };
    if (r.blockerId === userA && r.blockedId === userB) {
      fwd = item;
    } else if (r.blockerId === userB && r.blockedId === userA) {
      rev = item;
    }
  }

  return { fwd, rev };
}

async function readLiveCoreBlockState(
  coreSql: Sql,
  blockerId: string,
  blockedId: string,
): Promise<{
  blockExists: boolean;
  generation: number | null;
  active: boolean;
}> {
  const { fwd } = await readLiveCoreBlockStatesCombined(coreSql, blockerId, blockedId);
  return fwd;
}

/**
 * Executa revalidação autoritativa no CORE dentro da transação SOCIAL já sob lock:
 * - se houver `user_block` em qualquer direção no CORE, aborta com `BLOCKED_INTERACTION` (403);
 * - se não houver `user_block` no CORE, avança monotonicamente `social_block_fences`
 *   para qualquer geração já desbloqueada no CORE (`active = false`), bloqueando
 *   workers atrasados de bloqueios antigos sem criar falsos bloqueios.
 *
 * Limitação arquitetural inerente sem 2PC entre bancos independentes (CORE e SOCIAL):
 * uma transação concorrente no CORE que commitar `user_block` milissegundos após esta
 * checagem pode ainda coexistir brevemente com o commit no SOCIAL, sendo então resolvida
 * pelo outbox worker CORE -> SOCIAL (após desbloqueio de locks) ou por `reconcileCoreBlockOutbox`.
 */
async function assertNoLiveCoreBlockAndSyncFenceInTx(
  tx: Sql,
  coreSql: Sql,
  userA: string,
  userB: string,
  fenceMap: Map<string, { lastProcessedGeneration: number; active: boolean }>,
  errorMessage: string,
): Promise<{ fwdGeneration: number; revGeneration: number }> {
  const { fwd, rev } = await readLiveCoreBlockStatesCombined(coreSql, userA, userB);

  if (fwd.blockExists || rev.blockExists) {
    throw new SocialForbiddenError(errorMessage, "BLOCKED_INTERACTION");
  }

  for (const [blockerId, blockedId, state] of [
    [userA, userB, fwd] as const,
    [userB, userA, rev] as const,
  ]) {
    const key = fencePairKey(blockerId, blockedId);
    const fence = fenceMap.get(key);
    if (state.generation !== null && state.generation > 0 && !state.active) {
      await tx`
        UPDATE "social_block_fences"
        SET
          "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", ${state.generation}),
          "active" = CASE
            WHEN "lastProcessedGeneration" <= ${state.generation} THEN false
            ELSE "active"
          END,
          "updatedAt" = clock_timestamp()
        WHERE "blockerId" = ${blockerId}
          AND "blockedId" = ${blockedId}
      `;
    } else if (fence?.active) {
      await tx`
        UPDATE "social_block_fences"
        SET
          "active" = false,
          "updatedAt" = clock_timestamp()
        WHERE "blockerId" = ${blockerId}
          AND "blockedId" = ${blockedId}
          AND "active" = true
      `;
    }
  }

  const fwdFence = fenceMap.get(fencePairKey(userA, userB));
  const revFence = fenceMap.get(fencePairKey(userB, userA));
  return {
    fwdGeneration: Math.max(
      fwdFence?.lastProcessedGeneration ?? 0,
      fwd.generation ?? 0,
    ),
    revGeneration: Math.max(
      revFence?.lastProcessedGeneration ?? 0,
      rev.generation ?? 0,
    ),
  };
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

function extractObservedBlockGenerationFromPayload(
  payload: unknown,
  direction: "followerToTarget" | "targetToFollower",
): number | null {
  const obj = parseJsonRecord(payload);
  const observed = parseJsonRecord(obj.observedBlockGenerations);
  const val = observed[direction];
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
    return val;
  }
  return null;
}

async function readDirectionWatermark(
  socialSql: Sql,
  followerId: string,
  followingId: string,
): Promise<PreExistingFollowSnapshot> {
  const aggId = formatRelationshipAggregateId(followerId, followingId);
  const [followRows, versionRows, ledgerRows] = await Promise.all([
    socialSql<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${followerId} AND "followingId" = ${followingId}
      ) AS "exists"
    `,
    socialSql<{ currentVersion: string | number }>`
      SELECT "currentVersion"
      FROM "social_aggregate_versions"
      WHERE "aggregateId" = ${aggId}
      LIMIT 1
    `,
    socialSql<{ operationId: string; aggregateVersion: string | number }>`
      SELECT "operationId", "aggregateVersion"
      FROM "social_ledger_events"
      WHERE "aggregateId" = ${aggId}
        AND "eventType" = 'follow_created'
      ORDER BY "id" DESC
      LIMIT 1
    `,
  ]);

  const exists = Boolean(followRows[0]?.exists);
  const aggregateVersion =
    versionRows[0] !== undefined ? Number(versionRows[0].currentVersion) : 0;
  const followOperationId =
    exists && typeof ledgerRows[0]?.operationId === "string"
      ? ledgerRows[0].operationId
      : null;
  const followAggregateVersion =
    exists && ledgerRows[0] !== undefined
      ? Number(ledgerRows[0].aggregateVersion)
      : null;

  return {
    exists,
    aggregateVersion,
    followOperationId,
    followAggregateVersion,
  };
}

/**
 * Captura watermark read-only (MVCC sem locks) dos relacionamentos comprometidos
 * antes do commit de um bloqueio no CORE, permitindo compensar apenas vínculos
 * criados na janela de corrida sem afetar seguidores legítimos pré-existentes.
 */
export async function capturePreBlockFollowWatermark(
  socialSql: Sql,
  blockerId: string,
  targetId: string,
): Promise<PreExistingFollowsPairSnapshot> {
  const cleanBlocker = blockerId.trim();
  const cleanTarget = targetId.trim();
  const [outgoing, incoming] = await Promise.all([
    readDirectionWatermark(socialSql, cleanBlocker, cleanTarget),
    readDirectionWatermark(socialSql, cleanTarget, cleanBlocker),
  ]);
  return { outgoing, incoming };
}

interface LiveRacedFollowCandidate {
  followerId: string;
  followingId: string;
  aggregateId: string;
  followOperationId: string;
  followAggregateVersion: number;
  observedBlockGeneration: number;
}

async function detectRacedFollowForDirectionInDb(
  db: Sql,
  params: {
    followerId: string;
    followingId: string;
    blockerDirection: "followerToTarget" | "targetToFollower";
    blockGeneration: number;
    preSnapshot: PreExistingFollowSnapshot;
  },
): Promise<LiveRacedFollowCandidate | null> {
  const aggId = formatRelationshipAggregateId(
    params.followerId,
    params.followingId,
  );
  const [followRows, latestCreatedRows, latestRemovedRows] = await Promise.all([
    db<{ exists: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM "user_follow"
        WHERE "followerId" = ${params.followerId}
          AND "followingId" = ${params.followingId}
      ) AS "exists"
    `,
    db<{
      operationId: string;
      aggregateVersion: string | number;
      payload: unknown;
    }>`
      SELECT "operationId", "aggregateVersion", "payload"
      FROM "social_ledger_events"
      WHERE "aggregateId" = ${aggId}
        AND "eventType" = 'follow_created'
      ORDER BY "id" DESC
      LIMIT 1
    `,
    db<{ aggregateVersion: string | number }>`
      SELECT "aggregateVersion"
      FROM "social_ledger_events"
      WHERE "aggregateId" = ${aggId}
        AND "eventType" IN ('follow_removed', 'follower_removed')
      ORDER BY "id" DESC
      LIMIT 1
    `,
  ]);

  if (!followRows[0]?.exists) {
    return null;
  }

  const created = latestCreatedRows[0];
  if (!created) {
    // Vínculo legado sem evento follow_created no ledger nunca é removido por heurística
    return null;
  }

  const createdVer = Number(created.aggregateVersion);
  const removedVer =
    latestRemovedRows[0] !== undefined
      ? Number(latestRemovedRows[0].aggregateVersion)
      : null;
  if (removedVer !== null && createdVer <= removedVer) {
    return null;
  }

  const createdAfterPreSnapshot =
    !params.preSnapshot.exists ||
    createdVer > (params.preSnapshot.followAggregateVersion ?? 0) ||
    created.operationId !== params.preSnapshot.followOperationId;

  if (!createdAfterPreSnapshot) {
    return null;
  }

  const observedGen = extractObservedBlockGenerationFromPayload(
    created.payload,
    params.blockerDirection,
  );
  if (observedGen === null || observedGen >= params.blockGeneration) {
    return null;
  }

  return {
    followerId: params.followerId,
    followingId: params.followingId,
    aggregateId: aggId,
    followOperationId: created.operationId,
    followAggregateVersion: createdVer,
    observedBlockGeneration: observedGen,
  };
}

export async function inspectLingeringRacedFollows(
  socialSql: Sql,
  params: {
    blockerId: string;
    targetUserId: string;
    blockGeneration: number;
    preExistingFollows?: PreExistingFollowsPairSnapshot;
  },
): Promise<{
  outgoingRaced: boolean;
  incomingRaced: boolean;
  count: number;
}> {
  if (!params.preExistingFollows || params.blockGeneration < 1) {
    return { outgoingRaced: false, incomingRaced: false, count: 0 };
  }
  const blockerId = params.blockerId.trim();
  const targetId = params.targetUserId.trim();

  const [outCandidate, inCandidate] = await Promise.all([
    detectRacedFollowForDirectionInDb(socialSql, {
      followerId: blockerId,
      followingId: targetId,
      blockerDirection: "followerToTarget",
      blockGeneration: params.blockGeneration,
      preSnapshot: params.preExistingFollows.outgoing,
    }),
    detectRacedFollowForDirectionInDb(socialSql, {
      followerId: targetId,
      followingId: blockerId,
      blockerDirection: "targetToFollower",
      blockGeneration: params.blockGeneration,
      preSnapshot: params.preExistingFollows.incoming,
    }),
  ]);

  const outgoingRaced = outCandidate !== null;
  const incomingRaced = inCandidate !== null;
  return {
    outgoingRaced,
    incomingRaced,
    count: (outgoingRaced ? 1 : 0) + (incomingRaced ? 1 : 0),
  };
}

/**
 * Propaga monotonicamente o desbloqueio do CORE para `social_block_fences` no SOCIAL,
 * impedindo que um worker atrasado da geração desbloqueada (`<= blockGeneration`)
 * remova uma nova solicitação criada após o desbloqueio.
 * Quando fornecido `pendingPreExistingFollows` de um outbox ainda não processado
 * dessa geração, compensa também eventual corrida pendente antes de liberar `active = false`.
 */
export async function syncSocialBlockFenceOnUnblock(params: {
  blockerId: string;
  targetUserId: string;
  blockGeneration: number;
  pendingPreExistingFollows?: PreExistingFollowsPairSnapshot;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<void> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const blockerId = params.blockerId.trim();
  const targetId = params.targetUserId.trim();
  const blockGeneration = params.blockGeneration;

  if (
    !blockerId ||
    !targetId ||
    blockerId === targetId ||
    !Number.isSafeInteger(blockGeneration) ||
    blockGeneration < 1
  ) {
    return;
  }

  const agg1 = formatRelationshipAggregateId(blockerId, targetId);
  const agg2 = formatRelationshipAggregateId(targetId, blockerId);
  const ledgerOperationId = createSocialOperationId();

  const postCommit = await withSocialTransaction(async (tx) => {
    await lockSocialAggregatesInTx(tx, [agg1, agg2]);
    await lockAndReadSocialBlockFencesInTx(tx, [
      { blockerId, blockedId: targetId },
    ]);

    const outboxEventIds: string[] = [];
    const notifDeletes: Array<{
      userId: string;
      actorId: string;
      types: string[];
    }> = [];

    if (params.pendingPreExistingFollows) {
      const directions = [
        {
          followerId: blockerId,
          followingId: targetId,
          aggId: agg1,
          blockerDirection: "followerToTarget" as const,
          preSnapshot: params.pendingPreExistingFollows.outgoing,
        },
        {
          followerId: targetId,
          followingId: blockerId,
          aggId: agg2,
          blockerDirection: "targetToFollower" as const,
          preSnapshot: params.pendingPreExistingFollows.incoming,
        },
      ];

      for (const dir of directions) {
        const candidate = await detectRacedFollowForDirectionInDb(tx, {
          followerId: dir.followerId,
          followingId: dir.followingId,
          blockerDirection: dir.blockerDirection,
          blockGeneration,
          preSnapshot: dir.preSnapshot,
        });
        if (!candidate) continue;

        const deleted = await tx<{ followerId: string }>`
          DELETE FROM "user_follow"
          WHERE "followerId" = ${dir.followerId}
            AND "followingId" = ${dir.followingId}
          RETURNING "followerId"
        `;
        if (deleted.length > 0) {
          const version = await reserveAggregateVersionInTx(tx, dir.aggId);
          await appendSocialLedgerEventInTx(tx, {
            eventType: "follow_removed",
            actorId: blockerId,
            targetUserId: targetId,
            operationId: ledgerOperationId,
            aggregateId: dir.aggId,
            aggregateVersion: version,
            eventSeq: 0,
            payload: {
              source: "block_race_compensation_pre_unblock",
              followerId: dir.followerId,
              followingId: dir.followingId,
              compensatedOperationId: candidate.followOperationId,
              compensatedAggregateVersion: candidate.followAggregateVersion,
              observedBlockGeneration: candidate.observedBlockGeneration,
              blockGeneration,
            },
          });
          const compOutbox = await recordSocialOutboxEvent(tx, {
            eventType: "unfollow",
            actorId: dir.followerId,
            targetUserId: dir.followingId,
          });
          outboxEventIds.push(compOutbox.id);
          notifDeletes.push({
            userId: dir.followingId,
            actorId: dir.followerId,
            types: ["new_follower", "follow_accept"],
          });
          notifDeletes.push({
            userId: dir.followerId,
            actorId: dir.followingId,
            types: ["follow_accept"],
          });
        }
      }
    }

    await tx`
      UPDATE "social_block_fences"
      SET
        "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", ${blockGeneration}),
        "active" = CASE
          WHEN "lastProcessedGeneration" <= ${blockGeneration} THEN false
          ELSE "active"
        END,
        "updatedAt" = clock_timestamp()
      WHERE "blockerId" = ${blockerId}
        AND "blockedId" = ${targetId}
    `;

    return { outboxEventIds, notifDeletes };
  }, params.socialSqlOverride);

  if (postCommit.outboxEventIds.length > 0 || postCommit.notifDeletes.length > 0) {
    const coreSql = params.coreSqlOverride;
    const socialSql = params.socialSqlOverride ?? (await getSocialSql());
    if (coreSql) {
      for (const id of postCommit.outboxEventIds) {
        try {
          await dispatchSocialOutboxEventImmediately(id, {
            coreSqlOverride: coreSql,
            socialSqlOverride: socialSql,
          });
        } catch {
          // Non-fatal: cron will retry
        }
      }
      for (const del of postCommit.notifDeletes) {
        try {
          await coreSql`
            DELETE FROM "notification"
            WHERE "userId" = ${del.userId}
              AND "actorId" = ${del.actorId}
              AND "type" = ANY(${del.types}::text[])
          `;
        } catch {
          // Non-fatal
        }
      }
    }
  }
}

/**
 * Execute follow user (`follow_public`) or request follow (`follow_private`)
 * with atomic Social Ledger, Aggregate Locking/Versioning, Manifest, `social_operations`,
 * and Outbox persistence.
 */
export async function socialFollowUser(params: {
  viewerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  profileSqlOverride?: Sql;
  _socialTx?: Sql;
  _postCommitCollector?: SocialPostCommitEffects;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId) {
    throw new SocialUnauthorizedError(
      "É necessário estar autenticado para seguir usuários.",
    );
  }
  if (!targetId) {
    throw new SocialBadRequestError("ID do usuário alvo é obrigatório.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Você não pode seguir a si próprio.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  // 1. Fetch user existence, profile privacy/identity, and blocked user IDs concurrently in parallel
  const [userRows, profileMap, targetBlockedSet] = await Promise.all([
    coreSql<{ id: string; name: string | null }>`
      SELECT "id", "name"
      FROM "user"
      WHERE "id" = ${targetId} OR "id" = ${viewerId}
    `,
    fetchProfileMapByUserIds([targetId, viewerId], params.profileSqlOverride),
    getBlockedUserIds(coreSql, targetId),
  ]);

  const targetUser = userRows.find((u) => u.id === targetId);
  if (!targetUser) {
    throw new SocialNotFoundError("Usuário alvo não encontrado.");
  }

  const targetProfile = profileMap.get(targetId);
  const actorProfile = profileMap.get(viewerId);
  const actorUser = userRows.find((u) => u.id === viewerId);

  // 2. Check blocks in CORE (targetBlockedSet contains all blocks involving targetId)
  if (targetBlockedSet.has(viewerId)) {
    throw new SocialForbiddenError(
      "Não é possível interagir com este perfil devido a um bloqueio.",
      "BLOCKED_INTERACTION",
    );
  }

  // 3. Check allowFollowers in PROFILE
  const allowFollowers = targetProfile?.allowFollowers ?? true;
  if (!allowFollowers) {
    throw new SocialForbiddenError(
      "Este usuário não está aceitando novos seguidores.",
      "FOLLOWERS_DISABLED",
    );
  }

  const actorName =
    actorProfile?.displayName ||
    actorProfile?.nick ||
    actorUser?.name ||
    "Usuário";
  const isPrivate = (targetProfile?.accountType ?? "public") === "private";

  const aggregateId = formatRelationshipAggregateId(viewerId, targetId);
  const ledgerOperationId = resolveLedgerOperationId(viewerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: viewerId,
    targetUserId: targetId,
    operationType: "follow",
  });

  const txOutcome = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const requestedDedupKey = buildSocialOperationDedupKey({
        operation: isPrivate ? "follow_private" : "follow_public",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      const priorMatches = await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["follow_public", "follow_private"],
        requestedDedupKey,
      });

      // Deterministic aggregate lock before any state check or claim
      await lockSocialAggregatesInTx(tx, [aggregateId]);
      const fenceMap = await lockAndReadSocialBlockFencesInTx(tx, [
        { blockerId: viewerId, blockedId: targetId },
        { blockerId: targetId, blockedId: viewerId },
      ]);

      const claim = await claimSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        actorId: viewerId,
        operationType: "follow",
        requestFingerprint,
        dedupKeyForConflict: requestedDedupKey,
      });

      if (!claim.claimed) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        const storedOutboxId =
          typeof claim.operation.resultSummary?.outboxEventId === "string"
            ? claim.operation.resultSummary.outboxEventId
            : null;
        return {
          outboxEventId: storedOutboxId,
          replayed: true,
          isPrivate: Boolean(claim.operation.resultSummary?.isPrivate ?? isPrivate),
          alreadyFollowingOnly: false,
          currentState,
        };
      }

      if (operationId !== undefined && priorMatches.length > 0) {
        const existingMatch = priorMatches[0];
        const expectedEventType =
          existingMatch.parsed.operation === "follow_private"
            ? "follow_request"
            : "new_follower";
        const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: expectedEventType,
          actorId: viewerId,
          targetUserId: targetId,
          dedupKey: existingMatch.dedupKey,
          payload: { actorName },
        });
        if (existing) {
          const currentState = await readCurrentRelationshipStateInTx(
            tx,
            viewerId,
            targetId,
          );
          await finalizeSocialOperationInTx(tx, {
            operationId: ledgerOperationId,
            resultSummary: {
              targetUserId: targetId,
              isPrivate: existingMatch.parsed.operation === "follow_private",
              outboxEventId: existing.id,
              replayedFromOutbox: true,
            },
          });
          return {
            outboxEventId: existing.id,
            replayed: true,
            isPrivate: existingMatch.parsed.operation === "follow_private",
            alreadyFollowingOnly: false,
            currentState,
          };
        }
      }

      // Revalidação autoritativa de bloqueio no CORE após aquisição dos locks no SOCIAL
      const observedGenerations = await assertNoLiveCoreBlockAndSyncFenceInTx(
        tx,
        coreSql,
        viewerId,
        targetId,
        fenceMap,
        "Não é possível interagir com este perfil devido a um bloqueio.",
      );

      const liveState = await readCurrentRelationshipStateInTx(
        tx,
        viewerId,
        targetId,
      );
      const isAlreadyFollowing = liveState.isFollowing;

      if (isAlreadyFollowing) {
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            isPrivate,
            status: "following",
            noOp: true,
            outboxEventId: null,
          },
        });
        return {
          outboxEventId: null as string | null,
          replayed: false,
          isPrivate,
          alreadyFollowingOnly: true,
          currentState: {
            isFollowing: true,
            hasPendingRequest: liveState.hasPendingRequest,
          },
        };
      }

      if (isPrivate) {
        if (liveState.hasPendingRequest) {
          await finalizeSocialOperationInTx(tx, {
            operationId: ledgerOperationId,
            resultSummary: {
              targetUserId: targetId,
              isPrivate: true,
              status: "requested",
              noOp: true,
              outboxEventId: null,
            },
          });
          return {
            outboxEventId: null as string | null,
            replayed: false,
            isPrivate: true,
            alreadyFollowingOnly: false,
            currentState: { isFollowing: false, hasPendingRequest: true },
          };
        }

        await tx`
          INSERT INTO "user_follow_request" ("requesterId", "targetId", "status", "createdAt", "updatedAt")
          VALUES (${viewerId}, ${targetId}, 'pending', NOW(), NOW())
          ON CONFLICT ("requesterId", "targetId")
          DO UPDATE SET "status" = 'pending', "updatedAt" = NOW()
        `;

        const aggregateVersion = await reserveAggregateVersionInTx(
          tx,
          aggregateId,
        );
        await appendSocialLedgerEventInTx(tx, {
          eventType: "follow_requested",
          actorId: viewerId,
          targetUserId: targetId,
          operationId: ledgerOperationId,
          aggregateId,
          aggregateVersion,
          eventSeq: 0,
          payload: {
            targetAccountType: "private",
          },
        });

        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "follow_request",
          actorId: viewerId,
          targetUserId: targetId,
          payload: { actorName },
          dedupKey: requestedDedupKey,
        });

        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            isPrivate: true,
            status: "requested",
            outboxEventId: outbox.id,
          },
        });

        return {
          outboxEventId: outbox.id,
          replayed: false,
          isPrivate: true,
          alreadyFollowingOnly: false,
          currentState: { isFollowing: false, hasPendingRequest: true },
        };
      }

      const insertedFollows = await tx<{ followerId: string }>`
        INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
        VALUES (${viewerId}, ${targetId}, NOW())
        ON CONFLICT ("followerId", "followingId") DO NOTHING
        RETURNING "followerId"
      `;

      const deletedRequests = await tx<{ status: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId} AND "targetId" = ${targetId}
        RETURNING "status"
      `;

      if (insertedFollows.length === 0) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            isPrivate: false,
            status: "following",
            noOp: true,
            outboxEventId: null,
          },
        });
        return {
          outboxEventId: null as string | null,
          replayed: false,
          isPrivate: false,
          alreadyFollowingOnly: true,
          currentState,
        };
      }

      const aggregateVersion = await reserveAggregateVersionInTx(
        tx,
        aggregateId,
      );
      let eventSeq = 0;

      await appendSocialLedgerEventInTx(tx, {
        eventType: "follow_created",
        actorId: viewerId,
        targetUserId: targetId,
        operationId: ledgerOperationId,
        aggregateId,
        aggregateVersion,
        eventSeq: eventSeq++,
        payload: {
          targetAccountType: targetProfile?.accountType ?? "public",
          observedBlockGenerations: {
            followerToTarget: observedGenerations.fwdGeneration,
            targetToFollower: observedGenerations.revGeneration,
          },
        },
      });

      if (deletedRequests.some((r) => r.status === "pending")) {
        await appendSocialLedgerEventInTx(tx, {
          eventType: "follow_request_cancelled",
          actorId: viewerId,
          targetUserId: targetId,
          operationId: ledgerOperationId,
          aggregateId,
          aggregateVersion,
          eventSeq,
          payload: {
            reason: "public_follow_superseded_pending_request",
          },
        });
      }

      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "new_follower",
        actorId: viewerId,
        targetUserId: targetId,
        payload: { actorName },
        dedupKey: requestedDedupKey,
      });

      await finalizeSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        resultSummary: {
          targetUserId: targetId,
          isPrivate: false,
          status: "following",
          outboxEventId: outbox.id,
        },
      });

      return {
        outboxEventId: outbox.id,
        replayed: false,
        isPrivate: false,
        alreadyFollowingOnly: false,
        currentState: { isFollowing: true, hasPendingRequest: false },
      };
    },
  );

  // Attempt non-blocking immediate dispatch to CORE only when transaction has already committed
  const outboxEventId = txOutcome.outboxEventId;
  if (outboxEventId) {
    if (params._postCommitCollector) {
      params._postCommitCollector.outboxEventIds.push(outboxEventId);
    } else if (!params._socialTx) {
      try {
        await dispatchSocialOutboxEventImmediately(outboxEventId, {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
      } catch {
        // Non-fatal: background cron will dispatch
      }
    }
  }

  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txOutcome.replayed) {
    const { isFollowing, hasPendingRequest } = txOutcome.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    const message = isFollowing
      ? "Agora você está seguindo este usuário."
      : hasPendingRequest
        ? "Solicitação para seguir enviada com sucesso."
        : "Operação já processada anteriormente; estado atual mantido.";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message,
    };
  }

  if (txOutcome.alreadyFollowingOnly) {
    return {
      status: "following",
      following: true,
      hasPendingRequest: false,
      followersCount,
      replayed: false,
      message: "Você já está seguindo este usuário.",
    };
  }

  if (txOutcome.isPrivate) {
    return {
      status: "requested",
      following: false,
      hasPendingRequest: true,
      followersCount,
      replayed: false,
      message: "Solicitação para seguir enviada com sucesso.",
    };
  }

  return {
    status: "following",
    following: true,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Agora você está seguindo este usuário.",
  };
}

/**
 * Unfollow user (`unfollow`) in SOCIAL and record ledger events + outbox atomically.
 * Handles removing active `user_follow` and/or cancelling pending `user_follow_request`
 * with deterministic `eventSeq` under a single `aggregateVersion`.
 */
export async function socialUnfollowUser(params: {
  viewerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  _socialTx?: Sql;
  _postCommitCollector?: SocialPostCommitEffects;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const aggregateId = formatRelationshipAggregateId(viewerId, targetId);
  const ledgerOperationId = resolveLedgerOperationId(viewerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: viewerId,
    targetUserId: targetId,
    operationType: "unfollow",
  });

  const txResult = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const unfollowDedupKey = buildSocialOperationDedupKey({
        operation: "unfollow_relationship",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["unfollow_relationship", "unfollow_cancel_request"],
        requestedDedupKey: unfollowDedupKey,
      });

      await lockSocialAggregatesInTx(tx, [aggregateId]);

      const claim = await claimSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        actorId: viewerId,
        operationType: "unfollow",
        requestFingerprint,
        dedupKeyForConflict: unfollowDedupKey,
      });

      if (!claim.claimed) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        const storedIds = Array.isArray(
          claim.operation.resultSummary?.outboxEventIds,
        )
          ? (claim.operation.resultSummary.outboxEventIds as string[])
          : [];
        return { ids: storedIds, replayed: true, currentState };
      }

      const ids: string[] = [];
      let replayed = false;

      const existingUnfollow = unfollowDedupKey
        ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
            eventType: "unfollow",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: unfollowDedupKey,
            payload: {},
          })
        : null;

      let removedFollow = false;
      if (existingUnfollow) {
        ids.push(existingUnfollow.id);
        replayed = true;
      } else {
        const deletedFollows = await tx<{ followerId: string }>`
          DELETE FROM "user_follow"
          WHERE "followerId" = ${viewerId} AND "followingId" = ${targetId}
          RETURNING "followerId"
        `;
        if (deletedFollows.length > 0) {
          removedFollow = true;
          const outbox = await recordSocialOutboxEvent(tx, {
            eventType: "unfollow",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: unfollowDedupKey,
          });
          ids.push(outbox.id);
        }
      }

      const cancelDedupKey = buildSocialOperationDedupKey({
        operation: "unfollow_cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });
      const existingCancel = cancelDedupKey
        ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
            eventType: "cancel_request",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: cancelDedupKey,
            payload: {},
          })
        : null;

      let cancelledRequest = false;
      if (existingCancel) {
        ids.push(existingCancel.id);
        replayed = true;
      } else {
        const deletedRequests = await tx<{ requesterId: string }>`
          DELETE FROM "user_follow_request"
          WHERE "requesterId" = ${viewerId}
            AND "targetId" = ${targetId}
            AND "status" = 'pending'
          RETURNING "requesterId"
        `;
        if (deletedRequests.length > 0) {
          cancelledRequest = true;
          const outbox = await recordSocialOutboxEvent(tx, {
            eventType: "cancel_request",
            actorId: viewerId,
            targetUserId: targetId,
            dedupKey: cancelDedupKey,
          });
          ids.push(outbox.id);
        }
      }

      if (removedFollow || cancelledRequest) {
        const aggregateVersion = await reserveAggregateVersionInTx(
          tx,
          aggregateId,
        );
        let eventSeq = 0;

        if (removedFollow) {
          await appendSocialLedgerEventInTx(tx, {
            eventType: "follow_removed",
            actorId: viewerId,
            targetUserId: targetId,
            operationId: ledgerOperationId,
            aggregateId,
            aggregateVersion,
            eventSeq: eventSeq++,
            payload: { source: "unfollow" },
          });
        }
        if (cancelledRequest) {
          await appendSocialLedgerEventInTx(tx, {
            eventType: "follow_request_cancelled",
            actorId: viewerId,
            targetUserId: targetId,
            operationId: ledgerOperationId,
            aggregateId,
            aggregateVersion,
            eventSeq,
            payload: { reason: "unfollow" },
          });
        }
      }

      await finalizeSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        resultSummary: {
          targetUserId: targetId,
          status: "none",
          removedFollow,
          cancelledRequest,
          noOp: !removedFollow && !cancelledRequest,
          outboxEventIds: ids,
        },
      });

      const currentState = replayed
        ? await readCurrentRelationshipStateInTx(tx, viewerId, targetId)
        : { isFollowing: false, hasPendingRequest: false };

      return { ids, replayed, currentState };
    },
  );

  if (params._postCommitCollector) {
    params._postCommitCollector.outboxEventIds.push(...txResult.ids);
    if (!txResult.replayed) {
      params._postCommitCollector.deleteNotifications.push({
        userId: targetId,
        actorId: viewerId,
        types: ["new_follower", "follow_accept"],
      });
    }
  } else if (!params._socialTx) {
    let outboxDispatchedUnfollow = false;
    for (const outboxEventId of txResult.ids) {
      try {
        await dispatchSocialOutboxEventImmediately(outboxEventId, {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
        outboxDispatchedUnfollow = true;
      } catch {
        // Non-fatal
      }
    }

    if (!txResult.replayed && !outboxDispatchedUnfollow) {
      try {
        await coreSql`
          DELETE FROM "notification"
          WHERE "userId" = ${targetId}
            AND "actorId" = ${viewerId}
            AND "type" IN ('new_follower', 'follow_accept')
        `;
      } catch {
        // Non-fatal
      }
    }
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message:
        isFollowing || hasPendingRequest
          ? "Operação já processada anteriormente; estado atual mantido."
          : "Você deixou de seguir este usuário.",
    };
  }

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Você deixou de seguir este usuário.",
  };
}

/**
 * Cancel pending follow request (`cancel_request`) in SOCIAL atomically.
 */
export async function socialCancelFollowRequest(params: {
  viewerId: string;
  targetUserId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  _socialTx?: Sql;
  _postCommitCollector?: SocialPostCommitEffects;
}): Promise<FollowMutationResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const viewerId = params.viewerId.trim();
  const targetId = params.targetUserId.trim();

  if (!viewerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (viewerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const aggregateId = formatRelationshipAggregateId(viewerId, targetId);
  const ledgerOperationId = resolveLedgerOperationId(viewerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: viewerId,
    targetUserId: targetId,
    operationType: "cancel_request",
  });

  const txResult = await executeInSocialTx(
    params.socialSqlOverride,
    params._socialTx,
    async (tx) => {
      await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

      const dedupKey = buildSocialOperationDedupKey({
        operation: "cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        operationId,
      });

      await assertNoConflictingSocialOperationInTx(tx, {
        callerId: viewerId,
        targetUserId: targetId,
        operationId,
        allowedOperations: ["cancel_request"],
        requestedDedupKey: dedupKey,
      });

      await lockSocialAggregatesInTx(tx, [aggregateId]);

      const claim = await claimSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        actorId: viewerId,
        operationType: "cancel_request",
        requestFingerprint,
        dedupKeyForConflict: dedupKey,
      });

      if (!claim.claimed) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          viewerId,
          targetId,
        );
        const storedOutboxId =
          typeof claim.operation.resultSummary?.outboxEventId === "string"
            ? claim.operation.resultSummary.outboxEventId
            : null;
        return { outboxEventId: storedOutboxId, replayed: true, currentState };
      }

      if (dedupKey) {
        const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "cancel_request",
          actorId: viewerId,
          targetUserId: targetId,
          dedupKey,
          payload: {},
        });
        if (existing) {
          const currentState = await readCurrentRelationshipStateInTx(
            tx,
            viewerId,
            targetId,
          );
          await finalizeSocialOperationInTx(tx, {
            operationId: ledgerOperationId,
            resultSummary: {
              targetUserId: targetId,
              status: "none",
              outboxEventId: existing.id,
              replayedFromOutbox: true,
            },
          });
          return { outboxEventId: existing.id, replayed: true, currentState };
        }
      }

      const deleted = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${viewerId}
          AND "targetId" = ${targetId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deleted.length === 0) {
        throw new SocialNotFoundError(
          "Nenhuma solicitação pendente encontrada para cancelar.",
        );
      }

      const aggregateVersion = await reserveAggregateVersionInTx(
        tx,
        aggregateId,
      );
      await appendSocialLedgerEventInTx(tx, {
        eventType: "follow_request_cancelled",
        actorId: viewerId,
        targetUserId: targetId,
        operationId: ledgerOperationId,
        aggregateId,
        aggregateVersion,
        eventSeq: 0,
        payload: { reason: "user_cancelled" },
      });

      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "cancel_request",
        actorId: viewerId,
        targetUserId: targetId,
        dedupKey,
      });

      await finalizeSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        resultSummary: {
          targetUserId: targetId,
          status: "none",
          outboxEventId: outbox.id,
        },
      });

      return {
        outboxEventId: outbox.id,
        replayed: false,
        currentState: { isFollowing: false, hasPendingRequest: false },
      };
    },
  );

  if (params._postCommitCollector) {
    if (txResult.outboxEventId) {
      params._postCommitCollector.outboxEventIds.push(txResult.outboxEventId);
    }
    if (!txResult.replayed) {
      params._postCommitCollector.deleteNotifications.push({
        userId: targetId,
        actorId: viewerId,
        types: ["follow_request"],
      });
    }
  } else {
    if (txResult.outboxEventId && !params._socialTx) {
      try {
        await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
      } catch {
        // Non-fatal
      }
    }

    if (!txResult.replayed && !params._socialTx) {
      try {
        await coreSql`
          DELETE FROM "notification"
          WHERE "userId" = ${targetId}
            AND "actorId" = ${viewerId}
            AND "type" = 'follow_request'
        `;
      } catch {
        // Non-fatal
      }
    }
  }

  const targetBlockedSet = await getBlockedUserIds(coreSql, targetId);
  const countReader = params._socialTx ?? socialSql;
  const followersCount = await socialCountFollowers(
    countReader,
    targetId,
    Array.from(targetBlockedSet),
  );

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const status = isFollowing
      ? "following"
      : hasPendingRequest
        ? "requested"
        : "none";
    return {
      status,
      following: isFollowing,
      hasPendingRequest,
      followersCount,
      replayed: true,
      message:
        isFollowing || hasPendingRequest
          ? "Operação já processada anteriormente; estado atual mantido."
          : "Solicitação cancelada com sucesso.",
    };
  }

  return {
    status: "none",
    following: false,
    hasPendingRequest: false,
    followersCount,
    replayed: false,
    message: "Solicitação cancelada com sucesso.",
  };
}

/**
 * Accept received follow request (`accept_request`) in SOCIAL atomically.
 * Locks both directional aggregates (`rel:ownerId:requesterId` and `rel:requesterId:ownerId`)
 * in canonical lexicographical order and records both ledger events atomically.
 */
export async function socialAcceptFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  profileSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
  hasPendingRequest?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === requesterId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const blockRows = await coreSql<{ count: string }>`
    SELECT count(*)::text AS count
    FROM "user_block"
    WHERE ("blockerId" = ${ownerId} AND "blockedId" = ${requesterId})
       OR ("blockerId" = ${requesterId} AND "blockedId" = ${ownerId})
    LIMIT 1
  `;
  if (Number(blockRows[0]?.count ?? "0") > 0) {
    throw new SocialForbiddenError(
      "Não é possível aceitar solicitação de um usuário bloqueado.",
      "BLOCKED_INTERACTION",
    );
  }

  const [ownerUserRows, ownerProfile] = await Promise.all([
    coreSql<{ name: string | null }>`
      SELECT "name"
      FROM "user"
      WHERE "id" = ${ownerId}
      LIMIT 1
    `,
    fetchProfileIdentityByUserId(ownerId, params.profileSqlOverride),
  ]);
  const ownerName =
    ownerProfile?.displayName ||
    ownerProfile?.nick ||
    ownerUserRows[0]?.name ||
    "Usuário";

  const ownerAggId = formatRelationshipAggregateId(ownerId, requesterId);
  const requesterAggId = formatRelationshipAggregateId(requesterId, ownerId);
  const ledgerOperationId = resolveLedgerOperationId(ownerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: ownerId,
    targetUserId: requesterId,
    operationType: "accept_request",
  });

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "accept_request",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: requesterId,
      operationId,
      allowedOperations: ["accept_request"],
      requestedDedupKey: dedupKey,
    });

    await lockSocialAggregatesInTx(tx, [ownerAggId, requesterAggId]);
    const fenceMap = await lockAndReadSocialBlockFencesInTx(tx, [
      { blockerId: ownerId, blockedId: requesterId },
      { blockerId: requesterId, blockedId: ownerId },
    ]);

    const claim = await claimSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      actorId: ownerId,
      operationType: "accept_request",
      requestFingerprint,
      dedupKeyForConflict: dedupKey,
    });

    if (!claim.claimed) {
      const currentState = await readCurrentRelationshipStateInTx(
        tx,
        requesterId,
        ownerId,
      );
      const storedOutboxId =
        typeof claim.operation.resultSummary?.outboxEventId === "string"
          ? claim.operation.resultSummary.outboxEventId
          : null;
      return {
        outboxEventId: storedOutboxId,
        replayed: true,
        currentState,
      };
    }

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "follow_accept",
        actorId: ownerId,
        targetUserId: requesterId,
        dedupKey,
        payload: { actorName: ownerName },
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          requesterId,
          ownerId,
        );
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: requesterId,
            success: true,
            outboxEventId: existing.id,
            replayedFromOutbox: true,
          },
        });
        return {
          outboxEventId: existing.id,
          replayed: true,
          currentState,
        };
      }
    }

    // Revalidação autoritativa de bloqueio no CORE sob locks do agregado e da cerca
    const observedGenerations = await assertNoLiveCoreBlockAndSyncFenceInTx(
      tx,
      coreSql,
      ownerId,
      requesterId,
      fenceMap,
      "Não é possível aceitar solicitação de um usuário bloqueado.",
    );

    const deleted = await tx<{ requesterId: string }>`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId}
        AND "targetId" = ${ownerId}
        AND "status" = 'pending'
      RETURNING "requesterId"
    `;
    if (deleted.length === 0) {
      throw new SocialNotFoundError("Solicitação pendente não encontrada.");
    }

    const insertedFollow = await tx<{ followerId: string }>`
      INSERT INTO "user_follow" ("followerId", "followingId", "createdAt")
      VALUES (${requesterId}, ${ownerId}, NOW())
      ON CONFLICT ("followerId", "followingId") DO NOTHING
      RETURNING "followerId"
    `;
    const followInserted = insertedFollow.length > 0;

    const ownerAggVersion = await reserveAggregateVersionInTx(tx, ownerAggId);
    await appendSocialLedgerEventInTx(tx, {
      eventType: "follow_request_accepted",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId: ledgerOperationId,
      aggregateId: ownerAggId,
      aggregateVersion: ownerAggVersion,
      eventSeq: 0,
      payload: {
        requesterId,
        targetId: ownerId,
        followInserted,
      },
    });

    if (followInserted) {
      const requesterAggVersion = await reserveAggregateVersionInTx(
        tx,
        requesterAggId,
      );
      await appendSocialLedgerEventInTx(tx, {
        eventType: "follow_created",
        actorId: requesterId,
        targetUserId: ownerId,
        operationId: ledgerOperationId,
        aggregateId: requesterAggId,
        aggregateVersion: requesterAggVersion,
        eventSeq: 0,
        payload: {
          source: "accept_request",
          acceptedBy: ownerId,
          observedBlockGenerations: {
            followerToTarget: observedGenerations.revGeneration,
            targetToFollower: observedGenerations.fwdGeneration,
          },
        },
      });
    }

    const outbox = await recordSocialOutboxEvent(tx, {
      eventType: "follow_accept",
      actorId: ownerId,
      targetUserId: requesterId,
      payload: { actorName: ownerName },
      dedupKey,
    });

    await finalizeSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      resultSummary: {
        targetUserId: requesterId,
        success: true,
        followInserted,
        outboxEventId: outbox.id,
      },
    });

    return {
      outboxEventId: outbox.id,
      replayed: false,
      currentState: { isFollowing: true, hasPendingRequest: false },
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed) {
    try {
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${ownerId}
          AND "actorId" = ${requesterId}
          AND "type" = 'follow_request'
      `;
    } catch {
      // Non-fatal
    }
  }

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    return {
      success: isFollowing,
      replayed: true,
      following: isFollowing,
      hasPendingRequest,
      message: isFollowing
        ? "Solicitação aceita com sucesso."
        : "Solicitação já processada anteriormente, mas o vínculo atual não está mais ativo.",
    };
  }

  return {
    success: true,
    replayed: false,
    following: true,
    hasPendingRequest: false,
    message: "Solicitação aceita com sucesso.",
  };
}

/**
 * Reject received follow request (`reject_request`) in SOCIAL atomically.
 * Updates directional aggregate `rel:requesterId:ownerId` (`actorId = ownerId`, `targetUserId = requesterId`).
 */
export async function socialRejectFollowRequest(params: {
  ownerId: string;
  requesterId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
  hasPendingRequest?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const ownerId = params.ownerId.trim();
  const requesterId = params.requesterId.trim();

  if (!ownerId || !requesterId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === requesterId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const requesterAggId = formatRelationshipAggregateId(requesterId, ownerId);
  const ledgerOperationId = resolveLedgerOperationId(ownerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: ownerId,
    targetUserId: requesterId,
    operationType: "reject_request",
  });

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "reject_request",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: requesterId,
      operationId,
      allowedOperations: ["reject_request"],
      requestedDedupKey: dedupKey,
    });

    await lockSocialAggregatesInTx(tx, [requesterAggId]);

    const claim = await claimSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      actorId: ownerId,
      operationType: "reject_request",
      requestFingerprint,
      dedupKeyForConflict: dedupKey,
    });

    if (!claim.claimed) {
      const currentState = await readCurrentRelationshipStateInTx(
        tx,
        requesterId,
        ownerId,
      );
      const storedOutboxId =
        typeof claim.operation.resultSummary?.outboxEventId === "string"
          ? claim.operation.resultSummary.outboxEventId
          : null;
      return {
        outboxEventId: storedOutboxId,
        replayed: true,
        currentState,
      };
    }

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "follow_request_rejected",
        actorId: ownerId,
        targetUserId: requesterId,
        dedupKey,
        payload: {},
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          requesterId,
          ownerId,
        );
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: requesterId,
            success: true,
            outboxEventId: existing.id,
            replayedFromOutbox: true,
          },
        });
        return {
          outboxEventId: existing.id,
          replayed: true,
          currentState,
        };
      }
    }

    const deleted = await tx<{ requesterId: string }>`
      DELETE FROM "user_follow_request"
      WHERE "requesterId" = ${requesterId}
        AND "targetId" = ${ownerId}
        AND "status" = 'pending'
      RETURNING "requesterId"
    `;
    if (deleted.length === 0) {
      throw new SocialNotFoundError("Solicitação pendente não encontrada.");
    }

    const aggregateVersion = await reserveAggregateVersionInTx(
      tx,
      requesterAggId,
    );
    await appendSocialLedgerEventInTx(tx, {
      eventType: "follow_request_rejected",
      actorId: ownerId,
      targetUserId: requesterId,
      operationId: ledgerOperationId,
      aggregateId: requesterAggId,
      aggregateVersion,
      eventSeq: 0,
      payload: {
        requesterId,
        targetId: ownerId,
        reason: "owner_rejected",
      },
    });

    const outbox = await recordSocialOutboxEvent(tx, {
      eventType: "follow_request_rejected",
      actorId: ownerId,
      targetUserId: requesterId,
      dedupKey,
    });

    await finalizeSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      resultSummary: {
        targetUserId: requesterId,
        success: true,
        outboxEventId: outbox.id,
      },
    });

    return {
      outboxEventId: outbox.id,
      replayed: false,
      currentState: { isFollowing: false, hasPendingRequest: false },
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed) {
    try {
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${ownerId}
          AND "actorId" = ${requesterId}
          AND "type" = 'follow_request'
      `;
    } catch {
      // Non-fatal
    }
  }

  if (txResult.replayed) {
    const { isFollowing, hasPendingRequest } = txResult.currentState;
    const stillRejected = !isFollowing && !hasPendingRequest;
    return {
      success: stillRejected,
      replayed: true,
      following: isFollowing,
      hasPendingRequest,
      message: stillRejected
        ? "Solicitação recusada."
        : "Solicitação já processada anteriormente; o estado atual foi preservado.",
    };
  }

  return {
    success: true,
    replayed: false,
    following: false,
    hasPendingRequest: false,
    message: "Solicitação recusada.",
  };
}

/**
 * Remove follower (`remove_follower`) from own follower list in SOCIAL atomically.
 * Directional aggregate `rel:followerId:ownerId` with `actorId = ownerId`, `targetUserId = followerId`.
 */
export async function socialRemoveFollower(params: {
  ownerId: string;
  followerId: string;
  operationId?: string;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<{
  success: boolean;
  removed: boolean;
  message: string;
  replayed?: boolean;
  following?: boolean;
}> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const ownerId = params.ownerId.trim();
  const followerId = params.followerId.trim();

  if (!ownerId || !followerId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (ownerId === followerId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const followerAggId = formatRelationshipAggregateId(followerId, ownerId);
  const ledgerOperationId = resolveLedgerOperationId(ownerId, operationId);
  const requestFingerprint = computeRequestFingerprint({
    actorId: ownerId,
    targetUserId: followerId,
    operationType: "remove_follower",
  });

  const txResult = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, ownerId, operationId);

    const dedupKey = buildSocialOperationDedupKey({
      operation: "remove_follower",
      actorId: ownerId,
      targetUserId: followerId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: ownerId,
      targetUserId: followerId,
      operationId,
      allowedOperations: ["remove_follower"],
      requestedDedupKey: dedupKey,
    });

    await lockSocialAggregatesInTx(tx, [followerAggId]);

    const claim = await claimSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      actorId: ownerId,
      operationType: "remove_follower",
      requestFingerprint,
      dedupKeyForConflict: dedupKey,
    });

    if (!claim.claimed) {
      const currentState = await readCurrentRelationshipStateInTx(
        tx,
        followerId,
        ownerId,
      );
      const storedOutboxId =
        typeof claim.operation.resultSummary?.outboxEventId === "string"
          ? claim.operation.resultSummary.outboxEventId
          : null;
      return {
        outboxEventId: storedOutboxId,
        replayed: true,
        removed: !currentState.isFollowing,
        isFollowingNow: currentState.isFollowing,
      };
    }

    if (dedupKey) {
      const existing = await findExistingSocialOutboxEventOrThrowConflict(tx, {
        eventType: "unfollow",
        actorId: followerId,
        targetUserId: ownerId,
        dedupKey,
        payload: {},
      });
      if (existing) {
        const currentState = await readCurrentRelationshipStateInTx(
          tx,
          followerId,
          ownerId,
        );
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: followerId,
            removed: true,
            outboxEventId: existing.id,
            replayedFromOutbox: true,
          },
        });
        return {
          outboxEventId: existing.id,
          replayed: true,
          removed: !currentState.isFollowing,
          isFollowingNow: currentState.isFollowing,
        };
      }
    }

    const deleted = await tx<{ followerId: string }>`
      DELETE FROM "user_follow"
      WHERE "followerId" = ${followerId} AND "followingId" = ${ownerId}
      RETURNING "followerId"
    `;
    const removed = deleted.length > 0;
    if (removed) {
      const aggregateVersion = await reserveAggregateVersionInTx(
        tx,
        followerAggId,
      );
      await appendSocialLedgerEventInTx(tx, {
        eventType: "follower_removed",
        actorId: ownerId,
        targetUserId: followerId,
        operationId: ledgerOperationId,
        aggregateId: followerAggId,
        aggregateVersion,
        eventSeq: 0,
        payload: {
          removedFollowerId: followerId,
          ownerId,
        },
      });

      const outbox = await recordSocialOutboxEvent(tx, {
        eventType: "unfollow",
        actorId: followerId,
        targetUserId: ownerId,
        dedupKey,
      });

      await finalizeSocialOperationInTx(tx, {
        operationId: ledgerOperationId,
        resultSummary: {
          targetUserId: followerId,
          removed: true,
          outboxEventId: outbox.id,
        },
      });

      return {
        outboxEventId: outbox.id,
        replayed: false,
        removed: true,
        isFollowingNow: false,
      };
    }

    await finalizeSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      resultSummary: {
        targetUserId: followerId,
        removed: false,
        noOp: true,
        outboxEventId: null,
      },
    });

    return {
      outboxEventId: null,
      replayed: false,
      removed: false,
      isFollowingNow: false,
    };
  }, params.socialSqlOverride);

  if (txResult.outboxEventId) {
    try {
      await dispatchSocialOutboxEventImmediately(txResult.outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal
    }
  }

  if (!txResult.replayed) {
    try {
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${ownerId}
          AND "actorId" = ${followerId}
          AND "type" = 'new_follower'
      `;
    } catch {
      // Non-fatal
    }
  }

  if (txResult.replayed) {
    return {
      success: txResult.removed,
      removed: txResult.removed,
      following: txResult.isFollowingNow,
      replayed: true,
      message: txResult.isFollowingNow
        ? "Remoção anterior já processada; seguidor possui vínculo mais recente ativo."
        : "Seguidor removido com sucesso.",
    };
  }

  return {
    success: true,
    removed: txResult.removed,
    following: false,
    replayed: false,
    message: "Seguidor removido com sucesso.",
  };
}

/**
 * Remove pending follow requests in both directions when blocking a user (`block_cleanup`),
 * executing inside `withSocialTransaction`, locking both directional aggregates in
 * lexicographical order, recording ledger events only for rows actually deleted, and
 * recording exact outbox events. Never writes phantom events when nothing was deleted.
 */
export async function socialClearFollowRequestsOnBlock(params: {
  blockerId: string;
  targetUserId: string;
  operationId?: string;
  internalOperationIdForLedger?: string;
  blockGeneration?: number;
  allowReconcileSameGeneration?: boolean;
  preExistingFollows?: PreExistingFollowsPairSnapshot;
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
}): Promise<BlockFollowRequestCleanupResult> {
  assertTransactionalSocialOverride(params.socialSqlOverride);
  const operationId = validateSocialOperationId(
    params.operationId,
    "operationId",
  );

  const blockerId = params.blockerId.trim();
  const targetId = params.targetUserId.trim();

  if (!blockerId || !targetId) {
    throw new SocialBadRequestError("Operação inválida.");
  }
  if (blockerId === targetId) {
    throw new SocialSemanticError("Operação inválida.");
  }

  const blockGeneration =
    params.blockGeneration !== undefined &&
    Number.isSafeInteger(params.blockGeneration) &&
    params.blockGeneration >= 1
      ? params.blockGeneration
      : undefined;

  const coreSql = params.coreSqlOverride ?? (await getLegacyCoreSql("Operações sociais (CORE legado)"));
  const socialSql = params.socialSqlOverride ?? (await getSocialSql());

  const outgoingAggId = formatRelationshipAggregateId(blockerId, targetId);
  const incomingAggId = formatRelationshipAggregateId(targetId, blockerId);
  const ledgerOperationId = resolveLedgerOperationId(
    blockerId,
    operationId ?? params.internalOperationIdForLedger,
  );
  const requestFingerprint = computeRequestFingerprint({
    actorId: blockerId,
    targetUserId: targetId,
    operationType: "block_cleanup",
    payload:
      blockGeneration !== undefined ? { blockGeneration } : undefined,
  });

  const result = await withSocialTransaction(async (tx) => {
    await acquireSocialOperationAdvisoryLock(tx, blockerId, operationId);

    const outgoingDedupKey = buildSocialOperationDedupKey({
      operation: "block_cancel_request",
      actorId: blockerId,
      targetUserId: targetId,
      operationId,
    });

    await assertNoConflictingSocialOperationInTx(tx, {
      callerId: blockerId,
      targetUserId: targetId,
      operationId,
      allowedOperations: [
        "block_cancel_request",
        "block_reject_request",
        "block_compensate_outgoing_follow",
        "block_compensate_incoming_follow",
      ],
      requestedDedupKey: outgoingDedupKey,
    });

    await lockSocialAggregatesInTx(tx, [outgoingAggId, incomingAggId]);
    const fenceMap = await lockAndReadSocialBlockFencesInTx(tx, [
      { blockerId, blockedId: targetId },
    ]);
    const pairFence = fenceMap.get(fencePairKey(blockerId, targetId)) ?? {
      lastProcessedGeneration: 0,
      active: false,
    };

    const claim = await claimSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      actorId: blockerId,
      operationType: "block_cleanup",
      requestFingerprint,
      dedupKeyForConflict: outgoingDedupKey,
    });

    if (!claim.claimed) {
      const [currentOutgoing, currentIncoming] = await Promise.all([
        readCurrentRelationshipStateInTx(tx, blockerId, targetId),
        readCurrentRelationshipStateInTx(tx, targetId, blockerId),
      ]);
      const storedIds = Array.isArray(
        claim.operation.resultSummary?.outboxEventIds,
      )
        ? (claim.operation.resultSummary.outboxEventIds as string[])
        : [];
      const wasOutgoingCancelled =
        Boolean(claim.operation.resultSummary?.outgoingCancelled) &&
        !currentOutgoing.hasPendingRequest;
      const wasIncomingRejected =
        Boolean(claim.operation.resultSummary?.incomingRejected) &&
        !currentIncoming.hasPendingRequest;
      const wasCompensatedOutgoingFollow =
        Boolean(claim.operation.resultSummary?.compensatedOutgoingFollow) &&
        !currentOutgoing.isFollowing;
      const wasCompensatedIncomingFollow =
        Boolean(claim.operation.resultSummary?.compensatedIncomingFollow) &&
        !currentIncoming.isFollowing;

      return {
        outgoingCancelled: wasOutgoingCancelled,
        incomingRejected: wasIncomingRejected,
        compensatedOutgoingFollow: wasCompensatedOutgoingFollow,
        compensatedIncomingFollow: wasCompensatedIncomingFollow,
        outboxEventIds: storedIds,
        directNotifDeletes: [] as Array<{
          userId: string;
          actorId: string;
          types: string[];
        }>,
        replayed: true,
        skippedObsolete: Boolean(
          claim.operation.resultSummary?.skippedObsolete,
        ),
        skippedStaleFence: Boolean(
          claim.operation.resultSummary?.skippedStaleFence,
        ),
      };
    }

    if (blockGeneration !== undefined) {
      // 1. Checagem monotônica contra social_block_fences
      if (
        blockGeneration < pairFence.lastProcessedGeneration ||
        (blockGeneration === pairFence.lastProcessedGeneration &&
          !params.allowReconcileSameGeneration)
      ) {
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            outgoingCancelled: false,
            incomingRejected: false,
            compensatedOutgoingFollow: false,
            compensatedIncomingFollow: false,
            outboxEventIds: [],
            noOp: true,
            skippedStaleFence: true,
            blockGeneration,
          },
        });
        return {
          outgoingCancelled: false,
          incomingRejected: false,
          compensatedOutgoingFollow: false,
          compensatedIncomingFollow: false,
          outboxEventIds: [],
          directNotifDeletes: [],
          replayed: false,
          skippedStaleFence: true,
        };
      }

      // 2. Revalidação autoritativa no CORE dentro da transação SOCIAL após locks
      const coreState = await readLiveCoreBlockState(
        coreSql,
        blockerId,
        targetId,
      );
      if (
        !coreState.blockExists ||
        (!coreState.active && (coreState.generation ?? 0) >= blockGeneration)
      ) {
        const fenceGen = Math.max(
          blockGeneration,
          coreState.generation ?? 0,
        );
        await tx`
          UPDATE "social_block_fences"
          SET
            "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", ${fenceGen}),
            "active" = CASE
              WHEN "lastProcessedGeneration" <= ${fenceGen} THEN false
              ELSE "active"
            END,
            "updatedAt" = clock_timestamp()
          WHERE "blockerId" = ${blockerId}
            AND "blockedId" = ${targetId}
        `;
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            outgoingCancelled: false,
            incomingRejected: false,
            compensatedOutgoingFollow: false,
            compensatedIncomingFollow: false,
            outboxEventIds: [],
            noOp: true,
            skippedObsolete: true,
            blockGeneration,
          },
        });
        return {
          outgoingCancelled: false,
          incomingRejected: false,
          compensatedOutgoingFollow: false,
          compensatedIncomingFollow: false,
          outboxEventIds: [],
          directNotifDeletes: [],
          replayed: false,
          skippedObsolete: true,
        };
      }

      if (
        coreState.blockExists &&
        coreState.active &&
        coreState.generation !== null &&
        coreState.generation > blockGeneration
      ) {
        await finalizeSocialOperationInTx(tx, {
          operationId: ledgerOperationId,
          resultSummary: {
            targetUserId: targetId,
            outgoingCancelled: false,
            incomingRejected: false,
            compensatedOutgoingFollow: false,
            compensatedIncomingFollow: false,
            outboxEventIds: [],
            noOp: true,
            skippedObsolete: true,
            supersededByGeneration: coreState.generation,
            blockGeneration,
          },
        });
        return {
          outgoingCancelled: false,
          incomingRejected: false,
          compensatedOutgoingFollow: false,
          compensatedIncomingFollow: false,
          outboxEventIds: [],
          directNotifDeletes: [],
          replayed: false,
          skippedObsolete: true,
        };
      }

      // CORE confirmou bloqueio ativo na geração corrente: avança cerca monotonicamente
      await tx`
        UPDATE "social_block_fences"
        SET
          "lastProcessedGeneration" = GREATEST("lastProcessedGeneration", ${blockGeneration}),
          "active" = true,
          "lastBlockOperationId" = ${ledgerOperationId},
          "updatedAt" = clock_timestamp()
        WHERE "blockerId" = ${blockerId}
          AND "blockedId" = ${targetId}
      `;
    }

    const outboxEventIds: string[] = [];
    const directNotifDeletes: Array<{
      userId: string;
      actorId: string;
      types: string[];
    }> = [];
    let outgoingCancelled = false;
    let incomingRejected = false;
    let compensatedOutgoingFollow = false;
    let compensatedIncomingFollow = false;
    let replayed = false;

    const outgoingVersionState: { version: number | null; nextSeq: number } = {
      version: null,
      nextSeq: 0,
    };
    const incomingVersionState: { version: number | null; nextSeq: number } = {
      version: null,
      nextSeq: 0,
    };

    const nextVersionSeq = async (
      aggId: string,
      state: { version: number | null; nextSeq: number },
    ): Promise<{ aggregateVersion: number; eventSeq: number }> => {
      if (state.version === null) {
        state.version = await reserveAggregateVersionInTx(tx, aggId);
      }
      const eventSeq = state.nextSeq;
      state.nextSeq += 1;
      return { aggregateVersion: state.version, eventSeq };
    };

    const ledgerEventPayload: Record<string, unknown> = {
      reason: params.allowReconcileSameGeneration
        ? "block_reconciliation"
        : "block",
      ...(blockGeneration !== undefined ? { blockGeneration } : {}),
    };

    const existingOutgoing = outgoingDedupKey
      ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "cancel_request",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: outgoingDedupKey,
          payload: {},
        })
      : null;

    if (existingOutgoing) {
      replayed = true;
      const currentOutgoing = await readCurrentRelationshipStateInTx(
        tx,
        blockerId,
        targetId,
      );
      outgoingCancelled = !currentOutgoing.hasPendingRequest;
      outboxEventIds.push(existingOutgoing.id);
    } else {
      const deletedOutgoing = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${blockerId}
          AND "targetId" = ${targetId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deletedOutgoing.length > 0) {
        outgoingCancelled = true;
        const { aggregateVersion, eventSeq } = await nextVersionSeq(
          outgoingAggId,
          outgoingVersionState,
        );
        await appendSocialLedgerEventInTx(tx, {
          eventType: "follow_request_cancelled",
          actorId: blockerId,
          targetUserId: targetId,
          operationId: ledgerOperationId,
          aggregateId: outgoingAggId,
          aggregateVersion,
          eventSeq,
          payload: ledgerEventPayload,
        });

        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "cancel_request",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: outgoingDedupKey,
        });
        outboxEventIds.push(outbox.id);
      }
    }

    const incomingDedupKey = buildSocialOperationDedupKey({
      operation: "block_reject_request",
      actorId: blockerId,
      targetUserId: targetId,
      operationId,
    });
    const existingIncoming = incomingDedupKey
      ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
          eventType: "follow_request_rejected",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: incomingDedupKey,
          payload: {},
        })
      : null;

    if (existingIncoming) {
      replayed = true;
      const currentIncoming = await readCurrentRelationshipStateInTx(
        tx,
        targetId,
        blockerId,
      );
      incomingRejected = !currentIncoming.hasPendingRequest;
      outboxEventIds.push(existingIncoming.id);
    } else {
      const deletedIncoming = await tx<{ requesterId: string }>`
        DELETE FROM "user_follow_request"
        WHERE "requesterId" = ${targetId}
          AND "targetId" = ${blockerId}
          AND "status" = 'pending'
        RETURNING "requesterId"
      `;
      if (deletedIncoming.length > 0) {
        incomingRejected = true;
        const { aggregateVersion, eventSeq } = await nextVersionSeq(
          incomingAggId,
          incomingVersionState,
        );
        await appendSocialLedgerEventInTx(tx, {
          eventType: "follow_request_rejected",
          actorId: blockerId,
          targetUserId: targetId,
          operationId: ledgerOperationId,
          aggregateId: incomingAggId,
          aggregateVersion,
          eventSeq,
          payload: ledgerEventPayload,
        });

        const outbox = await recordSocialOutboxEvent(tx, {
          eventType: "follow_request_rejected",
          actorId: blockerId,
          targetUserId: targetId,
          dedupKey: incomingDedupKey,
        });
        outboxEventIds.push(outbox.id);
      }
    }

    // Compensação causal de follow criado em janela de corrida block × (accept_request | follow_public)
    if (blockGeneration !== undefined && params.preExistingFollows) {
      const raceDirections = [
        {
          kind: "outgoing" as const,
          followerId: blockerId,
          followingId: targetId,
          aggId: outgoingAggId,
          versionState: outgoingVersionState,
          blockerDirection: "followerToTarget" as const,
          preSnapshot: params.preExistingFollows.outgoing,
          dedupOp: "block_compensate_outgoing_follow" as const,
        },
        {
          kind: "incoming" as const,
          followerId: targetId,
          followingId: blockerId,
          aggId: incomingAggId,
          versionState: incomingVersionState,
          blockerDirection: "targetToFollower" as const,
          preSnapshot: params.preExistingFollows.incoming,
          dedupOp: "block_compensate_incoming_follow" as const,
        },
      ];

      for (const dir of raceDirections) {
        const compDedupKey = buildSocialOperationDedupKey({
          operation: dir.dedupOp,
          actorId: blockerId,
          targetUserId: targetId,
          operationId,
        });
        const existingCompOutbox = compDedupKey
          ? await findExistingSocialOutboxEventOrThrowConflict(tx, {
              eventType: "unfollow",
              actorId: dir.followerId,
              targetUserId: dir.followingId,
              dedupKey: compDedupKey,
              payload: {},
            })
          : null;

        if (existingCompOutbox) {
          replayed = true;
          const currentDirState = await readCurrentRelationshipStateInTx(
            tx,
            dir.followerId,
            dir.followingId,
          );
          if (dir.kind === "outgoing") {
            compensatedOutgoingFollow = !currentDirState.isFollowing;
          } else {
            compensatedIncomingFollow = !currentDirState.isFollowing;
          }
          outboxEventIds.push(existingCompOutbox.id);
          continue;
        }

        const candidate = await detectRacedFollowForDirectionInDb(tx, {
          followerId: dir.followerId,
          followingId: dir.followingId,
          blockerDirection: dir.blockerDirection,
          blockGeneration,
          preSnapshot: dir.preSnapshot,
        });
        if (!candidate) {
          continue;
        }

        const deletedFollow = await tx<{ followerId: string }>`
          DELETE FROM "user_follow"
          WHERE "followerId" = ${dir.followerId}
            AND "followingId" = ${dir.followingId}
          RETURNING "followerId"
        `;

        if (deletedFollow.length > 0) {
          if (dir.kind === "outgoing") {
            compensatedOutgoingFollow = true;
          } else {
            compensatedIncomingFollow = true;
          }

          const { aggregateVersion, eventSeq } = await nextVersionSeq(
            dir.aggId,
            dir.versionState,
          );
          await appendSocialLedgerEventInTx(tx, {
            eventType: "follow_removed",
            actorId: blockerId,
            targetUserId: targetId,
            operationId: ledgerOperationId,
            aggregateId: dir.aggId,
            aggregateVersion,
            eventSeq,
            payload: {
              source: params.allowReconcileSameGeneration
                ? "block_race_compensation_reconcile"
                : "block_race_compensation",
              followerId: dir.followerId,
              followingId: dir.followingId,
              compensatedOperationId: candidate.followOperationId,
              compensatedAggregateVersion: candidate.followAggregateVersion,
              observedBlockGeneration: candidate.observedBlockGeneration,
              blockGeneration,
            },
          });

          const compOutbox = await recordSocialOutboxEvent(tx, {
            eventType: "unfollow",
            actorId: dir.followerId,
            targetUserId: dir.followingId,
            dedupKey: compDedupKey,
          });
          outboxEventIds.push(compOutbox.id);

          directNotifDeletes.push({
            userId: dir.followerId,
            actorId: dir.followingId,
            types: ["follow_accept"],
          });
        }
      }
    }

    const hadMutation =
      outgoingCancelled ||
      incomingRejected ||
      compensatedOutgoingFollow ||
      compensatedIncomingFollow;

    await finalizeSocialOperationInTx(tx, {
      operationId: ledgerOperationId,
      resultSummary: {
        targetUserId: targetId,
        outgoingCancelled,
        incomingRejected,
        compensatedOutgoingFollow,
        compensatedIncomingFollow,
        outboxEventIds,
        noOp: !hadMutation,
        ...(blockGeneration !== undefined ? { blockGeneration } : {}),
      },
    });

    return {
      outgoingCancelled,
      incomingRejected,
      compensatedOutgoingFollow,
      compensatedIncomingFollow,
      outboxEventIds,
      directNotifDeletes,
      replayed,
    };
  }, params.socialSqlOverride);

  for (const outboxEventId of result.outboxEventIds) {
    try {
      await dispatchSocialOutboxEventImmediately(outboxEventId, {
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
    } catch {
      // Non-fatal: cron/outbox worker will retry notification cleanup
    }
  }

  for (const del of result.directNotifDeletes) {
    try {
      await coreSql`
        DELETE FROM "notification"
        WHERE "userId" = ${del.userId}
          AND "actorId" = ${del.actorId}
          AND "type" = ANY(${del.types}::text[])
      `;
    } catch {
      // Non-fatal
    }
  }

  return {
    outgoingCancelled: result.outgoingCancelled,
    incomingRejected: result.incomingRejected,
    compensatedOutgoingFollow: result.compensatedOutgoingFollow,
    compensatedIncomingFollow: result.compensatedIncomingFollow,
    outboxEventIds: result.outboxEventIds,
    replayed: result.replayed,
    skippedObsolete: result.skippedObsolete,
    skippedStaleFence: result.skippedStaleFence,
  };
}
