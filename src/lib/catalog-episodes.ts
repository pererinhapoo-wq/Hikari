import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { adminMiddleware, bearerForwardMiddleware } from "@/lib/auth/middleware";
import {
  normalizeAnimeRecentBadges,
  normalizeEpisodeAudio,
  type Episode,
  type Season,
} from "@/lib/types";
import {
  readTombstones,
  readTombstoneRecords,
  isEpisodeTombstoned,
  type TombstoneRecord,
} from "@/lib/catalog-storage";
import { readOutbox, type OutboxOperation } from "@/lib/episode-writer";
import {
  hasEpisodePlayableSource,
  sanitizeEpisodeThumbnailUrl,
  sanitizePlayableVideoUrl,
} from "@/lib/published-episodes";
import { normalizeHikariPlayerEpisodeId } from "@/lib/hikari-player";

export const getCatalogEpisodesSchema = z.object({
  animeId: z.string().min(1, "animeId é obrigatório"),
  includeUnpublished: z.boolean().optional(),
});

export type GetCatalogEpisodesInput = z.infer<typeof getCatalogEpisodesSchema>;

export interface CatalogEpisodeItem {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  thumbnail: string | null;
  duration: string | null;
  synopsis: string | null;
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  hasValidDubSource?: boolean;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  published: boolean;
  publishedAt: string | null;
  createdAt?: string;
  updatedAt?: string;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
}

export interface CatalogSeasonItem {
  animeId: string;
  number: number;
  title: string | null;
  position: number;
  createdAt?: string;
}

export interface CatalogEpisodesResult {
  animeId: string;
  seasons: CatalogSeasonItem[];
  episodes: CatalogEpisodeItem[];
}

export interface PublicEpisodeRow {
  id: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  title: string | null;
  thumbnail: string | null;
  duration: string | null;
  synopsis: string | null;
  videoUrl: string | null;
  videoUrl2: string | null;
  videoUrl3: string | null;
  videoUrl4: string | null;
  videoUrl5: string | null;
  hikariPlayerEpisodeId?: string | null;
  audio?: string | null;
  hasValidDubSource?: boolean;
  openingStartSeconds?: number | null;
  openingEndSeconds?: number | null;
  published: boolean;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  badgeLancamento?: boolean;
  badgeNovo?: boolean;
  badgeFinal?: boolean;
  animeTitle: string | null;
  animeTitleRomaji: string | null;
  animeTitleEnglish: string | null;
  animeTitleNative: string | null;
  animeCover: string | null;
  animeBanner: string | null;
  animeStatus: string | null;
  animeEpisodesCount: number | null;
  animeCreatedAt: string | null;
  animeUpdatedAt: string | null;
  animeAnilistId?: number | null;
  animeMalId?: number | null;
  animeKitsuId?: number | null;
  animeCountryOfOrigin?: string | null;
  animeDuplicateOfId?: string | null;
  seasonTitle: string | null;
}

export type PublicEpisodesFetchStatus = "success" | "empty" | "error";

export interface PublicEpisodesResult {
  status: PublicEpisodesFetchStatus;
  episodes: PublicEpisodeRow[];
  total: number;
  error?: string;
}

export interface PaginatedPublicEpisodesInput {
  page?: number;
  pageSize?: number;
  animeId?: string | null;
  q?: string | null;
}

