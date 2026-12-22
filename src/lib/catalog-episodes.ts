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
    const [sql, { executeGetCatalogEpisodes }] = await Promise.all([
      (await import("@/lib/hikari-admin-db.server")).getHikariAdminSql(),
      import("@/lib/catalog-episodes.server"),
    ]);
    return executeGetCatalogEpisodes(data.animeId, {
      includeUnpublished: true,
      sqlOverride: sql,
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

  const matchesTargetAnime = (o: OutboxOperation): boolean =>
    targetAnimeIds.has(o.animeId) ||
    (typeof o.payload?.animeId === "string" && targetAnimeIds.has(o.payload.animeId));

  const animeOutbox =
    options?.outbox !== undefined
      ? options.outbox.filter(matchesTargetAnime)
      : typeof window !== "undefined"
        ? readOutbox().filter(matchesTargetAnime)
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

  const matchesOpAudioStrict = (
    op: OutboxOperation,
    audio?: string | null,
  ): boolean => {
    const opAudioRaw = op.audio ?? op.payload?.audio;
    const normOpAudio =
      opAudioRaw !== undefined && opAudioRaw !== null
        ? normalizeEpisodeAudio(opAudioRaw)
        : null;
    const normTargetAudio =
      audio !== undefined && audio !== null
        ? normalizeEpisodeAudio(audio)
        : null;
    if (normOpAudio && normTargetAudio) {
      return normOpAudio === normTargetAudio;
    }
    if (!normOpAudio && normTargetAudio === "dub") {
      return false;
    }
    if (normOpAudio === "dub" && !normTargetAudio) {
      return false;
    }
    return true;
  };

  const hasRemoteData = remoteEpisodes.length > 0 || remoteSeasonsMeta.length > 0;
  if (!hasRemoteData) {
    return safeLocalSeasons.map((s) => ({
      ...s,
      episodes: s.episodes.filter(
        (ep) =>
          !animeDeleteOps.some((op) => {
            if (op.status === "conflict") return false;
            if (!matchesOpAudioStrict(op, ep.audio)) return false;
            if (op.episodeId === ep.id) return true;
            return op.seasonNumber === s.number && op.episodeNumber === ep.number;
          }) &&
          !isEpisodeTombstoned(
            activeTombstones,
            cleanId,
            ep.id,
            s.number,
            ep.number,
            ep.audio,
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

    const getAudioBucket = (audio?: string | null): "sub" | "dub" =>
      normalizeEpisodeAudio(audio) === "dub" ? "dub" : "sub";
    const getSlotKey = (num: number, audio?: string | null): string =>
      `${num}:${getAudioBucket(audio)}`;
    const matchesOpAudio = (op: OutboxOperation, audio?: string | null): boolean =>
      matchesOpAudioStrict(op, audio);
    const findOutboxOp = (
      episodeId: string,
      epNum: number,
      audio?: string | null,
    ): OutboxOperation | undefined =>
      animeOutbox.find(
        (o) => o.episodeId === episodeId && matchesOpAudio(o, audio),
      ) ??
      animeOutbox.find(
        (o) =>
          o.seasonNumber === sNum &&
          o.episodeNumber === epNum &&
          matchesOpAudio(o, audio),
      );

    const localEpisodes = (localSeason?.episodes || []).filter(
      (ep) =>
        !animeDeleteOps.some(
          (op) =>
            op.status !== "conflict" &&
            matchesOpAudio(op, ep.audio) &&
            (op.episodeId === ep.id ||
              (op.seasonNumber === sNum && op.episodeNumber === ep.number)),
        ) &&
        !isEpisodeTombstoned(
          activeTombstones,
          cleanId,
          ep.id,
          sNum,
          ep.number,
          ep.audio,
        ),
    );

    const remoteBySlot = new Map<string, CatalogEpisodeItem>();
    const remoteById = new Map<string, CatalogEpisodeItem>();
    for (const rep of remoteEpsForSeason) {
      const key = getSlotKey(rep.number, rep.audio);
      const existingBySlot = remoteBySlot.get(key);
      if (!existingBySlot || (rep.published && !existingBySlot.published)) {
        remoteBySlot.set(key, rep);
      }
      remoteById.set(rep.id, rep);
    }

    const localById = new Map<string, Episode>();
    for (const lep of localEpisodes) {
      localById.set(lep.id, lep);
    }

    const matchedRemoteIds = new Set<string>();
    const pairs: Array<{
      lep?: Episode;
      rep?: CatalogEpisodeItem;
      epNum: number;
      audioBucket: "sub" | "dub";
    }> = [];

    for (const lep of localEpisodes) {
      const repById = remoteById.get(lep.id);
      const repBySlot = remoteBySlot.get(getSlotKey(lep.number, lep.audio));
      const rep =
        repById && !matchedRemoteIds.has(repById.id)
          ? repById
          : repBySlot && !matchedRemoteIds.has(repBySlot.id)
            ? repBySlot
            : undefined;
      if (rep) {
        matchedRemoteIds.add(rep.id);
      }
      pairs.push({
        lep,
        rep,
        epNum: rep?.number ?? lep.number,
        audioBucket: getAudioBucket(rep?.audio ?? lep.audio),
      });
    }

    for (const rep of remoteEpsForSeason) {
      if (matchedRemoteIds.has(rep.id)) continue;
      const slotWinner = remoteBySlot.get(getSlotKey(rep.number, rep.audio));
      if (slotWinner && slotWinner.id !== rep.id) {
        continue;
      }
      matchedRemoteIds.add(rep.id);
      pairs.push({
        rep,
        epNum: rep.number,
        audioBucket: getAudioBucket(rep.audio),
      });
    }

    pairs.sort((a, b) => {
      if (a.epNum !== b.epNum) return a.epNum - b.epNum;
      return a.audioBucket === b.audioBucket ? 0 : a.audioBucket === "sub" ? -1 : 1;
    });

    const resolvedEpisodes: Episode[] = [];

    for (const { lep, rep, epNum } of pairs) {
      if (rep && lep) {
        const outboxOp = findOutboxOp(lep.id, epNum, lep.audio ?? rep.audio);

        if (outboxOp && outboxOp.type === "delete") {
          continue;
        } else if (outboxOp && (outboxOp.status === "pending" || outboxOp.status === "conflict")) {
          resolvedEpisodes.push(lep);
        } else {
          const repHasCanonicalSources = hasEpisodePlayableSource(rep);
          const isExternalPlaceholder =
            lep.id !== rep.id && !lep.published && !hasEpisodePlayableSource(lep);
          resolvedEpisodes.push({
            id: rep.id,
            number: rep.number,
            title: rep.title?.trim() || lep.title?.trim() || `Episódio ${rep.number}`,
            thumbnail:
              sanitizeEpisodeThumbnailUrl(rep.thumbnail) ??
              (isExternalPlaceholder
                ? undefined
                : sanitizeEpisodeThumbnailUrl(lep.thumbnail)) ??
              undefined,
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
              normalizeHikariPlayerEpisodeId(rep.hikariPlayerEpisodeId) ??
              (isExternalPlaceholder
                ? undefined
                : normalizeHikariPlayerEpisodeId(lep.hikariPlayerEpisodeId)) ??
              undefined,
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
        // Preserva episódios locais mesmo quando existem episódios remotos;
        // exclui somente se houver operação de delete ou tombstone correspondente.
        const outboxOp = findOutboxOp(lep.id, epNum, lep.audio);
        if (outboxOp && outboxOp.type === "delete") {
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

    resolvedEpisodes.sort((a, b) => {
      if (a.number !== b.number) return a.number - b.number;
      const aAudio = getAudioBucket(a.audio);
      const bAudio = getAudioBucket(b.audio);
      return aAudio === bAudio ? 0 : aAudio === "sub" ? -1 : 1;
    });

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

/**
 * Consolida múltiplos resultados de `catalog-episodes` vindos de candidateIds
 * (ID canônico, IDs legados e aliases) sem descartar episódios distintos nem
 * sobrescrever registros conflitantes.
 */
export function consolidateCatalogEpisodesResults(
  primaryAnimeId: string,
  results: readonly (CatalogEpisodesResult | null | undefined)[],
): CatalogEpisodesResult {
  const seasonsByNumber = new Map<number, CatalogSeasonItem>();
  const episodesById = new Map<string, CatalogEpisodeItem>();
  const getAudioBucket = (audio?: string | null): "sub" | "dub" =>
    normalizeEpisodeAudio(audio) === "dub" ? "dub" : "sub";

  for (const res of results) {
    if (!res) continue;
    for (const s of res.seasons ?? []) {
      const existingSeason = seasonsByNumber.get(s.number);
      if (!existingSeason) {
        seasonsByNumber.set(s.number, s);
      } else {
        seasonsByNumber.set(s.number, {
          ...existingSeason,
          title:
            existingSeason.title && existingSeason.title !== `Temporada ${s.number}`
              ? existingSeason.title
              : s.title || existingSeason.title,
          position: existingSeason.position ?? s.position,
        });
      }
    }
    for (const ep of res.episodes ?? []) {
      if (!ep?.id) continue;
      if (!episodesById.has(ep.id)) {
        episodesById.set(ep.id, ep);
      }
    }
  }

  const consolidatedSeasons = Array.from(seasonsByNumber.values()).sort((a, b) => {
    const posA = a.position ?? a.number;
    const posB = b.position ?? b.number;
    if (posA !== posB) return posA - posB;
    return a.number - b.number;
  });

  const consolidatedEpisodes = Array.from(episodesById.values()).sort((a, b) => {
    const sDiff = (a.seasonNumber || 1) - (b.seasonNumber || 1);
    if (sDiff !== 0) return sDiff;
    const nDiff = a.number - b.number;
    if (nDiff !== 0) return nDiff;
    const aAudio = getAudioBucket(a.audio);
    const bAudio = getAudioBucket(b.audio);
    return aAudio === bAudio ? 0 : aAudio === "sub" ? -1 : 1;
  });

  return {
    animeId: primaryAnimeId,
    seasons: consolidatedSeasons,
    episodes: consolidatedEpisodes,
  };
}

export interface MergeAdminEpisodesInput {
  animeId: string;
  aliasIds?: readonly string[];
  dirtyEpisodeIds?: ReadonlySet<string>;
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
  const {
    animeId,
    aliasIds = [],
    dirtyEpisodeIds,
    localSeasons,
    serverResult,
    outboxOps = [],
  } = input;

  const targetAnimeIds = new Set<string>(
    [animeId, ...aliasIds]
      .map((id) => (typeof id === "string" ? id.trim() : ""))
      .filter(Boolean),
  );
  const animeOutbox = outboxOps.filter(
    (o) =>
      targetAnimeIds.has(o.animeId) ||
      (o.payload?.animeId ? targetAnimeIds.has(o.payload.animeId) : false),
  );
  const serverEpisodes = serverResult?.episodes || [];
  const serverSeasonsMeta = serverResult?.seasons || [];

  const getAudioBucket = (audio?: string | null): "sub" | "dub" =>
    normalizeEpisodeAudio(audio) === "dub" ? "dub" : "sub";
  const getSlotKey = (num: number, audio?: string | null): string =>
    `${num}:${getAudioBucket(audio)}`;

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

    const matchesOpAudio = (op: OutboxOperation, audio?: string | null): boolean => {
      const opAudioRaw = op.audio ?? op.payload?.audio;
      const normOpAudio =
        opAudioRaw !== undefined && opAudioRaw !== null
          ? normalizeEpisodeAudio(opAudioRaw)
          : null;
      const normTargetAudio =
        audio !== undefined && audio !== null
          ? normalizeEpisodeAudio(audio)
          : null;

      if (normOpAudio && normTargetAudio) {
        return normOpAudio === normTargetAudio;
      }
      // Nunca atribuir operações sem áudio automaticamente a "dub"
      if (!normOpAudio && normTargetAudio === "dub") {
        return false;
      }
      // Operação explícita "dub" nunca casa com alvo sem áudio ("sub" padrão)
      if (normOpAudio === "dub" && !normTargetAudio) {
        return false;
      }
      return true;
    };

    const findOutboxOp = (
      episodeId: string,
      epNum: number,
      audio?: string | null,
    ): OutboxOperation | undefined =>
      animeOutbox.find(
        (o) => o.episodeId === episodeId && matchesOpAudio(o, audio),
      ) ??
      animeOutbox.find(
        (o) =>
          o.seasonNumber === sNum &&
          o.episodeNumber === epNum &&
          matchesOpAudio(o, audio),
      );

    const hasPendingDeleteOp = (
      episodeIds: readonly string[],
      epNum: number,
      audio?: string | null,
    ): boolean =>
      animeOutbox.some(
        (o) =>
          o.type === "delete" &&
          o.status !== "conflict" &&
          matchesOpAudio(o, audio) &&
          (episodeIds.includes(o.episodeId) ||
            (o.seasonNumber === sNum && o.episodeNumber === epNum)),
      );

    const serverById = new Map<string, CatalogEpisodeItem>();
    const serverBySlot = new Map<string, CatalogEpisodeItem>();
    for (const sep of serverEpsForSeason) {
      serverById.set(sep.id, sep);
      serverBySlot.set(getSlotKey(sep.number, sep.audio), sep);
    }

    const matchedServerIds = new Set<string>();
    const pairs: Array<{
      lep?: Episode;
      sep?: CatalogEpisodeItem;
      epNum: number;
      audioBucket: "sub" | "dub";
    }> = [];

    for (const lep of localEpisodes) {
      const sepById = serverById.get(lep.id);
      const sepBySlot = serverBySlot.get(getSlotKey(lep.number, lep.audio));
      const sep =
        sepById && !matchedServerIds.has(sepById.id)
          ? sepById
          : sepBySlot && !matchedServerIds.has(sepBySlot.id)
            ? sepBySlot
            : undefined;
      if (sep) {
        matchedServerIds.add(sep.id);
      }
      pairs.push({
        lep,
        sep,
        epNum: sep?.number ?? lep.number,
        audioBucket: getAudioBucket(sep?.audio ?? lep.audio),
      });
    }

    for (const sep of serverEpsForSeason) {
      if (matchedServerIds.has(sep.id)) continue;
      matchedServerIds.add(sep.id);
      pairs.push({
        sep,
        epNum: sep.number,
        audioBucket: getAudioBucket(sep.audio),
      });
    }

    pairs.sort((a, b) => {
      if (a.epNum !== b.epNum) return a.epNum - b.epNum;
      return a.audioBucket === b.audioBucket ? 0 : a.audioBucket === "sub" ? -1 : 1;
    });

    const mergedEpisodes: Episode[] = [];

    for (const { lep, sep, epNum } of pairs) {
      if (lep && sep) {
        const targetAudio = lep.audio ?? sep.audio;
        if (hasPendingDeleteOp([lep.id, sep.id], epNum, targetAudio)) {
          continue;
        }
        const outboxOp = findOutboxOp(lep.id, epNum, targetAudio);
        const isDirtyLocal = Boolean(dirtyEpisodeIds?.has(lep.id));

        if (outboxOp?.status === "conflict") {
          mergedEpisodes.push(lep);
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          mergedEpisodes.push(lep);
          preservedPendingCount++;
        } else if (isDirtyLocal) {
          mergedEpisodes.push(lep);
          preservedPendingCount++;
        } else {
          const serverEp = catalogItemToEpisode(sep);
          mergedEpisodes.push({
            ...serverEp,
            thumbnail: serverEp.thumbnail || lep.thumbnail?.trim() || undefined,
            hikariPlayerEpisodeId:
              serverEp.hikariPlayerEpisodeId ||
              lep.hikariPlayerEpisodeId?.trim() ||
              undefined,
          });
          recoveredCount++;
        }
      } else if (lep && !sep) {
        if (hasPendingDeleteOp([lep.id], epNum, lep.audio)) {
          continue;
        }
        const outboxOp = findOutboxOp(lep.id, epNum, lep.audio);
        if (outboxOp?.status === "conflict") {
          preservedConflictCount++;
        } else if (outboxOp?.status === "pending" || outboxOp) {
          preservedPendingCount++;
        } else {
          localOnlyCount++;
        }
        mergedEpisodes.push(lep);
      } else if (!lep && sep) {
        if (hasPendingDeleteOp([sep.id], epNum, sep.audio)) {
          continue;
        }
        mergedEpisodes.push(catalogItemToEpisode(sep));
        recoveredCount++;
      }
    }

    mergedEpisodes.sort((a, b) => {
      if (a.number !== b.number) return a.number - b.number;
      const aAudio = getAudioBucket(a.audio);
      const bAudio = getAudioBucket(b.audio);
      return aAudio === bAudio ? 0 : aAudio === "sub" ? -1 : 1;
    });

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
