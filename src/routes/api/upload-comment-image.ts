import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { withRequestAuth } from "@/lib/auth/request-auth.server";
import { isAuthorizedAdminAccount } from "@/lib/auth/admin-guard";
import { getSql, type Sql } from "@/lib/db";
import {
  buildBannedCommentResponse,
  getActiveUserBan,
} from "@/lib/moderation-bans.server";
import {
  StorageValidationError,
  StorageConfigurationError,
} from "@/lib/storage/image-storage";
import {
  cleanupOrphanCommentImageKitUpload,
  createCommentImageUploadAuth,
  uploadCommentImageBufferToImageKit,
} from "@/lib/storage/imagekit-comments.server";

type SessionResult = {
  user?: {
    id?: string | null;
    email?: string | null;
  } | null;
} | null;

export interface UploadCommentImageDeps {
  assertSameSite?: () => void;
  getSession?: (headers: Headers) => Promise<SessionResult>;
  getSql?: () => Promise<Sql>;
  getActiveBan?: typeof getActiveUserBan;
  isAdmin?: typeof isAuthorizedAdminAccount;
  createUploadAuth?: typeof createCommentImageUploadAuth;
  uploadBuffer?: typeof uploadCommentImageBufferToImageKit;
  cleanupOrphan?: typeof cleanupOrphanCommentImageKitUpload;
}

export async function handlePostUploadCommentImage(
  request: Request,
  deps: UploadCommentImageDeps = {},
): Promise<Response> {
  try {
    (deps.assertSameSite ?? assertSameSiteRequest)();

    const session = await (
      deps.getSession ?? ((headers) =>
        withRequestAuth((requestAuth) => requestAuth.api.getSession({ headers }))
      )
    )(request.headers);
    const userId = session?.user?.id?.trim();

    if (!userId) {
      return Response.json(
        { error: "Não autenticado. Faça login para enviar imagens nos comentários." },
        { status: 401 },
      );
    }

    const sql = await (deps.getSql ?? getSql)();
    const activeBan = await (deps.getActiveBan ?? getActiveUserBan)(sql, userId);
    if (activeBan) {
      return buildBannedCommentResponse(activeBan);
    }

    const contentType = request.headers.get("content-type") || "";

    // Fluxo principal: geração de assinatura temporária para upload direto no ImageKit (até 10 MB)
    if (contentType.includes("application/json")) {
      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: "JSON inválido." }, { status: 400 });
      }

      const authPayload = (deps.createUploadAuth ?? createCommentImageUploadAuth)({
        actorId: userId,
        filename: body?.filename,
        mimeType: body?.mimeType,
        sizeBytes: body?.sizeBytes,
      });

      return Response.json(
        {
          ok: true,
          provider: "imagekit-comments",
          ...authPayload,
        },
        {
          headers: {
            "Cache-Control": "no-store",
          },
        },
      );
    }

    // Fluxo alternativo: upload direto multipart/form-data para a nova conta ImageKit de comentários
    if (contentType.includes("multipart/form-data")) {
      let formData: FormData;
      try {
        formData = await request.formData();
      } catch {
        return Response.json(
          { error: "Falha ao processar corpo multipart/form-data." },
          { status: 400 },
        );
      }

      const file = formData.get("file");
      if (!file || !(file instanceof Blob)) {
        return Response.json(
          { error: "Campo 'file' obrigatório não fornecido ou inválido." },
          { status: 400 },
        );
      }

      const originalFilename = file instanceof File ? file.name : "comment-image.jpg";

      const result = await (deps.uploadBuffer ?? uploadCommentImageBufferToImageKit)({
        file,
        actorId: userId,
        filename: originalFilename,
      });

      return Response.json({
        ok: true,
        provider: "imagekit-comments",
        url: result.url,
        fileId: result.fileId,
        pathname: result.pathname,
        size: result.size,
      });
    }

    return Response.json(
      { error: "Content-Type não suportado. Esperado application/json ou multipart/form-data." },
      { status: 400 },
    );
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: 403 });
    }
    if (err instanceof StorageValidationError) {
      return Response.json({ error: err.message }, { status: err.status });
    }
    if (err instanceof StorageConfigurationError) {
      return Response.json({ error: err.message }, { status: err.status });
    }

    console.error("[api/upload-comment-image] Erro no upload de imagem de comentário:", err);
    return Response.json(
      {
        error: err instanceof Error ? err.message : "Erro interno ao processar upload.",
      },
      { status: 500 },
    );
  }
}

export async function handleDeleteUploadCommentImage(
  request: Request,
  deps: UploadCommentImageDeps = {},
): Promise<Response> {
  try {
    (deps.assertSameSite ?? assertSameSiteRequest)();

    const session = await (
      deps.getSession ?? ((headers) =>
        withRequestAuth((requestAuth) => requestAuth.api.getSession({ headers }))
      )
    )(request.headers);
    const userId = session?.user?.id?.trim();

    if (!userId) {
      return Response.json(
        { error: "Não autenticado. Faça login para gerenciar seus uploads." },
        { status: 401 },
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return Response.json({ error: "JSON inválido." }, { status: 400 });
    }

    const isAdmin = await (deps.isAdmin ?? isAuthorizedAdminAccount)({
      userId,
      email: session?.user?.email ?? null,
    });

    const result = await (deps.cleanupOrphan ?? cleanupOrphanCommentImageKitUpload)({
      actorId: userId,
      isAdmin,
      fileId: body?.fileId,
      url: body?.url,
    });

    if (result.reason === "forbidden_owner") {
      return Response.json(
        { error: "Você não tem permissão para remover este upload." },
        { status: 403 },
      );
    }

    return Response.json(result);
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json({ error: "Origem cruzada não permitida." }, { status: 403 });
    }

    console.error("[api/upload-comment-image] Erro ao limpar upload órfão:", err);
    return Response.json(
      { error: "Erro interno ao limpar upload temporário." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/upload-comment-image")({
  server: {
    handlers: {
      POST: ({ request }) => handlePostUploadCommentImage(request),
      DELETE: ({ request }) => handleDeleteUploadCommentImage(request),
    },
  },
});
