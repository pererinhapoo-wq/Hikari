import {
  animeToLocal,
  isKitsuImageUrl,
  isRemoteDefaultCdn,
  localToAnime,
  normalizeAnimeGenres,
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  normalizeImageUrl,
  type Anime,
  type AnimeRecentBadges,
  type Episode,
  type LocalAnime,
  type ResolvedMobileBannerInfo,
  type SlimAnime,
  type Season,
} from "@/lib/types";
import { overlaySlim, type OverlaySlimOptions } from "@/lib/store";
import {
  matchesAnimeSeasonYear,
  normalizeAnimeSeason,
  type OfficialAnimeSeason,
} from "@/lib/utils";
import {
  hasEpisodePlayableSource,
  isEpisodePublished,
  isHikariPlayableUrl,
  sanitizeEpisodeThumbnailUrl,
} from "@/lib/published-episodes";
import {
  buildHikariPlayerEpisodeUrl,
  normalizeHikariPlayerEpisodeId,
} from "@/lib/hikari-player";
import {
  buildClientVisibilityContext,
  filterPublicAnimes,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  normalizeCountryOfOrigin,
} from "@/lib/public-visibility";
import { mergeInheritedAnimeMetadata } from "@/lib/duplicate-metadata-inheritance";
import {
  generateUniqueEpisodeId,
  isDubbedAnimeRecord,
  isExternalEpisodeId,
} from "@/lib/episode-id";

export function overlayList(
  remote: SlimAnime[],
  locals: LocalAnime[],
  options?: OverlaySlimOptions<SlimAnime>,
): SlimAnime[] {
  const visCtx = buildClientVisibilityContext(locals);
  const overlaid = overlaySlim(
    remote,
    locals,
    (l) => localToAnime(l),
    options,
  ).map((anime) => ({
    ...anime,
    genres: normalizeAnimeGenres(anime.genres),
  }));

  return filterPublicAnimes(overlaid, visCtx);
}

export function doesLocalAnimeMatchSeason(
  local: LocalAnime,
  targetSeason: OfficialAnimeSeason,
  targetYear: number,
  options?: { allowRemoteLinked?: boolean },
): boolean {
  if (isDubbedAnimeRecord(local)) {
    return false;
  }

  const isRemoteLinked = Boolean(local.anilistId || local.malId || local.kitsuId);
  if (isRemoteLinked && !options?.allowRemoteLinked) {
    return false;
  }

  const normalizedSeason = normalizeAnimeSeason(local.season);
  if (!normalizedSeason || normalizedSeason !== targetSeason) {
    return false;
  }

  if (
    typeof local.year !== "number" ||
    !Number.isInteger(local.year) ||
    local.year !== targetYear
  ) {
    return false;
  }

  return true;
}

export function overlaySeasonList(
  remote: SlimAnime[],
  locals: LocalAnime[],
  targetSeason: OfficialAnimeSeason,
  targetYear: number,
): SlimAnime[] {
  const visCtx = buildClientVisibilityContext(locals);
  return filterPublicAnimes(
    overlaySlim(remote, locals, (l) => localToAnime(l), {
      includeExtras: (local) =>
        doesLocalAnimeMatchSeason(local, targetSeason, targetYear, {
          allowRemoteLinked: remote.length === 0,
        }),
      mapMatched: (mappedItem, remoteItem, local) => ({
        ...mappedItem,
        season:
          local.season !== undefined
            ? local.season
            : (mappedItem.season ?? remoteItem.season),
        year:
          local.year !== undefined
            ? local.year
            : (mappedItem.year ?? remoteItem.year),
      }),
    }).filter(
      (item) =>
        matchesAnimeSeasonYear(item, targetSeason, targetYear) &&
        !isDubbedAnimeRecord({
          id: item.id,
          titleRomaji: item.titles?.romaji,
          titleEnglish: item.titles?.english,
          titleNative: item.titles?.native,
          duplicateOfId: item.duplicateOfId,
        }),
    ),
    visCtx,
  );
}

function filterPublishedSeasons(seasons: Season[]): Season[] {
  return (Array.isArray(seasons) ? seasons : [])
    .filter((s): s is Season => Boolean(s && typeof s === "object"))
    .map((s) => ({
      ...s,
      episodes: (Array.isArray(s.episodes) ? s.episodes : []).filter(isEpisodePublished),
    }))
    .filter((s) => s.episodes.length > 0);
}

/**
 * Mescla temporadas locais com as temporadas remotas de forma não destrutiva,
 * garantindo que salvar/publicar 1 episódio nunca apague os outros episódios nem suas thumbnails.
 */
