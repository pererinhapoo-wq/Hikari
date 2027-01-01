import { createFileRoute } from "@tanstack/react-router";
import { verifyAdminRequest } from "@/lib/auth/admin.server";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { executeTursoEpisodesQuery, getTursoEpisodesConfigStatus, sanitizeTursoCatalogErrorMessage } from "@/lib/turso-catalog";

const HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
  "X-Content-Type-Options": "nosniff",
} as const;

function json(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { ...HEADERS, "Content-Type": "text/html; charset=utf-8" },
  });
}

async function handleGet(request: Request): Promise<Response> {
  try {
    await verifyAdminRequest(request);
  } catch {
    return html("<!doctype html><meta charset=utf-8><title>Acesso negado</title><p>Acesso administrativo não autorizado. Entre no Hikari Admin e tente novamente.</p>", 403);
  }

  return html(`<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Migration de thumbnails — Hikari</title>
<style>body{font:16px system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 18px;background:#111;color:#eee}main{border:1px solid #393244;border-radius:14px;padding:22px;background:#19151f}h1{font-size:22px;margin-top:0}p{line-height:1.55;color:#ccc}button{width:100%;padding:15px;border:0;border-radius:10px;background:#8b5cf6;color:white;font-weight:700;font-size:16px}small{display:block;margin-top:16px;color:#aaa}</style></head>
<body><main><h1>Adicionar thumbnails aos episódios</h1><p>Aplica somente a migration 0004 no banco <strong>hikari-episodes</strong>, adicionando a coluna <strong>thumbnail</strong> se ainda não existir.</p><p>Nenhum episódio será apagado, recriado ou atualizado.</p><form method="post"><button type="submit">Aplicar migration</button></form><small>Disponível somente para Admin autenticado.</small></main></body></html>`);
}

async function handlePost(request: Request): Promise<Response> {
  try {
    assertSameSiteRequest();
    await verifyAdminRequest(request);
  } catch (error) {
    if (error instanceof CrossSiteRequestError) {
      return json({ ok: false, error: "Origem cruzada não permitida." }, error.status);
    }
    const status = error && typeof error === "object" && "status" in error && typeof (error as { status?: unknown }).status === "number"
      ? (error as { status: number }).status : 403;
    return json({ ok: false, error: "Acesso administrativo não autorizado." }, status);
  }

  let stage = "verificar_configuracao";
  try {
    const config = getTursoEpisodesConfigStatus();
    if (!config.configured) {
      return json({ ok: false, errorCode: "TURSO_EPISODES_NOT_CONFIGURED", stage, configReason: config.reason, error: "As variáveis exclusivas do hikari-episodes não estão configuradas corretamente." }, 503);
    }

    stage = "criar_tabela_de_migrations";
    await executeTursoEpisodesQuery(`CREATE TABLE IF NOT EXISTS "_turso_migrations" (
      "version" INTEGER NOT NULL PRIMARY KEY,
      "name" TEXT NOT NULL,
      "applied_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )`, [], { timeoutMs: 20_000 });

    stage = "consultar_versao_4";
    const migrationName = "0004_turso_episodes_thumbnail";
    const recorded = await executeTursoEpisodesQuery(
      'SELECT "name" FROM "_turso_migrations" WHERE "version" = 4 LIMIT 1',
      [], { timeoutMs: 20_000 },
    );
    const recordedName = recorded.rows[0]?.name;
    if (recordedName && recordedName !== migrationName) {
      return json({ ok: false, errorCode: "MIGRATION_VERSION_CONFLICT", message: "A versão 4 já está registrada com outro nome. Nenhuma alteração foi feita." }, 409);
    }

    stage = "verificar_tabela_de_episodios";
    const columns = await executeTursoEpisodesQuery('PRAGMA table_info("catalog_episode")', [], { timeoutMs: 20_000 });
    if (columns.rows.length === 0) {
      return json({ ok: false, errorCode: "EPISODE_TABLE_MISSING", message: 'A tabela "catalog_episode" não existe no hikari-episodes. Nenhuma alteração foi feita.' }, 409);
    }
    const hasThumbnail = columns.rows.some((row) => row.name === "thumbnail");
    if (!hasThumbnail) {
      stage = "adicionar_coluna_thumbnail";
      await executeTursoEpisodesQuery('ALTER TABLE "catalog_episode" ADD COLUMN "thumbnail" TEXT', [], { timeoutMs: 20_000 });
    }

    stage = "registrar_migration";
    await executeTursoEpisodesQuery(
      'INSERT OR IGNORE INTO "_turso_migrations" ("version", "name") VALUES (4, ?)',
      [migrationName], { timeoutMs: 20_000 },
    );

    stage = "validar_resultado";
    const verifiedColumns = await executeTursoEpisodesQuery('PRAGMA table_info("catalog_episode")', [], { timeoutMs: 20_000 });
    const verifiedMigration = await executeTursoEpisodesQuery(
      'SELECT "version", "name" FROM "_turso_migrations" WHERE "version" = 4 LIMIT 1',
      [], { timeoutMs: 20_000 },
    );
    const columnReady = verifiedColumns.rows.some((row) => row.name === "thumbnail");
    const migrationReady = Number(verifiedMigration.rows[0]?.version) === 4 && verifiedMigration.rows[0]?.name === migrationName;
    const ok = columnReady && migrationReady;

    return json({
      ok,
      database: "hikari-episodes",
      columnThumbnail: columnReady,
      migrationVersion: verifiedMigration.rows[0]?.version ?? null,
      migrationName: verifiedMigration.rows[0]?.name ?? null,
      message: ok ? "Migration 0004 aplicada e validada. Os episódios existentes foram preservados." : "A validação final não confirmou todos os itens.",
      checkedAt: new Date().toISOString(),
    }, ok ? 200 : 503);
  } catch (error) {
    const diagnostic = sanitizeTursoCatalogErrorMessage(error);
    return json({
      ok: false,
      errorCode: "TURSO_EPISODES_MIGRATION_FAILED",
      stage,
      diagnosticCode: diagnostic.code ?? (error instanceof Error ? error.name : "UNKNOWN_ERROR"),
      diagnosticStatus: diagnostic.status ?? null,
      diagnosticMessage: diagnostic.errorMessage.slice(0, 240),
      error: "Falha ao aplicar ou validar a migration. A mensagem foi sanitizada para não expor URL ou token.",
    }, 503);
  }
}

export const Route = createFileRoute("/api/admin/turso-episodes-thumbnail-migrate")({
  server: {
    handlers: {
      GET: async ({ request }) => handleGet(request),
      POST: async ({ request }) => handlePost(request),
    },
  },
});