export interface PaginatedPublicEpisodesResult {
  status: PublicEpisodesFetchStatus;
  episodes: PublicEpisodeRow[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  error?: string;
}

export interface PublicCatalogAnimeOption {
  id: string;
  title: string;
}

export interface ParsedEpisodeSearchQuery {
  hasQuery: boolean;
  likePattern: string | null;
  exactEpisodeNumber: number | null;
}

const PG_INT32_MAX = 2147483647;

export function parsePublicEpisodeSearchQuery(
  rawQuery?: string | null,
): ParsedEpisodeSearchQuery {
  const clean = typeof rawQuery === "string" ? rawQuery.trim() : "";
  if (!clean) {
    return {
      hasQuery: false,
      likePattern: null,
      exactEpisodeNumber: null,
    };
  }

  const escaped = clean.replace(/[\\%_]/g, "\\$&");
  const likePattern = `%${escaped}%`;

  const normalizedForNumber = clean
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

  let exactEpisodeNumber: number | null = null;
  const numMatch = normalizedForNumber.match(
    /^(?:(?:episodio|ep)\.?\s*)?(\d+)$/i,
  );
  if (numMatch) {
    const parsedNum = Number(numMatch[1]);
    if (
      Number.isSafeInteger(parsedNum) &&
      parsedNum >= 0 &&
      parsedNum <= PG_INT32_MAX
    ) {
      exactEpisodeNumber = parsedNum;
    }
  }

  return {
    hasQuery: true,
    likePattern,
    exactEpisodeNumber,
  };
}

// Cache em memória do cliente com staleTime de aproximadamente 2 minutos
const STALE_TIME_MS = 2 * 60 * 1000;

interface CacheEntry {
  timestamp: number;
  data: CatalogEpisodesResult;
}

const clientCatalogEpisodesCache = new Map<string, CacheEntry>();
const clientInFlightPromises = new Map<string, Promise<CatalogEpisodesResult>>();
const clientWatchCatalogEpisodesCache = new Map<string, CacheEntry>();
const clientWatchInFlightPromises = new Map<string, Promise<CatalogEpisodesResult>>();

import type { RedisCatalogReadSource } from "@/lib/redis";

const serverCatalogInvalidators = new Set<
  (ids: string[], sourceScope?: RedisCatalogReadSource) => void
>();
const serverPublicInvalidators = new Set<
  (sourceScope?: RedisCatalogReadSource) => void
>();

export function registerServerCatalogEpisodesInvalidators(handlers: {
  onCatalogLocalInvalidate?: (
    ids: string[],
    sourceScope?: RedisCatalogReadSource,
  ) => void;
  onPublicLocalInvalidate?: (sourceScope?: RedisCatalogReadSource) => void;
}): void {
  if (handlers.onCatalogLocalInvalidate) {
    serverCatalogInvalidators.add(handlers.onCatalogLocalInvalidate);
  }
  if (handlers.onPublicLocalInvalidate) {
    serverPublicInvalidators.add(handlers.onPublicLocalInvalidate);
  }
}

export function invalidateCatalogEpisodesLocalCacheForScope(
  sourceScope: RedisCatalogReadSource | undefined,
  ...animeIds: (string | undefined)[]
): void {
  const ids = Array.from(
    new Set(
      animeIds
        .filter((id): id is string => typeof id === "string" && Boolean(id.trim()))
        .map((id) => id.trim()),
    ),
  );
  for (const invalidateServer of serverCatalogInvalidators) {
    invalidateServer(ids, sourceScope);
  }
  if (!sourceScope) {
    if (ids.length > 0) {
      for (const id of ids) {
        clientCatalogEpisodesCache.delete(id);
        clientInFlightPromises.delete(id);
        clientWatchCatalogEpisodesCache.delete(`public:${id}`);
        clientWatchCatalogEpisodesCache.delete(`admin:${id}`);
        clientWatchInFlightPromises.delete(`public:${id}`);
        clientWatchInFlightPromises.delete(`admin:${id}`);
      }
    } else {
      clientCatalogEpisodesCache.clear();
      clientInFlightPromises.clear();
      clientWatchCatalogEpisodesCache.clear();
      clientWatchInFlightPromises.clear();
    }
  }
}

export function invalidateCatalogEpisodesLocalCache(...animeIds: (string | undefined)[]): void {
  invalidateCatalogEpisodesLocalCacheForScope(undefined, ...animeIds);
}

export function invalidatePublicCatalogEpisodesLocalCacheForScope(
  sourceScope?: RedisCatalogReadSource,
): void {
  for (const invalidateServer of serverPublicInvalidators) {
    invalidateServer(sourceScope);
  }
}

export function invalidatePublicCatalogEpisodesLocalCache(): void {
  invalidatePublicCatalogEpisodesLocalCacheForScope(undefined);
}

/**
 * Invalida o cache local do cliente de episódios para um anime específico (ou todo o cache).
 */
export function invalidateCatalogEpisodesCache(...animeIds: (string | undefined)[]): void {
  invalidateCatalogEpisodesLocalCache(...animeIds);
}

/**
 * Alimenta o cache de episódios (útil para pré-carregamento no loader).
 */
export function primeCatalogEpisodesCache(
  animeId: string,
  data: CatalogEpisodesResult,
): void {
  if (!animeId) return;
  clientCatalogEpisodesCache.set(animeId, {
    timestamp: Date.now(),
    data,
  });
}

export function getCachedCatalogEpisodes(
  animeId: string,
): CatalogEpisodesResult | null {
  if (!animeId) return null;
  const cached = clientCatalogEpisodesCache.get(animeId.trim());
  if (cached && Date.now() - cached.timestamp < STALE_TIME_MS) {
    return cached.data;
  }
  return null;
}

export function primeWatchCatalogEpisodesCache(
  animeId: string,
  data: CatalogEpisodesResult,
  isAdmin = false,
): void {
  if (!animeId) return;
  const scope = isAdmin ? "admin" : "public";
  clientWatchCatalogEpisodesCache.set(`${scope}:${animeId.trim()}`, {
    timestamp: Date.now(),
    data,
  });
}

export function getCachedWatchCatalogEpisodes(
  animeId: string,
  isAdmin = false,
): CatalogEpisodesResult | null {
  if (!animeId) return null;
  const scope = isAdmin ? "admin" : "public";
  const cached = clientWatchCatalogEpisodesCache.get(`${scope}:${animeId.trim()}`);
  if (cached && Date.now() - cached.timestamp < STALE_TIME_MS) {
    return cached.data;
  }
  return null;
}

/**
 * Server Function GET para consultar episódios publicados de um anime no PostgreSQL (acesso público).
 * Caso `includeUnpublished: true` seja solicitado, exige sessão administrativa autorizada no servidor.
 */
export const getCatalogEpisodes = createServerFn({
  method: "GET",
})
  .middleware([bearerForwardMiddleware])
  .validator(getCatalogEpisodesSchema)
  .handler(async ({ data, context }): Promise<CatalogEpisodesResult> => {
    const wantUnpublished = Boolean(data.includeUnpublished);
    if (wantUnpublished) {
      const { assertSameSiteRequest } = await import(
        "@/lib/auth/isolation.server"
      );
      const { verifyAdminServerCaller } = await import(
        "@/lib/auth/admin.server"
      );
      assertSameSiteRequest();
      await verifyAdminServerCaller(context?.bearerToken);
    }

    const { executeGetCatalogEpisodes } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetCatalogEpisodes(data.animeId, {
      includeUnpublished: wantUnpublished,
    });
  });

/**
 * Server Function GET exclusiva da página `/watch/$id/$ep`:
 * recupera metadados e imagens mesmo quando o episódio ainda não está publicado,
 * bloqueando fontes reproduzíveis (`videoUrl*` e `hikariPlayerEpisodeId`) de rascunhos
 * quando o chamador não é administrador autenticado.
 */
export const getWatchCatalogEpisodes = createServerFn({
  method: "GET",
})
  .middleware([bearerForwardMiddleware])
  .validator(getCatalogEpisodesSchema)
  .handler(async ({ data, context }): Promise<CatalogEpisodesResult> => {
    const { getAdminStatusFromServerCaller } = await import(
      "@/lib/auth/admin.server"
    );
    const adminStatus = await getAdminStatusFromServerCaller(context?.bearerToken);
    const isAdmin = Boolean(adminStatus.authenticated && adminStatus.isAdmin);

    const { executeGetWatchCatalogEpisodes } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetWatchCatalogEpisodes(data.animeId, { isAdmin });
  });

/**
 * Server Function GET para recuperar todos os episódios (inclusive rascunhos)
 * no painel administrativo a partir do PostgreSQL.
 */
export const getAdminCatalogEpisodes = createServerFn({
  method: "GET",
})
  .middleware([adminMiddleware])
  .validator(getCatalogEpisodesSchema)
  .handler(async ({ data }): Promise<CatalogEpisodesResult> => {
    const { executeGetCatalogEpisodes } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetCatalogEpisodes(data.animeId, {
      includeUnpublished: true,
    });
  });

export const getPublicCatalogEpisodesSchema = z
  .object({
    limit: z.number().optional(),
    offset: z.number().optional(),
  })
  .optional();

/**
 * Server Function GET para consulta pública de episódios publicados no PostgreSQL
 * acessível tanto no SSR quanto via RPC no cliente.
 */
export const getPublicCatalogEpisodes = createServerFn({
  method: "GET",
})
  .validator((d?: { limit?: number; offset?: number }) => d ?? {})
  .handler(async ({ data }): Promise<PublicEpisodesResult> => {
    const { executeGetPublicCatalogEpisodes } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetPublicCatalogEpisodes(data);
  });

export const getPaginatedPublicCatalogEpisodes = createServerFn({
  method: "GET",
})
  .validator((d?: PaginatedPublicEpisodesInput) => d ?? {})
  .handler(async ({ data }): Promise<PaginatedPublicEpisodesResult> => {
    const { executeGetPaginatedPublicCatalogEpisodes } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetPaginatedPublicCatalogEpisodes(data);
  });

export const getPublicCatalogAnimeOptionsFn = createServerFn({
  method: "GET",
})
  .handler(async (): Promise<PublicCatalogAnimeOption[]> => {
    const { executeGetPublicCatalogAnimeOptions } = await import(
      "@/lib/catalog-episodes.server"
    );
    return executeGetPublicCatalogAnimeOptions();
  });

/**
 * Constrói temporadas resolvidas a partir dos dados remotos do PostgreSQL e do catálogo local.
 */
export function buildResolvedSeasons(
  animeId: string,
  remoteData: CatalogEpisodesResult,
  safeLocalSeasons: Season[],
  options?: {
    outbox?: OutboxOperation[];
    tombstones?: TombstoneRecord[];
    aliasIds?: string[];
  },
): Season[] {
  const cleanId = animeId?.trim() || "";
  const targetAnimeIds = new Set(
    [
      cleanId,
      remoteData?.animeId?.trim(),
      ...(options?.aliasIds ?? []).map((aid) => aid?.trim()),
    ].filter((id): id is string => Boolean(id)),
  );

  const animeOutbox =
    options?.outbox !== undefined
      ? options.outbox.filter((o) => targetAnimeIds.has(o.animeId))
      : typeof window !== "undefined"
        ? readOutbox().filter((o) => targetAnimeIds.has(o.animeId))
        : [];

  const allTombstones =
    options?.tombstones !== undefined
      ? options.tombstones
      : typeof window !== "undefined"
        ? readTombstoneRecords()
        : [];

  const animeDeleteOps = animeOutbox.filter((o) => o.type === "delete");
  const activeTombstones = allTombstones.filter(
    (t) => !t.animeId || targetAnimeIds.has(t.animeId),
  );

  const remoteEpisodes = remoteData?.episodes || [];
  const remoteSeasonsMeta = remoteData?.seasons || [];

  const hasRemoteData = remoteEpisodes.length > 0 || remoteSeasonsMeta.length > 0;
  if (!hasRemoteData) {
    return safeLocalSeasons.map((s) => ({
      ...s,
      episodes: s.episodes.filter(
        (ep) =>
          !animeDeleteOps.some(
            (op) =>
              op.episodeId === ep.id ||
              (op.seasonNumber === s.number && op.episodeNumber === ep.number),
          ) &&
          !isEpisodeTombstoned(
            activeTombstones,
            cleanId,
            ep.id,
            s.number,
            ep.number,
          ),
      ),
    }));
  }

  const seasonMetaMap = new Map<number, CatalogSeasonItem>();
  for (const s of remoteSeasonsMeta) {
    seasonMetaMap.set(s.number, s);
  }

  const seasonNumbersSet = new Set<number>();
  for (const s of safeLocalSeasons) {
    seasonNumbersSet.add(s.number);
  }
  for (const ep of remoteEpisodes) {
    seasonNumbersSet.add(ep.seasonNumber || 1);
  }
  for (const sm of remoteSeasonsMeta) {
    seasonNumbersSet.add(sm.number);
  }

  if (seasonNumbersSet.size === 0) {
    seasonNumbersSet.add(1);
  }

  const resolvedSeasons: Season[] = [];

  for (const sNum of Array.from(seasonNumbersSet)) {
    const localSeason = safeLocalSeasons.find((s) => s.number === sNum);
    const remoteEpsForSeason = remoteEpisodes.filter(
      (e) => (e.seasonNumber || 1) === sNum,
    );
    const seasonMeta = seasonMetaMap.get(sNum);

    const localEpisodes = (localSeason?.episodes || []).filter(
      (ep) =>
        !animeDeleteOps.some(
          (op) =>
            op.episodeId === ep.id ||
            (op.seasonNumber === sNum && op.episodeNumber === ep.number),
        ) &&
        !isEpisodeTombstoned(
          activeTombstones,
          cleanId,
          ep.id,
          sNum,
          ep.number,
        ),
    );

    const remoteByNumber = new Map<number, CatalogEpisodeItem>();
    const remoteById = new Map<string, CatalogEpisodeItem>();
    for (const rep of remoteEpsForSeason) {
      const existingByNum = remoteByNumber.get(rep.number);
      if (!existingByNum || (rep.published && !existingByNum.published)) {
        remoteByNumber.set(rep.number, rep);
      }
      remoteById.set(rep.id, rep);
    }

    const localById = new Map<string, Episode>();
    for (const lep of localEpisodes) {
      localById.set(lep.id, lep);
    }

    const allNumbers = new Set<number>();
    for (const lep of localEpisodes) {
      allNumbers.add(lep.number);
    }
    for (const rep of remoteEpsForSeason) {
      allNumbers.add(rep.number);
    }

    const sortedNumbers = Array.from(allNumbers).sort((a, b) => a - b);
    const resolvedEpisodes: Episode[] = [];

    for (const epNum of sortedNumbers) {
      const lep = localEpisodes.find((e) => e.number === epNum);
      const rep = remoteByNumber.get(epNum);

      if (rep && lep) {
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );

        if (outboxOp && outboxOp.type === "delete") {
          continue;
        } else if (outboxOp && (outboxOp.status === "pending" || outboxOp.status === "conflict")) {
          resolvedEpisodes.push(lep);
        } else {
          const repHasCanonicalSources = hasEpisodePlayableSource(rep);
          resolvedEpisodes.push({
            id: rep.id,
            number: rep.number,
            title: rep.title?.trim() || lep.title?.trim() || `Episódio ${rep.number}`,
            thumbnail: sanitizeEpisodeThumbnailUrl(rep.thumbnail) ?? undefined,
            duration: rep.duration?.trim() || lep.duration?.trim() || undefined,
            synopsis: rep.synopsis?.trim() || lep.synopsis?.trim() || undefined,
            videoUrl: repHasCanonicalSources
              ? rep.videoUrl?.trim() || undefined
              : rep.videoUrl?.trim() || sanitizePlayableVideoUrl(lep.videoUrl) || undefined,
            videoUrl2: repHasCanonicalSources
              ? rep.videoUrl2?.trim() || undefined
              : rep.videoUrl2?.trim() || sanitizePlayableVideoUrl(lep.videoUrl2) || undefined,
            videoUrl3: repHasCanonicalSources
              ? rep.videoUrl3?.trim() || undefined
              : rep.videoUrl3?.trim() || sanitizePlayableVideoUrl(lep.videoUrl3) || undefined,
            videoUrl4: repHasCanonicalSources
              ? rep.videoUrl4?.trim() || undefined
              : rep.videoUrl4?.trim() || sanitizePlayableVideoUrl(lep.videoUrl4) || undefined,
            videoUrl5: repHasCanonicalSources
              ? rep.videoUrl5?.trim() || undefined
              : rep.videoUrl5?.trim() || sanitizePlayableVideoUrl(lep.videoUrl5) || undefined,
            hikariPlayerEpisodeId:
              normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ?? undefined,
            audio:
              rep.audio !== undefined
                ? (normalizeEpisodeAudio(rep.audio) ?? undefined)
                : (normalizeEpisodeAudio(lep.audio) ?? undefined),
            ...(rep.hasValidDubSource !== undefined
              ? { hasValidDubSource: Boolean(rep.hasValidDubSource) }
              : {}),
            openingStartSeconds:
              typeof rep.openingStartSeconds === "number" ? rep.openingStartSeconds : null,
            openingEndSeconds:
              typeof rep.openingEndSeconds === "number" ? rep.openingEndSeconds : null,
            aired:
              lep.aired ||
              (rep.publishedAt ? new Date(rep.publishedAt).toLocaleDateString("pt-BR") : undefined),
            published: rep.published ?? lep.published ?? false,
            publishedAt:
              (rep.published ?? lep.published ?? false)
                ? (rep.publishedAt ?? lep.publishedAt ?? null)
                : null,
            createdAt: rep.createdAt ?? lep.createdAt ?? null,
            recentBadges: normalizeAnimeRecentBadges({
              lancamento: rep.badgeLancamento,
              novo: rep.badgeNovo,
              final: rep.badgeFinal,
            }),
          });
        }
      } else if (rep && !lep) {
        const localByIdMatch = localById.get(rep.id);
        resolvedEpisodes.push({
          id: rep.id,
          number: rep.number,
          title: rep.title?.trim() || localByIdMatch?.title?.trim() || `Episódio ${rep.number}`,
          thumbnail: sanitizeEpisodeThumbnailUrl(rep.thumbnail) ?? undefined,
          duration: rep.duration?.trim() || localByIdMatch?.duration?.trim() || undefined,
          synopsis: rep.synopsis?.trim() || localByIdMatch?.synopsis?.trim() || undefined,
          videoUrl: rep.videoUrl?.trim() || localByIdMatch?.videoUrl?.trim() || undefined,
          videoUrl2: rep.videoUrl2?.trim() || localByIdMatch?.videoUrl2?.trim() || undefined,
          videoUrl3: rep.videoUrl3?.trim() || localByIdMatch?.videoUrl3?.trim() || undefined,
          videoUrl4: rep.videoUrl4?.trim() || localByIdMatch?.videoUrl4?.trim() || undefined,
          videoUrl5: rep.videoUrl5?.trim() || localByIdMatch?.videoUrl5?.trim() || undefined,
          hikariPlayerEpisodeId:
            normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ?? undefined,
          audio:
            rep.audio !== undefined
              ? (normalizeEpisodeAudio(rep.audio) ?? undefined)
              : (normalizeEpisodeAudio(localByIdMatch?.audio) ?? undefined),
          ...(rep.hasValidDubSource !== undefined
            ? { hasValidDubSource: Boolean(rep.hasValidDubSource) }
            : {}),
          openingStartSeconds:
            typeof rep.openingStartSeconds === "number" ? rep.openingStartSeconds : null,
          openingEndSeconds:
            typeof rep.openingEndSeconds === "number" ? rep.openingEndSeconds : null,
          aired:
            localByIdMatch?.aired ||
            (rep.publishedAt ? new Date(rep.publishedAt).toLocaleDateString("pt-BR") : undefined),
          published: rep.published ?? false,
          publishedAt: rep.published
            ? (rep.publishedAt ?? localByIdMatch?.publishedAt ?? null)
            : null,
          createdAt: rep.createdAt ?? localByIdMatch?.createdAt ?? null,
          recentBadges: normalizeAnimeRecentBadges({
            lancamento: rep.badgeLancamento,
            novo: rep.badgeNovo,
            final: rep.badgeFinal,
          }),
        });
      } else if (!rep && lep) {
        // Quando já existem dados canônicos do banco (hasRemoteData), não acrescentar placeholders
        // externos (AniList/Kitsu) nem rascunhos locais sem operação pendente no outbox.
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );
        if (
          !outboxOp ||
          outboxOp.type === "delete" ||
          (outboxOp.status !== "pending" && outboxOp.status !== "conflict")
        ) {
          continue;
        }
        resolvedEpisodes.push(lep);
      }
    }

