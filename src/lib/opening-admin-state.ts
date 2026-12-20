import {
  areAnimeRecentBadgesEqual,
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type LocalAnime,
  type Season,
} from "@/lib/types";
import type { OpeningLookupStatus, OpeningSourceId } from "@/lib/opening-providers";

export interface OpeningSuggestionEntry {
  seasonNumber: number;
  episodeNumber: number;
  found: boolean;
  startSeconds: number | null;
  endSeconds: number | null;
  startTime: string;
  endTime: string;
  source: OpeningSourceId | null;
  sourceLabel: string | null;
  confidence: number | null;
  submissionCount: number | null;
  status: OpeningLookupStatus;
  message?: string;
  remappedFrom?: {
    malId: number;
    episodeNumber: number;
    targetMalId: number;
    targetEpisodeNumber: number;
  };
}

export interface ServerEpisodeSnapshot {
  id: string;
  seasonNumber?: number;
  number: number;
  title?: string | null;
  synopsis?: string | null;
  duration?: string | null;
  thumbnail?: string | null;
  videoUrl?: string | null;
  videoUrl2?: string | null;
  videoUrl3?: string | null;
  videoUrl4?: string | null;
  videoUrl5?: string | null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
  published?: boolean;
}

export function getOpeningSuggestionKey(seasonNumber: number, episodeNumber: number): string {
  return `${Math.max(1, Math.trunc(seasonNumber))}:${Math.trunc(episodeNumber)}`;
}

/**
 * Converte duração exata ("MM:SS", "HH:MM:SS" ou segundos explícitos "1434s") para segundos.
 * Strings aproximadas em minutos inteiros ("24 min") retornam 0 para evitar falsos 404 na AniSkip.
 */
export function parseReliableEpisodeDurationSeconds(duration: string | null | undefined): number {
  if (!duration || typeof duration !== "string") return 0;
  const trimmed = duration.trim();
  if (!trimmed) return 0;

  if (/^\d{1,2}:\d{2}$/.test(trimmed)) {
    const [m, s] = trimmed.split(":").map((n) => parseInt(n, 10));
    if (Number.isFinite(m) && Number.isFinite(s) && s >= 0 && s < 60) {
      return m * 60 + s;
    }
  }

  if (/^\d{1,2}:\d{2}:\d{2}$/.test(trimmed)) {
    const [h, m, s] = trimmed.split(":").map((n) => parseInt(n, 10));
    if (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s) && m < 60 && s < 60) {
      return h * 3600 + m * 60 + s;
    }
  }

  const explicitSec = trimmed.match(/^(\d{2,5})\s*(?:s|seg|sec|segundos?)$/i);
  if (explicitSec) {
    const val = parseInt(explicitSec[1], 10);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }

  return 0;
}

/**
 * Mescla sugestões carregadas no mapa da UI sem tocar nos timestamps do formulário nem em dirtyEpisodeIds.
 */
export function mergeLoadedOpeningSuggestions(
  prev: Record<string, OpeningSuggestionEntry>,
  incoming: Record<string, OpeningSuggestionEntry>,
): Record<string, OpeningSuggestionEntry> {
  return {
    ...prev,
    ...incoming,
  };
}

/**
 * Reconcilia `dirtyEpisodeIds` após `setForm()` preencher/mesclar temporadas automaticamente:
 * - Todo episódio que ainda não existe no servidor PostgreSQL (ex: importado via `importId`,
 *   duplicado via `duplicateAsDubbed`, ou presente apenas localmente/remoto) é mantido em
 *   `dirtyEpisodeIds` para não ser ignorado ao salvar.
 * - Episódios já confirmados no servidor com os mesmos valores (e não editados manualmente pelo
 *   admin em `explicitUserDirtyIds`) são removidos de `dirtyEpisodeIds`, evitando regravações
 *   desnecessárias.
 * - Nunca aplica nem aprova sugestões de opening automaticamente.
 */