export function mergeSeasonsWithRemote(
  localSeasons: Season[],
  remoteSeasons?: Season[],
): Season[] {
  const safeLocal = (Array.isArray(localSeasons) ? localSeasons : [])
    .filter((s): s is Season => Boolean(s && typeof s === "object"))
    .map((s) => (Array.isArray(s.episodes) ? s : { ...s, episodes: [] }));
  const safeRemote = (Array.isArray(remoteSeasons) ? remoteSeasons : [])
    .filter((s): s is Season => Boolean(s && typeof s === "object"))
    .map((s) => (Array.isArray(s.episodes) ? s : { ...s, episodes: [] }));

  if (safeRemote.length === 0) {
    const publishedSeasons = filterPublishedSeasons(safeLocal);
    return publishedSeasons.length
      ? publishedSeasons
      : safeLocal;
  }

  const localBySeasonNum = new Map<number, Season>();
  for (const s of safeLocal) {
    localBySeasonNum.set(s.number, s);
  }

  const remoteBySeasonNum = new Map<number, Season>();
  for (const s of safeRemote) {
    remoteBySeasonNum.set(s.number, s);
  }

  const allSeasonNumbers = Array.from(
    new Set([
      ...safeLocal.map((s) => s.number),
      ...safeRemote.map((s) => s.number),
    ]),
  ).sort((a, b) => a - b);

  const merged: Season[] = [];

  for (const sNum of allSeasonNumbers) {
    const ls = localBySeasonNum.get(sNum);
    const rs = remoteBySeasonNum.get(sNum);
    const localEps = Array.isArray(ls?.episodes) ? ls.episodes : [];
    const remoteEps = Array.isArray(rs?.episodes) ? rs.episodes : [];

    const localByEpNum = new Map<number, Episode>();
    for (const ep of localEps) {
      localByEpNum.set(ep.number, ep);
    }

    const remoteByEpNum = new Map<number, Episode>();
    for (const ep of remoteEps) {
      remoteByEpNum.set(ep.number, ep);
    }

    const allEpNumbers = Array.from(
      new Set([
        ...localEps.map((e) => e.number),
        ...remoteEps.map((e) => e.number),
      ]),
    ).sort((a, b) => a - b);

    const mergedEpisodes: Episode[] = [];
    for (const epNum of allEpNumbers) {
      const lep = localByEpNum.get(epNum);
      const rep = remoteByEpNum.get(epNum);

      if (lep && rep) {
        const cleanLocalThumb = sanitizeEpisodeThumbnailUrl(lep.thumbnail);
        const cleanRemoteThumb = sanitizeEpisodeThumbnailUrl(rep.thumbnail);
        // Se o episódio local já está publicado, respeita sua thumbnail (incluindo limpeza explícita).
        // Se ainda não foi publicado/configurado, preserva a thumbnail remota caso a local esteja vazia.
        const resolvedThumb =
          cleanLocalThumb ??
          (lep.published === true ? undefined : cleanRemoteThumb ?? undefined);

        mergedEpisodes.push({
          ...rep,
          ...lep,
          thumbnail: resolvedThumb,
          title: lep.title?.trim() || rep.title?.trim() || `Episódio ${epNum}`,
          duration: lep.duration?.trim() || rep.duration?.trim() || undefined,
          synopsis: lep.synopsis?.trim() || rep.synopsis?.trim() || undefined,
          aired: lep.aired || rep.aired,
          videoUrl: lep.videoUrl,
          videoUrl2: lep.videoUrl2,
          videoUrl3: lep.videoUrl3,
          videoUrl4: lep.videoUrl4,
          videoUrl5: lep.videoUrl5,
          hikariPlayerEpisodeId:
            normalizeHikariPlayerEpisodeId(lep.hikariPlayerEpisodeId) ??
            normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ??
            undefined,
          ...(lep.audio !== undefined || rep.audio !== undefined
            ? {
                audio:
                  lep.audio !== undefined ? (lep.audio ?? undefined) : (rep.audio ?? undefined),
              }
            : {}),
          ...(lep.openingStartSeconds !== undefined || rep.openingStartSeconds !== undefined
            ? {
                openingStartSeconds:
                  lep.openingStartSeconds !== undefined
                    ? lep.openingStartSeconds
                    : rep.openingStartSeconds,
              }
            : {}),
          ...(lep.openingEndSeconds !== undefined || rep.openingEndSeconds !== undefined
            ? {
                openingEndSeconds:
                  lep.openingEndSeconds !== undefined
                    ? lep.openingEndSeconds
                    : rep.openingEndSeconds,
              }
            : {}),
          ...(lep.recentBadges !== undefined || rep.recentBadges !== undefined
            ? {
                recentBadges: normalizeAnimeRecentBadges(
                  lep.recentBadges !== undefined ? lep.recentBadges : rep.recentBadges,
                ),
              }
            : {}),
        });
      } else if (lep) {
        mergedEpisodes.push(lep);
      } else if (rep) {
        mergedEpisodes.push({
          ...rep,
          videoUrl: isHikariPlayableUrl(rep.videoUrl) ? rep.videoUrl?.trim() : undefined,
          videoUrl2: isHikariPlayableUrl(rep.videoUrl2) ? rep.videoUrl2?.trim() : undefined,
          videoUrl3: isHikariPlayableUrl(rep.videoUrl3) ? rep.videoUrl3?.trim() : undefined,
          videoUrl4: isHikariPlayableUrl(rep.videoUrl4) ? rep.videoUrl4?.trim() : undefined,
          videoUrl5: isHikariPlayableUrl(rep.videoUrl5) ? rep.videoUrl5?.trim() : undefined,
        });
      }
    }

    const seasonId = ls?.id || rs?.id || `s-${sNum}`;
    const seasonTitle =
      (ls?.title && ls.title !== `Temporada ${sNum}` ? ls.title : rs?.title) ||
      ls?.title ||
      `Temporada ${sNum}`;

    if (mergedEpisodes.length > 0 || safeRemote.length === 0) {
      merged.push({
        id: seasonId,
        number: sNum,
        title: seasonTitle,
        episodes: mergedEpisodes,
      });
    }
  }

  return merged;
}

export interface SanitizeRemoteEpisodeForAdminOptions {
  generateNewEpisodeId?: boolean;
  forceDubAudio?: boolean;
  usedIds?: Set<string>;
  forbiddenIds?: Set<string>;
}

export function sanitizeRemoteEpisodeForAdmin(
  rep: Episode,
  options?: SanitizeRemoteEpisodeForAdminOptions,
): Episode {
  const shouldGenerateNewId = Boolean(options?.generateNewEpisodeId);
  const preservedExternalId =
    typeof rep.externalEpisodeId === "string" && rep.externalEpisodeId.trim()
      ? rep.externalEpisodeId.trim()
      : isExternalEpisodeId(rep.id)
        ? rep.id.trim()
        : undefined;

  let resolvedId = rep.id;
  if (shouldGenerateNewId) {
    if (rep.id) {
      options?.forbiddenIds?.add(rep.id);
    }
    resolvedId = generateUniqueEpisodeId(options?.usedIds, options?.forbiddenIds);
    options?.usedIds?.add(resolvedId);
  } else {
    options?.usedIds?.add(resolvedId);
  }

  const v1 = shouldGenerateNewId
    ? undefined
    : isHikariPlayableUrl(rep.videoUrl)
      ? rep.videoUrl?.trim()
      : undefined;
  const v2 = shouldGenerateNewId
    ? undefined
    : isHikariPlayableUrl(rep.videoUrl2)
      ? rep.videoUrl2?.trim()
      : undefined;
  const v3 = shouldGenerateNewId
    ? undefined
    : isHikariPlayableUrl(rep.videoUrl3)
      ? rep.videoUrl3?.trim()
      : undefined;
  const v4 = shouldGenerateNewId
    ? undefined
    : isHikariPlayableUrl(rep.videoUrl4)
      ? rep.videoUrl4?.trim()
      : undefined;
  const v5 = shouldGenerateNewId
    ? undefined
    : isHikariPlayableUrl(rep.videoUrl5)
      ? rep.videoUrl5?.trim()
      : undefined;
  const normalizedHikariId = shouldGenerateNewId
    ? undefined
    : normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ?? undefined;
  const hasPlayable =
    Boolean(v1 || v2 || v3 || v4 || v5) ||
    buildHikariPlayerEpisodeUrl(normalizedHikariId) !== null;

  return {
    id: resolvedId,
    ...(shouldGenerateNewId && preservedExternalId
      ? { externalEpisodeId: preservedExternalId }
      : !shouldGenerateNewId && rep.externalEpisodeId
        ? { externalEpisodeId: rep.externalEpisodeId }
        : {}),
    number: rep.number,
    title: rep.title?.trim() || `Episódio ${rep.number}`,
    thumbnail: sanitizeEpisodeThumbnailUrl(rep.thumbnail) ?? undefined,
    duration: rep.duration?.trim() || undefined,
    synopsis: rep.synopsis?.trim() || undefined,
    aired: shouldGenerateNewId ? undefined : rep.aired,
    videoUrl: v1,
    videoUrl2: v2,
    videoUrl3: v3,
    videoUrl4: v4,
    videoUrl5: v5,
    hikariPlayerEpisodeId: normalizedHikariId,
    ...(options?.forceDubAudio
      ? { audio: "dub" as const }
      : rep.audio !== undefined
        ? { audio: rep.audio ?? undefined }
        : {}),
    ...(rep.audioVersion ? { audioVersion: rep.audioVersion } : {}),
    ...(rep.openingStartSeconds !== undefined
      ? { openingStartSeconds: rep.openingStartSeconds }
      : {}),
    ...(rep.openingEndSeconds !== undefined
      ? { openingEndSeconds: rep.openingEndSeconds }
      : {}),
    ...(shouldGenerateNewId
      ? { recentBadges: { lancamento: false, novo: false, final: false } }
      : rep.recentBadges !== undefined
        ? { recentBadges: normalizeAnimeRecentBadges(rep.recentBadges) }
        : {}),
    published: shouldGenerateNewId
      ? false
      : Boolean(rep.published === true && hasPlayable),
  };
}

