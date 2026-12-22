import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";
import {
  ANITUBE22_INVALID_URL_ERROR,
  ANITUBE22_PROVIDER,
  parseAnitube22PlayerUrl,
  parseExplicitSourceLang,
  partitionEpisodeSourcesByLang,
} from "@/lib/anitube22";
import {
  checkAndRecordEpisodeSource,
  deleteEpisodeSourceById,
  listEpisodeSources,
  probeAnitube22PlayerUrl,
  recordEpisodeSourceIndexResult,
  SourceValidationError,
  upsertEpisodeSource,
} from "@/lib/sources";
import { getHikariAdminSql } from "@/lib/hikari-admin-db.server";
import { invalidateCatalogEpisodesCacheAsync } from "@/lib/catalog-episodes.server";
import { invalidateHomePublicEpisodesCacheAsync } from "@/lib/home-episodes";
import { invalidateHomeRecentlyAddedCacheAsync } from "@/lib/home-recently-added.server";
import { invalidateServerCatalogCachesAsync } from "@/lib/api";
import { findCanonicalCatalogAnime, getAllAliasIdsForCanonical } from "@/lib/anime-identity";

const MAX_EPISODE_SOURCES_BODY_BYTES = 16 * 1024;

export interface EpisodeSourcesRouteDeps {
  assertSameSite?: () => void;
  requireAdmin?: (request: Request) => Promise<string>;
  listSources?: typeof listEpisodeSources;
  checkAndRecordSource?: typeof checkAndRecordEpisodeSource;
  probePlayerUrl?: typeof probeAnitube22PlayerUrl;
  recordIndexResult?: typeof recordEpisodeSourceIndexResult;
  upsertSource?: typeof upsertEpisodeSource;
  deleteSourceById?: typeof deleteEpisodeSourceById;
  lookupEpisodeIdForSource?: (sourceId: string) => Promise<string | null>;
  invalidateCaches?: (
    episodeId?: string | null,
    explicitAnimeId?: string | null,
  ) => Promise<void>;
}

async function invalidateCachesForEpisodeSource(
  episodeId?: string | null,
  explicitAnimeId?: string | null,
): Promise<void> {
  try {
    const sql = await getHikariAdminSql();
    let resolvedAnimeId = explicitAnimeId?.trim() || "";
    if (!resolvedAnimeId && episodeId?.trim()) {
      const epRows = await sql.query<{ animeId: string }>(
        `SELECT "animeId" FROM "catalog_episode" WHERE "id" = $1 LIMIT 1;`,
        [episodeId.trim()],
      );
      resolvedAnimeId = epRows[0]?.animeId?.trim() || "";
    }

    if (resolvedAnimeId) {
      const lookup = await findCanonicalCatalogAnime(
        sql,
        { id: resolvedAnimeId },
        { includeUserSnapshotFallback: false },
      );
      const matched = lookup.row;
      const canonicalId = lookup.canonicalId || resolvedAnimeId;
      const aliases = await getAllAliasIdsForCanonical(sql, canonicalId);
      const allIds = Array.from(
        new Set([
          resolvedAnimeId,
          canonicalId,
          matched?.id,
          ...aliases,
          matched?.anilistId ? String(matched.anilistId) : undefined,
          matched?.malId ? `mal-${matched.malId}` : undefined,
          matched?.kitsuId ? `kitsu-${matched.kitsuId}` : undefined,
        ].filter((v): v is string => Boolean(v))),
      );

      await invalidateCatalogEpisodesCacheAsync(...allIds);
      await invalidateHomePublicEpisodesCacheAsync();
      await invalidateHomeRecentlyAddedCacheAsync();
      await invalidateServerCatalogCachesAsync(canonicalId, {
        anilistId: matched?.anilistId,
        malId: matched?.malId,
        kitsuId: matched?.kitsuId,
        extraIds: allIds,
      });
      return;
    }

    await invalidateHomePublicEpisodesCacheAsync();
    await invalidateHomeRecentlyAddedCacheAsync();
  } catch (err) {
    console.warn("[api/episode-sources] Falha ao invalidar cache após alteração de fonte:", err);
  }
}

