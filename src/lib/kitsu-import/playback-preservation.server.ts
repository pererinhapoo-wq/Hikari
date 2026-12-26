import type { Client } from "@libsql/client/web";

export interface PreservedEpisodePlayback {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
  hikari_player_episode_id?: string | null;
  audio: string | null;
  opening_start_seconds: number | null;
  opening_end_seconds: number | null;
  badge_lancamento: number;
  badge_novo: number;
  badge_final: number;
  published: number;
  publishedAt: string | null;
  kitsuId: number | null;
  malId: number | null;
  anilistId: number | null;
}

export interface PreservedEpisodeSource {
  id: string;
  episode_id: string;
  provider: string;
  external_id: string;
  lang: string;
  quality: string | null;
  priority: number;
  status: string;
  fail_count?: number;
  last_checked_at?: string | null;
  name_path?: string | null;
  url_path: string | null;
  img_url?: string | null;
  page_url: string | null;
  direct_url: string | null;
  resolved_at?: string | null;
  created_at?: string | null;
}

export interface PlaybackSnapshot {
  capturedAt: string;
  episodes: PreservedEpisodePlayback[];
  sources: PreservedEpisodeSource[];
  totalPlayableUrls: number;
}

export type PendingReassociationReason =
  | "no_matching_episode"
  | "ambiguous_target"
  | "missing_verified_anime_identity"
  | "anime_missing_in_catalog";

export interface PendingPlaybackReassociation {
  kind: "episode_playback" | "episode_source";
  id: string;
  animeId: string | null;
  seasonNumber: number | null;
  number: number | null;
  kitsuId: number | null;
  reason: PendingReassociationReason;
  candidateIds?: string[];
}

export interface PlaybackReassociationReport {
  mode: "DRY_RUN" | "EXECUTE";
  matchedByExactId: number;
  matchedByAnimeSeasonNumber: number;
  matchedByKitsuIdSeasonNumber: number;
  sourcesReassociated: number;
  sourcesRecreated: number;
  sourcesMaintained: number;
  sourcesSkippedUnresolved: number;
  episodesRestored: number;
  ambiguousMatches: PendingPlaybackReassociation[];
  pendingReassociation: PendingPlaybackReassociation[];
  orphanEpisodeSourceIds: string[];
  ok: boolean;
}

const EPISODE_SOURCE_ALL_COLUMNS = [
  "id",
  "episode_id",
  "provider",
  "external_id",
  "lang",
  "quality",
  "priority",
  "status",
  "fail_count",
  "last_checked_at",
  "name_path",
  "url_path",
  "img_url",
  "page_url",
  "direct_url",
  "resolved_at",
  "created_at",
] as const;

function nonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
}

function nullableNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

function countEpisodeUrls(ep: {
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
}): number {
  let count = 0;
  if (ep.videoUrl) count += 1;
  if (ep.videoUrl2) count += 1;
  if (ep.videoUrl3) count += 1;
  if (ep.videoUrl4) count += 1;
  if (ep.videoUrl5) count += 1;
  return count;
}

async function listTables(client: Client): Promise<Set<string>> {
  const res = await client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return new Set(
    res.rows.map((r) => String((r as Record<string, unknown>).name ?? "")),
  );
}

async function listTableColumns(
  client: Client,
  table: string,
): Promise<Set<string>> {
  if (!/^[a-zA-Z0-9_]+$/.test(table)) {
    throw new Error(`Identificador de tabela inválido: "${table}"`);
  }
  const res = await client.execute(`PRAGMA table_info("${table}")`);
  return new Set(
    res.rows.map((r) => String((r as Record<string, unknown>).name ?? "")),
  );
}

function sourceUniqueKey(
  episodeId: string,
  provider: string,
  lang: string,
  urlPath: string | null,
): string | null {
  const cleanUrl = nonEmptyString(urlPath);
  if (!cleanUrl) return null;
  return `${episodeId}::${provider}::${lang}::${cleanUrl}`;
}

