import { createMiddleware, createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { getLegacyCoreSql, type Sql } from "@/lib/db";
import { getProfileSql } from "@/lib/profile-db";
import type { EvaluatedPrivacy } from "@/lib/profile.functions";
import {
  extractIdentityFromSnapshot,
  findCanonicalCatalogAnime,
  inferIsDubbedFromTitles,
  resolveAnimeCandidateIdsFromDb,
  resolveCatalogMetadataMap,
} from "@/lib/anime-identity";
import {
  buildReadSnapshotMap,
  groupConvergentEntriesByIdentity,
  mergeReadSnapshots,
  parseReadSnapshot,
  pickCanonicalNumberField,
  pickCanonicalTextField,
} from "@/lib/canonical-read-resolver";
import {
  createProfileListSchema,
  updateProfileListSchema,
  deleteProfileListSchema,
  getMyProfileListsSchema,
  getProfileListDetailsSchema,
  addAnimeToProfileListSchema,
  removeAnimeFromProfileListSchema,
  reorderProfileListItemsSchema,
  type CreateProfileListInput,
  type AddAnimeToProfileListInput,
  type RemoveAnimeFromProfileListInput,
  type ReorderProfileListItemsInput,
  type ProfileListRecord,
  type ProfileListSummary,
  type ProfileListItem,
  type ProfileListDetails,
  type AnimeSnapshot,
} from "@/types/profile-list";

/**
 * Middleware para operações que podem ser acessadas publicamente ou pelo proprietário.
 * Se o visitante estiver autenticado, disponibiliza context.userId para validação
 * de propriedade em listas privadas ("isPublic = false").
 */
export const optionalAuthMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const { getBearerToken } = await import("@/lib/auth/client");
    return next({
      sendContext: { bearerToken: getBearerToken() ?? undefined },
    });
  })
  .server(async ({ next, context }) => {
    let userId: string | null = null;
    try {
      const { getSessionUser, authConfigured, DEV_USER_ID } = await import(
        "@/lib/auth/verify.server"
      );
      const user = await getSessionUser(context.bearerToken);
      if (user) {
        userId = user.id;
      } else if (
        !authConfigured &&
        process.env.VITE_AUTH_ENABLED === "false" &&
        !process.env.DATABASE_URL_CORE_2?.trim()
      ) {
        userId = DEV_USER_ID;
      }
    } catch {
      userId = null;
    }
    return next({ context: { userId } });
  });

/**
 * Normaliza e constrói o snapshot de exibição do anime.
 * Se o anime existir no catálogo canônico ("catalog_anime"), mescla com os metadados oficiais.
 * Se for anime local ("local-*") ou externo, preserva o snapshot recebido do cliente.
 */
function buildAnimeSnapshot(
  catalogRow: {
    id?: string;
    title: string;
    titleRomaji: string | null;
    titleEnglish: string | null;
    titleNative: string | null;
    cover: string | null;
    banner: string | null;
    format: string | null;
    year: number | null;
    episodesCount: number | null;
    status: string | null;
    anilistId?: number | null;
    malId?: number | null;
    kitsuId?: number | null;
  } | null,
  inputSnapshot?: AnimeSnapshot | null,
): AnimeSnapshot {
  const anilistId =
    catalogRow?.anilistId !== undefined && catalogRow?.anilistId !== null
      ? Number(catalogRow.anilistId)
      : inputSnapshot?.anilistId !== undefined && inputSnapshot?.anilistId !== null
        ? Number(inputSnapshot.anilistId)
        : null;
  const malId =
    catalogRow?.malId !== undefined && catalogRow?.malId !== null
      ? Number(catalogRow.malId)
      : inputSnapshot?.malId !== undefined && inputSnapshot?.malId !== null
        ? Number(inputSnapshot.malId)
        : null;
  const kitsuId =
    catalogRow?.kitsuId !== undefined && catalogRow?.kitsuId !== null
      ? Number(catalogRow.kitsuId)
      : inputSnapshot?.kitsuId !== undefined && inputSnapshot?.kitsuId !== null
        ? Number(inputSnapshot.kitsuId)
        : null;
  const serverCatalogId =
    (typeof catalogRow?.id === "string" && catalogRow.id.trim()) ||
    (typeof inputSnapshot?.serverCatalogId === "string" &&
      inputSnapshot.serverCatalogId.trim()) ||
    null;

  return {
    title: catalogRow?.title ?? inputSnapshot?.title?.trim() ?? "Sem título",
    titleRomaji:
      catalogRow?.titleRomaji ?? inputSnapshot?.titleRomaji?.trim() ?? null,
    titleEnglish:
      catalogRow?.titleEnglish ?? inputSnapshot?.titleEnglish?.trim() ?? null,
    titleNative:
      catalogRow?.titleNative ?? inputSnapshot?.titleNative?.trim() ?? null,
    cover: catalogRow?.cover ?? inputSnapshot?.cover?.trim() ?? null,
    banner: catalogRow?.banner ?? inputSnapshot?.banner?.trim() ?? null,
    format: catalogRow?.format ?? inputSnapshot?.format?.trim() ?? null,
    year:
      catalogRow?.year !== undefined && catalogRow?.year !== null
        ? Number(catalogRow.year)
        : inputSnapshot?.year !== undefined && inputSnapshot?.year !== null
          ? Number(inputSnapshot.year)
          : null,
    episodesCount:
      catalogRow?.episodesCount !== undefined &&
      catalogRow?.episodesCount !== null
        ? Number(catalogRow.episodesCount)
        : inputSnapshot?.episodesCount !== undefined &&
            inputSnapshot?.episodesCount !== null
          ? Number(inputSnapshot.episodesCount)
          : null,
    status: catalogRow?.status ?? inputSnapshot?.status?.trim() ?? null,
    score:
      inputSnapshot?.score !== undefined && inputSnapshot?.score !== null
        ? Number(inputSnapshot.score)
        : null,
    anilistId,
    malId,
    kitsuId,
    serverCatalogId,
  };
}