export interface MergeSeasonsWithRemoteForAdminOptions {
  isDubbedDuplicate?: boolean;
  isCrossAnimeRemote?: boolean;
  forbiddenEpisodeIds?: Iterable<string>;
}

/**
 * Mescla temporadas locais com as temporadas remotas para exibição no Painel Administrativo,
 * preservando todos os episódios existentes e suas thumbnails sem auto-publicar episódios remotos.
 */
export function mergeSeasonsWithRemoteForAdmin(
  localSeasons: Season[],
  remoteSeasons?: Season[],
  options?: MergeSeasonsWithRemoteForAdminOptions,
): Season[] {
  const safeLocal = Array.isArray(localSeasons) ? localSeasons : [];
  const safeRemote = Array.isArray(remoteSeasons) ? remoteSeasons : [];
  const isDubbedDuplicate = Boolean(options?.isDubbedDuplicate);
  const isCrossAnimeRemote = Boolean(options?.isCrossAnimeRemote);

  const usedIds = new Set<string>();
  const forbiddenIds = new Set<string>(options?.forbiddenEpisodeIds ?? []);
  if (isDubbedDuplicate && isCrossAnimeRemote) {
    for (const rs of safeRemote) {
      for (const rep of rs?.episodes ?? []) {
        if (rep?.id) forbiddenIds.add(rep.id);
      }
    }
  }

  const ensureSafeLocalEpisodeId = (lep: Episode): Episode => {
    if (!isDubbedDuplicate) {
      if (lep.id) usedIds.add(lep.id);
      return lep;
    }
    const rawId = lep.id?.trim() || "";
    const needsNewId =
      !rawId ||
      isExternalEpisodeId(rawId) ||
      forbiddenIds.has(rawId) ||
      usedIds.has(rawId);

    if (!needsNewId) {
      usedIds.add(rawId);
      return lep;
    }

    if (rawId) {
      forbiddenIds.add(rawId);
    }
    const nextId = generateUniqueEpisodeId(usedIds, forbiddenIds);
    usedIds.add(nextId);
    const preservedExternalId =
      typeof lep.externalEpisodeId === "string" && lep.externalEpisodeId.trim()
        ? lep.externalEpisodeId.trim()
        : isExternalEpisodeId(rawId)
          ? rawId
          : undefined;
    return {
      ...lep,
      id: nextId,
      ...(preservedExternalId ? { externalEpisodeId: preservedExternalId } : {}),
      audio: lep.audio ?? ("dub" as const),
    };
  };

  if (safeRemote.length === 0) {
    if (!isDubbedDuplicate) {
      return safeLocal;
    }
    return safeLocal.map((s) => ({
      ...s,
      episodes: (s.episodes ?? []).map(ensureSafeLocalEpisodeId),
    }));
  }

  const localBySeasonNum = new Map<number, Season>();
  for (const s of safeLocal) {
    localBySeasonNum.set(s.number, s);
  }

  const remoteBySeasonNum = new Map<number, Season>();
  for (const s of safeRemote) {
    remoteBySeasonNum.set(s.number, s);
  }

  const allSeasonNumbers = Array.from(
    new Set([
      ...safeLocal.map((s) => s.number),
      ...safeRemote.map((s) => s.number),
    ]),
  ).sort((a, b) => a - b);

  const merged: Season[] = [];

  for (const sNum of allSeasonNumbers) {
    const ls = localBySeasonNum.get(sNum);
    const rs = remoteBySeasonNum.get(sNum);
    const localEps = ls?.episodes ?? [];
    const remoteEps = rs?.episodes ?? [];

    const getAudioBucket = (audio?: string | null): "sub" | "dub" =>
      normalizeEpisodeAudio(audio) === "dub" ? "dub" : "sub";
    const getSlotKey = (num: number, audio?: string | null): string =>
      `${num}:${getAudioBucket(audio)}`;

    const remoteById = new Map<string, Episode>();
    const remoteBySlot = new Map<string, Episode>();
    for (const ep of remoteEps) {
      remoteById.set(ep.id, ep);
      remoteBySlot.set(getSlotKey(ep.number, ep.audio), ep);
    }

    const matchedRemoteIds = new Set<string>();
    const pairs: Array<{ rawLep?: Episode; rep?: Episode; epNum: number }> = [];

    for (const rawLep of localEps) {
      const repById = remoteById.get(rawLep.id);
      const repBySlot = remoteBySlot.get(getSlotKey(rawLep.number, rawLep.audio));
      const rep =
        repById && !matchedRemoteIds.has(repById.id)
          ? repById
          : repBySlot && !matchedRemoteIds.has(repBySlot.id)
            ? repBySlot
            : undefined;
      if (rep) {
        matchedRemoteIds.add(rep.id);
      }
      pairs.push({ rawLep, rep, epNum: rawLep.number });
    }

    for (const rep of remoteEps) {
      if (matchedRemoteIds.has(rep.id)) continue;
      pairs.push({ rep, epNum: rep.number });
    }

    pairs.sort((a, b) => {
      if (a.epNum !== b.epNum) return a.epNum - b.epNum;
      const aAudio = getAudioBucket(a.rawLep?.audio ?? a.rep?.audio);
      const bAudio = getAudioBucket(b.rawLep?.audio ?? b.rep?.audio);
      return aAudio === bAudio ? 0 : aAudio === "sub" ? -1 : 1;
    });

    const mergedEpisodes: Episode[] = [];
    for (const { rawLep, rep, epNum } of pairs) {
      if (rawLep && rep) {
        const lep = ensureSafeLocalEpisodeId(rawLep);
        const cleanLocalThumb = sanitizeEpisodeThumbnailUrl(lep.thumbnail);
        const cleanRemoteThumb = sanitizeEpisodeThumbnailUrl(rep.thumbnail);
        const preservedExternalId =
          lep.externalEpisodeId?.trim() ||
          (isDubbedDuplicate && isExternalEpisodeId(rep.id)
            ? rep.id.trim()
            : undefined);

        mergedEpisodes.push({
          ...lep,
          ...(preservedExternalId ? { externalEpisodeId: preservedExternalId } : {}),
          thumbnail: cleanLocalThumb ?? cleanRemoteThumb ?? undefined,
          title: lep.title?.trim() || rep.title?.trim() || `Episódio ${epNum}`,
          duration: lep.duration?.trim() || rep.duration?.trim() || undefined,
          synopsis: lep.synopsis?.trim() || rep.synopsis?.trim() || undefined,
          aired: isDubbedDuplicate ? lep.aired : lep.aired || rep.aired,
          hikariPlayerEpisodeId:
            normalizeHikariPlayerEpisodeId(lep.hikariPlayerEpisodeId) ??
            (isDubbedDuplicate && isCrossAnimeRemote
              ? undefined
              : normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ??
                undefined),
          ...(lep.audio !== undefined || rep.audio !== undefined
            ? {
                audio:
                  lep.audio !== undefined
                    ? (lep.audio ?? undefined)
                    : isDubbedDuplicate
                      ? ("dub" as const)
                      : (rep.audio ?? undefined),
              }
            : {}),
          ...(lep.openingStartSeconds !== undefined || rep.openingStartSeconds !== undefined
            ? {
                openingStartSeconds:
                  lep.openingStartSeconds !== undefined
                    ? lep.openingStartSeconds
                    : rep.openingStartSeconds,
              }
            : {}),
          ...(lep.openingEndSeconds !== undefined || rep.openingEndSeconds !== undefined
            ? {
                openingEndSeconds:
                  lep.openingEndSeconds !== undefined
                    ? lep.openingEndSeconds
                    : rep.openingEndSeconds,
              }
            : {}),
          ...(lep.recentBadges !== undefined || rep.recentBadges !== undefined
            ? {
                recentBadges: normalizeAnimeRecentBadges(
                  lep.recentBadges !== undefined ? lep.recentBadges : rep.recentBadges,
                ),
              }
            : {}),
        });
      } else if (rawLep) {
        mergedEpisodes.push(ensureSafeLocalEpisodeId(rawLep));
      } else if (rep) {
        const shouldGenerateNewId =
          isDubbedDuplicate &&
          (isCrossAnimeRemote || isExternalEpisodeId(rep.id));
        mergedEpisodes.push(
          sanitizeRemoteEpisodeForAdmin(rep, {
            generateNewEpisodeId: shouldGenerateNewId,
            forceDubAudio: isDubbedDuplicate,
            usedIds,
            forbiddenIds,
          }),
        );
      }
    }

    const seasonId =
      ls?.id ||
      (isDubbedDuplicate && isCrossAnimeRemote ? `s-dub-${sNum}` : rs?.id) ||
      `s-${sNum}`;
    const seasonTitle =
      (ls?.title && ls.title !== `Temporada ${sNum}` ? ls.title : rs?.title) ||
      ls?.title ||
      `Temporada ${sNum}`;

    merged.push({
      id: seasonId,
      number: sNum,
      title: seasonTitle,
      episodes: mergedEpisodes,
    });
  }

  return merged;
}