async function defaultLookupEpisodeIdForSource(sourceId: string): Promise<string | null> {
  try {
    const sql = await getHikariAdminSql();
    const existing = await sql.query<{ episode_id: string }>(
      `SELECT "episode_id" FROM "episode_sources" WHERE "id" = $1 LIMIT 1;`,
      [sourceId.trim()],
    );
    return existing[0]?.episode_id ?? null;
  } catch {
    return null;
  }
}

const uuidSchema = z.string().trim().uuid("sourceId inválido.");

const checkSchema = z
  .object({
    action: z.literal("check"),
    sourceId: uuidSchema.optional(),
    playerUrl: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => parseAnitube22PlayerUrl(value) !== null, {
        message: ANITUBE22_INVALID_URL_ERROR,
      })
      .optional(),
    clientOffline: z.boolean().optional(),
  })
  .strict()
  .refine((data) => Boolean(data.sourceId || data.playerUrl), {
    message: "sourceId ou playerUrl é obrigatório.",
  });

const reportSchema = z
  .object({
    action: z.literal("report"),
    sourceId: uuidSchema,
    httpStatus: z.number().int().min(100).max(599).optional().nullable(),
    clientNetworkError: z.boolean().optional(),
  })
  .strict();

const upsertSchema = z
  .object({
    action: z.literal("upsert"),
    episodeId: z.string().trim().min(1, "episodeId é obrigatório.").max(128),
    animeId: z.string().trim().max(128).optional().nullable(),
    provider: z.literal(ANITUBE22_PROVIDER).optional().default(ANITUBE22_PROVIDER),
    externalId: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => parseAnitube22PlayerUrl(value) !== null, {
        message: ANITUBE22_INVALID_URL_ERROR,
      }),
    lang: z.enum(["sub", "dub"], {
      message: "Selecione o idioma da fonte (legendado ou dublado).",
    }),
    quality: z.string().trim().max(32).optional().nullable(),
    priority: z.number().int().min(0).max(1000).optional().default(0),
  })
  .strict();

const deleteSchema = z
  .object({
    action: z.literal("delete"),
    sourceId: uuidSchema,
    animeId: z.string().trim().max(128).optional().nullable(),
  })
  .strict();

const postSchema = z.discriminatedUnion("action", [
  checkSchema,
  reportSchema,
  upsertSchema,
  deleteSchema,
]);

export async function handleGetEpisodeSources(
  { request }: { request: Request },
  deps?: EpisodeSourcesRouteDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    await (deps?.requireAdmin ?? requireAdminUser)(request);

    const url = new URL(request.url);
    const episodeId = (url.searchParams.get("episodeId") || "").trim();
    if (!episodeId || episodeId.length > 128) {
      return Response.json(
        { ok: false, error: "episodeId inválido ou ausente." },
        { status: 400 },
      );
    }

    const rawLang = url.searchParams.get("lang");
    let lang: "sub" | "dub" | undefined;
    if (rawLang !== null && rawLang.trim() !== "") {
      if (rawLang.trim().length > 32) {
        return Response.json(
          { ok: false, error: "Parâmetro lang inválido." },
          { status: 400 },
        );
      }
      const parsedLang = parseExplicitSourceLang(rawLang);
      if (!parsedLang) {
        return Response.json(
          { ok: false, error: "Parâmetro lang inválido." },
          { status: 400 },
        );
      }
      lang = parsedLang;
    }

    const includeBroken = url.searchParams.get("includeBroken") === "1";

    const listSources = deps?.listSources ?? listEpisodeSources;
    const allSources = await listSources(episodeId, {
      includeBroken,
      lang,
      catalogAdmin: true,
    });
    const { sub, dub } = partitionEpisodeSourcesByLang(allSources);

    return Response.json({
      ok: true,
      episodeId,
      sub,
      dub,
      sources: allSources,
    });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { ok: false, error: "Origem cruzada não permitida." },
        { status: err.status },
      );
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ ok: false, error: err.message }, { status: err.status });
    }
    console.error("[api/episode-sources] Erro ao listar fontes:", err);
    return Response.json(
      { ok: false, error: "Erro ao consultar fontes do episódio." },
      { status: 500 },
    );
  }
}