    if (
      sNum > 1 &&
      resolvedEpisodes.length === 0 &&
      !seasonMeta &&
      remoteEpsForSeason.length === 0
    ) {
      continue;
    }

    resolvedEpisodes.sort((a, b) => a.number - b.number);

    const seasonTitle =
      (localSeason?.title && localSeason.title !== `Temporada ${sNum}`
        ? localSeason.title
        : seasonMeta?.title?.trim()) ||
      localSeason?.title?.trim() ||
      `Temporada ${sNum}`;

    const seasonId = localSeason?.id || `s-${cleanId}-${sNum}`;

    resolvedSeasons.push({
      id: seasonId,
      number: sNum,
      title: seasonTitle,
      episodes: resolvedEpisodes,
    });
  }

  resolvedSeasons.sort((a, b) => {
    const posA = seasonMetaMap.get(a.number)?.position ?? a.number;
    const posB = seasonMetaMap.get(b.number)?.position ?? b.number;
    if (posA !== posB) return posA - posB;
    return a.number - b.number;
  });

  return resolvedSeasons;
}

/**
 * Obtém sincronamente temporadas resolvidas se já estiverem em cache (staleTime 2min).
 */
export function getCachedResolvedSeasons(
  animeId: string,
  localSeasons?: Season[],
): Season[] | null {
  if (!animeId) return null;
  const entry = clientCatalogEpisodesCache.get(animeId);
  if (!entry) return null;

  const isFresh = Date.now() - entry.timestamp < STALE_TIME_MS;
  if (!isFresh) return null;

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes) ? [...s.episodes] : [],
      }))
    : [];

  return buildResolvedSeasons(animeId, entry.data, safeLocalSeasons);
}