function pickCanonicalSubset(
  candidateIds: string[],
  canonicalEpisodeIds?: ReadonlySet<string>,
): string[] {
  const unique = Array.from(new Set(candidateIds));
  if (!canonicalEpisodeIds || canonicalEpisodeIds.size === 0 || unique.length <= 1) {
    return unique;
  }
  const canonicalOnly = unique.filter((id) => canonicalEpisodeIds.has(id));
  return canonicalOnly.length > 0 ? canonicalOnly : unique;
}

/**
 * Identifica e captura todas as fontes de reprodução próprias do Hikari
 * (todas as 17 colunas de episode_sources + catalog_episode com videoUrl..videoUrl5,
 * audio, opening_start/end, badges e hikari_player_episode_id quando existir),
 * enriquecendo com kitsuId/malId/anilistId quando hikari-catalog estiver disponível.
 */
export async function snapshotPlaybackData(
  episodesClient: Client,
  catalogClient?: Client | null,
): Promise<PlaybackSnapshot> {
  const epTables = await listTables(episodesClient);
  const sources: PreservedEpisodeSource[] = [];
  const referencedEpisodeIds = new Set<string>();

  if (epTables.has("episode_sources")) {
    const srcCols = await listTableColumns(episodesClient, "episode_sources");
    const selectCols = EPISODE_SOURCE_ALL_COLUMNS.filter((c) => srcCols.has(c))
      .map((c) => `"${c}"`)
      .join(", ");
    const srcRes = await episodesClient.execute(
      `SELECT ${selectCols} FROM "episode_sources"`,
    );
    for (const raw of srcRes.rows) {
      const r = raw as Record<string, unknown>;
      const epId = String(r.episode_id ?? "").trim();
      if (epId) referencedEpisodeIds.add(epId);
      sources.push({
        id: String(r.id ?? ""),
        episode_id: epId,
        provider: String(r.provider ?? ""),
        external_id: String(r.external_id ?? ""),
        lang: String(r.lang ?? "sub"),
        quality: nonEmptyString(r.quality),
        priority: Number(r.priority ?? 0),
        status: String(r.status ?? "active"),
        fail_count: Number(r.fail_count ?? 0),
        last_checked_at: nonEmptyString(r.last_checked_at),
        name_path: nonEmptyString(r.name_path),
        url_path: nonEmptyString(r.url_path),
        img_url: nonEmptyString(r.img_url),
        page_url: nonEmptyString(r.page_url),
        direct_url: nonEmptyString(r.direct_url),
        resolved_at: nonEmptyString(r.resolved_at),
        created_at: nonEmptyString(r.created_at),
      });
    }
  }

  // Resolve anime external IDs from hikari-catalog (read-only) for reliable future reassociation
  const animeExternalMap = new Map<
    string,
    { kitsuId: number | null; malId: number | null; anilistId: number | null }
  >();
  if (catalogClient) {
    const catTables = await listTables(catalogClient);
    if (catTables.has("catalog_anime")) {
      const aRes = await catalogClient.execute(
        `SELECT "id", "kitsuId", "malId", "anilistId" FROM "catalog_anime"`,
      );
      for (const raw of aRes.rows) {
        const r = raw as Record<string, unknown>;
        const id = String(r.id ?? "");
        if (!id) continue;
        animeExternalMap.set(id, {
          kitsuId: typeof r.kitsuId === "number" ? r.kitsuId : null,
          malId: typeof r.malId === "number" ? r.malId : null,
          anilistId: typeof r.anilistId === "number" ? r.anilistId : null,
        });
      }
    }
  }

  const episodes: PreservedEpisodePlayback[] = [];
  let totalPlayableUrls = 0;

  if (epTables.has("catalog_episode")) {
    const epCols = await listTableColumns(episodesClient, "catalog_episode");
    const hasPlayerEpIdCol = epCols.has("hikari_player_episode_id");
    const extraPlayerSelect = hasPlayerEpIdCol
      ? `, "hikari_player_episode_id"`
      : "";
    const epRes = await episodesClient.execute(
      `SELECT "id", "animeId", "seasonNumber", "number", "title",
              "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
              "audio", "opening_start_seconds", "opening_end_seconds",
              "badge_lancamento", "badge_novo", "badge_final",
              "published", "publishedAt"${extraPlayerSelect}
       FROM "catalog_episode"`,
    );

    for (const raw of epRes.rows) {
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? "");
      const videoUrl = nonEmptyString(r.videoUrl);
      const videoUrl2 = nonEmptyString(r.videoUrl2);
      const videoUrl3 = nonEmptyString(r.videoUrl3);
      const videoUrl4 = nonEmptyString(r.videoUrl4);
      const videoUrl5 = nonEmptyString(r.videoUrl5);
      const hikariPlayerEpisodeId = hasPlayerEpIdCol
        ? nonEmptyString(r.hikari_player_episode_id)
        : null;
      const urlCount = countEpisodeUrls({
        videoUrl,
        videoUrl2,
        videoUrl3,
        videoUrl4,
        videoUrl5,
      });
      const hasAudio = nonEmptyString(r.audio) !== null;
      const openingStart = nullableNumber(r.opening_start_seconds);
      const openingEnd = nullableNumber(r.opening_end_seconds);
      const hasOpening = openingStart !== null || openingEnd !== null;
      const hasBadge =
        Number(r.badge_lancamento ?? 0) === 1 ||
        Number(r.badge_novo ?? 0) === 1 ||
        Number(r.badge_final ?? 0) === 1;
      const isReferenced = referencedEpisodeIds.has(id);

      if (
        urlCount === 0 &&
        !hasAudio &&
        !hasOpening &&
        !hasBadge &&
        !hikariPlayerEpisodeId &&
        !isReferenced
      ) {
        continue;
      }

      const animeId = String(r.animeId ?? "");
      const ext = animeExternalMap.get(animeId);
      const fallbackKitsuMatch = animeId.match(/^kitsu-(\d+)$/);
      const kitsuId =
        ext?.kitsuId ??
        (fallbackKitsuMatch ? Number(fallbackKitsuMatch[1]) : null);

      totalPlayableUrls += urlCount;
      episodes.push({
        id,
        animeId,
        seasonNumber: Number(r.seasonNumber ?? 1),
        number: Number(r.number ?? 0),
        title: nonEmptyString(r.title),
        videoUrl,
        videoUrl2,
        videoUrl3,
        videoUrl4,
        videoUrl5,
        ...(hasPlayerEpIdCol
          ? { hikari_player_episode_id: hikariPlayerEpisodeId }
          : {}),
        audio: nonEmptyString(r.audio),
        opening_start_seconds: openingStart,
        opening_end_seconds: openingEnd,
        badge_lancamento: Number(r.badge_lancamento ?? 0) ? 1 : 0,
        badge_novo: Number(r.badge_novo ?? 0) ? 1 : 0,
        badge_final: Number(r.badge_final ?? 0) ? 1 : 0,
        published: Number(r.published ?? 1) ? 1 : 0,
        publishedAt: nonEmptyString(r.publishedAt),
        kitsuId,
        malId: ext?.malId ?? null,
        anilistId: ext?.anilistId ?? null,
      });
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    episodes,
    sources,
    totalPlayableUrls,
  };
}

