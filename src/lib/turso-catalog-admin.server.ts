import type { Client } from "@libsql/client/web";
import type { Anime, SlimAnime } from "@/lib/types";
import { normalizeIdentityTitle } from "@/lib/anime-identity";
import {
  executeTursoCatalogPrimaryQuery,
  getTursoCatalogPrimaryClient,
} from "@/lib/turso-catalog";
import { verifyTursoCatalogPrimaryReadiness } from "@/lib/turso-catalog-config";
import type { AdminCatalogAnimeUpsertInput } from "@/lib/catalog-admin-ops.server";

export interface TursoAdminCatalogOptions {
  clientOverride?: Client | null;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseGenres(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function mapTursoAnimeRow(row: Record<string, unknown>): SlimAnime {
  const id = String(row.id ?? "");
  const title = String(row.title ?? "");
  const titleRomaji = String(row.titleRomaji ?? title);
  const titleEnglish = String(row.titleEnglish ?? "");
  const titleNative = String(row.titleNative ?? "");
  const updatedAt = row.updatedAt === null || row.updatedAt === undefined
    ? undefined
    : String(row.updatedAt);
  const parsedUpdatedAt = updatedAt ? Date.parse(updatedAt) : Number.NaN;

  return {
    id,
    serverCatalogId: id,
    anilistId: toNullableNumber(row.anilistId) ?? undefined,
    malId: toNullableNumber(row.malId) ?? undefined,
    kitsuId: toNullableNumber(row.kitsuId) ?? undefined,
    titles: {
      romaji: titleRomaji,
      english: titleEnglish,
      native: titleNative,
    },
    cover: String(row.cover ?? ""),
    banner: String(row.banner ?? ""),
    synopsis: String(row.synopsis ?? ""),
    score: toNullableNumber(row.score),
    popularity: toNullableNumber(row.popularity),
    genres: parseGenres(row.genres),
    format: String(row.format ?? ""),
    status: String(row.status ?? ""),
    episodesCount: toNullableNumber(row.episodesCount),
    season: row.season === null || row.season === undefined ? null : String(row.season),
    year: toNullableNumber(row.year),
    trailerId: row.trailerId === null || row.trailerId === undefined ? null : String(row.trailerId),
    countryOfOrigin: row.country_of_origin === null || row.country_of_origin === undefined
      ? null
      : String(row.country_of_origin),
    duplicateOfId: row.duplicate_of_id === null || row.duplicate_of_id === undefined
      ? null
      : String(row.duplicate_of_id),
    hidden: Number(row.hidden ?? 0) === 1,
    isAdult: Number(row.hidden ?? 0) === 1,
    source: "turso",
    ...(Number.isFinite(parsedUpdatedAt) ? { catalogUpdatedAt: parsedUpdatedAt } : {}),
  };
}

async function assertPrimaryCatalogReady(options?: TursoAdminCatalogOptions): Promise<void> {
  const readiness = await verifyTursoCatalogPrimaryReadiness({
    clientOverride: options?.clientOverride,
  });
  if (!readiness.ready) {
    throw new Error(
      readiness.errorMessage ||
        "O schema do hikari-catalog não está pronto. Nenhum dado foi gravado.",
    );
  }
}

function toAdminAnime(row: Record<string, unknown>): Anime {
  const slim = mapTursoAnimeRow(row);
  return {
    ...slim,
    studios: [],
    recommendations: [],
    seasons: [],
    source: "turso",
  };
}

/**
 * Persiste somente metadados de um anime Kitsu no banco proprietário hikari-catalog.
 * Não grava temporadas, episódios, fontes de reprodução ou dados do HIKARI ADMIN.
 */
export async function saveKitsuAnimeMetadataToTurso(
  data: AdminCatalogAnimeUpsertInput,
  options?: TursoAdminCatalogOptions,
): Promise<{
  animeId: string;
  cover: string | null;
  banner: string | null;
  updatedAt: number;
  reusedOriginalId: boolean;
}> {
  const kitsuId = Number(data.kitsuId);
  if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0) {
    throw new Error("A importação direta para hikari-catalog exige um kitsuId válido.");
  }

  await assertPrimaryCatalogReady(options);
  const client = options?.clientOverride ?? getTursoCatalogPrimaryClient();
  if (!client) throw new Error("Conexão com hikari-catalog não configurada.");

  const preferredId =
    data.id.startsWith("kitsu-") && data.id === `kitsu-${kitsuId}`
      ? data.id
      : `kitsu-${kitsuId}`;

  const matches = await executeTursoCatalogPrimaryQuery(
    `SELECT DISTINCT a."id"
     FROM "catalog_anime" a
     LEFT JOIN "catalog_anime_id_alias" ia ON ia."current_id" = a."id"
     WHERE a."id" = ?
        OR a."kitsuId" = ?
        OR (? IS NOT NULL AND a."anilistId" = ?)
        OR (? IS NOT NULL AND a."malId" = ?)
        OR ia."old_id" = ?
     LIMIT 3`,
    [
      preferredId,
      kitsuId,
      data.anilistId ?? null,
      data.anilistId ?? null,
      data.malId ?? null,
      data.malId ?? null,
      String(kitsuId),
    ],
    { clientOverride: client },
  );

  const matchedIds = Array.from(
    new Set(matches.rows.map((row) => String((row as Record<string, unknown>).id ?? "")).filter(Boolean)),
  );
  if (matchedIds.length > 1) {
    throw new Error(
      "Os IDs externos do Kitsu correspondem a mais de um anime no hikari-catalog. Nenhuma alteração foi feita.",
    );
  }
  const animeId = matchedIds[0] ?? preferredId;

  const title =
    data.title?.trim() ||
    data.titleRomaji?.trim() ||
    data.titleEnglish?.trim() ||
    data.titleNative?.trim() ||
    `Anime ${kitsuId}`;
  const titleRomaji = data.titleRomaji?.trim() || null;
  const titleEnglish = data.titleEnglish?.trim() || null;
  const titleNative = data.titleNative?.trim() || null;
  const aliasValues = Array.from(
    new Set([title, titleRomaji, titleEnglish, titleNative].filter(
      (value): value is string => Boolean(value?.trim()),
    )),
  );
  const aliases = aliasValues.map((alias) => ({
    alias,
    aliasNorm: normalizeIdentityTitle(alias),
  })).filter((item) => item.aliasNorm);
  const titleNorm = normalizeIdentityTitle(title);
  const searchBlob = Array.from(
    new Set([...aliasValues, ...(data.genres ?? [])].map((value) => value.trim()).filter(Boolean)),
  ).join(" ");
  const genres = JSON.stringify(
    (data.genres ?? []).map((genre) => genre.trim()).filter(Boolean),
  );
  const now = new Date().toISOString();
  const cover = data.cover?.trim() || null;
  const banner = data.banner?.trim() || null;
  const duplicateOfId = data.duplicateOfId?.trim() || null;
  const countryOfOrigin = data.countryOfOrigin?.trim().toUpperCase() || null;

  const tx = await client.transaction("write");
  try {
    await tx.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "anilistId", "malId", "kitsuId",
        "titleRomaji", "titleEnglish", "titleNative",
        "cover", "banner", "synopsis", "format", "status",
        "episodesCount", "year", "season", "genres", "trailerId",
        "title_norm", "search_blob", "hidden", "score",
        "archived_at", "country_of_origin", "duplicate_of_id", "updatedAt"
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, NULL, ?, ?, ?
      )
      ON CONFLICT("id") DO UPDATE SET
        "title" = excluded."title",
        "anilistId" = excluded."anilistId",
        "malId" = excluded."malId",
        "kitsuId" = excluded."kitsuId",
        "titleRomaji" = excluded."titleRomaji",
        "titleEnglish" = excluded."titleEnglish",
        "titleNative" = excluded."titleNative",
        "cover" = excluded."cover",
        "banner" = excluded."banner",
        "synopsis" = excluded."synopsis",
        "format" = excluded."format",
        "status" = excluded."status",
        "episodesCount" = excluded."episodesCount",
        "year" = excluded."year",
        "season" = excluded."season",
        "genres" = excluded."genres",
        "trailerId" = excluded."trailerId",
        "title_norm" = excluded."title_norm",
        "search_blob" = excluded."search_blob",
        "hidden" = excluded."hidden",
        "score" = excluded."score",
        "archived_at" = NULL,
        "country_of_origin" = excluded."country_of_origin",
        "duplicate_of_id" = excluded."duplicate_of_id",
        "updatedAt" = excluded."updatedAt"`,
      args: [
        animeId,
        title,
        data.anilistId ?? null,
        data.malId ?? null,
        kitsuId,
        titleRomaji,
        titleEnglish,
        titleNative,
        cover,
        banner,
        data.synopsis?.trim() || null,
        data.format?.trim() || null,
        data.status?.trim() || null,
        data.episodesCount ?? null,
        data.year ?? null,
        data.season?.trim() || null,
        genres,
        data.trailerId?.trim() || null,
        titleNorm,
        searchBlob,
        data.hidden ? 1 : 0,
        data.score ?? null,
        countryOfOrigin,
        duplicateOfId,
        now,
      ],
    });

    const identityAliasIds = Array.from(new Set([
      String(kitsuId),
      data.id.trim(),
    ])).filter((aliasId) =>
      aliasId &&
      aliasId !== animeId &&
      aliasId.toLowerCase() !== "new" &&
      !aliasId.toLowerCase().startsWith("temp-")
    );
    for (const aliasId of identityAliasIds) {
      await tx.execute({
        sql: `INSERT INTO "catalog_anime_id_alias" (
          "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
          "title_norm", "format", "year", "is_dubbed", "archived_at", "updated_at"
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
        ON CONFLICT("old_id") DO UPDATE SET
          "current_id" = excluded."current_id",
          "anilist_id" = excluded."anilist_id",
          "mal_id" = excluded."mal_id",
          "kitsu_id" = excluded."kitsu_id",
          "title_norm" = excluded."title_norm",
          "format" = excluded."format",
          "year" = excluded."year",
          "archived_at" = NULL,
          "updated_at" = excluded."updated_at"`,
        args: [
          aliasId,
          animeId,
          data.anilistId ?? null,
          data.malId ?? null,
          kitsuId,
          titleNorm,
          data.format?.trim() || null,
          data.year ?? null,
          now,
        ],
      });
    }

    await tx.execute({
      sql: `DELETE FROM "anime_alias" WHERE "anime_id" = ?`,
      args: [animeId],
    });
    for (const alias of aliases) {
      await tx.execute({
        sql: `INSERT INTO "anime_alias" ("anime_id", "alias", "alias_norm")
              VALUES (?, ?, ?)
              ON CONFLICT("anime_id", "alias_norm") DO UPDATE SET "alias" = excluded."alias"`,
        args: [animeId, alias.alias, alias.aliasNorm],
      });
    }
    await tx.commit();
  } catch (error) {
    try { await tx.rollback(); } catch { /* preserve original error */ }
    throw error;
  }

  return {
    animeId,
    cover,
    banner,
    updatedAt: Date.parse(now),
    reusedOriginalId: matchedIds.length > 0 && matchedIds[0] !== preferredId,
  };
}

/**
 * Arquiva logicamente um anime cadastrado diretamente no hikari-catalog.
 * Mantém a linha e os metadados de identidade para permitir recuperação posterior.
 */
export async function archiveTursoKitsuAnime(
  rawId: string,
  options?: TursoAdminCatalogOptions,
): Promise<{ found: boolean; animeId: string }> {
  const requestedId = rawId.trim();
  const kitsuMatch = /^kitsu-(\d+)$/.exec(requestedId);
  const isLocalId = /^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedId);
  if (!kitsuMatch && !isLocalId) {
    return { found: false, animeId: requestedId };
  }
  const parsedKitsuId = kitsuMatch ? Number(kitsuMatch[1]) : null;
  if (parsedKitsuId !== null && (!Number.isSafeInteger(parsedKitsuId) || parsedKitsuId <= 0)) {
    return { found: false, animeId: requestedId };
  }

  await assertPrimaryCatalogReady(options);
  const client = options?.clientOverride ?? getTursoCatalogPrimaryClient();
  if (!client) throw new Error("Conexão com hikari-catalog não configurada.");

  const tx = await client.transaction("write");
  try {
    // A importação pode reutilizar um ID canônico antigo. Por isso, kitsu-123
    // é uma identidade externa, não necessariamente o ID físico da linha.
    const selected = await tx.execute({
      sql: `SELECT DISTINCT a."id", a."anilistId", a."malId",
                   COALESCE(a."kitsuId", (
                     SELECT ia."kitsu_id" FROM "catalog_anime_id_alias" ia
                     WHERE ia."current_id" = a."id" AND ia."kitsu_id" IS NOT NULL
                     ORDER BY ia."updated_at" DESC LIMIT 1
                   )) AS "resolved_kitsu_id",
                   a."title_norm", a."format", a."year", a."episode_history"
            FROM "catalog_anime" a
            WHERE a."archived_at" IS NULL
              AND (
                a."id" = ?
                OR (? IS NOT NULL AND a."kitsuId" = ?)
                OR EXISTS (
                  SELECT 1
                  FROM "catalog_anime_id_alias" ia
                  WHERE ia."current_id" = a."id"
                    AND ia."old_id" IN (?, ?)
                )
              )
            LIMIT 2`,
      args: [
        requestedId,
        parsedKitsuId,
        parsedKitsuId,
        parsedKitsuId === null ? "" : String(parsedKitsuId),
        requestedId,
      ],
    });
    if (selected.rows.length > 1) {
      throw new Error(
        "O ID Kitsu corresponde a mais de um anime no hikari-catalog. Nenhuma alteração foi feita.",
      );
    }
    const row = selected.rows[0] as Record<string, unknown> | undefined;
    if (!row) {
      await tx.commit();
      return { found: false, animeId: requestedId };
    }

    const canonicalId = String(row.id ?? "").trim();
    if (!canonicalId) {
      throw new Error("O registro encontrado no hikari-catalog não possui ID canônico.");
    }
    const resolvedKitsuId = toNullableNumber(row.resolved_kitsu_id ?? row.kitsuId) ?? parsedKitsuId;
    const now = new Date().toISOString();
    const aliasesResult = await tx.execute({
      sql: `SELECT "old_id" FROM "catalog_anime_id_alias"
            WHERE "current_id" = ? OR "old_id" IN (?, ?)`,
      args: [canonicalId, resolvedKitsuId === null ? "" : String(resolvedKitsuId), requestedId],
    });
    const aliasIds = new Set<string>([
      canonicalId,
      requestedId,
      ...(resolvedKitsuId === null ? [] : [String(resolvedKitsuId)]),
      ...(resolvedKitsuId === null ? [] : [`kitsu-${resolvedKitsuId}`]),
      ...aliasesResult.rows.map((alias) =>
        String((alias as Record<string, unknown>).old_id ?? ""),
      ).filter(Boolean),
    ]);

    for (const oldId of aliasIds) {
      await tx.execute({
        sql: `INSERT INTO "catalog_anime_id_alias" (
                "old_id", "current_id", "anilist_id", "mal_id", "kitsu_id",
                "title_norm", "format", "year", "is_dubbed", "episode_history",
                "archived_at", "updated_at"
              ) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
              ON CONFLICT("old_id") DO UPDATE SET
                "current_id" = NULL,
                "anilist_id" = COALESCE(excluded."anilist_id", "catalog_anime_id_alias"."anilist_id"),
                "mal_id" = COALESCE(excluded."mal_id", "catalog_anime_id_alias"."mal_id"),
                "kitsu_id" = COALESCE(excluded."kitsu_id", "catalog_anime_id_alias"."kitsu_id"),
                "title_norm" = COALESCE(excluded."title_norm", "catalog_anime_id_alias"."title_norm"),
                "format" = COALESCE(excluded."format", "catalog_anime_id_alias"."format"),
                "year" = COALESCE(excluded."year", "catalog_anime_id_alias"."year"),
                "episode_history" = excluded."episode_history",
                "archived_at" = excluded."archived_at",
                "updated_at" = excluded."updated_at"`,
        args: [
          oldId,
          row.anilistId ?? null,
          row.malId ?? null,
          resolvedKitsuId,
          row.title_norm ?? null,
          row.format ?? null,
          row.year ?? null,
          String(row.episode_history ?? "[]"),
          now,
          now,
        ],
      });
    }

    await tx.execute({
      sql: `UPDATE "catalog_anime"
            SET "archived_at" = ?, "hidden" = 1,
                "anilistId" = NULL, "malId" = NULL, "kitsuId" = NULL,
                "updatedAt" = ?
            WHERE "id" = ? AND "archived_at" IS NULL`,
      args: [now, now, canonicalId],
    });
    await tx.execute({
      sql: `DELETE FROM "anime_alias" WHERE "anime_id" = ?`,
      args: [canonicalId],
    });
    await tx.commit();
    return { found: true, animeId: canonicalId };
  } catch (error) {
    try { await tx.rollback(); } catch { /* preserve original error */ }
    throw error;
  }
}

/** Busca metadados salvos somente no hikari-catalog para a área administrativa. */
export async function searchTursoAdminCatalog(
  input: {
    q?: string;
    genre?: string;
    year?: string;
    format?: string;
    status?: string;
    sort?: string;
    page?: number;
    adult?: boolean;
  },
  options?: TursoAdminCatalogOptions,
): Promise<SlimAnime[]> {
  await assertPrimaryCatalogReady(options);
  const query = input.q?.trim().toLowerCase() ?? "";
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const pageSize = 50;
  const conditions = ['a."archived_at" IS NULL'];
  const args: Array<string | number | null> = [];
  if (query.length >= 2) {
    const like = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push(`(
      LOWER(COALESCE(a."title", '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(a."titleRomaji", '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(a."titleEnglish", '')) LIKE ? ESCAPE '\\'
      OR LOWER(COALESCE(a."titleNative", '')) LIKE ? ESCAPE '\\'
      OR EXISTS (
        SELECT 1 FROM "anime_alias" aa
        WHERE aa."anime_id" = a."id"
          AND LOWER(aa."alias") LIKE ? ESCAPE '\\'
      )
    )`);
    args.push(like, like, like, like, like);
  }
  if (input.genre?.trim()) {
    conditions.push('LOWER(COALESCE(a."genres", \'[]\')) LIKE ?');
    args.push(`%${input.genre.trim().toLowerCase()}%`);
  }
  const year = Number(input.year);
  if (Number.isInteger(year) && year >= 1900 && year <= 2100) {
    conditions.push('a."year" = ?');
    args.push(year);
  }
  if (input.format?.trim()) {
    conditions.push('UPPER(COALESCE(a."format", \'\')) = ?');
    args.push(input.format.trim().toUpperCase());
  }
  if (input.status?.trim()) {
    conditions.push('UPPER(COALESCE(a."status", \'\')) = ?');
    args.push(input.status.trim().toUpperCase());
  }
  if (typeof input.adult === "boolean") {
    conditions.push('COALESCE(a."hidden", 0) = ?');
    args.push(input.adult ? 1 : 0);
  }
  const offset = (page - 1) * pageSize;
  const result = await executeTursoCatalogPrimaryQuery(
    `SELECT a.* FROM "catalog_anime" a
     WHERE ${conditions.join(" AND ")}
     ORDER BY a."updatedAt" DESC, a."id" ASC
     LIMIT ? OFFSET ?`,
    [...args, pageSize, offset],
    { clientOverride: options?.clientOverride },
  );
  return result.rows.map((row) => mapTursoAnimeRow(row as Record<string, unknown>));
}

/** Carrega um anime turso-only para o editor, sem consultar temporadas ou fontes de reprodução. */
export async function fetchTursoAdminAnimeDetail(
  rawId: string,
  options?: TursoAdminCatalogOptions,
): Promise<Anime | null> {
  const id = rawId.trim();
  if (!id) return null;
  await assertPrimaryCatalogReady(options);
  const numeric = Number(id.replace(/^(?:kitsu|anilist|mal)-/, ""));
  const isKitsu = id.startsWith("kitsu-") || /^\d+$/.test(id);
  const isAniList = id.startsWith("anilist-");
  const isMal = id.startsWith("mal-");
  const result = await executeTursoCatalogPrimaryQuery(
    `SELECT a.* FROM "catalog_anime" a
     LEFT JOIN "catalog_anime_id_alias" ia ON ia."current_id" = a."id"
     WHERE a."id" = ?
        OR ia."old_id" = ?
        OR (? = 1 AND a."kitsuId" = ?)
        OR (? = 1 AND a."anilistId" = ?)
        OR (? = 1 AND a."malId" = ?)
     ORDER BY CASE WHEN a."id" = ? THEN 0 ELSE 1 END
     LIMIT 1`,
    [
      id,
      id,
      isKitsu ? 1 : 0,
      isKitsu && Number.isSafeInteger(numeric) ? numeric : null,
      isAniList ? 1 : 0,
      isAniList && Number.isSafeInteger(numeric) ? numeric : null,
      isMal ? 1 : 0,
      isMal && Number.isSafeInteger(numeric) ? numeric : null,
      id,
    ],
    { clientOverride: options?.clientOverride },
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return row ? toAdminAnime(row) : null;
}