/**
 * Resolve temporadas e episódios combinando a fonte canônica do PostgreSQL com o fallback local.
 */
export async function resolveEpisodes(
  animeId: string,
  localSeasons?: Season[],
): Promise<Season[]> {
  const tombstones =
    typeof window !== "undefined" ? new Set(readTombstones()) : new Set<string>();

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes)
          ? s.episodes.filter((ep) => !tombstones.has(ep.id))
          : [],
      }))
    : [];

  if (!animeId || typeof animeId !== "string" || !animeId.trim()) {
    return safeLocalSeasons;
  }

  const cleanId = animeId.trim();

  try {
    const cachedEntry = clientCatalogEpisodesCache.get(cleanId);
    if (cachedEntry && Date.now() - cachedEntry.timestamp < STALE_TIME_MS) {
      return buildResolvedSeasons(cleanId, cachedEntry.data, safeLocalSeasons);
    }

    let fetchPromise = clientInFlightPromises.get(cleanId);
    if (!fetchPromise) {
      fetchPromise = getCatalogEpisodes({ data: { animeId: cleanId } });
      clientInFlightPromises.set(cleanId, fetchPromise);
    }

    const remoteData = await fetchPromise;
    clientInFlightPromises.delete(cleanId);

    clientCatalogEpisodesCache.set(cleanId, {
      timestamp: Date.now(),
      data: remoteData,
    });

    return buildResolvedSeasons(cleanId, remoteData, safeLocalSeasons);
  } catch (err) {
    clientInFlightPromises.delete(cleanId);
    console.warn("[Hikari] Erro ao resolver episódios, usando fallback local:", err);
    return safeLocalSeasons;
  }
}