/**
 * Detecta fontes em episode_sources que não apontam para nenhum episódio existente
 * ou (quando catalogClient é fornecido) cujo episódio pertence a um anime ausente
 * em hikari-catalog.
 */
export async function findOrphanEpisodeSources(
  episodesClient: Client,
  catalogClient?: Client | null,
): Promise<string[]> {
  const tables = await listTables(episodesClient);
  if (!tables.has("episode_sources") || !tables.has("catalog_episode")) {
    return [];
  }

  let validCatalogAnimeIds: Set<string> | null = null;
  if (catalogClient) {
    const catTables = await listTables(catalogClient);
    if (catTables.has("catalog_anime")) {
      const catRes = await catalogClient.execute(
        `SELECT "id" FROM "catalog_anime"`,
      );
      validCatalogAnimeIds = new Set(
        catRes.rows.map((r) => String((r as Record<string, unknown>).id ?? "")),
      );
    }
  }

  const epRes = await episodesClient.execute(
    `SELECT "id", "animeId" FROM "catalog_episode"`,
  );
  const validEpIds = new Set<string>();
  for (const raw of epRes.rows) {
    const r = raw as Record<string, unknown>;
    const id = String(r.id ?? "");
    const animeId = String(r.animeId ?? "");
    if (!id) continue;
    if (validCatalogAnimeIds && !validCatalogAnimeIds.has(animeId)) continue;
    validEpIds.add(id);
  }

  const srcRes = await episodesClient.execute(
    `SELECT "id", "episode_id" FROM "episode_sources"`,
  );
  return srcRes.rows
    .filter(
      (r) => !validEpIds.has(String((r as Record<string, unknown>).episode_id ?? "")),
    )
    .map((r) => String((r as Record<string, unknown>).id ?? ""));
}

