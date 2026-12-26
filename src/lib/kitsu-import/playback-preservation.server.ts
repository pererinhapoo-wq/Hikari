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
  url_path: string | null;
  page_url: string | null;
  direct_url: string | null;
}

export interface PlaybackSnapshot {
  capturedAt: string;
  episodes: PreservedEpisodePlayback[];
  sources: PreservedEpisodeSource[];
  totalPlayableUrls: number;
}

export interface PendingPlaybackReassociation {
  kind: "episode_playback" | "episode_source";
  id: string;
  animeId: string | null;
  seasonNumber: number | null;
  number: number | null;
  kitsuId: number | null;
  reason:
    | "no_matching_episode"
    | "ambiguous_target"
    | "missing_verified_anime_identity";
}

export interface PlaybackReassociationReport {
  mode: "DRY_RUN" | "EXECUTE";
  matchedByExactId: number;
  matchedByAnimeSeasonNumber: number;
  matchedByKitsuIdSeasonNumber: number;
  sourcesReassociated: number;
  episodesRestored: number;
  pendingReassociation: PendingPlaybackReassociation[];
  orphanEpisodeSourceIds: string[];
  ok: boolean;
}

function nonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed ? trimmed : null;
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

/**
 * Identifica e captura todas as fontes de reprodução próprias do Hikari
 * (episode_sources + catalog_episode com videoUrl..videoUrl5 / metadados de reprodução),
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
    const srcRes = await episodesClient.execute(
      `SELECT "id", "episode_id", "provider", "external_id", "lang", "quality",
              "priority", "status", "url_path", "page_url", "direct_url"
       FROM "episode_sources"`,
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
        url_path: nonEmptyString(r.url_path),
        page_url: nonEmptyString(r.page_url),
        direct_url: nonEmptyString(r.direct_url),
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
    const epRes = await episodesClient.execute(
      `SELECT "id", "animeId", "seasonNumber", "number", "title",
              "videoUrl", "videoUrl2", "videoUrl3", "videoUrl4", "videoUrl5",
              "audio", "opening_start_seconds", "opening_end_seconds",
              "badge_lancamento", "badge_novo", "badge_final",
              "published", "publishedAt"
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
      const urlCount = countEpisodeUrls({
        videoUrl,
        videoUrl2,
        videoUrl3,
        videoUrl4,
        videoUrl5,
      });
      const hasAudio = nonEmptyString(r.audio) !== null;
      const hasOpening =
        r.opening_start_seconds !== null && r.opening_start_seconds !== undefined;
      const hasBadge =
        Number(r.badge_lancamento ?? 0) === 1 ||
        Number(r.badge_novo ?? 0) === 1 ||
        Number(r.badge_final ?? 0) === 1;
      const isReferenced = referencedEpisodeIds.has(id);

      if (urlCount === 0 && !hasAudio && !hasOpening && !hasBadge && !isReferenced) {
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
        audio: nonEmptyString(r.audio),
        opening_start_seconds:
          typeof r.opening_start_seconds === "number"
            ? r.opening_start_seconds
            : null,
        opening_end_seconds:
          typeof r.opening_end_seconds === "number"
            ? r.opening_end_seconds
            : null,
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
 * Detecta fontes em episode_sources que não apontam para nenhum episódio existente.
 */
export async function findOrphanEpisodeSources(
  episodesClient: Client,
): Promise<string[]> {
  const tables = await listTables(episodesClient);
  if (!tables.has("episode_sources") || !tables.has("catalog_episode")) {
    return [];
  }
  const epRes = await episodesClient.execute(`SELECT "id" FROM "catalog_episode"`);
  const validEpIds = new Set(
    epRes.rows.map((r) => String((r as Record<string, unknown>).id ?? "")),
  );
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
 * Reassocia fontes de reprodução e URLs preservadas usando APENAS identificadores confiáveis:
 * 1) match exato por episode.id
 * 2) match único por (animeId, seasonNumber, number)
 * 3) match único por (kitsuId, seasonNumber, number) resolvido via catalog_anime.kitsuId
 *
 * NUNCA associa somente por número de episódio e NUNCA descarta fontes sem match seguro.
 */