export async function executeCreateProfileList(
  sql: Sql,
  userId: string,
  data: CreateProfileListInput,
): Promise<ProfileListRecord> {
  const title = data.title.trim();
  const description = data.description ? data.description.trim() : null;
  const isPublic = data.isPublic ?? true;
  const listId = crypto.randomUUID();

  const insertQuery = `
    INSERT INTO "user_custom_list" (
      "id", "userId", "title", "description", "isPublic", "createdAt", "updatedAt"
    )
    VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    RETURNING "id", "userId", "title", "description", "isPublic", "createdAt", "updatedAt";
  `;

  const insertedRows = await sql.query<ProfileListRecord>(insertQuery, [
    listId,
    userId,
    title,
    description,
    isPublic,
  ]);

  const created = insertedRows[0];
  if (!created) {
    throw new Error("Não foi possível criar a lista.");
  }

  return {
    id: created.id,
    userId: created.userId,
    title: created.title,
    description: created.description ?? null,
    isPublic: Boolean(created.isPublic),
    createdAt: String(created.createdAt),
    updatedAt: String(created.updatedAt),
  };
}

/**
 * 1. createProfileList — Criar nova lista personalizada.
 * Operação privada vinculada exclusivamente ao usuário autenticado (context.userId).
 */
export const createProfileList = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(createProfileListSchema)
  .handler(async ({ context, data }): Promise<ProfileListRecord> => {
    const sql = await getProfileSql();
    return executeCreateProfileList(sql, context.userId, data);
  });

/**
 * 2. updateProfileList — Editar título, descrição e visibilidade da lista.
 * Verifica a propriedade da lista de forma atômica com bloqueio de linha ("user_custom_list FOR UPDATE").
 */
export const updateProfileList = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(updateProfileListSchema)
  .handler(async ({ context, data }): Promise<ProfileListRecord> => {
    const userId = context.userId;
    const { listId, title, description, isPublic } = data;

    const sql = await getProfileSql();

    // 1. Atualização atômica apenas se a lista pertencer ao context.userId
    const updateQuery = `
      WITH list_lock AS (
        SELECT "id" FROM "user_custom_list"
        WHERE "id" = $1 AND "userId" = $2
        FOR UPDATE
      )
      UPDATE "user_custom_list" ucl
      SET
        "title" = CASE WHEN $3::text IS NOT NULL THEN $3::text ELSE ucl."title" END,
        "description" = CASE WHEN $4::boolean = true THEN $5::text ELSE ucl."description" END,
        "isPublic" = CASE WHEN $6::boolean IS NOT NULL THEN $6::boolean ELSE ucl."isPublic" END,
        "updatedAt" = CURRENT_TIMESTAMP
      FROM list_lock ll
      WHERE ucl."id" = ll."id"
      RETURNING ucl."id", ucl."userId", ucl."title", ucl."description", ucl."isPublic", ucl."createdAt", ucl."updatedAt";
    `;

    const titleParam = title !== undefined ? title.trim() : null;
    const hasDescriptionParam = description !== undefined;
    const descriptionParam =
      description !== undefined && description !== null
        ? description.trim()
        : null;
    const isPublicParam = isPublic !== undefined ? isPublic : null;

    const updatedRows = await sql.query<ProfileListRecord>(updateQuery, [
      listId,
      userId,
      titleParam,
      hasDescriptionParam,
      descriptionParam,
      isPublicParam,
    ]);

    const updated = updatedRows[0];
    if (!updated) {
      // Diagnóstico detalhado: lista inexistente vs permissão negada
      const existing = await sql.query<{ id: string; userId: string }>(
        `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
        [listId],
      );

      if (existing.length === 0) {
        throw new Error("Lista não encontrada.");
      }
      throw new Error("Você não tem permissão para editar esta lista.");
    }

    return {
      id: updated.id,
      userId: updated.userId,
      title: updated.title,
      description: updated.description ?? null,
      isPublic: Boolean(updated.isPublic),
      createdAt: String(updated.createdAt),
      updatedAt: String(updated.updatedAt),
    };
  });

/**
 * 3. deleteProfileList — Excluir lista personalizada.
 * Respeita a restrição ON DELETE CASCADE da Migration 0021 para limpar itens automaticamente.
 */
export const deleteProfileList = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(deleteProfileListSchema)
  .handler(
    async ({
      context,
      data,
    }): Promise<{ success: boolean; deletedId: string }> => {
      const userId = context.userId;
      const { listId } = data;

      const sql = await getProfileSql();

      const deleteQuery = `
      DELETE FROM "user_custom_list"
      WHERE "id" = $1 AND "userId" = $2
      RETURNING "id";
    `;

      const deletedRows = await sql.query<{ id: string }>(deleteQuery, [
        listId,
        userId,
      ]);

      if (deletedRows.length === 0) {
        const existing = await sql.query<{ id: string; userId: string }>(
          `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
          [listId],
        );

        if (existing.length === 0) {
          throw new Error("Lista não encontrada.");
        }
        throw new Error("Você não tem permissão para excluir esta lista.");
      }

      return {
        success: true,
        deletedId: listId,
      };
    },
  );

