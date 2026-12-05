import type { Sql } from "@/lib/db";
import { getSql } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  buildSocialOperationDedupKey,
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
} from "@/lib/social-mutations";
import {
  SocialOutboxConflictError,
} from "@/lib/social-outbox";
import { sanitizeSocialErrorMessage } from "@/lib/social-outbox";
import {
  SocialOperationIdValidationError,
  validateSocialOperationId,
} from "@/lib/social-operation-id";
import { SocialMutationError } from "@/lib/social-mutations";
import { socialIsFollowing } from "@/lib/social-queries";

export interface ProfileFollowHttpDeps {
  coreSqlOverride?: Sql;
  socialSqlOverride?: Sql;
  evaluateGate?: typeof evaluateAdaptiveGate;
  resolveUser?: typeof resolveApiUser;
}

type ExplicitFollowAction = "follow" | "unfollow" | "cancel_request";

function resolveFollowActionFromExistingOutbox(params: {
  explicitAction: ExplicitFollowAction | "";
  existingKeys: Set<string>;
  kFollowPublic: string;
  kFollowPrivate: string;
  kUnfollowRel: string;
  kUnfollowCancel: string;
  kCancelReq: string;
}): ExplicitFollowAction | "" {
  const hasFollow =
    params.existingKeys.has(params.kFollowPublic) ||
    params.existingKeys.has(params.kFollowPrivate);
  const hasUnfollow =
    params.existingKeys.has(params.kUnfollowRel) ||
    params.existingKeys.has(params.kUnfollowCancel);
  const hasCancelReq = params.existingKeys.has(params.kCancelReq);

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

    const socialSql = deps.socialSqlOverride ?? (await getSocialSql());
    let resolvedAction: ExplicitFollowAction | "" =
      rawAction as ExplicitFollowAction | "";

    if (operationId !== undefined) {
      const opSuffix = `:op:${operationId}`;
      const crossTargetReuse = await socialSql<{ dedupKey: string }>`
        SELECT "dedupKey"
        FROM "social_outbox_events"
        WHERE "actorId" = ${viewerId}
          AND "targetUserId" <> ${targetUserId}
          AND right("dedupKey", ${opSuffix.length}) = ${opSuffix}
        LIMIT 1
      `;
      if (crossTargetReuse.length > 0) {
        return Response.json(
          { error: "Idempotency-Key já utilizado para outro destinatário." },
          { status: 409 },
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

      const existingRows = await socialSql<{ dedupKey: string }>`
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
        kFollowPublic,
        kFollowPrivate,
        kUnfollowRel,
        kUnfollowCancel,
        kCancelReq,
      });
    }

    if (resolvedAction === "cancel_request") {
      const res = await socialCancelFollowRequest({
        viewerId,
        targetUserId,
        operationId,
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
      return Response.json({
        status: res.status,
        following: res.following,
        hasPendingRequest: res.hasPendingRequest,
        followersCount: res.followersCount,
      });
    }

    if (resolvedAction === "unfollow") {
      const res = await socialUnfollowUser({
        viewerId,
        targetUserId,
        operationId,
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
      return Response.json({
        status: res.status,
        following: res.following,
        hasPendingRequest: res.hasPendingRequest,
        followersCount: res.followersCount,
      });
    }

    if (resolvedAction === "follow") {
      const res = await socialFollowUser({
        viewerId,
        targetUserId,
        operationId,
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
      return Response.json({
        status: res.status,
        following: res.following,
        hasPendingRequest: res.hasPendingRequest,
        followersCount: res.followersCount,
      });
    }

    // Modo toggle sem histórico prévio para esse Idempotency-Key
    const isCurrentlyFollowing = await socialIsFollowing(
      socialSql,
      viewerId,
      targetUserId,
    );

    if (isCurrentlyFollowing) {
      const res = await socialUnfollowUser({
        viewerId,
        targetUserId,
        operationId,
        coreSqlOverride: coreSql,
        socialSqlOverride: socialSql,
      });
      return Response.json({
        status: res.status,
        following: res.following,
        hasPendingRequest: res.hasPendingRequest,
        followersCount: res.followersCount,
      });
    }

    const res = await socialFollowUser({
      viewerId,
      targetUserId,
      operationId,
      coreSqlOverride: coreSql,
      socialSqlOverride: socialSql,
    });

    return Response.json({
      status: res.status,
      following: res.following,
      hasPendingRequest: res.hasPendingRequest,
      followersCount: res.followersCount,
    });
  } catch (error) {
    if (error instanceof SocialOperationIdValidationError) {
      return Response.json({ error: error.message }, { status: 400 });
    }
    if (error instanceof SocialOutboxConflictError) {
      return Response.json({ error: error.message }, { status: 409 });
    }
    if (error instanceof SocialMutationError) {
      return Response.json({ error: error.message }, { status: error.statusCode });
    }
    const sanitized = sanitizeSocialErrorMessage(error);
    return Response.json({ error: sanitized }, { status: 500 });
  }
}