export async function resolveWatchEpisodes(
  animeId: string,
  localSeasons?: Season[],
  options?: { isAdmin?: boolean; aliasIds?: string[]; forceRefresh?: boolean },
): Promise<Season[]> {
  const tombstones =
    typeof window !== "undefined" ? new Set(readTombstones()) : new Set<string>();

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes)
          ? s.episodes.filter((ep) => !tombstones.has(ep.id))
          : [],
      }))
    : [];

  if (!animeId || typeof animeId !== "string" || !animeId.trim()) {
    return safeLocalSeasons;
  }

  const cleanId = animeId.trim();
  const isAdmin = Boolean(options?.isAdmin);
  const scope = isAdmin ? "admin" : "public";
  const cacheKey = `${scope}:${cleanId}`;

  try {
    if (!options?.forceRefresh) {
      const cachedEntry = clientWatchCatalogEpisodesCache.get(cacheKey);
      if (cachedEntry && Date.now() - cachedEntry.timestamp < STALE_TIME_MS) {
        return buildResolvedSeasons(cleanId, cachedEntry.data, safeLocalSeasons, {
          aliasIds: options?.aliasIds,
        });
      }
    }

    let fetchPromise = clientWatchInFlightPromises.get(cacheKey);
    if (!fetchPromise) {
      fetchPromise = getWatchCatalogEpisodes({ data: { animeId: cleanId } });
      clientWatchInFlightPromises.set(cacheKey, fetchPromise);
    }

    const remoteData = await fetchPromise;
    clientWatchInFlightPromises.delete(cacheKey);

    clientWatchCatalogEpisodesCache.set(cacheKey, {
      timestamp: Date.now(),
      data: remoteData,
    });

    return buildResolvedSeasons(cleanId, remoteData, safeLocalSeasons, {
      aliasIds: options?.aliasIds,
    });
  } catch (err) {
    clientWatchInFlightPromises.delete(cacheKey);
    console.warn("[Hikari] Erro ao resolver episódios de exibição:", err);
    return safeLocalSeasons;
  }
}