export function shouldPreferRemoteMedia(
  localUrl: string | undefined,
  remoteUrl: string | undefined,
  storedMatch: Pick<LocalAnime, "updatedAt" | "syncedAt">,
  remoteCatalogUpdatedAt?: number,
  explicitlyEdited?: boolean,
): boolean {
  const cleanRemote = remoteUrl?.trim() || "";
  if (!cleanRemote) return false;
  const cleanLocal = localUrl?.trim() || "";
  if (!cleanLocal) return true;
  if (explicitlyEdited === true) {
    return false;
  }
  if (normalizeImageUrl(cleanLocal) === normalizeImageUrl(cleanRemote)) {
    return false;
  }

  // Preservar imagens válidas do Kitsu diante de URLs padrão de outras CDNs (ex.: AniList/MAL),
  // evitando que o fallback do AniList ou um registro de episódio sem mídia customizada
  // substitua arte Kitsu já armazenada no cliente.
  if (
    isKitsuImageUrl(cleanLocal) &&
    isRemoteDefaultCdn(cleanRemote) &&
    !isKitsuImageUrl(cleanRemote)
  ) {
    return false;
  }

  const localUpdatedAt = storedMatch.updatedAt ?? 0;
  const localSyncedAt = storedMatch.syncedAt ?? 0;
  const remoteUpdatedAt = remoteCatalogUpdatedAt ?? 0;

  if (remoteUpdatedAt > 0 && remoteUpdatedAt >= localUpdatedAt) {
    return true;
  }

  const hasUnsyncedLocalEdit =
    localSyncedAt > 0
      ? localUpdatedAt > localSyncedAt
      : !isRemoteDefaultCdn(cleanLocal) || isKitsuImageUrl(cleanLocal);

  return !hasUnsyncedLocalEdit;
}

export interface AdminDisplayMedia {
  cover: string;
  desktopBanner: string;
  mobileBanner: ResolvedMobileBannerInfo | null;
  hasCustomDesktopBanner: boolean;
}

/**
 * Resolve as imagens efetivamente exibidas pelo Hikari para um anime no editor do Admin,
 * separando capa, banner desktop e banner mobile/temporada (resolvedMobileBanner)
 * sem converter uma imagem sazonal/mobile em banner permanente no formulário.
 */
export function resolveAdminDisplayMedia(
  form: Pick<LocalAnime, "cover" | "banner">,
  remote: Pick<Anime, "cover" | "banner" | "resolvedMobileBanner"> | null | undefined,
  clientMobileBanner?: ResolvedMobileBannerInfo | null,
): AdminDisplayMedia {
  const cleanFormCover = form.cover?.trim() || "";
  const cleanFormBanner = form.banner?.trim() || "";
  const cleanRemoteCover = remote?.cover?.trim() || "";
  const cleanRemoteBanner = remote?.banner?.trim() || "";

  const cover = cleanFormCover || cleanRemoteCover;
  const desktopBanner = cleanFormBanner || cleanRemoteBanner;

  const differsFromRemoteBanner = Boolean(
    cleanFormBanner &&
      (!remote ||
        !cleanRemoteBanner ||
        normalizeImageUrl(cleanFormBanner) !== normalizeImageUrl(cleanRemoteBanner)),
  );

  const serverMarkedAdminBanner = Boolean(
    cleanFormBanner &&
      remote?.resolvedMobileBanner?.source === "admin" &&
      normalizeImageUrl(cleanFormBanner) === normalizeImageUrl(cleanRemoteBanner),
  );

  const hasCustomDesktopBanner = differsFromRemoteBanner || serverMarkedAdminBanner;

  let mobileBanner: ResolvedMobileBannerInfo | null = null;
  if (hasCustomDesktopBanner) {
    mobileBanner = {
      url: desktopBanner,
      isAlternative: false,
      source: "admin",
      initialObjectPosition: "50% 24%",
    };
  } else {
    const candidate =
      (clientMobileBanner?.url ? clientMobileBanner : null) ??
      (remote?.resolvedMobileBanner?.url ? remote.resolvedMobileBanner : null);

    if (candidate && candidate.url && candidate.source !== "none") {
      mobileBanner = candidate;
    } else if (desktopBanner) {
      mobileBanner = {
        url: desktopBanner,
        isAlternative: false,
        source: "season-default",
        initialObjectPosition: "50% 24%",
      };
    }
  }

  return {
    cover,
    desktopBanner,
    mobileBanner,
    hasCustomDesktopBanner,
  };
}

