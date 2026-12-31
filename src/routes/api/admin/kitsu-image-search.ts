import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";

export const Route = createFileRoute("/api/admin/kitsu-image-search")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          await requireAdminUser(request);
          return Response.json(
            { error: "A busca de imagens do Kitsu foi desativada no Hikari." },
            { status: 410 },
          );
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/kitsu-image-search] Erro:", err);
          return Response.json({ error: "Erro interno." }, { status: 500 });
        }
      },
    },
  },
});