export async function reassociatePlaybackSnapshot(
  snapshot: PlaybackSnapshot,
  options: {
    episodesClient: Client;
    catalogClient?: Client | null;
    dryRun?: boolean;
  },
): Promise<PlaybackReassociationReport> {
  const dryRun = options.dryRun !== false;
  const { episodesClient, catalogClient } = options;

  const targetEpRes = await episodesClient.execute(
    `SELECT "id", "animeId", "seasonNumber", "number" FROM "catalog_episode"`,
  );
  const targetsById = new Map<
    string,
    { id: string; animeId: string; seasonNumber: number; number: number }
  >();
  const targetsByAnimeSeasonNum = new Map<string, string[]>();
  const targetsByAnimeId = new Map<string, Array<{ id: string; seasonNumber: number; number: number }>>();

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

  // Index canonical animeId(s) by verified kitsuId from hikari-catalog
  const animeIdsByKitsuId = new Map<number, string[]>();
  if (catalogClient) {
    const catRes = await catalogClient.execute(
      `SELECT "id", "kitsuId" FROM "catalog_anime" WHERE "kitsuId" IS NOT NULL`,
    );
    for (const raw of catRes.rows) {
      const r = raw as Record<string, unknown>;
      const kitsuId = Number(r.kitsuId);
      const id = String(r.id ?? "");
      if (!Number.isSafeInteger(kitsuId) || kitsuId <= 0 || !id) continue;
      const list = animeIdsByKitsuId.get(kitsuId) ?? [];
      list.push(id);
      animeIdsByKitsuId.set(kitsuId, list);
    }
  }

  let matchedByExactId = 0;
  let matchedByAnimeSeasonNumber = 0;
  let matchedByKitsuIdSeasonNumber = 0;
  let sourcesReassociated = 0;
  let episodesRestored = 0;
  const pendingReassociation: PendingPlaybackReassociation[] = [];
  const oldToNewEpisodeId = new Map<string, string>();

  const epByOldId = new Map(snapshot.episodes.map((e) => [e.id, e]));

  for (const oldEp of snapshot.episodes) {
    let targetId: string | null = null;

    if (targetsById.has(oldEp.id)) {
      targetId = oldEp.id;
      matchedByExactId += 1;
    } else {
      const asnKey = `${oldEp.animeId}::${oldEp.seasonNumber}::${oldEp.number}`;
      const asnMatches = targetsByAnimeSeasonNum.get(asnKey) ?? [];
      if (asnMatches.length === 1) {
        targetId = asnMatches[0]!;
        matchedByAnimeSeasonNumber += 1;
      } else if (asnMatches.length > 1) {
        pendingReassociation.push({
          kind: "episode_playback",
          id: oldEp.id,
          animeId: oldEp.animeId,
          seasonNumber: oldEp.seasonNumber,
          number: oldEp.number,
          kitsuId: oldEp.kitsuId,
          reason: "ambiguous_target",
        });
        continue;
      } else if (oldEp.kitsuId && oldEp.kitsuId > 0) {
        const candidateAnimeIds = animeIdsByKitsuId.get(oldEp.kitsuId) ?? [
          `kitsu-${oldEp.kitsuId}`,
        ];
        const kitsuTargetIds: string[] = [];
        for (const candAnimeId of candidateAnimeIds) {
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
        const uniqueTargets = Array.from(new Set(kitsuTargetIds));
        if (uniqueTargets.length === 1) {
          targetId = uniqueTargets[0]!;
          matchedByKitsuIdSeasonNumber += 1;
        } else if (uniqueTargets.length > 1) {
          pendingReassociation.push({
            kind: "episode_playback",
            id: oldEp.id,
            animeId: oldEp.animeId,
            seasonNumber: oldEp.seasonNumber,
            number: oldEp.number,
            kitsuId: oldEp.kitsuId,
            reason: "ambiguous_target",
          });
          continue;
        } else {
          pendingReassociation.push({
            kind: "episode_playback",
            id: oldEp.id,
            animeId: oldEp.animeId,
            seasonNumber: oldEp.seasonNumber,
            number: oldEp.number,
            kitsuId: oldEp.kitsuId,
            reason: "no_matching_episode",
          });
          continue;
        }
      } else {
        pendingReassociation.push({
          kind: "episode_playback",
          id: oldEp.id,
          animeId: oldEp.animeId,
          seasonNumber: oldEp.seasonNumber,
          number: oldEp.number,
          kitsuId: null,
          reason: "missing_verified_anime_identity",
        });
        continue;
      }
    }

    oldToNewEpisodeId.set(oldEp.id, targetId);

    const hasPlaybackFields =
      countEpisodeUrls(oldEp) > 0 ||
      oldEp.audio !== null ||
      oldEp.opening_start_seconds !== null ||
      oldEp.badge_lancamento === 1 ||
      oldEp.badge_novo === 1 ||
      oldEp.badge_final === 1;

    if (hasPlaybackFields && !dryRun) {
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
                "badge_final" = MAX("badge_final", ?),
                "updatedAt" = ?
              WHERE "id" = ?`,
        args: [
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
          new Date().toISOString(),
          targetId,
        ],
      });
      episodesRestored += 1;
    } else if (hasPlaybackFields) {
      episodesRestored += 1;
    }
  }

  for (const src of snapshot.sources) {
    if (targetsById.has(src.episode_id)) {
      continue;
    }
    const remappedTargetId = oldToNewEpisodeId.get(src.episode_id);
    if (remappedTargetId && remappedTargetId !== src.episode_id) {
      if (!dryRun) {
        await episodesClient.execute({
          sql: `UPDATE "episode_sources" SET "episode_id" = ? WHERE "id" = ?`,
          args: [remappedTargetId, src.id],
        });
      }
      sourcesReassociated += 1;
      continue;
    }

    const oldEp = epByOldId.get(src.episode_id);
    pendingReassociation.push({
      kind: "episode_source",
      id: src.id,
      animeId: oldEp?.animeId ?? null,
      seasonNumber: oldEp?.seasonNumber ?? null,
      number: oldEp?.number ?? null,
      kitsuId: oldEp?.kitsuId ?? null,
      reason: oldEp ? "no_matching_episode" : "missing_verified_anime_identity",
    });
  }

  const orphanEpisodeSourceIds = await findOrphanEpisodeSources(episodesClient);

  return {
    mode: dryRun ? "DRY_RUN" : "EXECUTE",
    matchedByExactId,
    matchedByAnimeSeasonNumber,
    matchedByKitsuIdSeasonNumber,
    sourcesReassociated,
    episodesRestored,
    pendingReassociation,
    orphanEpisodeSourceIds,
    ok: pendingReassociation.length === 0 && orphanEpisodeSourceIds.length === 0,
  };
}