export async function handlePostEpisodeSources(
  { request }: { request: Request },
  deps?: EpisodeSourcesRouteDeps,
): Promise<Response> {
  try {
    (deps?.assertSameSite ?? assertSameSiteRequest)();
    await (deps?.requireAdmin ?? requireAdminUser)(request);

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_EPISODE_SOURCES_BODY_BYTES) {
        return Response.json(
          { ok: false, error: "Payload excede o limite permitido." },
          { status: 413 },
        );
      }
    }

    let rawText: string;
    try {
      rawText = await request.text();
    } catch {
      return Response.json({ ok: false, error: "JSON inválido." }, { status: 400 });
    }

    if (new TextEncoder().encode(rawText).byteLength > MAX_EPISODE_SOURCES_BODY_BYTES) {
      return Response.json(
        { ok: false, error: "Payload excede o limite permitido." },
        { status: 413 },
      );
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(rawText);
    } catch {
      return Response.json({ ok: false, error: "JSON inválido." }, { status: 400 });
    }

    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return Response.json({ ok: false, error: "Requisição inválida." }, { status: 400 });
    }

    const parsed = postSchema.safeParse(rawBody);
    if (!parsed.success) {
      return Response.json(
        {
          ok: false,
          error: parsed.error.issues[0]?.message || "Requisição inválida.",
        },
        { status: 400 },
      );
    }

    const payload = parsed.data;

    if (payload.action === "check") {
      if (payload.sourceId) {
        const checkSource = deps?.checkAndRecordSource ?? checkAndRecordEpisodeSource;
        const result = await checkSource(payload.sourceId, {
          clientOffline: payload.clientOffline,
        });
        return Response.json(result);
      }
      const probeUrl = deps?.probePlayerUrl ?? probeAnitube22PlayerUrl;
      const result = await probeUrl(payload.playerUrl || "", {
        clientOffline: payload.clientOffline,
      });
      return Response.json(result);
    }

    if (payload.action === "report") {
      const recordResult = deps?.recordIndexResult ?? recordEpisodeSourceIndexResult;
      const result = await recordResult({
        sourceId: payload.sourceId,
        httpStatus: payload.httpStatus,
        clientNetworkError: payload.clientNetworkError,
      });
      return Response.json({ ok: true, ...result });
    }

    if (payload.action === "upsert") {
      const upsertSource = deps?.upsertSource ?? upsertEpisodeSource;
      const source = await upsertSource({
        episodeId: payload.episodeId,
        provider: payload.provider,
        externalId: payload.externalId,
        lang: payload.lang,
        quality: payload.quality ?? null,
        priority: payload.priority,
      });
      if (!source) {
        return Response.json(
          { ok: false, error: "Identificador externo da fonte inválido." },
          { status: 400 },
        );
      }
      const invalidate = deps?.invalidateCaches ?? invalidateCachesForEpisodeSource;
      await invalidate(payload.episodeId, payload.animeId);
      return Response.json({ ok: true, source });
    }

    if (payload.action === "delete") {
      const lookupEp = deps?.lookupEpisodeIdForSource ?? defaultLookupEpisodeIdForSource;
      const lookupEpisodeId = await lookupEp(payload.sourceId);
      const deleteSource = deps?.deleteSourceById ?? deleteEpisodeSourceById;
      const deleted = await deleteSource(payload.sourceId);
      if (deleted) {
        const invalidate = deps?.invalidateCaches ?? invalidateCachesForEpisodeSource;
        await invalidate(lookupEpisodeId, payload.animeId);
      }
      return Response.json({ ok: true, deleted });
    }

    return Response.json({ ok: false, error: "Ação não suportada." }, { status: 400 });
  } catch (err) {
    if (err instanceof CrossSiteRequestError) {
      return Response.json(
        { ok: false, error: "Origem cruzada não permitida." },
        { status: err.status },
      );
    }
    if (err instanceof AdminGuardError) {
      return Response.json({ ok: false, error: err.message }, { status: err.status });
    }
    if (err instanceof SourceValidationError) {
      return Response.json({ ok: false, error: err.message }, { status: err.statusCode });
    }
    console.error("[api/episode-sources] Erro:", err);
    return Response.json(
      { ok: false, error: "Erro interno ao gerenciar fontes do episódio." },
      { status: 500 },
    );
  }
}

export const Route = createFileRoute("/api/episode-sources")({
  server: {
    handlers: {
      GET: ({ request }) => handleGetEpisodeSources({ request }),
      POST: ({ request }) => handlePostEpisodeSources({ request }),
    },
  },
});