export interface CatalogAnimeSavePayload {
  id: string;
  titleRomaji: string;
  titleEnglish: string;
  titleNative: string;
  cover?: string;
  banner?: string;
  coverExplicitlyEdited: boolean;
  bannerExplicitlyEdited: boolean;
  synopsis: string;
  score: number | null;
  genres: string[];
  format: string;
  status: string;
  episodesCount: number | null;
  season: string | null;
  year: number | null;
  trailerId: string | null;
  hidden: boolean;
  showInRecent?: boolean | null;
  showInRecentExplicitlyEdited: boolean;
  anilistId?: number;
  malId?: number;
  kitsuId?: number;
  countryOfOrigin?: string | null;
  duplicateOfId?: string | null;
  recentBadges?: AnimeRecentBadges;
  badgesExplicitlyEdited: boolean;
  seasons: Array<{ id: string; number: number; title: string }>;
}

/**
 * Monta o payload de metadados enviado a `/api/admin/catalog-anime`, omitindo
 * estritamente `cover`, `banner`, `recentBadges` e `showInRecent` quando não houve
 * alteração manual explícita pelo admin.
 */
export function buildAdminCatalogAnimeSavePayload(
  effectiveAnime: LocalAnime,
  dirtyMedia: { cover: boolean; banner: boolean },
  dirtyBadges = false,
  dirtyShowInRecent = false,
): CatalogAnimeSavePayload {
  const shouldSendCover = Boolean(dirtyMedia.cover);
  const shouldSendBanner = Boolean(dirtyMedia.banner);
  const shouldSendBadges = Boolean(dirtyBadges);
  const shouldSendShowInRecent =
    Boolean(dirtyShowInRecent) && typeof effectiveAnime.showInRecent === "boolean";

  return {
    id: effectiveAnime.id,
    titleRomaji: effectiveAnime.titleRomaji,
    titleEnglish: effectiveAnime.titleEnglish,
    titleNative: effectiveAnime.titleNative,
    ...(shouldSendCover ? { cover: effectiveAnime.cover } : {}),
    ...(shouldSendBanner ? { banner: effectiveAnime.banner } : {}),
    coverExplicitlyEdited: shouldSendCover,
    bannerExplicitlyEdited: shouldSendBanner,
    synopsis: effectiveAnime.synopsis,
    score: effectiveAnime.score,
    genres: effectiveAnime.genres,
    format: effectiveAnime.format,
    status: effectiveAnime.status,
    episodesCount: effectiveAnime.episodesCount,
    season: effectiveAnime.season,
    year: effectiveAnime.year,
    trailerId: effectiveAnime.trailerId,
    hidden: effectiveAnime.hidden,
    anilistId: effectiveAnime.anilistId,
    malId: effectiveAnime.malId,
    kitsuId: effectiveAnime.kitsuId,
    ...(effectiveAnime.countryOfOrigin !== undefined
      ? { countryOfOrigin: normalizeCountryOfOrigin(effectiveAnime.countryOfOrigin) }
      : {}),
    ...(effectiveAnime.duplicateOfId !== undefined
      ? { duplicateOfId: effectiveAnime.duplicateOfId ?? null }
      : {}),
    ...(shouldSendShowInRecent
      ? { showInRecent: effectiveAnime.showInRecent }
      : {}),
    showInRecentExplicitlyEdited: shouldSendShowInRecent,
    ...(shouldSendBadges
      ? { recentBadges: normalizeAnimeRecentBadges(effectiveAnime.recentBadges) }
      : {}),
    badgesExplicitlyEdited: shouldSendBadges,
    seasons: effectiveAnime.seasons.map((s) => ({
      id: s.id,
      number: s.number,
      title: s.title,
    })),
  };
}

export function resolveInitialAdminDirtyMedia(params: {
  base: Pick<
    LocalAnime,
    | "id"
    | "cover"
    | "banner"
    | "anilistId"
    | "malId"
    | "kitsuId"
    | "duplicateOfId"
    | "titleRomaji"
    | "titleEnglish"
    | "titleNative"
    | "updatedAt"
    | "syncedAt"
    | "serverCatalogId"
  >;
  storedMatch?: Pick<
    LocalAnime,
    "id" | "cover" | "banner" | "updatedAt" | "syncedAt"
  > | null;
  remote?: Pick<
    Anime,
    "id" | "cover" | "banner" | "serverCatalogId" | "catalogUpdatedAt"
  > | null;
}): { cover: boolean; banner: boolean } {
  const { base, storedMatch, remote } = params;
  const cleanCover = base.cover?.trim() || "";
  const cleanBanner = base.banner?.trim() || "";

  if (!storedMatch) {
    if (!remote && (Boolean(cleanCover) || Boolean(cleanBanner))) {
      return {
        cover: Boolean(cleanCover),
        banner: Boolean(cleanBanner),
      };
    }
    return { cover: false, banner: false };
  }

  const isLocalOnlyUnpersisted =
    !remote && !base.serverCatalogId && !base.syncedAt;
  const isCrossAnimeRemote = Boolean(
    remote &&
      storedMatch.id.startsWith("local-") &&
      remote.id !== storedMatch.id &&
      remote.serverCatalogId !== storedMatch.id,
  );
  const isDubbedContext =
    isDubbedAnimeRecord(base) ||
    Boolean(base.duplicateOfId && base.duplicateOfId !== base.id);
  const needsInitialDubOrLocalMediaSync =
    isLocalOnlyUnpersisted ||
    (!base.serverCatalogId &&
      !base.syncedAt &&
      (isCrossAnimeRemote || isDubbedContext));

  if (needsInitialDubOrLocalMediaSync) {
    return {
      cover: Boolean(cleanCover),
      banner: Boolean(cleanBanner),
    };
  }

  const hasUnsyncedLocalEdit = Boolean(
    !base.syncedAt ||
      (typeof base.updatedAt === "number" &&
        typeof base.syncedAt === "number" &&
        base.updatedAt > base.syncedAt),
  );

  if (!hasUnsyncedLocalEdit) {
    return { cover: false, banner: false };
  }

  const remoteCover = remote?.cover?.trim() || "";
  const remoteBanner = remote?.banner?.trim() || "";

  const coverDiffersFromRemote = Boolean(
    cleanCover &&
      (!remote ||
        !remoteCover ||
        normalizeImageUrl(cleanCover) !== normalizeImageUrl(remoteCover)),
  );
  const bannerDiffersFromRemote = Boolean(
    cleanBanner &&
      (!remote ||
        !remoteBanner ||
        normalizeImageUrl(cleanBanner) !== normalizeImageUrl(remoteBanner)),
  );

  return {
    cover: coverDiffersFromRemote,
    banner: bannerDiffersFromRemote,
  };
}