type RawListHeaderRow = {
  id: string;
  userId: string;
  title: string;
  description: string | null;
  isPublic: boolean;
  createdAt: string;
  updatedAt: string;
};

type RawListSummaryItemRow = {
  listId: string;
  animeId: string;
  position: number;
  animeSnapshot: unknown;
  addedAt: string;
};

async function buildListSummariesWithCanonicalResolution(
  sql: Sql,
  lists: RawListHeaderRow[],
  catalogSql: Sql = sql,
): Promise<ProfileListSummary[]> {
  if (lists.length === 0) return [];

  const listIds = lists.map((l) => l.id);
  const rawItems = await sql.query<RawListSummaryItemRow>(
    `SELECT "listId", "animeId", "position", "animeSnapshot", "addedAt"
     FROM "user_custom_list_item"
     WHERE "listId" = ANY($1::text[])
     ORDER BY "listId" ASC, "position" ASC, "addedAt" ASC;`,
    [listIds],
  );

  const uniqueAnimeIds = Array.from(
    new Set(rawItems.map((item) => item.animeId).filter(Boolean)),
  );
  const snapshotsById = buildReadSnapshotMap(
    rawItems,
    (item) => item.animeId,
    (item) => item.animeSnapshot,
  );
  const resolvedMetaMap =
    uniqueAnimeIds.length > 0
      ? await resolveCatalogMetadataMap(catalogSql, uniqueAnimeIds, snapshotsById)
      : new Map();

  const itemsByListId = new Map<string, RawListSummaryItemRow[]>();
  for (const item of rawItems) {
    const arr = itemsByListId.get(item.listId) ?? [];
    arr.push(item);
    itemsByListId.set(item.listId, arr);
  }

  return lists.map((row) => {
    const listItems = itemsByListId.get(row.id) ?? [];
    const groups = groupConvergentEntriesByIdentity(listItems, {
      getAnimeId: (entry) => entry.animeId,
      getSnapshot: (entry) => entry.animeSnapshot,
      metaMap: resolvedMetaMap,
    });

    const sampleCovers: string[] = [];
    for (const group of groups) {
      if (sampleCovers.length >= 4) break;
      const mergedSnap = mergeReadSnapshots(
        group.entries.map((e) => parseReadSnapshot(e.animeSnapshot)),
      );
      const cover = pickCanonicalTextField({
        isActive: Boolean(group.meta?.isActive),
        activeValue: group.meta?.cover,
        snapshotValue: mergedSnap?.cover,
        archivedValue: group.meta?.cover,
      });
      if (cover) {
        sampleCovers.push(cover);
      }
    }

    return {
      id: row.id,
      userId: row.userId,
      title: row.title,
      description: row.description ?? null,
      isPublic: Boolean(row.isPublic),
      itemCount: groups.length,
      sampleCovers,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  });
}

export async function executeGetMyProfileLists(
  sql: Sql,
  userId: string,
  catalogSql: Sql = sql,
): Promise<ProfileListSummary[]> {
  const rows = await sql.query<RawListHeaderRow>(
    `SELECT "id", "userId", "title", "description", "isPublic", "createdAt", "updatedAt"
     FROM "user_custom_list"
     WHERE "userId" = $1
     ORDER BY "updatedAt" DESC;`,
    [userId],
  );

  return buildListSummariesWithCanonicalResolution(sql, rows, catalogSql);
}

/**
 * 4. getMyProfileLists — Consultar listas do usuário autenticado.
 * Retorna resumos com contagem de animes e miniaturas prévias para visualização.
 */
export const getMyProfileLists = createServerFn({
  method: "GET",
})
  .middleware([authMiddleware])
  .validator(getMyProfileListsSchema)
  .handler(async ({ context }): Promise<ProfileListSummary[]> => {
    const [profileSql, catalogSql] = await Promise.all([
      getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeGetMyProfileLists(profileSql, context.userId, catalogSql);
  });

export async function executeGetPublicProfileLists(
  sql: Sql,
  targetUserId: string,
  viewerId: string | null,
  options?: { privacy?: EvaluatedPrivacy; profileSql?: Sql; catalogSql?: Sql },
): Promise<ProfileListSummary[]> {
  const cleanTargetUserId = (targetUserId || "").trim();
  if (!cleanTargetUserId) throw new Error("Usuário não informado.");

  let privacy = options?.privacy;
  if (!privacy) {
    const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
    privacy = await evaluateUserPrivacy(
      sql,
      cleanTargetUserId,
      viewerId,
      undefined,
      undefined,
      options?.profileSql,
    );
  }
  if (!privacy.canViewLists) {
    throw new Error("As listas deste perfil são privadas.");
  }

  const isOwner = Boolean(viewerId && viewerId === cleanTargetUserId);
  const profileSql = options?.profileSql ?? await getProfileSql();
  const rows = await profileSql.query<RawListHeaderRow>(
    `SELECT "id", "userId", "title", "description", "isPublic", "createdAt", "updatedAt"
     FROM "user_custom_list"
     WHERE "userId" = $1
       AND ($2::boolean = true OR "isPublic" = true)
     ORDER BY "updatedAt" DESC;`,
    [cleanTargetUserId, isOwner],
  );

  const catalogSql = options?.catalogSql ?? (await import("@/lib/catalog-db")).getCatalogSql();
  return buildListSummariesWithCanonicalResolution(profileSql, rows, await catalogSql);
}

/**
 * Consultar listas públicas de um perfil respeitando as permissões de privacidade.
 */
export const getPublicProfileLists = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator((d: { userId: string }) => d)
  .handler(async ({ context, data }): Promise<ProfileListSummary[]> => {
    const viewerId = context?.userId ?? null;
    const targetUserId = (data?.userId || "").trim();
    if (!targetUserId) throw new Error("Usuário não informado.");

    const [profileSql, catalogSql] = await Promise.all([
      getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeGetPublicProfileLists(profileSql, targetUserId, viewerId, {
      profileSql,
      catalogSql,
    });
  });

export async function executeGetProfileListDetails(
  sql: Sql,
  listId: string,
  viewerId: string | null,
  options?: { privacy?: EvaluatedPrivacy; profileSql?: Sql },
): Promise<ProfileListDetails> {
  // 1. Consulta metadados da lista e usuário base no CORE
  const listQuery = `
    SELECT
      ucl."id",
      ucl."userId",
      ucl."title",
      ucl."description",
      ucl."isPublic",
      ucl."createdAt",
      ucl."updatedAt",
      u."name" AS "ownerName",
      u."image" AS "ownerImage"
    FROM "user_custom_list" ucl
    LEFT JOIN "user" u ON u."id" = ucl."userId"
    WHERE ucl."id" = $1
    LIMIT 1;
  `;

  const listRows = await sql.query<{
    id: string;
    userId: string;
    title: string;
    description: string | null;
    isPublic: boolean;
    createdAt: string;
    updatedAt: string;
    ownerName: string | null;
    ownerImage: string | null;
  }>(listQuery, [listId]);

  const listRow = listRows[0];
  if (!listRow) {
    throw new Error("Lista não encontrada.");
  }

  const isOwner = Boolean(viewerId && viewerId === listRow.userId);

  // Validação estrita de privacidade: lista privada só é acessível pelo proprietário
  if (!listRow.isPublic && !isOwner) {
    throw new Error("Esta lista é privada.");
  }

  // Hidrata identidade visual do proprietário no PROFILE DB e valida privacidade em paralelo
  const { fetchProfileIdentityByUserId } = await import("@/lib/profile-db");
  const [ownerProfile, ownerPrivacy] = await Promise.all([
    fetchProfileIdentityByUserId(listRow.userId, options?.profileSql),
    options?.privacy
      ? Promise.resolve(options.privacy)
      : (async () => {
          const { evaluateUserPrivacy } = await import("@/lib/profile.functions");
          return evaluateUserPrivacy(
            sql,
            listRow.userId,
            viewerId,
            undefined,
            undefined,
            options?.profileSql,
          );
        })(),
  ]);
  if (!ownerPrivacy.canViewLists) {
    throw new Error("As listas deste perfil são privadas.");
  }

  // 2. Consulta itens ordenados com dados canônicos do catálogo ativo (archived_at IS NULL)
  const itemsQuery = `
    SELECT
      ucli."listId",
      ucli."animeId",
      ucli."position",
      ucli."animeSnapshot",
      ucli."addedAt",
      ca."title" AS "catalogTitle",
      ca."titleRomaji" AS "catalogTitleRomaji",
      ca."titleEnglish" AS "catalogTitleEnglish",
      ca."titleNative" AS "catalogTitleNative",
      ca."cover" AS "catalogCover",
      ca."banner" AS "catalogBanner",
      ca."format" AS "catalogFormat",
      ca."year" AS "catalogYear",
      ca."episodesCount" AS "catalogEpisodesCount",
      ca."status" AS "catalogStatus"
    FROM "user_custom_list_item" ucli
    LEFT JOIN "catalog_anime" ca ON ca."id" = ucli."animeId" AND ca."archived_at" IS NULL
    WHERE ucli."listId" = $1
    ORDER BY ucli."position" ASC, ucli."addedAt" ASC;
  `;

  type RawDetailItemRow = {
    listId: string;
    animeId: string;
    position: number;
    animeSnapshot: unknown;
    addedAt: string;
    catalogTitle: string | null;
    catalogTitleRomaji: string | null;
    catalogTitleEnglish: string | null;
    catalogTitleNative: string | null;
    catalogCover: string | null;
    catalogBanner: string | null;
    catalogFormat: string | null;
    catalogYear: number | null;
    catalogEpisodesCount: number | null;
    catalogStatus: string | null;
  };

  const itemRows = await sql.query<RawDetailItemRow>(itemsQuery, [listId]);

  const allItemIds = itemRows.map((r) => r.animeId);
  const snapshotsById = buildReadSnapshotMap(
    itemRows,
    (r) => r.animeId,
    (r) => r.animeSnapshot,
  );
  const resolvedMetaMap =
    allItemIds.length > 0
      ? await resolveCatalogMetadataMap(sql, allItemIds, snapshotsById)
      : new Map();

  const groups = groupConvergentEntriesByIdentity(itemRows, {
    getAnimeId: (entry) => entry.animeId,
    getSnapshot: (entry) => entry.animeSnapshot,
    metaMap: resolvedMetaMap,
  });

  const items: ProfileListItem[] = groups.map((group) => {
    const first = group.entries[0];
    const canonicalEntry = group.canonicalId
      ? group.entries.find((e) => e.animeId === group.canonicalId)
      : undefined;
    const directActiveRow =
      group.entries.find((e) => Boolean(e.catalogTitle)) ?? canonicalEntry;
    const resolvedMeta =
      group.meta ?? resolvedMetaMap.get(first.animeId);

    const isCatalogActive = Boolean(
      resolvedMeta?.isActive || directActiveRow?.catalogTitle,
    );

    const snapshotObjs = group.entries.map((e) =>
      parseReadSnapshot(e.animeSnapshot),
    );
    const mergedSnapshot = mergeReadSnapshots(
      snapshotObjs,
    ) as AnimeSnapshot | null;

    const canonicalAnimeId =
      resolvedMeta?.isActive
        ? resolvedMeta.canonicalId
        : (canonicalEntry?.animeId ?? first.animeId);

    const title =
      pickCanonicalTextField({
        isActive: isCatalogActive,
        activeValue: directActiveRow?.catalogTitle ?? resolvedMeta?.title,
        snapshotValue: mergedSnapshot?.title,
        archivedValue: resolvedMeta?.title,
      }) ?? "Sem título";

    const titleRomaji = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue:
        directActiveRow?.catalogTitleRomaji ?? resolvedMeta?.titleRomaji,
      snapshotValue: mergedSnapshot?.titleRomaji,
      archivedValue: resolvedMeta?.titleRomaji,
    });

    const titleEnglish = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue:
        directActiveRow?.catalogTitleEnglish ?? resolvedMeta?.titleEnglish,
      snapshotValue: mergedSnapshot?.titleEnglish,
      archivedValue: resolvedMeta?.titleEnglish,
    });

    const titleNative = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue:
        directActiveRow?.catalogTitleNative ?? resolvedMeta?.titleNative,
      snapshotValue: mergedSnapshot?.titleNative,
      archivedValue: resolvedMeta?.titleNative,
    });

    const cover = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue: directActiveRow?.catalogCover ?? resolvedMeta?.cover,
      snapshotValue: mergedSnapshot?.cover,
      archivedValue: resolvedMeta?.cover,
    });

    const banner = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue: directActiveRow?.catalogBanner ?? resolvedMeta?.banner,
      snapshotValue: mergedSnapshot?.banner,
      archivedValue: resolvedMeta?.banner,
    });

    const format = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue: directActiveRow?.catalogFormat ?? resolvedMeta?.format,
      snapshotValue: mergedSnapshot?.format,
      archivedValue: resolvedMeta?.format,
    });

    const year = pickCanonicalNumberField({
      isActive: isCatalogActive,
      activeValue: directActiveRow?.catalogYear ?? resolvedMeta?.year,
      snapshotValue: mergedSnapshot?.year,
      archivedValue: resolvedMeta?.year,
    });

    const episodesCount = pickCanonicalNumberField({
      isActive: isCatalogActive,
      activeValue:
        directActiveRow?.catalogEpisodesCount ?? resolvedMeta?.episodesCount,
      snapshotValue: mergedSnapshot?.episodesCount,
      archivedValue: resolvedMeta?.episodesCount,
    });

    const status = pickCanonicalTextField({
      isActive: isCatalogActive,
      activeValue: directActiveRow?.catalogStatus ?? resolvedMeta?.status,
      snapshotValue: mergedSnapshot?.status,
      archivedValue: resolvedMeta?.status,
    });

    const score =
      typeof mergedSnapshot?.score === "number"
        ? mergedSnapshot.score
        : typeof mergedSnapshot?.score === "string"
          ? Number(mergedSnapshot.score) || null
          : null;

    return {
      listId: first.listId,
      animeId: canonicalAnimeId,
      position: Number(first.position),
      addedAt: String(first.addedAt),
      title,
      titleRomaji,
      titleEnglish,
      titleNative,
      cover,
      banner,
      format,
      year,
      episodesCount,
      status,
      score,
      animeSnapshot: mergedSnapshot,
    };
  });

  return {
    list: {
      id: listRow.id,
      userId: listRow.userId,
      title: listRow.title,
      description: listRow.description ?? null,
      isPublic: Boolean(listRow.isPublic),
      createdAt: String(listRow.createdAt),
      updatedAt: String(listRow.updatedAt),
      itemCount: items.length,
      isOwner,
      ownerNick: ownerProfile?.nick ?? null,
      ownerName: ownerProfile?.displayName || listRow.ownerName || "Usuário",
      ownerImage: ownerProfile?.avatarUrl || listRow.ownerImage || null,
    },
    items,
  };
}