export function catalogItemToEpisode(item: CatalogEpisodeItem): Episode {
  return {
    id: item.id,
    number: item.number,
    title: item.title?.trim() || `Episódio ${item.number}`,
    thumbnail: item.thumbnail?.trim() || undefined,
    duration: item.duration?.trim() || undefined,
    synopsis: item.synopsis?.trim() || undefined,
    videoUrl: item.videoUrl?.trim() || undefined,
    videoUrl2: item.videoUrl2?.trim() || undefined,
    videoUrl3: item.videoUrl3?.trim() || undefined,
    videoUrl4: item.videoUrl4?.trim() || undefined,
    videoUrl5: item.videoUrl5?.trim() || undefined,
    hikariPlayerEpisodeId:
      normalizeHikariPlayerEpisodeId(item.hikariPlayerEpisodeId) ?? undefined,
    audio: normalizeEpisodeAudio(item.audio) ?? undefined,
    ...(item.hasValidDubSource !== undefined
      ? { hasValidDubSource: Boolean(item.hasValidDubSource) }
      : {}),
    openingStartSeconds:
      typeof item.openingStartSeconds === "number" ? item.openingStartSeconds : null,
    openingEndSeconds:
      typeof item.openingEndSeconds === "number" ? item.openingEndSeconds : null,
    published: item.published ?? false,
    publishedAt: item.published ? (item.publishedAt ?? null) : null,
    createdAt: item.createdAt ?? null,
    recentBadges: normalizeAnimeRecentBadges({
      lancamento: item.badgeLancamento,
      novo: item.badgeNovo,
      final: item.badgeFinal,
    }),
    aired: item.publishedAt
      ? new Date(item.publishedAt).toLocaleDateString("pt-BR")
      : undefined,
  };
}

