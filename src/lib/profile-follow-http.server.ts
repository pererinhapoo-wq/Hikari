import type { Sql } from "@/lib/db";
import { getSql, isLegacyCoreDisabled } from "@/lib/db";
import { getOperationsSql } from "@/lib/operations-db";
import {
  assertTransactionalSocialOverride,
  getSocialSql,
  withSocialTransaction,
} from "@/lib/social-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  acquireSocialOperationAdvisoryLock,
  buildSocialOperationDedupKey,
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
  SocialMutationError,
  type FollowMutationResult,
  type SocialPostCommitEffects,
} from "@/lib/social-mutations";
import {
  dispatchSocialOutboxEventImmediately,
  SocialOutboxConflictError,
  sanitizeSocialErrorMessage,
} from "@/lib/social-outbox";
import {
  SocialOperationIdValidationError,
  validateSocialOperationId,
} from "@/lib/social-operation-id";
import {
  deriveScopedLedgerOperationId,
  findSocialOperationById,
  formatRelationshipAggregateId,
  lockSocialAggregatesInTx,
  SocialLedgerValidationError,
} from "@/lib/social-ledger";
import { socialIsFollowing } from "@/lib/social-queries";

export interface ProfileFollowHttpDeps {
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  profileSqlOverride?: Sql;
  evaluateGate?: typeof evaluateAdaptiveGate;
  resolveUser?: typeof resolveApiUser;
}

type ExplicitFollowAction = "follow" | "unfollow" | "cancel_request";

function resolveFollowActionFromExistingOutbox(params: {
  explicitAction: ExplicitFollowAction | "";
  existingKeys: Set<string>;
  existingOperationType?: string | null;
  kFollowPublic: string;
  kFollowPrivate: string;
  kUnfollowRel: string;
  kUnfollowCancel: string;
  kCancelReq: string;
}): ExplicitFollowAction | "" {
  const hasFollow =
    params.existingKeys.has(params.kFollowPublic) ||
    params.existingKeys.has(params.kFollowPrivate) ||
    params.existingOperationType === "follow";
  const hasUnfollow =
    params.existingKeys.has(params.kUnfollowRel) ||
    params.existingKeys.has(params.kUnfollowCancel) ||
    params.existingOperationType === "unfollow";
  const hasCancelReq =
    params.existingKeys.has(params.kCancelReq) ||
    params.existingOperationType === "cancel_request";

  if (params.explicitAction === "follow") {
    if (hasUnfollow || hasCancelReq) {
      throw new SocialOutboxConflictError(
        params.kFollowPublic,
        "Idempotency-Key já utilizado em uma ação incompatível.",
      );
    }
    return "follow";
  }

  if (params.explicitAction === "unfollow") {
    if (hasFollow) {
      throw new SocialOutboxConflictError(
        params.kUnfollowRel,
        "Idempotency-Key já utilizado em uma ação incompatível.",
      );
    }
    return "unfollow";
  }

  if (params.explicitAction === "cancel_request") {
    if (hasFollow || params.existingKeys.has(params.kUnfollowRel)) {
      throw new SocialOutboxConflictError(
        params.kCancelReq,
        "Idempotency-Key já utilizado em uma ação incompatível.",
      );
    }
    return "cancel_request";
  }

  // Modo toggle: se o Idempotency-Key já executou antes, preserva exatamente a mesma direção na retentativa
  if (hasFollow) return "follow";
  if (hasUnfollow) return "unfollow";
  if (hasCancelReq) return "cancel_request";
  return "";
}