/**
 * 5. getProfileListDetails — Consultar detalhes de uma lista e seus animes.
 * Respeita a visibilidade: se "isPublic = false", apenas o proprietário pode visualizar.
 */
export const getProfileListDetails = createServerFn({
  method: "GET",
})
  .middleware([optionalAuthMiddleware])
  .validator(getProfileListDetailsSchema)
  .handler(async ({ context, data }): Promise<ProfileListDetails> => {
    const viewerId = context?.userId ?? null;
    const sql = await getLegacyCoreSql("Listas do perfil");
    return executeGetProfileListDetails(sql, data.listId, viewerId);
  });

export async function executeAddAnimeToProfileList(
  sql: Sql,
  userId: string,
  data: AddAnimeToProfileListInput,
  catalogSql: Sql = sql,
): Promise<ProfileListItem> {
  const { listId, animeId, animeSnapshot } = data;

  // 1. Validação de propriedade e existência da lista
  const listCheck = await sql.query<{ id: string; userId: string }>(
    `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
    [listId],
  );

  if (listCheck.length === 0) {
    throw new Error("Lista não encontrada.");
  }
  if (listCheck[0].userId !== userId) {
    throw new Error("Você não tem permissão para modificar esta lista.");
  }

  // 2. Resolve ID canônico ativo via alias/identificadores externos/título inequívoco
  const snapIdentity = extractIdentityFromSnapshot(animeSnapshot, animeId);
  const canonicalLookup = await findCanonicalCatalogAnime(catalogSql, {
    id: animeId,
    serverCatalogId: snapIdentity.serverCatalogId,
    anilistId: snapIdentity.anilistId,
    malId: snapIdentity.malId,
    kitsuId: snapIdentity.kitsuId,
    title: animeSnapshot?.title ?? null,
    titleRomaji: animeSnapshot?.titleRomaji ?? null,
    titleEnglish: animeSnapshot?.titleEnglish ?? null,
    titleNative: animeSnapshot?.titleNative ?? null,
    format: animeSnapshot?.format ?? null,
    year: animeSnapshot?.year ?? null,
    isDubbed: inferIsDubbedFromTitles(snapIdentity),
  });
  const canonicalAnimeId = canonicalLookup.canonicalId || animeId;
  const candidateRes = await resolveAnimeCandidateIdsFromDb(
    catalogSql,
    canonicalAnimeId,
  );
  const duplicateCandidateIds = Array.from(
    new Set([animeId, canonicalAnimeId, ...candidateRes.candidateIds]),
  );

  // 3. Validação rápida de duplicata em todos os IDs candidatos
  const duplicateCheck = await sql.query<{ animeId: string }>(
    `SELECT "animeId" FROM "user_custom_list_item" WHERE "listId" = $1 AND "animeId" = ANY($2::text[]) LIMIT 1`,
    [listId, duplicateCandidateIds],
  );

  if (duplicateCheck.length > 0) {
    throw new Error("Este anime já está nesta lista.");
  }

  // 4. Consulta catálogo oficial ativo para complementar snapshot
  const catalogRows = await catalogSql.query<{
    id: string;
    title: string;
    titleRomaji: string | null;
    titleEnglish: string | null;
    titleNative: string | null;
    cover: string | null;
    banner: string | null;
    format: string | null;
    year: number | null;
    episodesCount: number | null;
    status: string | null;
    anilistId: number | null;
    malId: number | null;
    kitsuId: number | null;
  }>(
    `SELECT "id", "title", "titleRomaji", "titleEnglish", "titleNative", "cover", "banner", "format", "year", "episodesCount", "status", "anilistId", "malId", "kitsuId"
     FROM "catalog_anime"
     WHERE "id" = $1 AND "archived_at" IS NULL
     LIMIT 1`,
    [canonicalAnimeId],
  );

  const catalogRow = catalogRows[0] ?? null;
  const cleanSnapshot = buildAnimeSnapshot(catalogRow, animeSnapshot);

  // 5. Inserção atômica com bloqueio da lista e cálculo da próxima posição
  const insertQuery = `
    WITH list_lock AS (
      SELECT "id" FROM "user_custom_list"
      WHERE "id" = $1 AND "userId" = $2
      FOR UPDATE
    ),
    next_pos AS (
      SELECT COALESCE(MAX("position"), -1) + 1 AS pos
      FROM "user_custom_list_item"
      WHERE "listId" = $1
    )
    INSERT INTO "user_custom_list_item" (
      "listId", "animeId", "position", "animeSnapshot", "addedAt"
    )
    SELECT ll."id", $3, np.pos, $4::jsonb, CURRENT_TIMESTAMP
    FROM list_lock ll
    CROSS JOIN next_pos np
    RETURNING "listId", "animeId", "position", "animeSnapshot", "addedAt";
  `;

  try {
    const insertedRows = await sql.query<{
      listId: string;
      animeId: string;
      position: number;
      animeSnapshot: unknown;
      addedAt: string;
    }>(insertQuery, [
      listId,
      userId,
      canonicalAnimeId,
      JSON.stringify(cleanSnapshot),
    ]);

    const inserted = insertedRows[0];
    if (!inserted) {
      throw new Error(
        "Não foi possível adicionar o anime à lista. Verifique as permissões.",
      );
    }

    // Atualiza o updatedAt da lista mãe
    await sql.query(
      `UPDATE "user_custom_list" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
      [listId],
    );

    return {
      listId: inserted.listId,
      animeId: inserted.animeId,
      position: Number(inserted.position),
      addedAt: String(inserted.addedAt),
      title: String(cleanSnapshot.title ?? "Sem título"),
      titleRomaji: cleanSnapshot.titleRomaji
        ? String(cleanSnapshot.titleRomaji)
        : null,
      titleEnglish: cleanSnapshot.titleEnglish
        ? String(cleanSnapshot.titleEnglish)
        : null,
      titleNative: cleanSnapshot.titleNative
        ? String(cleanSnapshot.titleNative)
        : null,
      cover: cleanSnapshot.cover ? String(cleanSnapshot.cover) : null,
      banner: cleanSnapshot.banner ? String(cleanSnapshot.banner) : null,
      format: cleanSnapshot.format ? String(cleanSnapshot.format) : null,
      year:
        cleanSnapshot.year !== null && cleanSnapshot.year !== undefined
          ? Number(cleanSnapshot.year)
          : null,
      episodesCount:
        cleanSnapshot.episodesCount !== null &&
        cleanSnapshot.episodesCount !== undefined
          ? Number(cleanSnapshot.episodesCount)
          : null,
      status: cleanSnapshot.status ? String(cleanSnapshot.status) : null,
      score:
        cleanSnapshot.score !== null && cleanSnapshot.score !== undefined
          ? Number(cleanSnapshot.score)
          : null,
      animeSnapshot: cleanSnapshot,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (
      message.includes("user_custom_list_item_pkey") ||
      message.includes("unique constraint") ||
      message.includes("duplicate key")
    ) {
      throw new Error("Este anime já está nesta lista.");
    }
    throw err;
  }
}