export interface MergeAdminEpisodesInput {
  animeId: string;
  localSeasons?: Season[] | null;
  serverResult: CatalogEpisodesResult;
  outboxOps?: OutboxOperation[];
}

export interface MergeAdminEpisodesResult {
  seasons: Season[];
  totalServerEpisodes: number;
  recoveredCount: number;
  preservedPendingCount: number;
  preservedConflictCount: number;
  localOnlyCount: number;
}

export function mergeAdminEpisodesWithServer(
  input: MergeAdminEpisodesInput,
): MergeAdminEpisodesResult {
  const { animeId, localSeasons, serverResult, outboxOps = [] } = input;

  const animeOutbox = outboxOps.filter((o) => o.animeId === animeId);
  const serverEpisodes = serverResult?.episodes || [];
  const serverSeasonsMeta = serverResult?.seasons || [];

  let recoveredCount = 0;
  let preservedPendingCount = 0;
  let preservedConflictCount = 0;
  let localOnlyCount = 0;

  const safeLocalSeasons = Array.isArray(localSeasons)
    ? localSeasons.map((s) => ({
        ...s,
        episodes: Array.isArray(s.episodes) ? [...s.episodes] : [],
      }))
    : [];

  const serverSeasonMetaMap = new Map<number, CatalogSeasonItem>();
  for (const s of serverSeasonsMeta) {
    serverSeasonMetaMap.set(s.number, s);
  }

  const seasonNumbersSet = new Set<number>();
  for (const s of safeLocalSeasons) {
    seasonNumbersSet.add(s.number);
  }
  for (const ep of serverEpisodes) {
    seasonNumbersSet.add(ep.seasonNumber || 1);
  }
  for (const sm of serverSeasonsMeta) {
    seasonNumbersSet.add(sm.number);
  }

  if (seasonNumbersSet.size === 0) {
    seasonNumbersSet.add(1);
  }

  const mergedSeasons: Season[] = [];

  for (const sNum of Array.from(seasonNumbersSet)) {
    const localSeason = safeLocalSeasons.find((s) => s.number === sNum);
    const serverEpsForSeason = serverEpisodes.filter(
      (e) => (e.seasonNumber || 1) === sNum,
    );
    const seasonMeta = serverSeasonMetaMap.get(sNum);

    const localEpisodes = localSeason?.episodes || [];

    const serverByNumber = new Map<number, CatalogEpisodeItem>();
    for (const sep of serverEpsForSeason) {
      serverByNumber.set(sep.number, sep);
    }

    const allNumbers = new Set<number>();
    for (const lep of localEpisodes) {
      allNumbers.add(lep.number);
    }
    for (const sep of serverEpsForSeason) {
      allNumbers.add(sep.number);
    }

    const sortedNumbers = Array.from(allNumbers).sort((a, b) => a - b);
    const mergedEpisodes: Episode[] = [];

    for (const epNum of sortedNumbers) {
      const lep = localEpisodes.find((e) => e.number === epNum);
      const sep = serverByNumber.get(epNum);

      if (lep && sep) {
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );

        if (outboxOp?.status === "conflict") {
          mergedEpisodes.push(lep);
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          mergedEpisodes.push(lep);
          preservedPendingCount++;
        } else {
          const serverEp = catalogItemToEpisode(sep);
          mergedEpisodes.push({
            ...serverEp,
            thumbnail: serverEp.thumbnail || lep.thumbnail?.trim() || undefined,
          });
          recoveredCount++;
        }
      } else if (lep && !sep) {
        const outboxOp = animeOutbox.find(
          (o) =>
            o.episodeId === lep.id ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum),
        );
        if (outboxOp?.status === "conflict") {
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          preservedPendingCount++;
        } else {
          localOnlyCount++;
        }
        mergedEpisodes.push(lep);
      } else if (!lep && sep) {
        mergedEpisodes.push(catalogItemToEpisode(sep));
        recoveredCount++;
      }
    }

    mergedEpisodes.sort((a, b) => a.number - b.number);

    const seasonTitle =
      (localSeason?.title && localSeason.title !== `Temporada ${sNum}`
        ? localSeason.title
        : seasonMeta?.title?.trim()) ||
      localSeason?.title?.trim() ||
      `Temporada ${sNum}`;

    const seasonId = localSeason?.id || `s-${animeId}-${sNum}`;

    mergedSeasons.push({
      id: seasonId,
      number: sNum,
      title: seasonTitle,
      episodes: mergedEpisodes,
    });
  }

  mergedSeasons.sort((a, b) => {
    const posA = serverSeasonMetaMap.get(a.number)?.position ?? a.number;
    const posB = serverSeasonMetaMap.get(b.number)?.position ?? b.number;
    if (posA !== posB) return posA - posB;
    return a.number - b.number;
  });

  return {
    seasons: mergedSeasons,
    totalServerEpisodes: serverEpisodes.length,
    recoveredCount,
    preservedPendingCount,
    preservedConflictCount,
    localOnlyCount,
  };
}