export function resolveSavedRecentBadgesFromServer(
  localBadges: AnimeRecentBadges | undefined,
  serverBadges: Partial<AnimeRecentBadges> | null | undefined,
  wasExplicitlySent: boolean,
): AnimeRecentBadges | undefined {
  if (wasExplicitlySent) {
    return serverBadges
      ? normalizeAnimeRecentBadges(serverBadges)
      : localBadges
        ? normalizeAnimeRecentBadges(localBadges)
        : undefined;
  }
  if (serverBadges) {
    return normalizeAnimeRecentBadges(serverBadges);
  }
  return localBadges ? normalizeAnimeRecentBadges(localBadges) : undefined;
}

export function resolveSavedMediaFromServer(
  localUrl: string,
  serverUrl: string | null | undefined,
  wasExplicitlySent: boolean,
): string {
  const cleanServer = typeof serverUrl === "string" ? serverUrl.trim() : "";
  if (wasExplicitlySent) {
    return cleanServer || localUrl;
  }
  if (!cleanServer) {
    return localUrl;
  }
  if (
    isKitsuImageUrl(localUrl) &&
    isRemoteDefaultCdn(cleanServer) &&
    !isKitsuImageUrl(cleanServer)
  ) {
    return localUrl;
  }
  return cleanServer;
}

/**
 * Reconcilia o registro local do Admin com os dados canônicos do site público (`remote`),
 * evitando divergência de capa/banner (ex.: Black Clover) e preservando todos os episódios
 * existentes no catálogo remoto (ex.: Bakemonogatari).
 */
export function resolveAdminAnimeWithRemote(
  storedMatch: LocalAnime | undefined,
  remote: Anime | null,
): LocalAnime | null {
  if (!remote) {
    return storedMatch ?? null;
  }

  if (!storedMatch) {
    const base = animeToLocal(remote);
    const isRemoteDubbed = isDubbedAnimeRecord({
      id: remote.id,
      titleRomaji: remote.titles.romaji,
      titleEnglish: remote.titles.english,
      titleNative: remote.titles.native,
      duplicateOfId: remote.duplicateOfId,
    });
    const mergedSeasons = mergeSeasonsWithRemoteForAdmin([], remote.seasons, {
      isDubbedDuplicate: isRemoteDubbed,
      isCrossAnimeRemote: false,
    });
    return {
      ...base,
      id: remote.serverCatalogId || base.id,
      serverCatalogId: remote.serverCatalogId || base.serverCatalogId,
      seasons: mergedSeasons.length > 0 ? mergedSeasons : base.seasons,
      updatedAt: remote.catalogUpdatedAt ?? base.updatedAt,
      syncedAt: remote.catalogUpdatedAt ?? undefined,
    };
  }

  const isCrossAnimeRemote =
    storedMatch.id.startsWith("local-") &&
    remote.id !== storedMatch.id &&
    remote.serverCatalogId !== storedMatch.id;
  const isDubbedContext =
    isDubbedAnimeRecord(storedMatch) ||
    Boolean(storedMatch.duplicateOfId && storedMatch.duplicateOfId !== storedMatch.id);
  const isolateDubbedMerge = isCrossAnimeRemote || isDubbedContext;

  const useRemoteCover = shouldPreferRemoteMedia(
    storedMatch.cover,
    remote.cover,
    storedMatch,
    isCrossAnimeRemote ? undefined : remote.catalogUpdatedAt,
    storedMatch.coverExplicitlyEdited,
  );
  const useRemoteBanner = shouldPreferRemoteMedia(
    storedMatch.banner,
    remote.banner,
    storedMatch,
    isCrossAnimeRemote ? undefined : remote.catalogUpdatedAt,
    storedMatch.bannerExplicitlyEdited,
  );
  const remoteIsNewer = Boolean(
    !isCrossAnimeRemote &&
      remote.catalogUpdatedAt &&
      remote.catalogUpdatedAt > (storedMatch.updatedAt ?? 0),
  );
  const hasUnsyncedLocalEdit = Boolean(
    !isCrossAnimeRemote &&
      (storedMatch.syncedAt ?? 0) > 0 &&
      (storedMatch.updatedAt ?? 0) > (storedMatch.syncedAt ?? 0),
  );
  const resolvedShowInRecent: boolean | undefined = (() => {
    const localVal =
      typeof storedMatch.showInRecent === "boolean"
        ? storedMatch.showInRecent
        : undefined;
    const hasPendingLocalRecentEdit =
      storedMatch.showInRecentExplicitlyEdited === true && hasUnsyncedLocalEdit;
    if (isCrossAnimeRemote) {
      return hasPendingLocalRecentEdit ? localVal : undefined;
    }
    const remoteVal =
      typeof remote.showInRecent === "boolean" ? remote.showInRecent : undefined;
    if (hasPendingLocalRecentEdit && localVal !== undefined && !remoteIsNewer) {
      return localVal;
    }
    if (remoteVal !== undefined) {
      return remoteVal;
    }
    return hasPendingLocalRecentEdit ? localVal : undefined;
  })();

  const mergedSeasons = mergeSeasonsWithRemoteForAdmin(
    storedMatch.seasons,
    remote.seasons,
    {
      isDubbedDuplicate: isolateDubbedMerge,
      isCrossAnimeRemote,
    },
  );

  const resolved: LocalAnime = {
    ...storedMatch,
    serverCatalogId: isCrossAnimeRemote
      ? storedMatch.serverCatalogId || undefined
      : remote.serverCatalogId || storedMatch.serverCatalogId || undefined,
    anilistId: storedMatch.anilistId ?? remote.anilistId,
    malId: storedMatch.malId ?? remote.malId,
    kitsuId: storedMatch.kitsuId ?? remote.kitsuId,
    titleRomaji:
      (remoteIsNewer ? remote.titles.romaji : storedMatch.titleRomaji) ||
      remote.titles.romaji,
    titleEnglish:
      (remoteIsNewer ? remote.titles.english : storedMatch.titleEnglish) ||
      remote.titles.english,
    titleNative:
      (remoteIsNewer ? remote.titles.native : storedMatch.titleNative) ||
      remote.titles.native,
    cover: useRemoteCover ? remote.cover : storedMatch.cover,
    banner: useRemoteBanner ? remote.banner : storedMatch.banner,
    synopsis:
      (remoteIsNewer ? remote.synopsis : storedMatch.synopsis) || remote.synopsis,
    genres: (() => {
      const remoteGenres = Array.isArray(remote.genres) ? remote.genres : [];
      const storedGenres = Array.isArray(storedMatch.genres) ? storedMatch.genres : [];
      if (remoteIsNewer && remoteGenres.length > 0) return remoteGenres;
      return storedGenres.length > 0 ? storedGenres : remoteGenres;
    })(),
    format: (remoteIsNewer ? remote.format : storedMatch.format) || remote.format,
    status: (remoteIsNewer ? remote.status : storedMatch.status) || remote.status,
    episodesCount: storedMatch.episodesCount ?? remote.episodesCount,
    season: storedMatch.season ?? remote.season,
    year: storedMatch.year ?? remote.year,
    countryOfOrigin:
      normalizeCountryOfOrigin(storedMatch.countryOfOrigin) ??
      normalizeCountryOfOrigin(remote.countryOfOrigin) ??
      null,
    duplicateOfId: storedMatch.duplicateOfId ?? remote.duplicateOfId ?? null,
    ...(typeof resolvedShowInRecent === "boolean"
      ? { showInRecent: resolvedShowInRecent }
      : {}),
    trailerId: storedMatch.trailerId ?? remote.trailerId,
    seasons: mergedSeasons.length > 0 ? mergedSeasons : storedMatch.seasons,
    updatedAt:
      !isCrossAnimeRemote && remoteIsNewer && remote.catalogUpdatedAt
        ? remote.catalogUpdatedAt
        : storedMatch.updatedAt,
    syncedAt:
      !isCrossAnimeRemote && remoteIsNewer && remote.catalogUpdatedAt
        ? remote.catalogUpdatedAt
        : storedMatch.syncedAt,
  };
  if (typeof resolvedShowInRecent !== "boolean") {
    delete resolved.showInRecent;
  }
  return resolved;
}