/**
 * 6. addAnimeToProfileList — Adicionar anime à lista personalizada.
 * Serializa adições com lock na linha da lista ("user_custom_list FOR UPDATE"),
 * calcula a próxima posição de forma atômica e rejeita duplicatas.
 */
export const addAnimeToProfileList = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(addAnimeToProfileListSchema)
  .handler(async ({ context, data }): Promise<ProfileListItem> => {
    const [profileSql, catalogSql] = await Promise.all([
      getProfileSql(),
      (await import("@/lib/catalog-db")).getCatalogSql(),
    ]);
    return executeAddAnimeToProfileList(profileSql, context.userId, data, catalogSql);
  });

export async function executeRemoveAnimeFromProfileList(
  sql: Sql,
  userId: string,
  data: RemoveAnimeFromProfileListInput,
  catalogSql: Sql = sql,
): Promise<{
  success: boolean;
  listId: string;
  removedAnimeId: string;
}> {
  const { listId, animeId } = data;
  const resolvedCandidates = await resolveAnimeCandidateIdsFromDb(catalogSql, animeId);
  const candidateAnimeIds = Array.from(
    new Set([animeId, ...resolvedCandidates.candidateIds]),
  );

  const deleteQuery = `
    WITH list_lock AS (
      SELECT "id" FROM "user_custom_list"
      WHERE "id" = $1 AND "userId" = $2
      FOR UPDATE
    )
    DELETE FROM "user_custom_list_item" ucli
    USING list_lock ll
    WHERE ucli."listId" = ll."id"
      AND ucli."animeId" = ANY($3::text[])
    RETURNING ucli."animeId", ucli."position";
  `;

  const deletedRows = await sql.query<{
    animeId: string;
    position: number;
  }>(deleteQuery, [listId, userId, candidateAnimeIds]);

  if (deletedRows.length === 0) {
    const listCheck = await sql.query<{ id: string; userId: string }>(
      `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
      [listId],
    );

    if (listCheck.length === 0) {
      throw new Error("Lista não encontrada.");
    }
    if (listCheck[0].userId !== userId) {
      throw new Error("Você não tem permissão para modificar esta lista.");
    }
    throw new Error("Anime não encontrado nesta lista.");
  }

  // Atualiza o updatedAt da lista mãe
  await sql.query(
    `UPDATE "user_custom_list" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
    [listId],
  );

  return {
    success: true,
    listId,
    removedAnimeId: deletedRows[0].animeId || animeId,
  };
}

/**
 * 7. removeAnimeFromProfileList — Remover anime de uma lista personalizada.
 * Operação atômica que garante que apenas o proprietário da lista pode remover itens.
 */
export const removeAnimeFromProfileList = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(removeAnimeFromProfileListSchema)
  .handler(
    async ({
      context,
      data,
    }): Promise<{
      success: boolean;
      listId: string;
      removedAnimeId: string;
    }> => {
      const [profileSql, catalogSql] = await Promise.all([
        getProfileSql(),
        (await import("@/lib/catalog-db")).getCatalogSql(),
      ]);
      return executeRemoveAnimeFromProfileList(profileSql, context.userId, data, catalogSql);
    },
  );

export async function executeReorderProfileListItems(
  sql: Sql,
  userId: string,
  data: ReorderProfileListItemsInput,
  catalogSql: Sql = sql,
): Promise<{
  success: boolean;
  listId: string;
  updatedCount: number;
}> {
  const { listId, orderedAnimeIds } = data;

  // 1. Pré-validação em memória para rejeitar IDs duplicados
  const uniqueIds = new Set(orderedAnimeIds);
  if (uniqueIds.size !== orderedAnimeIds.length) {
    throw new Error("A lista de reordenação contém IDs duplicados.");
  }

  // Caso especial: lista vazia
  if (orderedAnimeIds.length === 0) {
    const listCheck = await sql.query<{ id: string; userId: string }>(
      `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
      [listId],
    );

    if (listCheck.length === 0) {
      throw new Error("Lista não encontrada.");
    }
    if (listCheck[0].userId !== userId) {
      throw new Error("Você não tem permissão para modificar esta lista.");
    }

    const countRows = await sql.query<{ count: number }>(
      `SELECT count(*)::int as count FROM "user_custom_list_item" WHERE "listId" = $1`,
      [listId],
    );

    const currentCount = Number(countRows[0]?.count) || 0;
    if (currentCount > 0) {
      throw new Error(
        `A nova ordem deve conter exatamente todos os ${currentCount} animes desta lista.`,
      );
    }

    return {
      success: true,
      listId,
      updatedCount: 0,
    };
  }

  // Mapeia IDs canônicos retornados por getProfileListDetails para os animeIds reais persistidos na lista, se necessário
  const currentDbRows = await sql.query<{ animeId: string }>(
    `SELECT ucli."animeId"
     FROM "user_custom_list_item" ucli
     INNER JOIN "user_custom_list" ucl ON ucl."id" = ucli."listId"
     WHERE ucli."listId" = $1 AND ucl."userId" = $2`,
    [listId, userId],
  );
  let resolvedOrderedIds = orderedAnimeIds;
  if (currentDbRows.length > 0) {
    const dbIdSet = new Set(currentDbRows.map((r) => r.animeId));
    const hasMissingLiteral = orderedAnimeIds.some((id) => !dbIdSet.has(id));
    if (hasMissingLiteral) {
      const usedDbIds = new Set<string>(
        orderedAnimeIds.filter((id) => dbIdSet.has(id)),
      );
      const mapped: string[] = [];
      let allMappedCleanly = true;
      for (const incomingId of orderedAnimeIds) {
        if (dbIdSet.has(incomingId)) {
          mapped.push(incomingId);
          continue;
        }
        const candRes = await resolveAnimeCandidateIdsFromDb(catalogSql, incomingId);
        const matches = candRes.candidateIds.filter(
          (cid) => dbIdSet.has(cid) && !usedDbIds.has(cid),
        );
        if (matches.length === 1) {
          usedDbIds.add(matches[0]);
          mapped.push(matches[0]);
        } else {
          allMappedCleanly = false;
          mapped.push(incomingId);
        }
      }
      if (allMappedCleanly) {
        resolvedOrderedIds = mapped;
      }
    }
  }

  // 2. CTE atômica com bloqueio exclusivo da lista e validação completa do conjunto de IDs
  const atomicReorderQuery = `
    WITH list_lock AS (
      SELECT "id" FROM "user_custom_list"
      WHERE "id" = $2 AND "userId" = $1
      FOR UPDATE
    ),
    incoming AS (
      SELECT elem AS anime_id, (ord - 1)::int AS new_pos
      FROM unnest($3::text[]) WITH ORDINALITY AS t(elem, ord)
    ),
    current_items AS (
      SELECT ucli."animeId"
      FROM "user_custom_list_item" ucli
      JOIN list_lock ll ON ucli."listId" = ll."id"
    ),
    validation AS (
      SELECT
        (SELECT count(*) FROM list_lock)::int AS list_count,
        (SELECT count(*) FROM incoming)::int AS incoming_count,
        (SELECT count(DISTINCT anime_id) FROM incoming)::int AS unique_incoming_count,
        (SELECT count(*) FROM current_items)::int AS current_count,
        (
          SELECT count(*)
          FROM current_items ci
          JOIN incoming inc ON inc.anime_id = ci."animeId"
        )::int AS matched_count,
        (
          SELECT inc.anime_id
          FROM incoming inc
          LEFT JOIN current_items ci ON ci."animeId" = inc.anime_id
          WHERE ci."animeId" IS NULL
          LIMIT 1
        ) AS invalid_id
    ),
    updated_rows AS (
      UPDATE "user_custom_list_item" ucli
      SET "position" = inc.new_pos
      FROM incoming inc, list_lock ll, validation v
      WHERE v.list_count = 1
        AND v.incoming_count = v.unique_incoming_count
        AND v.incoming_count = v.current_count
        AND v.matched_count = v.current_count
        AND ucli."listId" = ll."id"
        AND ucli."animeId" = inc.anime_id
      RETURNING ucli."animeId", ucli."position"
    )
    SELECT
      v.list_count,
      v.incoming_count,
      v.unique_incoming_count,
      v.current_count,
      v.matched_count,
      v.invalid_id,
      (SELECT count(*)::int FROM updated_rows) AS updated_count
    FROM validation v;
  `;

  const results = await sql.query<{
    list_count: number;
    incoming_count: number;
    unique_incoming_count: number;
    current_count: number;
    matched_count: number;
    invalid_id: string | null;
    updated_count: number;
  }>(atomicReorderQuery, [userId, listId, resolvedOrderedIds]);

  const result = results[0];

  if (!result || result.list_count === 0) {
    const listCheck = await sql.query<{ id: string; userId: string }>(
      `SELECT "id", "userId" FROM "user_custom_list" WHERE "id" = $1 LIMIT 1`,
      [listId],
    );

    if (listCheck.length === 0) {
      throw new Error("Lista não encontrada.");
    }
    throw new Error("Você não tem permissão para modificar esta lista.");
  }

  if (result.incoming_count !== result.unique_incoming_count) {
    throw new Error("A lista de reordenação contém IDs duplicados.");
  }

  if (result.invalid_id) {
    throw new Error(
      `O anime '${result.invalid_id}' não pertence a esta lista.`,
    );
  }

  if (
    result.incoming_count !== result.current_count ||
    result.matched_count !== result.current_count
  ) {
    throw new Error(
      `A nova ordem deve conter exatamente todos os ${result.current_count} animes desta lista.`,
    );
  }

  if (result.updated_count !== result.incoming_count) {
    throw new Error(
      "Falha ao atualizar a ordenação dos animes na lista.",
    );
  }

  // Atualiza o updatedAt da lista mãe
  await sql.query(
    `UPDATE "user_custom_list" SET "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`,
    [listId],
  );

  return {
    success: true,
    listId,
    updatedCount: result.updated_count,
  };
}

/**
 * 8. reorderProfileListItems — Reordenar animes de uma lista personalizada.
 * Validação rigorosa de todos os IDs informados (sem duplicatas, sem omissões e sem itens
 * de outras listas) e atualização atômica de posições sob bloqueio da linha da lista.
 */
export const reorderProfileListItems = createServerFn({
  method: "POST",
})
  .middleware([authMiddleware])
  .validator(reorderProfileListItemsSchema)
  .handler(
    async ({
      context,
      data,
    }): Promise<{
      success: boolean;
      listId: string;
      updatedCount: number;
    }> => {
      const [profileSql, catalogSql] = await Promise.all([
        getProfileSql(),
        (await import("@/lib/catalog-db")).getCatalogSql(),
      ]);
      return executeReorderProfileListItems(profileSql, context.userId, data, catalogSql);
    },
  );