export async function executeProfileFollowHttpRequest(
  request: Request,
  deps: ProfileFollowHttpDeps = {},
): Promise<Response> {
  try {
    const gateFn = deps.evaluateGate ?? evaluateAdaptiveGate;
    const gate = await gateFn({
      request,
      scope: "comments_write",
    });
    if (gate.status !== "allow") {
      return buildAdaptiveGateErrorResponse(gate);
    }

    if (!deps.coreSqlOverride && isLegacyCoreDisabled()) {
      return Response.json(
        {
          error:
            "Operações de seguir temporariamente indisponíveis (Neon CORE legado desativado).",
        },
        { status: 503 },
      );
    }
    const coreSql = deps.coreSqlOverride ?? (await getSql());
    const resolveUserFn = deps.resolveUser ?? resolveApiUser;
    const apiUser = await resolveUserFn(request, coreSql);

    if (!apiUser?.id) {
      return Response.json(
        { error: "É necessário estar autenticado para seguir usuários." },
        { status: 401 },
      );
    }

    let operationId: string | undefined;
    if (request.headers.has("idempotency-key")) {
      const rawKey = request.headers.get("idempotency-key");
      try {
        operationId = validateSocialOperationId(rawKey, "Idempotency-Key");
      } catch (err) {
        return Response.json(
          {
            error:
              err instanceof Error
                ? err.message
                : "Idempotency-Key inválido.",
          },
          { status: 400 },
        );
      }
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json(
        { error: "Formato de dados inválido (esperado JSON)." },
        { status: 400 },
      );
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json(
        { error: "Formato de dados inválido (esperado objeto JSON)." },
        { status: 400 },
      );
    }

    const payload = body as Record<string, unknown>;
    const targetUserId =
      typeof payload.targetUserId === "string" ? payload.targetUserId.trim() : "";

    if (!targetUserId) {
      return Response.json(
        { error: "O campo 'targetUserId' é obrigatório." },
        { status: 400 },
      );
    }

    if (payload.action !== undefined && typeof payload.action !== "string") {
      return Response.json(
        { error: "O campo 'action' deve ser uma string válida." },
        { status: 400 },
      );
    }

    const rawAction =
      typeof payload.action === "string" ? payload.action.trim().toLowerCase() : "";

    if (
      rawAction !== "" &&
      rawAction !== "follow" &&
      rawAction !== "unfollow" &&
      rawAction !== "cancel_request"
    ) {
      return Response.json(
        { error: "Ação inválida. Use 'follow', 'unfollow' ou 'cancel_request'." },
        { status: 400 },
      );
    }

    // Identidade vem exclusivamente do usuário autenticado na sessão/token
    const viewerId = apiUser.id;

    if (viewerId === targetUserId) {
      return Response.json(
        { error: "Você não pode seguir a si próprio." },
        { status: 400 },
      );
    }

    assertTransactionalSocialOverride(deps.socialSqlOverride);
    const socialSql = deps.socialSqlOverride ?? (await getSocialSql());
    const explicitAction = rawAction as ExplicitFollowAction | "";

    const postCommit: SocialPostCommitEffects = {
      outboxEventIds: [],
      deleteNotifications: [],
    };

    const res: FollowMutationResult = await withSocialTransaction(
      async (tx) => {
        let resolvedAction: ExplicitFollowAction | "" = explicitAction;

        if (operationId !== undefined) {
          await acquireSocialOperationAdvisoryLock(tx, viewerId, operationId);

          const scopedOpId = deriveScopedLedgerOperationId(
            viewerId,
            operationId,
          );
          const existingOp = await findSocialOperationById(tx, scopedOpId);
          if (existingOp) {
            const storedTarget =
              typeof existingOp.resultSummary?.targetUserId === "string"
                ? existingOp.resultSummary.targetUserId
                : null;
            if (storedTarget && storedTarget !== targetUserId) {
              throw new SocialOutboxConflictError(
                scopedOpId,
                "Idempotency-Key já utilizado para outro destinatário.",
              );
            }
          }

          const opSuffix = `:op:${operationId}`;
          const crossTargetReuse = await tx<{ dedupKey: string }>`
            SELECT "dedupKey"
            FROM "social_outbox_events"
            WHERE "actorId" = ${viewerId}
              AND "targetUserId" <> ${targetUserId}
              AND right("dedupKey", ${opSuffix.length}) = ${opSuffix}
            LIMIT 1
          `;
          if (crossTargetReuse.length > 0) {
            throw new SocialOutboxConflictError(
              crossTargetReuse[0].dedupKey,
              "Idempotency-Key já utilizado para outro destinatário.",
            );
          }

          const kFollowPublic = buildSocialOperationDedupKey({
            operation: "follow_public",
            actorId: viewerId,
            targetUserId,
            operationId,
          })!;
          const kFollowPrivate = buildSocialOperationDedupKey({
            operation: "follow_private",
            actorId: viewerId,
            targetUserId,
            operationId,
          })!;
          const kUnfollowRel = buildSocialOperationDedupKey({
            operation: "unfollow_relationship",
            actorId: viewerId,
            targetUserId,
            operationId,
          })!;
          const kUnfollowCancel = buildSocialOperationDedupKey({
            operation: "unfollow_cancel_request",
            actorId: viewerId,
            targetUserId,
            operationId,
          })!;
          const kCancelReq = buildSocialOperationDedupKey({
            operation: "cancel_request",
            actorId: viewerId,
            targetUserId,
            operationId,
          })!;

          const existingRows = await tx<{ dedupKey: string }>`
            SELECT "dedupKey"
            FROM "social_outbox_events"
            WHERE "dedupKey" IN (
              ${kFollowPublic},
              ${kFollowPrivate},
              ${kUnfollowRel},
              ${kUnfollowCancel},
              ${kCancelReq}
            )
          `;
          const existingKeys = new Set(existingRows.map((row) => row.dedupKey));

          resolvedAction = resolveFollowActionFromExistingOutbox({
            explicitAction: resolvedAction,
            existingKeys,
            existingOperationType: existingOp?.operationType ?? null,
            kFollowPublic,
            kFollowPrivate,
            kUnfollowRel,
            kUnfollowCancel,
            kCancelReq,
          });
        }

        if (resolvedAction === "") {
          // Lock explícito do agregado ANTES de decidir a direção do toggle dentro da mesma transação
          await lockSocialAggregatesInTx(tx, [
            formatRelationshipAggregateId(viewerId, targetUserId),
          ]);
          const isCurrentlyFollowing = await socialIsFollowing(
            tx,
            viewerId,
            targetUserId,
          );
          resolvedAction = isCurrentlyFollowing ? "unfollow" : "follow";
        }

        if (resolvedAction === "cancel_request") {
          return socialCancelFollowRequest({
            viewerId,
            targetUserId,
            operationId,
            coreSqlOverride: coreSql,
            socialSqlOverride: socialSql,
            _socialTx: tx,
            _postCommitCollector: postCommit,
          });
        }

        if (resolvedAction === "unfollow") {
          return socialUnfollowUser({
            viewerId,
            targetUserId,
            operationId,
            coreSqlOverride: coreSql,
            socialSqlOverride: socialSql,
            _socialTx: tx,
            _postCommitCollector: postCommit,
          });
        }

        return socialFollowUser({
          viewerId,
          targetUserId,
          operationId,
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
          profileSqlOverride: deps.profileSqlOverride,
          _socialTx: tx,
          _postCommitCollector: postCommit,
        });
      },
      socialSql,
    );

    // Efeitos pós-commit no CORE (somente após commit confirmado da transação SOCIAL)
    for (const outboxEventId of postCommit.outboxEventIds) {
      try {
        await dispatchSocialOutboxEventImmediately(outboxEventId, {
          coreSqlOverride: coreSql,
          socialSqlOverride: socialSql,
        });
      } catch {
        // Non-fatal: background cron will retry
      }
    }

    for (const notif of postCommit.deleteNotifications) {
      if (notif.types.length === 0) continue;
      try {
        await (await (process.env.NODE_ENV === "test" ? Promise.resolve(coreSql) : getOperationsSql()))`
          DELETE FROM "notification"
          WHERE "userId" = ${notif.userId}
            AND "actorId" = ${notif.actorId}
            AND "type" = ANY(${notif.types}::text[])
        `;
      } catch {
        // Non-fatal
      }
    }

    return Response.json({
      status: res.status,
      following: res.following,
      hasPendingRequest: res.hasPendingRequest,
      followersCount: res.followersCount,
    });
  } catch (error) {
    if (
      error instanceof SocialOperationIdValidationError ||
      error instanceof SocialLedgerValidationError
    ) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof SocialOutboxConflictError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof SocialMutationError) {
      return Response.json(
        { error: error.message, code: error.code },
        { status: error.statusCode },
      );
    }
    const sanitized = sanitizeSocialErrorMessage(error);
    return Response.json({ error: sanitized }, { status: 500 });
  }
}
