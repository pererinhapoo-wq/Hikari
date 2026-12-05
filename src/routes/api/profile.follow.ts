import { createFileRoute } from "@tanstack/react-router";
import { getSql } from "@/lib/db";
import { getSocialSql } from "@/lib/social-db";
import { resolveApiUser } from "@/lib/auth/api-session";
import {
  buildAdaptiveGateErrorResponse,
  evaluateAdaptiveGate,
} from "@/lib/security/adaptive-gate.server";
import {
  socialFollowUser,
  socialUnfollowUser,
  socialCancelFollowRequest,
} from "@/lib/social-mutations";
import { socialIsFollowing } from "@/lib/social-queries";

export const Route = createFileRoute("/api/profile/follow")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const gate = await evaluateAdaptiveGate({
            request,
            scope: "comments_write",
          });
          if (gate.status !== "allow") {
            return buildAdaptiveGateErrorResponse(gate);
          }

          const sql = await getSql();
          const apiUser = await resolveApiUser(request, sql);

          if (!apiUser?.id) {
            return Response.json(
              { error: "É necessário estar autenticado para seguir usuários." },
              { status: 401 },
            );
          }

          let body: any;
          try {
            body = await request.json();
          } catch {
            return Response.json(
              { error: "Formato de dados inválido (esperado JSON)." },
              { status: 400 },
            );
          }

          const targetUserId =
            typeof body?.targetUserId === "string" ? body.targetUserId.trim() : "";
          const action =
            typeof body?.action === "string" ? body.action.trim().toLowerCase() : "";

          if (!targetUserId) {
            return Response.json(
              { error: "O campo 'targetUserId' é obrigatório." },
              { status: 400 },
            );
          }

          const viewerId = apiUser.id;

          if (viewerId === targetUserId) {
            return Response.json(
              { error: "Você não pode seguir a si próprio." },
              { status: 400 },
            );
          }

          // Ação explícita de cancelar solicitação
          if (action === "cancel_request") {
            const res = await socialCancelFollowRequest({
              viewerId,
              targetUserId,
            });
            return Response.json({
              status: res.status,
              following: res.following,
              hasPendingRequest: res.hasPendingRequest,
              followersCount: res.followersCount,
            });
          }

          // Ação explícita de unfollow
          if (action === "unfollow") {
            const res = await socialUnfollowUser({
              viewerId,
              targetUserId,
            });
            return Response.json({
              status: res.status,
              following: res.following,
              hasPendingRequest: res.hasPendingRequest,
              followersCount: res.followersCount,
            });
          }

          // Verificar no SOCIAL se já segue (comportamento de toggle do botão Seguir)
          const socialSql = await getSocialSql();
          const isCurrentlyFollowing = await socialIsFollowing(
            socialSql,
            viewerId,
            targetUserId,
          );

          if (isCurrentlyFollowing) {
            const res = await socialUnfollowUser({
              viewerId,
              targetUserId,
            });
            return Response.json({
              status: res.status,
              following: res.following,
              hasPendingRequest: res.hasPendingRequest,
              followersCount: res.followersCount,
            });
          }

          // Novo acompanhamento / solicitação
          const res = await socialFollowUser({
            viewerId,
            targetUserId,
          });

          return Response.json({
            status: res.status,
            following: res.following,
            hasPendingRequest: res.hasPendingRequest,
            followersCount: res.followersCount,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : "Erro interno ao processar seguimento.";
          return Response.json({ error: message }, { status: 500 });
        }
      },
    },
  },
});