export function mergeDetail(remote: Anime | null, id: string, locals: LocalAnime[]): Anime | null {
  const visCtx = buildClientVisibilityContext(locals);
  if (isPubliclyBlockedId(id, visCtx)) {
    return null;
  }
  if (remote && isPubliclyBlockedAnime(remote, visCtx)) {
    return null;
  }

  const numericId = Number(id);
  const malIdFromRoute = id.startsWith("mal-") ? Number(id.slice(4)) : NaN;
  const kitsuIdFromRoute = id.startsWith("kitsu-") ? Number(id.slice(6)) : NaN;
  const isLocalRequestedId = id.startsWith("local-");
  const isDubbedTitle = (a: LocalAnime) =>
    /\b(dub|dublado|dublada)\b/i.test(`${a.titleRomaji} ${a.titleEnglish} ${a.titleNative}`);

  const isResolvedFromAlias = Boolean(
    remote &&
      (remote.resolvedFromAliasId === id ||
        remote.resolvedAliasIds?.includes(id)),
  );

  // 1. Direct exact match by canonical remote ID (when resolved via alias) or local ID
  let byId =
    isResolvedFromAlias && remote
      ? locals.find(
          (a) =>
            a.id === remote.id ||
            (remote.serverCatalogId != null && a.id === remote.serverCatalogId),
        )
      : undefined;
  if (!byId) {
    byId = locals.find((a) => a.id === id);
  }
  if (!byId && remote && remote.id !== id) {
    byId = locals.find(
      (a) =>
        a.id === remote.id ||
        (remote.serverCatalogId != null && a.id === remote.serverCatalogId),
    );
  }

  // 2. If id is external (numeric, mal-*, kitsu-*), search matching local record preferring the original/subbed version
  if (!byId && !isNaN(numericId) && numericId > 0) {
    byId =
      locals.find(
        (a) =>
          (a.anilistId === numericId || a.malId === numericId) &&
          !isDubbedTitle(a),
      ) ||
      locals.find(
        (a) => a.anilistId === numericId || a.malId === numericId,
      );
  }
  if (!byId && Number.isFinite(malIdFromRoute) && malIdFromRoute > 0) {
    byId =
      locals.find((a) => a.malId === malIdFromRoute && !isDubbedTitle(a)) ||
      locals.find((a) => a.malId === malIdFromRoute);
  }
  if (!byId && Number.isFinite(kitsuIdFromRoute) && kitsuIdFromRoute > 0) {
    byId =
      locals.find((a) => a.kitsuId === kitsuIdFromRoute && !isDubbedTitle(a)) ||
      locals.find((a) => a.kitsuId === kitsuIdFromRoute);
  }

  if (byId) {
    if (isPubliclyBlockedAnime(byId, visCtx)) {
      return null;
    }
    const local = localToAnime(byId);
    const resolvedSeasons = mergeSeasonsWithRemote(local.seasons, remote?.seasons);

    const dupRef = (byId.duplicateOfId ?? remote?.duplicateOfId)?.trim() || "";
    const localParent = dupRef
      ? locals.find(
          (a) =>
            a.id !== byId.id &&
            (a.id === dupRef ||
              a.serverCatalogId === dupRef ||
              (byId.duplicateOfId &&
                (String(a.anilistId ?? "") === dupRef ||
                  (dupRef.startsWith("anilist-") &&
                    String(a.anilistId ?? "") === dupRef.replace("anilist-", "")) ||
                  (dupRef.startsWith("mal-") &&
                    String(a.malId ?? "") === dupRef.replace("mal-", "")) ||
                  (dupRef.startsWith("kitsu-") &&
                    String(a.kitsuId ?? "") === dupRef.replace("kitsu-", ""))))) &&
            !isPubliclyBlockedAnime(a, visCtx),
        )
      : undefined;

    if (!remote) {
      let offlineResult: Anime = {
        ...local,
        serverCatalogId: byId.serverCatalogId || undefined,
        seasons: resolvedSeasons,
        studios: local.studios ?? [],
        characters: local.characters ?? [],
        staff: local.staff ?? [],
        recommendations: filterPublicAnimes(local.recommendations, visCtx),
      };
      if (localParent) {
        const parentAnime = localToAnime(localParent);
        offlineResult = mergeInheritedAnimeMetadata(offlineResult, {
          ...parentAnime,
          recommendations: filterPublicAnimes(parentAnime.recommendations, visCtx),
        });
        offlineResult.seasons = resolvedSeasons;
      }
      return offlineResult;
    }

    const preserveExternalId =
      isResolvedFromAlias || (!isLocalRequestedId && !remote.id.startsWith("local-"));
    const resolvedId = preserveExternalId ? remote.id : local.id;
    const resolvedServerCatalogId =
      remote.serverCatalogId ||
      byId.serverCatalogId ||
      (byId.id !== resolvedId ? byId.id : undefined);

    const preferRemoteKitsuCover =
      isKitsuImageUrl(remote.cover) &&
      isRemoteDefaultCdn(local.cover) &&
      !isKitsuImageUrl(local.cover);
    const preferRemoteKitsuBanner =
      isKitsuImageUrl(remote.banner) &&
      isRemoteDefaultCdn(local.banner) &&
      !isKitsuImageUrl(local.banner);

    const filteredRemote: Anime = {
      ...remote,
      recommendations: Array.isArray(remote.recommendations)
        ? filterPublicAnimes(remote.recommendations, visCtx)
        : [],
    };

    const localBase: Anime = {
      ...local,
      id: resolvedId,
      serverCatalogId: resolvedServerCatalogId,
      resolvedFromAliasId: remote.resolvedFromAliasId,
      resolvedAliasIds: remote.resolvedAliasIds,
      countryOfOrigin:
        normalizeCountryOfOrigin(local.countryOfOrigin) ??
        normalizeCountryOfOrigin(remote.countryOfOrigin) ??
        null,
      duplicateOfId: local.duplicateOfId ?? remote.duplicateOfId ?? null,
      cover: preferRemoteKitsuCover ? remote.cover : local.cover,
      banner: preferRemoteKitsuBanner ? remote.banner : local.banner,
      seasons: resolvedSeasons,
      hasEpisode: Boolean(remote.hasEpisode || local.hasEpisode),
      source: "local",
    };

    const withRemote = mergeInheritedAnimeMetadata(localBase, filteredRemote);
    const withParent = localParent
      ? mergeInheritedAnimeMetadata(withRemote, {
          ...localToAnime(localParent),
          recommendations: filterPublicAnimes(localParent.recommendations, visCtx),
        })
      : withRemote;

    return {
      ...withParent,
      anilistId: dupRef ? local.anilistId : (local.anilistId ?? remote.anilistId),
      malId: dupRef ? local.malId : (local.malId ?? remote.malId),
      kitsuId: dupRef ? local.kitsuId : (local.kitsuId ?? remote.kitsuId),
      format: withParent.format?.trim() || "TV",
      status: withParent.status?.trim() || "FINISHED",
      seasons: resolvedSeasons,
      streamingEpisodes: Array.isArray(remote.streamingEpisodes)
        ? remote.streamingEpisodes
        : [],
      recommendations: Array.isArray(withParent.recommendations)
        ? filterPublicAnimes(withParent.recommendations, visCtx)
        : [],
      hasEpisode: Boolean(remote.hasEpisode || local.hasEpisode),
      source: "local",
    };
  }

  if (!remote) return null;

  const byAni = remote.anilistId
    ? locals.find((a) => a.anilistId === remote.anilistId && !isDubbedTitle(a)) ||
      locals.find((a) => a.anilistId === remote.anilistId)
    : remote.malId
      ? locals.find((a) => a.malId === remote.malId && !isDubbedTitle(a)) ||
        locals.find((a) => a.malId === remote.malId)
      : remote.kitsuId
        ? locals.find((a) => a.kitsuId === remote.kitsuId && !isDubbedTitle(a)) ||
          locals.find((a) => a.kitsuId === remote.kitsuId)
        : undefined;

  if (byAni) {
    if (isPubliclyBlockedAnime(byAni, visCtx)) {
      return null;
    }
    const local = localToAnime(byAni);
    const resolvedSeasons = mergeSeasonsWithRemote(local.seasons, remote.seasons);
    const preserveExternalId = !isLocalRequestedId && !remote.id.startsWith("local-");
    const resolvedId = preserveExternalId ? remote.id : local.id;
    const resolvedServerCatalogId =
      remote.serverCatalogId ||
      byAni.serverCatalogId ||
      (byAni.id !== resolvedId ? byAni.id : undefined);

    const preferRemoteKitsuCover =
      isKitsuImageUrl(remote.cover) &&
      isRemoteDefaultCdn(local.cover) &&
      !isKitsuImageUrl(local.cover);
    const preferRemoteKitsuBanner =
      isKitsuImageUrl(remote.banner) &&
      isRemoteDefaultCdn(local.banner) &&
      !isKitsuImageUrl(local.banner);

    const filteredRemote: Anime = {
      ...remote,
      recommendations: Array.isArray(remote.recommendations)
        ? filterPublicAnimes(remote.recommendations, visCtx)
        : [],
    };

    const localBase: Anime = {
      ...local,
      id: resolvedId,
      serverCatalogId: resolvedServerCatalogId,
      countryOfOrigin:
        normalizeCountryOfOrigin(local.countryOfOrigin) ??
        normalizeCountryOfOrigin(remote.countryOfOrigin) ??
        null,
      duplicateOfId: local.duplicateOfId ?? remote.duplicateOfId ?? null,
      cover: preferRemoteKitsuCover ? remote.cover : local.cover,
      banner: preferRemoteKitsuBanner ? remote.banner : local.banner,
      seasons: resolvedSeasons,
      hasEpisode: Boolean(remote.hasEpisode || local.hasEpisode),
    };

    const withRemote = mergeInheritedAnimeMetadata(localBase, filteredRemote);
    return {
      ...withRemote,
      anilistId: local.anilistId ?? remote.anilistId,
      malId: local.malId ?? remote.malId,
      kitsuId: local.kitsuId ?? remote.kitsuId,
      format: withRemote.format?.trim() || "TV",
      status: withRemote.status?.trim() || "FINISHED",
      seasons: resolvedSeasons,
      streamingEpisodes: Array.isArray(remote.streamingEpisodes)
        ? remote.streamingEpisodes
        : [],
      recommendations: Array.isArray(withRemote.recommendations)
        ? filterPublicAnimes(withRemote.recommendations, visCtx)
        : [],
      hasEpisode: Boolean(remote.hasEpisode || local.hasEpisode),
    };
  }

  const hasNormalizedGenres = Array.isArray(remote.genres);
  const hasNormalizedRecommendations = Array.isArray(remote.recommendations);
  const hasNormalizedSeasons =
    Array.isArray(remote.seasons) &&
    remote.seasons.every((s) => Boolean(s && Array.isArray(s.episodes)));

  if (hasNormalizedGenres && hasNormalizedRecommendations && hasNormalizedSeasons) {
    return {
      ...remote,
      recommendations: filterPublicAnimes(remote.recommendations, visCtx),
    };
  }

  return {
    ...remote,
    genres: hasNormalizedGenres ? remote.genres : [],
    recommendations: hasNormalizedRecommendations
      ? filterPublicAnimes(remote.recommendations, visCtx)
      : [],
    seasons: Array.isArray(remote.seasons)
      ? remote.seasons
          .filter((s): s is Season => Boolean(s && typeof s === "object"))
          .map((s) => (Array.isArray(s.episodes) ? s : { ...s, episodes: [] }))
      : [],
  };
}

export function findLocalCover(id: string, locals: LocalAnime[], list: SlimAnime[]): SlimAnime | undefined {
  const visCtx = buildClientVisibilityContext(locals);
  if (isPubliclyBlockedId(id, visCtx)) {
    return undefined;
  }
  return (
    filterPublicAnimes(list, visCtx).find((a) => a.id === id) ||
    filterPublicAnimes(
      locals.filter((a) => !a.hidden).map(localToAnime),
      visCtx,
    ).find((a) => a.id === id)
  );
}