/**
 * Reassocia fontes de reprodução e URLs preservadas e recria de forma idempotente
 * linhas de episode_sources que tenham sido removidas durante a reconstrução.
 *
 * Ordem de prioridade (evita prender fontes a IDs legados quando existe episódio canônico novo):
 * 1) Match inequívoco por (kitsuId verificado em hikari-catalog, seasonNumber, number),
 *    priorizando episódios canônicos importados (canonicalEpisodeIds).
 * 2) Match inequívoco por (animeId existente em hikari-catalog, seasonNumber, number).
 * 3) Match exato por episode.id SOMENTE se o anime existir em hikari-catalog e não houver
 *    episódio canônico divergente.
 *
 * NUNCA associa somente por número de episódio, NUNCA aceita anime ausente no catálogo
 * reconstruído e NUNCA descarta fontes sem match seguro.
 */
export async function reassociatePlaybackSnapshot(
  snapshot: PlaybackSnapshot,
  options: {
    episodesClient: Client;
    catalogClient?: Client | null;
    canonicalEpisodeIds?: ReadonlySet<string>;
    dryRun?: boolean;
  },
): Promise<PlaybackReassociationReport> {
  const dryRun = options.dryRun !== false;
  const { episodesClient, catalogClient, canonicalEpisodeIds } = options;

  const epTables = await listTables(episodesClient);
  const epCols = epTables.has("catalog_episode")
    ? await listTableColumns(episodesClient, "catalog_episode")
    : new Set<string>();
  const hasPlayerEpIdCol = epCols.has("hikari_player_episode_id");
  const srcCols = epTables.has("episode_sources")
    ? await listTableColumns(episodesClient, "episode_sources")
    : new Set<string>();

  const targetEpRes = await episodesClient.execute(
    `SELECT "id", "animeId", "seasonNumber", "number" FROM "catalog_episode"`,
  );
  const targetsById = new Map<
    string,
    { id: string; animeId: string; seasonNumber: number; number: number }
  >();
  const targetsByAnimeSeasonNum = new Map<string, string[]>();
  const targetsByAnimeId = new Map<
    string,
    Array<{ id: string; seasonNumber: number; number: number }>
  >();

  for (const raw of targetEpRes.rows) {
    const r = raw as Record<string, unknown>;
    const id = String(r.id ?? "");
    const animeId = String(r.animeId ?? "");
    const seasonNumber = Number(r.seasonNumber ?? 1);
    const number = Number(r.number ?? 0);
    if (!id) continue;
    targetsById.set(id, { id, animeId, seasonNumber, number });

    const key = `${animeId}::${seasonNumber}::${number}`;
    const list = targetsByAnimeSeasonNum.get(key) ?? [];
    list.push(id);
    targetsByAnimeSeasonNum.set(key, list);

    const byAnime = targetsByAnimeId.get(animeId) ?? [];
    byAnime.push({ id, seasonNumber, number });
    targetsByAnimeId.set(animeId, byAnime);
  }

  // Index canonical animeId(s) and valid catalog anime set from hikari-catalog
  const validCatalogAnimeIds = new Set<string>();
  const animeIdsByKitsuId = new Map<number, string[]>();
  const hasCatalogCheck = Boolean(catalogClient);
  if (catalogClient) {
    const catRes = await catalogClient.execute(
      `SELECT "id", "kitsuId" FROM "catalog_anime"`,
    );
    for (const raw of catRes.rows) {
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? "");
      if (!id) continue;
      validCatalogAnimeIds.add(id);
      const kitsuId = Number(r.kitsuId);
      if (Number.isSafeInteger(kitsuId) && kitsuId > 0) {
        const list = animeIdsByKitsuId.get(kitsuId) ?? [];
        list.push(id);
        animeIdsByKitsuId.set(kitsuId, list);
      }
    }
  }

  const isAnimeValid = (animeId: string): boolean =>
    !hasCatalogCheck || validCatalogAnimeIds.has(animeId);

  let matchedByExactId = 0;
  let matchedByAnimeSeasonNumber = 0;
  let matchedByKitsuIdSeasonNumber = 0;
  let sourcesReassociated = 0;
  let sourcesRecreated = 0;
  let sourcesMaintained = 0;
  let sourcesSkippedUnresolved = 0;
  let episodesRestored = 0;
  const ambiguousMatches: PendingPlaybackReassociation[] = [];
  const pendingReassociation: PendingPlaybackReassociation[] = [];
  const oldToNewEpisodeId = new Map<string, string>();
  const pendingEpisodeReason = new Map<string, PendingReassociationReason>();
  const pendingEpisodeCandidates = new Map<string, string[] | undefined>();

  const epByOldId = new Map(snapshot.episodes.map((e) => [e.id, e]));

  const recordPending = (entry: PendingPlaybackReassociation): void => {
    pendingReassociation.push(entry);
    if (entry.reason === "ambiguous_target") {
      ambiguousMatches.push(entry);
    }
    if (entry.kind === "episode_playback") {
      pendingEpisodeReason.set(entry.id, entry.reason);
      pendingEpisodeCandidates.set(entry.id, entry.candidateIds);
    }
  };

  for (const oldEp of snapshot.episodes) {
    let targetId: string | null = null;
    let resolvedVia: "exact" | "asn" | "kitsu" | null = null;
    let resolvedAmbiguous = false;

    // Prioridade 1: match por (kitsuId verificado, seasonNumber, number), priorizando episódios canônicos
    if (oldEp.kitsuId && oldEp.kitsuId > 0) {
      const candidateAnimeIds = hasCatalogCheck
        ? (animeIdsByKitsuId.get(oldEp.kitsuId) ?? [])
        : [`kitsu-${oldEp.kitsuId}`];
      const kitsuTargetIds: string[] = [];
      for (const candAnimeId of candidateAnimeIds) {
        if (!isAnimeValid(candAnimeId)) continue;
        const eps = targetsByAnimeId.get(candAnimeId) ?? [];
        for (const ep of eps) {
          if (
            ep.seasonNumber === oldEp.seasonNumber &&
            ep.number === oldEp.number
          ) {
            kitsuTargetIds.push(ep.id);
          }
        }
      }
      const picked = pickCanonicalSubset(kitsuTargetIds, canonicalEpisodeIds);
      if (picked.length === 1) {
        targetId = picked[0]!;
        resolvedVia = targetId === oldEp.id ? "exact" : "kitsu";
      } else if (picked.length > 1) {
        resolvedAmbiguous = true;
        recordPending({
          kind: "episode_playback",
          id: oldEp.id,
          animeId: oldEp.animeId,
          seasonNumber: oldEp.seasonNumber,
          number: oldEp.number,
          kitsuId: oldEp.kitsuId,
          reason: "ambiguous_target",
          candidateIds: picked,
        });
        continue;
      }
    }

    // Prioridade 2: match único por (animeId válido no catálogo, seasonNumber, number)
    if (!targetId && !resolvedAmbiguous && isAnimeValid(oldEp.animeId)) {
      const asnKey = `${oldEp.animeId}::${oldEp.seasonNumber}::${oldEp.number}`;
      const asnMatches = targetsByAnimeSeasonNum.get(asnKey) ?? [];
      const picked = pickCanonicalSubset(asnMatches, canonicalEpisodeIds);
      if (picked.length === 1) {
        targetId = picked[0]!;
        resolvedVia = targetId === oldEp.id ? "exact" : "asn";
      } else if (picked.length > 1) {
        resolvedAmbiguous = true;
        recordPending({
          kind: "episode_playback",
          id: oldEp.id,
          animeId: oldEp.animeId,
          seasonNumber: oldEp.seasonNumber,
          number: oldEp.number,
          kitsuId: oldEp.kitsuId,
          reason: "ambiguous_target",
          candidateIds: picked,
        });
        continue;
      }
    }

    // Prioridade 3: match exato por episode.id SOMENTE se o anime existir no catálogo
    if (!targetId && !resolvedAmbiguous && targetsById.has(oldEp.id)) {
      const exactEp = targetsById.get(oldEp.id)!;
      if (isAnimeValid(exactEp.animeId)) {
        targetId = exactEp.id;
        resolvedVia = "exact";
      } else {
        recordPending({
          kind: "episode_playback",
          id: oldEp.id,
          animeId: exactEp.animeId,
          seasonNumber: oldEp.seasonNumber,
          number: oldEp.number,
          kitsuId: oldEp.kitsuId,
          reason: "anime_missing_in_catalog",
        });
        continue;
      }
    }

    if (!targetId) {
      const animeMissing =
        hasCatalogCheck &&
        !isAnimeValid(oldEp.animeId) &&
        !(oldEp.kitsuId && (animeIdsByKitsuId.get(oldEp.kitsuId)?.length ?? 0) > 0);
      const reason: PendingReassociationReason = animeMissing
        ? "anime_missing_in_catalog"
        : oldEp.kitsuId && oldEp.kitsuId > 0
          ? "no_matching_episode"
          : "missing_verified_anime_identity";
      recordPending({
        kind: "episode_playback",
        id: oldEp.id,
        animeId: oldEp.animeId,
        seasonNumber: oldEp.seasonNumber,
        number: oldEp.number,
        kitsuId: oldEp.kitsuId,
        reason,
      });
      continue;
    }

    if (resolvedVia === "exact") matchedByExactId += 1;
    else if (resolvedVia === "asn") matchedByAnimeSeasonNumber += 1;
    else if (resolvedVia === "kitsu") matchedByKitsuIdSeasonNumber += 1;

    oldToNewEpisodeId.set(oldEp.id, targetId);

    const hasPlaybackFields =
      countEpisodeUrls(oldEp) > 0 ||
      oldEp.audio !== null ||
      oldEp.opening_start_seconds !== null ||
      oldEp.opening_end_seconds !== null ||
      oldEp.badge_lancamento === 1 ||
      oldEp.badge_novo === 1 ||
      oldEp.badge_final === 1 ||
      Boolean(oldEp.hikari_player_episode_id);

    if (hasPlaybackFields && !dryRun) {
      const playerSetClause = hasPlayerEpIdCol
        ? `,\n                "hikari_player_episode_id" = COALESCE("hikari_player_episode_id", ?)`
        : "";
      const args: Array<string | number | null> = [
        oldEp.videoUrl,
        oldEp.videoUrl2,
        oldEp.videoUrl3,
        oldEp.videoUrl4,
        oldEp.videoUrl5,
        oldEp.audio,
        oldEp.opening_start_seconds,
        oldEp.opening_end_seconds,
        oldEp.badge_lancamento,
        oldEp.badge_novo,
        oldEp.badge_final,
      ];
      if (hasPlayerEpIdCol) {
        args.push(oldEp.hikari_player_episode_id ?? null);
      }
      args.push(new Date().toISOString(), targetId);

      await episodesClient.execute({
        sql: `UPDATE "catalog_episode" SET
                "videoUrl" = COALESCE("videoUrl", ?),
                "videoUrl2" = COALESCE("videoUrl2", ?),
                "videoUrl3" = COALESCE("videoUrl3", ?),
                "videoUrl4" = COALESCE("videoUrl4", ?),
                "videoUrl5" = COALESCE("videoUrl5", ?),
                "audio" = COALESCE("audio", ?),
                "opening_start_seconds" = COALESCE("opening_start_seconds", ?),
                "opening_end_seconds" = COALESCE("opening_end_seconds", ?),
                "badge_lancamento" = MAX("badge_lancamento", ?),
                "badge_novo" = MAX("badge_novo", ?),
                "badge_final" = MAX("badge_final", ?)${playerSetClause},
                "updatedAt" = ?
              WHERE "id" = ?`,
        args,
      });
      episodesRestored += 1;
    } else if (hasPlaybackFields) {
      episodesRestored += 1;
    }
  }

  // Load current episode_sources state (read-only) to recreate missing rows and detect collisions
  const existingSrcById = new Map<
    string,
    { id: string; episode_id: string; provider: string; lang: string; url_path: string | null }
  >();
  const existingUniqueKeys = new Set<string>();
  if (epTables.has("episode_sources")) {
    const srcRes = await episodesClient.execute(
      `SELECT "id", "episode_id", "provider", "lang", "url_path" FROM "episode_sources"`,
    );
    for (const raw of srcRes.rows) {
      const r = raw as Record<string, unknown>;
      const id = String(r.id ?? "");
      const episode_id = String(r.episode_id ?? "");
      const provider = String(r.provider ?? "");
      const lang = String(r.lang ?? "sub");
      const url_path = nonEmptyString(r.url_path);
      if (!id) continue;
      existingSrcById.set(id, { id, episode_id, provider, lang, url_path });
      const uKey = sourceUniqueKey(episode_id, provider, lang, url_path);
      if (uKey) existingUniqueKeys.add(uKey);
    }
  }

  for (const src of snapshot.sources) {
    const remappedTargetId = oldToNewEpisodeId.get(src.episode_id) ?? null;
    const hasPendingEpisodeIssue = pendingEpisodeReason.has(src.episode_id);
    const directEp = targetsById.get(src.episode_id);
    const directEpValid = directEp ? isAnimeValid(directEp.animeId) : false;
    const resolvedTargetId =
      remappedTargetId ??
      (hasPendingEpisodeIssue ? null : directEpValid ? src.episode_id : null);
    const oldEp = epByOldId.get(src.episode_id);

    const existing = existingSrcById.get(src.id);

    if (!existing) {
      // NUNCA recriar fonte usando src.episode_id como destino alternativo sem episódio validado!
      // Só recria quando resolvedTargetId foi validado (episódio existe e anime existe em hikari-catalog).
      if (!resolvedTargetId) {
        sourcesSkippedUnresolved += 1;
        const inheritedReason = pendingEpisodeReason.get(src.episode_id);
        const reason: PendingReassociationReason =
          inheritedReason ??
          (directEp && !directEpValid
            ? "anime_missing_in_catalog"
            : oldEp
              ? "no_matching_episode"
              : "missing_verified_anime_identity");
        recordPending({
          kind: "episode_source",
          id: src.id,
          animeId: oldEp?.animeId ?? directEp?.animeId ?? null,
          seasonNumber: oldEp?.seasonNumber ?? directEp?.seasonNumber ?? null,
          number: oldEp?.number ?? directEp?.number ?? null,
          kitsuId: oldEp?.kitsuId ?? null,
          reason,
          ...(pendingEpisodeCandidates.get(src.episode_id)
            ? { candidateIds: pendingEpisodeCandidates.get(src.episode_id) }
            : {}),
        });
        continue;
      }

      const uKey = sourceUniqueKey(
        resolvedTargetId,
        src.provider,
        src.lang,
        src.url_path,
      );
      if (uKey && existingUniqueKeys.has(uKey)) {
        sourcesMaintained += 1;
      } else {
        if (!dryRun && epTables.has("episode_sources")) {
          const recordMap: Record<string, string | number | null> = {
            id: src.id,
            episode_id: resolvedTargetId,
            provider: src.provider,
            external_id: src.external_id ?? "",
            lang: src.lang || "sub",
            quality: src.quality ?? null,
            priority: Number(src.priority ?? 0),
            status: src.status || "active",
            fail_count: Number(src.fail_count ?? 0),
            last_checked_at: src.last_checked_at ?? null,
            name_path: src.name_path ?? null,
            url_path: src.url_path ?? null,
            img_url: src.img_url ?? null,
            page_url: src.page_url ?? null,
            direct_url: src.direct_url ?? null,
            resolved_at: src.resolved_at ?? null,
            created_at: src.created_at ?? new Date().toISOString(),
          };
          const insertCols = EPISODE_SOURCE_ALL_COLUMNS.filter((c) =>
            srcCols.has(c),
          );
          const colList = insertCols.map((c) => `"${c}"`).join(", ");
          const placeholders = insertCols.map(() => "?").join(", ");
          const args = insertCols.map((c) => recordMap[c] ?? null);
          await episodesClient.execute({
            sql: `INSERT OR IGNORE INTO "episode_sources" (${colList}) VALUES (${placeholders})`,
            args,
          });
        }
        existingSrcById.set(src.id, {
          id: src.id,
          episode_id: resolvedTargetId,
          provider: src.provider,
          lang: src.lang,
          url_path: src.url_path,
        });
        if (uKey) existingUniqueKeys.add(uKey);
        sourcesRecreated += 1;
        if (resolvedTargetId !== src.episode_id) {
          sourcesReassociated += 1;
        }
      }
      continue;
    }

    // Linha já existe: verificar se precisa ser movida para episódio canônico novo
    if (resolvedTargetId && resolvedTargetId !== existing.episode_id) {
      const targetKey = sourceUniqueKey(
        resolvedTargetId,
        existing.provider,
        existing.lang,
        existing.url_path,
      );
      if (targetKey && existingUniqueKeys.has(targetKey)) {
        sourcesMaintained += 1;
        recordPending({
          kind: "episode_source",
          id: src.id,
          animeId: oldEp?.animeId ?? directEp?.animeId ?? null,
          seasonNumber: oldEp?.seasonNumber ?? directEp?.seasonNumber ?? null,
          number: oldEp?.number ?? directEp?.number ?? null,
          kitsuId: oldEp?.kitsuId ?? null,
          reason: "ambiguous_target",
          candidateIds: [existing.episode_id, resolvedTargetId],
        });
        continue;
      }

      if (!dryRun) {
        await episodesClient.execute({
          sql: `UPDATE "episode_sources" SET "episode_id" = ? WHERE "id" = ?`,
          args: [resolvedTargetId, src.id],
        });
      }
      const oldKey = sourceUniqueKey(
        existing.episode_id,
        existing.provider,
        existing.lang,
        existing.url_path,
      );
      if (oldKey) existingUniqueKeys.delete(oldKey);
      if (targetKey) existingUniqueKeys.add(targetKey);
      existing.episode_id = resolvedTargetId;
      sourcesReassociated += 1;
      continue;
    }

    if (resolvedTargetId && resolvedTargetId === existing.episode_id) {
      sourcesMaintained += 1;
      continue;
    }

    const inheritedReason = pendingEpisodeReason.get(src.episode_id);
    const reason: PendingReassociationReason =
      inheritedReason ??
      (directEp && !directEpValid
        ? "anime_missing_in_catalog"
        : oldEp
          ? "no_matching_episode"
          : "missing_verified_anime_identity");
    recordPending({
      kind: "episode_source",
      id: src.id,
      animeId: oldEp?.animeId ?? directEp?.animeId ?? null,
      seasonNumber: oldEp?.seasonNumber ?? directEp?.seasonNumber ?? null,
      number: oldEp?.number ?? directEp?.number ?? null,
      kitsuId: oldEp?.kitsuId ?? null,
      reason,
      ...(pendingEpisodeCandidates.get(src.episode_id)
        ? { candidateIds: pendingEpisodeCandidates.get(src.episode_id) }
        : {}),
    });
  }

  const orphanEpisodeSourceIds = await findOrphanEpisodeSources(
    episodesClient,
    catalogClient ?? null,
  );

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    matchedByExactId,
    matchedByAnimeSeasonNumber,
    matchedByKitsuIdSeasonNumber,
    sourcesReassociated,
    sourcesRecreated,
    sourcesMaintained,
    sourcesSkippedUnresolved,
    episodesRestored,
    ambiguousMatches,
    pendingReassociation,
    orphanEpisodeSourceIds,
    ok:
      pendingReassociation.length === 0 &&
      ambiguousMatches.length === 0 &&
      orphanEpisodeSourceIds.length === 0,
  };
}
