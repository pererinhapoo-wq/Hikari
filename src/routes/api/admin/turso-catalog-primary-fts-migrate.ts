import { createFileRoute } from "@tanstack/react-router";
import { verifyAdminRequest } from "@/lib/auth/admin.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import {
  ensureTursoCatalogSchema,
  inspectTursoCatalogSchema,
} from "@/lib/turso-schema.server";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function jsonNoStore(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

function htmlNoStore(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      ...NO_STORE_HEADERS,
      "Content-Type": "text/html; charset=utf-8",
    },
  });
}

async function handleGet(request: Request): Promise<Response> {
  try {
    await verifyAdminRequest(request);
  } catch {
    return htmlNoStore(
      "<!doctype html><meta charset=utf-8><title>Acesso negado</title><p>Acesso administrativo não autorizado. Entre no Hikari Admin e tente novamente.</p>",
      403,
    );
  }

  return htmlNoStore(`<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>Reparo FTS5 — Hikari</title>
  <style>
    body{font:16px system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 18px;background:#111;color:#eee}
    main{border:1px solid #393244;border-radius:14px;padding:22px;background:#19151f}
    h1{font-size:22px;margin-top:0}p{line-height:1.55;color:#ccc}
    button{width:100%;padding:15px;border:0;border-radius:10px;background:#8b5cf6;color:white;font-weight:700;font-size:16px}
    small{display:block;margin-top:16px;color:#aaa}
  </style>
</head>
<body>
  <main>
    <h1>Reparo da busca do catálogo</h1>
    <p>Este procedimento aplica somente as migrações FTS5 4 e 5 no banco <strong>hikari-catalog</strong>.</p>
    <p>A migração legada 6 e os registros dos animes serão preservados. O preenchimento do índice (backfill) não será executado.</p>
    <form method="post">
      <button type="submit">Executar migrações 4 e 5</button>
    </form>
    <small>Disponível somente para Admin autenticado.</small>
  </main>
</body>
</html>`);
}

async function handlePost(request: Request): Promise<Response> {
  try {
    assertSameSiteRequest();
    await verifyAdminRequest(request);
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return jsonNoStore(
        { ok: false, error: "Origem cruzada não permitida." },
        error.status,
      );
    }
    const status =
      error &&
      typeof error === "object" &&
      "status" in error &&
      typeof (error as { status?: unknown }).status === "number"
        ? (error as { status: number }).status
        : 403;
    return jsonNoStore(
      { ok: false, error: "Acesso administrativo não autorizado." },
      status,
    );
  }

  try {
    // Aplica exclusivamente as migrations FTS5 v4 e v5 no banco principal.
    // A versão legada v6 e os registros do catálogo não são alterados.
    const migration = await ensureTursoCatalogSchema({
      catalogPrimary: true,
      maxVersion: 5,
      timeoutMs: 20_000,
    });

    const schema = await inspectTursoCatalogSchema({
      catalogPrimary: true,
      timeoutMs: 20_000,
    });

    const ok =
      schema.schemaValid &&
      schema.missingSearchTables.length === 0 &&
      schema.missingTriggers.length === 0;

    return jsonNoStore(
      {
        ok,
        appliedVersions: migration.appliedVersions,
        currentVersion: schema.currentVersion,
        expectedVersion: schema.expectedVersion,
        missingSearchTables: schema.missingSearchTables,
        missingTriggers: schema.missingTriggers,
        pendingMigrations: schema.pendingMigrations.map(({ version, name }) => ({
          version,
          name,
        })),
        message: ok
          ? "Migrações FTS5 aplicadas e schema validado."
          : "Migrações executadas, mas o schema ainda apresenta pendências.",
        checkedAt: new Date().toISOString(),
      },
      ok ? 200 : 503,
    );
  } catch {
    return jsonNoStore(
      {
        ok: false,
        errorCode: "TURSO_MIGRATION_FAILED",
        error:
          "Não foi possível aplicar as migrações FTS5 no hikari-catalog. Nenhum detalhe de conexão foi exposto.",
      },
      503,
    );
  }
}

export const Route = createFileRoute(
  "/api/admin/turso-catalog-primary-fts-migrate",
)({
  server: {
    handlers: {
      GET: async ({ request }) => handleGet(request),
      POST: async ({ request }) => handlePost(request),
    },
  },
});