export function reconcileDirtyEpisodeIdsAfterFormPopulation(
  dirtyEpisodeIds: Set<string>,
  seasons: Season[],
  serverEpisodes: ServerEpisodeSnapshot[] | null | undefined,
  explicitUserDirtyIds: ReadonlySet<string> = new Set(),
): Set<string> {
  const serverById = new Map<string, ServerEpisodeSnapshot>();
  const serverBySlot = new Map<string, ServerEpisodeSnapshot>();
  const getAudioBucket = (audio?: string | null): "sub" | "dub" =>
    normalizeEpisodeAudio(audio) === "dub" ? "dub" : "sub";
  const normalizeText = (value?: string | null): string =>
    typeof value === "string" ? value.trim() : "";

  for (const sep of serverEpisodes ?? []) {
    serverById.set(sep.id, sep);
    serverBySlot.set(
      `${sep.seasonNumber || 1}:${sep.number}:${getAudioBucket(sep.audio)}`,
      sep,
    );
  }

  for (const season of seasons) {
    for (const ep of season.episodes) {
      if (explicitUserDirtyIds.has(ep.id)) {
        dirtyEpisodeIds.add(ep.id);
        continue;
      }

      const matchedServer =
        serverById.get(ep.id) ??
        serverBySlot.get(`${season.number}:${ep.number}:${getAudioBucket(ep.audio)}`);

      if (!matchedServer) {
        dirtyEpisodeIds.add(ep.id);
        continue;
      }

      const openingStartDiffers =
        (ep.openingStartSeconds ?? null) !== (matchedServer.openingStartSeconds ?? null);
      const openingEndDiffers =
        (ep.openingEndSeconds ?? null) !== (matchedServer.openingEndSeconds ?? null);
      const publishDiffers = Boolean(ep.published) !== Boolean(matchedServer.published);
      const audioDiffers =
        normalizeEpisodeAudio(ep.audio) !== normalizeEpisodeAudio(matchedServer.audio);
      const titleDiffers =
        matchedServer.title !== undefined &&
        normalizeText(ep.title) !== normalizeText(matchedServer.title);
      const synopsisDiffers =
        matchedServer.synopsis !== undefined &&
        normalizeText(ep.synopsis) !== normalizeText(matchedServer.synopsis);
      const durationDiffers =
        matchedServer.duration !== undefined &&
        normalizeText(ep.duration) !== normalizeText(matchedServer.duration);
      const thumbnailDiffers =
        matchedServer.thumbnail !== undefined &&
        normalizeText(ep.thumbnail) !== normalizeText(matchedServer.thumbnail);
      const videoUrlDiffers =
        (matchedServer.videoUrl !== undefined &&
          normalizeText(ep.videoUrl) !== normalizeText(matchedServer.videoUrl)) ||
        (matchedServer.videoUrl2 !== undefined &&
          normalizeText(ep.videoUrl2) !== normalizeText(matchedServer.videoUrl2)) ||
        (matchedServer.videoUrl3 !== undefined &&
          normalizeText(ep.videoUrl3) !== normalizeText(matchedServer.videoUrl3)) ||
        (matchedServer.videoUrl4 !== undefined &&
          normalizeText(ep.videoUrl4) !== normalizeText(matchedServer.videoUrl4)) ||
        (matchedServer.videoUrl5 !== undefined &&
          normalizeText(ep.videoUrl5) !== normalizeText(matchedServer.videoUrl5));
      const hikariPlayerIdDiffers =
        matchedServer.hikariPlayerEpisodeId !== undefined &&
        normalizeText(ep.hikariPlayerEpisodeId) !==
          normalizeText(matchedServer.hikariPlayerEpisodeId);
      const serverBadges = normalizeAnimeRecentBadges({
        lancamento: matchedServer.badgeLancamento,
        novo: matchedServer.badgeNovo,
        final: matchedServer.badgeFinal,
      });
      const localBadges = normalizeAnimeRecentBadges(ep.recentBadges);
      const badgesDiffer = !areAnimeRecentBadgesEqual(localBadges, serverBadges);

      if (
        openingStartDiffers ||
        openingEndDiffers ||
        publishDiffers ||
        audioDiffers ||
        titleDiffers ||
        synopsisDiffers ||
        durationDiffers ||
        thumbnailDiffers ||
        videoUrlDiffers ||
        hikariPlayerIdDiffers ||
        badgesDiffer
      ) {
        dirtyEpisodeIds.add(ep.id);
      } else {
        dirtyEpisodeIds.delete(ep.id);
      }
    }
  }

  return dirtyEpisodeIds;
}

/**
 * Aplica explicitamente uma sugestão aprovada ao episódio alvo e garante o registro do episodeId
 * no conjunto `dirtyEpisodeIds` para persistência no servidor.
 */
export function applyOpeningSuggestionToAnime(
  anime: LocalAnime,
  dirtyEpisodeIds: Set<string>,
  seasonId: string,
  episodeId: string,
  startSeconds: number | null,
  endSeconds: number | null,
): LocalAnime {
  if (
    typeof startSeconds !== "number" ||
    !Number.isFinite(startSeconds) ||
    typeof endSeconds !== "number" ||
    !Number.isFinite(endSeconds) ||
    startSeconds < 0 ||
    endSeconds <= startSeconds
  ) {
    return anime;
  }

  const nextStart = Math.round(startSeconds);
  const nextEnd = Math.round(endSeconds);
  let matched = false;

  const nextSeasons = anime.seasons.map((season) => {
    if (season.id !== seasonId) return season;
    return {
      ...season,
      episodes: season.episodes.map((ep) => {
        if (ep.id !== episodeId) return ep;
        matched = true;
        return {
          ...ep,
          openingStartSeconds: nextStart,
          openingEndSeconds: nextEnd,
        };
      }),
    };
  });

  if (!matched) return anime;
  dirtyEpisodeIds.add(episodeId);
  return {
    ...anime,
    seasons: nextSeasons,
  };
}

/**
 * Descarta uma sugestão da interface sem alterar nenhum timestamp existente no episódio nem dirtyEpisodeIds.
 */
export function discardOpeningSuggestion(
  suggestions: Record<string, OpeningSuggestionEntry>,
  seasonNumber: number,
  episodeNumber: number,
): Record<string, OpeningSuggestionEntry> {
  const key = getOpeningSuggestionKey(seasonNumber, episodeNumber);
  const legacyKey = String(episodeNumber);
  if (!(key in suggestions) && !(legacyKey in suggestions)) {
    return suggestions;
  }
  const next = { ...suggestions };
  delete next[key];
  delete next[legacyKey];
  return next;
}
