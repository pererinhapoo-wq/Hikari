/* eslint-disable react-hooks/set-state-in-effect, react-hooks/preserve-manual-memoization */
import { createFileRoute, Link, redirect, useNavigate, useRouter } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  EyeOff,
  Flag,
  HeartHandshake,
  RotateCcw,
  ShieldAlert,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { WatchHeader } from "@/components/player/WatchHeader";
import { SectionReveal } from "@/components/section-reveal";
import { ElizabethHikariPlayerBanner } from "@/components/player/ElizabethHikariPlayerBanner";
import { EpisodeReportModal } from "@/components/player/EpisodeReportModal";

const EpisodeCommentsSection = lazy(() =>
  import("@/components/comments/EpisodeCommentsSection").then((mod) => ({
    default: mod.EpisodeCommentsSection ?? mod.default,
  })),
);

import { fetchAnimeDetail, fromCache, toCache } from "@/lib/api";
import {
  hasSignedOutClientMarker,
  subscribeAuthMarkerChange,
} from "@/lib/auth/auth-markers";
import { getBearerToken } from "@/lib/auth/client";
import { useAdminAccess } from "@/lib/auth/use-admin-access";
import { anilistImage, getResponsiveCoverAttrs } from "@/lib/image-utils";
import { mergeDetail } from "@/lib/overlay";
import { buildCleanCanonical, buildWatchJsonLd, DEFAULT_OG_IMAGE } from "@/lib/seo";
import { useHikariStore } from "@/lib/store";
import { triggerMonetagSmartLinkOnNavigationClick } from "@/lib/monetag-smartlink";
import {
  readOutbox,
  subscribeOutbox,
  type OutboxOperation,
} from "@/lib/episode-writer";
import {
  buildResolvedSeasons,
  getCachedResolvedSeasons,
  getCachedWatchCatalogEpisodes,
  getWatchCatalogEpisodes,
  primeWatchCatalogEpisodesCache,
  resolveWatchEpisodes,
} from "@/lib/catalog-episodes";
import {
  resolveEpisodePlayerSources,
  resolveEpisodeThumbnailUrl,
  selectEpisodeForWatch,
} from "@/lib/published-episodes";
import {
  buildHikariPlayerEpisodeUrl,
  normalizeHikariPlayerEpisodeId,
} from "@/lib/hikari-player";
import {
  displayTitle,
  type Anime,
  type Episode,
  type Season,
} from "@/lib/types";
import {
  buildClientVisibilityContext,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
} from "@/lib/public-visibility";

let verifiedClientWatchScope: {
  isAdmin: boolean;
  token: string | null;
  signedOut: boolean;
} | null = null;

if (typeof window !== "undefined") {
  subscribeAuthMarkerChange(() => {
    verifiedClientWatchScope = null;
  });
}

function getVerifiedClientWatchScope(): boolean | null {
  if (typeof window === "undefined" || !verifiedClientWatchScope) {
    return null;
  }
  if (
    verifiedClientWatchScope.signedOut !== hasSignedOutClientMarker() ||
    verifiedClientWatchScope.token !== getBearerToken()
  ) {
    verifiedClientWatchScope = null;
    return null;
  }
  return verifiedClientWatchScope.isAdmin;
}

function parseEpisodeNumber(epStr?: string): number {
  if (!epStr) return 1;
  const match = epStr.match(/ep-(?:\d+-)?(\d+)$/i) || epStr.match(/(\d+)$/);
  return match ? parseInt(match[1], 10) : 1;
}

function buildMinimalWatchAnime(
  id: string,
  seasons: Season[],
  catalogAnimeId?: string,
): Anime {
  const firstWithThumb = seasons
    .flatMap((s) => s.episodes ?? [])
    .find((ep) => Boolean(ep.thumbnail?.trim()));
  return {
    id,
    titles: {
      romaji: "Anime",
      english: "",
      native: "",
    },
    cover: firstWithThumb?.thumbnail?.trim() || "",
    banner: "",
    synopsis: "",
    score: null,
    genres: [],
    format: "TV",
    status: "RELEASING",
    episodesCount: seasons.reduce(
      (acc, season) => acc + (season.episodes?.length ?? 0),
      0,
    ),
    season: null,
    year: null,
    trailerId: null,
    source: "local",
    studios: [],
    streamingEpisodes: [],
    seasons,
    recommendations: [],
    characters: [],
    staff: [],
    serverCatalogId: catalogAnimeId || id,
    hasEpisode: true,
  };
}

// Helpers de resolução de stream e validação de mídia são importados de "@/lib/published-episodes"

export const Route = createFileRoute("/watch_/$id/$ep")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    comment?: string;
  } => ({
    comment:
      typeof raw.comment === "string" && raw.comment
        ? raw.comment
        : undefined,
  }),

  beforeLoad: ({ params, search }) => {
    const epNum = parseEpisodeNumber(params.ep);
    const canonicalEp = `ep-${epNum}`;
    if (params.ep !== canonicalEp) {
      throw redirect({
        to: "/watch/$id/$ep",
        params: { id: params.id, ep: canonicalEp },
        search: search.comment ? { comment: search.comment } : undefined,
        statusCode: 301,
      });
    }
  },

  loader: async ({ params }) => {
    if (isPubliclyBlockedId(params.id)) {
      return { remote: null, catalogEpisodes: null };
    }

    const detailKey = `detail:v7:${params.id}`;
    const rawCachedRemote =
      typeof window !== "undefined"
        ? fromCache<Anime | null>(detailKey, () =>
            fetchAnimeDetail({ data: { id: params.id } }),
          )
        : null;
    const cachedRemote =
      rawCachedRemote && !isPubliclyBlockedAnime(rawCachedRemote)
        ? rawCachedRemote
        : null;
    const verifiedIsAdmin = getVerifiedClientWatchScope();
    const cachedWatchEpisodes =
      verifiedIsAdmin !== null
        ? getCachedWatchCatalogEpisodes(params.id, verifiedIsAdmin) ??
          (cachedRemote?.serverCatalogId &&
          cachedRemote.serverCatalogId !== params.id
            ? getCachedWatchCatalogEpisodes(
                cachedRemote.serverCatalogId,
                verifiedIsAdmin,
              )
            : null) ??
          (cachedRemote?.id &&
          cachedRemote.id !== params.id &&
          cachedRemote.id !== cachedRemote.serverCatalogId
            ? getCachedWatchCatalogEpisodes(cachedRemote.id, verifiedIsAdmin)
            : null)
        : null;

    const [remote, initialCatalogEpisodes] = await Promise.all([
      cachedRemote
        ? Promise.resolve(cachedRemote)
        : fetchAnimeDetail({
            data: { id: params.id },
          }).then((fetched) => {
            if (fetched && isPubliclyBlockedAnime(fetched)) {
              return null;
            }
            if (fetched && typeof window !== "undefined") {
              toCache(detailKey, fetched);
              if (fetched.id && fetched.id !== params.id) {
                toCache(`detail:v7:${fetched.id}`, fetched);
              }
            }
            return fetched;
          }),
      cachedWatchEpisodes
        ? Promise.resolve(cachedWatchEpisodes)
        : getWatchCatalogEpisodes({ data: { animeId: params.id } }).catch(() => null),
    ]);

    if (!remote && !initialCatalogEpisodes?.episodes?.length) {
      return { remote: null, catalogEpisodes: initialCatalogEpisodes };
    }

    let catalogEpisodes = initialCatalogEpisodes;
    if (
      remote?.serverCatalogId &&
      remote.serverCatalogId !== params.id &&
      (!catalogEpisodes || catalogEpisodes.episodes.length === 0)
    ) {
      const cachedCanonicalWatchEpisodes =
        verifiedIsAdmin !== null
          ? getCachedWatchCatalogEpisodes(
              remote.serverCatalogId,
              verifiedIsAdmin,
            )
          : null;
      catalogEpisodes =
        cachedCanonicalWatchEpisodes ??
        (await getWatchCatalogEpisodes({
          data: { animeId: remote.serverCatalogId },
        }).catch(() => catalogEpisodes));
    }

    return { remote, catalogEpisodes };
  },

  head: ({ params, loaderData }) => {
    const rawRemote = loaderData?.remote;
    const remote =
      rawRemote &&
      !isPubliclyBlockedId(params.id) &&
      !isPubliclyBlockedAnime(rawRemote)
        ? rawRemote
        : null;
    const catalogEpisodes = remote ? loaderData?.catalogEpisodes : null;
    const epNum = parseEpisodeNumber(params.ep);

    const animeTitle =
      (remote ? displayTitle(remote) || remote.titles?.romaji || remote.titles?.english : null) ||
      "Anime";
    const pageTitle = `Episódio ${epNum} — ${animeTitle} — HIKARI`;
    const description = `Assista ao episódio ${epNum} de ${animeTitle} online.`;
    const canonicalUrl = buildCleanCanonical(`/watch/${params.id}/ep-${epNum}`);
    const coverImageExtraLarge =
      (remote as { coverImage?: { extraLarge?: string } })?.coverImage?.extraLarge ||
      remote?.cover ||
      DEFAULT_OG_IMAGE;

    const targetCatalogEp =
      catalogEpisodes?.episodes?.find((e: { number: number }) => e.number === epNum);
    const remoteEps = (remote?.seasons ?? []).flatMap((s: Season) => s.episodes ?? []);
    const targetRemoteEp =
      remoteEps.find((e: Episode) => e.number === epNum);
    const externalOriginSet = new Set<string>();

    const rawPoster =
      targetCatalogEp?.thumbnail?.trim() ||
      targetRemoteEp?.thumbnail?.trim() ||
      remote?.banner?.trim() ||
      remote?.cover?.trim() ||
      "";
    if (rawPoster) {
      const optimizedPoster = anilistImage(rawPoster, 1280);
      try {
        const posterOrigin = new URL(optimizedPoster).origin;
        if (posterOrigin !== "https://s4.anilist.co") {
          externalOriginSet.add(posterOrigin);
        }
      } catch {
        // ignora URL relativa
      }
    }

    const preconnectLinks = Array.from(externalOriginSet).flatMap((origin) => [
      { rel: "preconnect", href: origin },
      { rel: "dns-prefetch", href: origin },
    ]);

    const meta = [
      { title: pageTitle },
      { name: "description", content: description },
      { property: "og:title", content: pageTitle },
      { property: "og:description", content: description },
      { property: "og:image", content: coverImageExtraLarge },
      { property: "og:url", content: canonicalUrl },
      { property: "og:type", content: "video.tv_show" },
      { property: "og:locale", content: "pt_BR" },
      { property: "og:site_name", content: "HIKARI" },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: pageTitle },
      { name: "twitter:description", content: description },
      { name: "twitter:image", content: coverImageExtraLarge },
    ];

    const jsonLd = buildWatchJsonLd({
      animeId: params.id,
      animeTitle,
      episodeNumber: epNum,
      image: coverImageExtraLarge,
      description,
    });

    return {
      links: [
        ...preconnectLinks,
        {
          rel: "canonical",
          href: canonicalUrl,
        },
      ],
      meta,
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(jsonLd),
        },
      ],
    };
  },

  component: WatchPage,
});

function WatchPage() {
  const router = useRouter();
  const navigate = useNavigate();
  const { id, ep } = Route.useParams();
  const targetEpNum = parseEpisodeNumber(ep);

  const {
    comment: commentQuery,
  } = Route.useSearch();

  const { remote, catalogEpisodes } = Route.useLoaderData();

  useEffect(() => {
    if (
      remote?.id &&
      remote.id !== id &&
      (remote.resolvedFromAliasId === id ||
        Boolean(remote.resolvedAliasIds?.includes(id)))
    ) {
      void navigate({
        to: "/watch/$id/$ep",
        params: { id: remote.id, ep },
        search: commentQuery ? { comment: commentQuery } : undefined,
        replace: true,
      });
    }
  }, [
    remote?.id,
    remote?.resolvedFromAliasId,
    remote?.resolvedAliasIds,
    id,
    ep,
    commentQuery,
    navigate,
  ]);

  const locals = useHikariStore((s) => s.animes);
  const hydrated = useHikariStore((s) => s.hydrated);
  const { isAdmin, isPending: isAdminPending } = useAdminAccess();

  useEffect(() => {
    if (typeof window === "undefined" || isAdminPending) return;
    verifiedClientWatchScope = {
      isAdmin,
      token: getBearerToken(),
      signedOut: hasSignedOutClientMarker(),
    };
  }, [isAdmin, isAdminPending]);

  const markContinue = useHikariStore(
    (s) => s.markContinue,
  );

  const [outboxOps, setOutboxOps] = useState<OutboxOperation[]>(() =>
    typeof window !== "undefined" ? readOutbox() : [],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    setOutboxOps(readOutbox());
    return subscribeOutbox(() => {
      setOutboxOps(readOutbox());
    });
  }, []);

  const visCtx = useMemo(
    () => buildClientVisibilityContext(locals),
    [locals],
  );

  const isRouteBlocked = useMemo(
    () =>
      isPubliclyBlockedId(id, visCtx) ||
      (remote ? isPubliclyBlockedAnime(remote, visCtx) : false),
    [id, remote, visCtx],
  );

  const baseAnime = useMemo(
    () => (isRouteBlocked ? null : mergeDetail(remote, id, locals)),
    [isRouteBlocked, remote, id, locals],
  );

  const episodeCatalogId = isRouteBlocked
    ? ""
    : baseAnime?.serverCatalogId || catalogEpisodes?.animeId || baseAnime?.id || id;

  const aliasIds = useMemo(
    () =>
      Array.from(
        new Set(
          [
            id,
            remote?.id,
            remote?.serverCatalogId,
            remote?.resolvedFromAliasId,
            ...(remote?.resolvedAliasIds ?? []),
            baseAnime?.id,
            baseAnime?.serverCatalogId,
            catalogEpisodes?.animeId,
          ].filter((x): x is string => typeof x === "string" && Boolean(x.trim())),
        ),
      ),
    [
      id,
      remote?.id,
      remote?.serverCatalogId,
      remote?.resolvedFromAliasId,
      remote?.resolvedAliasIds,
      baseAnime?.id,
      baseAnime?.serverCatalogId,
      catalogEpisodes?.animeId,
    ],
  );

  const [resolvedSeasons, setResolvedSeasons] = useState<Season[] | null>(() => {
    if (isRouteBlocked) return null;
    if (catalogEpisodes) {
      const cacheKey = catalogEpisodes.animeId || episodeCatalogId;
      if (typeof window !== "undefined" && !isAdminPending) {
        primeWatchCatalogEpisodesCache(cacheKey, catalogEpisodes, isAdmin);
        if (episodeCatalogId && episodeCatalogId !== cacheKey) {
          primeWatchCatalogEpisodesCache(episodeCatalogId, catalogEpisodes, isAdmin);
        }
        if (id && id !== cacheKey && id !== episodeCatalogId) {
          primeWatchCatalogEpisodesCache(id, catalogEpisodes, isAdmin);
        }
      }
      return buildResolvedSeasons(cacheKey, catalogEpisodes, baseAnime?.seasons ?? [], {
        aliasIds,
      });
    }
    return getCachedResolvedSeasons(episodeCatalogId, baseAnime?.seasons);
  });

  const [settledCatalogId, setSettledCatalogId] = useState<string | null>(() =>
    isRouteBlocked ? "" : catalogEpisodes ? episodeCatalogId : null,
  );
  const [isRetrying, setIsRetrying] = useState(false);
  const [isReportModalOpen, setIsReportModalOpen] = useState(false);

  useEffect(() => {
    if (!episodeCatalogId || isRouteBlocked) {
      setResolvedSeasons(null);
      setSettledCatalogId("");
      return;
    }
    if (isAdminPending && catalogEpisodes) {
      return;
    }

    let cancelled = false;
    void resolveWatchEpisodes(episodeCatalogId, baseAnime?.seasons, {
      isAdmin,
      aliasIds,
    })
      .then((seasons) => {
        if (cancelled) return;
        setResolvedSeasons(seasons);
      })
      .finally(() => {
        if (!cancelled) {
          setSettledCatalogId(episodeCatalogId);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [episodeCatalogId, baseAnime?.seasons, isRouteBlocked, isAdmin, isAdminPending, aliasIds, catalogEpisodes]);

  const anime = useMemo(() => {
    if (isRouteBlocked) {
      return null;
    }
    const hasResolvedEpisodes = Boolean(
      resolvedSeasons?.some((s) => (s.episodes?.length ?? 0) > 0),
    );
    if (!baseAnime) {
      if (hasResolvedEpisodes && resolvedSeasons) {
        return buildMinimalWatchAnime(
          id,
          resolvedSeasons,
          catalogEpisodes?.animeId || episodeCatalogId,
        );
      }
      return null;
    }
    if (!resolvedSeasons) return baseAnime;
    return {
      ...baseAnime,
      seasons: resolvedSeasons,
    };
  }, [isRouteBlocked, baseAnime, resolvedSeasons, id, catalogEpisodes?.animeId, episodeCatalogId]);

  const episodesSettled =
    Boolean(catalogEpisodes) || settledCatalogId === episodeCatalogId;

  const handleRetry = useCallback(async () => {
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      await router.invalidate();
      if (episodeCatalogId) {
        const seasons = await resolveWatchEpisodes(
          episodeCatalogId,
          baseAnime?.seasons,
          { isAdmin, aliasIds, forceRefresh: true },
        );
        setResolvedSeasons(seasons);
        setSettledCatalogId(episodeCatalogId);
      }
    } catch {
      // Mantém estado de indisponibilidade para nova tentativa manual
    } finally {
      setIsRetrying(false);
    }
  }, [isRetrying, router, episodeCatalogId, baseAnime?.seasons, isAdmin, aliasIds]);

  const episodes = useMemo(() => {
    if (!anime) {
      return [] as Episode[];
    }

    return (anime.seasons ?? []).flatMap(
      (s) => s.episodes ?? [],
    );
  }, [anime]);

  const current = useMemo(
    () => selectEpisodeForWatch(episodes, ep, targetEpNum),
    [episodes, ep, targetEpNum],
  );

  const isCurrentPublished = current?.published === true;
  const isCurrentPlayable = Boolean(current && isCurrentPublished);

  const hikariPlayerEpisodeId = useMemo(
    () => normalizeHikariPlayerEpisodeId(current?.hikariPlayerEpisodeId),
    [current?.hikariPlayerEpisodeId],
  );
  const hikariPlayerEpisodeUrl = useMemo(
    () =>
      isCurrentPlayable
        ? buildHikariPlayerEpisodeUrl(hikariPlayerEpisodeId)
        : null,
    [isCurrentPlayable, hikariPlayerEpisodeId],
  );
  const currentEpisodeThumbnail = useMemo(
    () => (current ? resolveEpisodeThumbnailUrl(current) : undefined),
    [current],
  );
  const currentVideoSourcesCount = useMemo(
    () => (current ? resolveEpisodePlayerSources(current).length : 0),
    [current],
  );

  const currentPublicationState: "published" | "unpublished" | "pending_sync" =
    useMemo(() => {
      if (current && outboxOps.length > 0) {
        const aliasSet = new Set(aliasIds);
        const pendingOp = outboxOps.find(
          (o) =>
            aliasSet.has(o.animeId) &&
            o.type !== "delete" &&
            (o.status === "pending" || o.status === "conflict") &&
            (o.episodeId === current.id || o.episodeNumber === current.number),
        );
        if (pendingOp) {
          return "pending_sync";
        }
      }
      return isCurrentPublished ? "published" : "unpublished";
    }, [current, outboxOps, aliasIds, isCurrentPublished]);

  const idx = current
    ? episodes.findIndex(
        (e) => e.id === current.id,
      )
    : -1;

  const prev =
    idx > 0
      ? episodes[idx - 1]
      : null;

  const next =
    idx >= 0 &&
    idx < episodes.length - 1
      ? episodes[idx + 1]
      : null;

  useEffect(() => {
    if (!anime || !current || current.published !== true) {
      return;
    }

    markContinue({
      animeId: anime.id,
      episodeId: current.id,
      episodeNumber: current.number,
      episodeTitle: current.title,
      cover:
        resolveEpisodeThumbnailUrl(current) ||
        anime.cover,
      title: displayTitle(anime),
      updatedAt: Date.now(),
    });
  }, [
    anime?.id,
    current?.id,
    current?.published,
  ]);

  const title = anime
    ? displayTitle(anime)
    : "";

  if ((!hydrated || !episodesSettled || isRetrying) && !anime) {
    return (
      <main className="flex min-h-svh items-center justify-center bg-bg text-fg">
        <div className="flex flex-col items-center justify-center gap-3">
          <div
            className="size-8 animate-spin rounded-full border-2 border-white/10 border-t-[#a855f7]"
            aria-label="Carregando"
          />
          <span className="text-sm text-white/50">
            Carregando...
          </span>
        </div>
      </main>
    );
  }

  if (!anime) {
    const hasValidAnimeDestination =
      !isRouteBlocked &&
      Boolean(
        remote?.id ||
          baseAnime?.id ||
          (catalogEpisodes?.episodes?.length ?? 0) > 0,
      );

    return (
      <div className="flex min-h-svh flex-col bg-bg text-fg">
        <WatchHeader />

        <main className="mx-auto flex w-full max-w-6xl flex-1 items-center justify-center px-4 py-24 text-center">
          <div className="max-w-md">
            <p className="font-display text-2xl">
              Anime não encontrado
            </p>
            <p className="mt-2 text-sm text-muted">
              Não foi possível carregar os dados deste episódio no momento.
            </p>

            <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  void handleRetry();
                }}
                disabled={isRetrying}
                className="rounded-xl border-white/15 bg-white/[0.04] text-white hover:bg-white/[0.08]"
              >
                <RotateCcw className="size-4 mr-1.5" />
                Tentar novamente
              </Button>

              {hasValidAnimeDestination && id && (
                <Link
                  to="/anime/$id"
                  params={{ id }}
                  className="text-sm text-muted underline hover:text-white transition-colors"
                >
                  Voltar ao anime
                </Link>
              )}

              <Link
                to="/"
                className="text-sm text-muted underline hover:text-white transition-colors"
              >
                Voltar ao início
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="flex min-h-svh flex-col bg-bg text-fg">

      {/* ================================================== */}
      {/* CABEÇALHO DA PÁGINA DE EPISÓDIOS                   */}
      {/* - Logo Elizabeth centralizado matematicamente      */}
      {/* - Lado direito: busca, notificações e perfil       */}
      {/* - Lado esquerdo: vazio, sem menu                   */}
      {/* - Transparente sobreposto ao banner                */}
      {/* ================================================== */}

      <WatchHeader />

      <main
        className="mx-auto w-full max-w-6xl flex-1 px-3 pb-12 sm:px-5 -mt-16 sm:-mt-[78px] md:-mt-[84px] lg:-mt-[90px]"
        data-hikari-player-episode-id={isCurrentPlayable ? (hikariPlayerEpisodeId ?? undefined) : undefined}
        data-hikari-player-url={isCurrentPlayable ? (hikariPlayerEpisodeUrl ?? undefined) : undefined}
        data-episode-published={isCurrentPublished ? "true" : "false"}
      >

        {/* ================================================== */}
        {/* BANNER DE REDIRECIONAMENTO AO HIKARI PLAYER        */}
        {/* ================================================== */}

        <section aria-label="Assistir episódio no Hikari Player" className="mt-2 sm:mt-3">
          <ElizabethHikariPlayerBanner
            animeTitle={title}
            episodeNumber={current?.number ?? targetEpNum}
            episodeTitle={current?.title}
            hikariPlayerEpisodeId={isCurrentPlayable ? hikariPlayerEpisodeId : null}
            hikariPlayerEpisodeUrl={isCurrentPlayable ? hikariPlayerEpisodeUrl : null}
            isPublished={isCurrentPublished}
          />
        </section>

        {/* ================================================== */}
        {/* INFORMAÇÕES DO ANIME (ABAIXO DO BANNER)           */}
        {/* ================================================== */}

        <section className="mt-4 flex items-center gap-3 sm:gap-3.5 rounded-none border border-white/10 bg-[#0e0c16] sm:bg-[#0e0c16]/95 p-2.5 sm:p-3 backdrop-blur-none sm:backdrop-blur-md shadow-sm">
          <Link
            to="/anime/$id"
            params={{ id: anime.id }}
            onClick={triggerMonetagSmartLinkOnNavigationClick}
            className="group relative block aspect-[2/3] w-14 sm:w-16 shrink-0 overflow-hidden rounded-none border border-white/15 bg-elevated transition-transform hover:scale-[1.02]"
            aria-label={title}
          >
            {anime.cover ? (() => {
              const infoCoverAttrs = getResponsiveCoverAttrs(
                anime.cover,
                "thumb",
              );
              return (
                <img
                  src={infoCoverAttrs.src}
                  srcSet={infoCoverAttrs.srcSet}
                  sizes="(min-width: 640px) 64px, 56px"
                  alt={title}
                  width={64}
                  height={96}
                  className="size-full object-cover rounded-none transition-transform duration-200 group-hover:scale-105"
                  loading="lazy"
                  fetchPriority="low"
                  decoding="async"
                />
              );
            })() : (
              <div className="size-full bg-elevated rounded-none flex items-center justify-center text-white/30 text-[10px]">
                Sem Capa
              </div>
            )}
          </Link>

          <div className="min-w-0 flex-1">
            <h1 className="font-sans text-base sm:text-lg font-bold tracking-tight leading-snug text-white truncate">
              <Link
                to="/anime/$id"
                params={{ id: anime.id }}
                onClick={triggerMonetagSmartLinkOnNavigationClick}
                className="transition-colors hover:text-[#c084fc]"
              >
                {title}
              </Link>
            </h1>

            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs sm:text-[13px] text-white/60">
              <span className="truncate font-medium">
                {current
                  ? `Episódio ${current.number}${current.title ? ` · ${current.title}` : ""}`
                  : `Episódio ${targetEpNum}`}
              </span>

              {(currentPublicationState !== "published" || isAdmin) && current && (
                <span
                  data-episode-status={currentPublicationState}
                  className={
                    currentPublicationState === "published"
                      ? "inline-flex items-center rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-emerald-300"
                      : currentPublicationState === "pending_sync"
                        ? "inline-flex items-center rounded border border-amber-500/35 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-200"
                        : "inline-flex items-center rounded border border-white/15 bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-300"
                  }
                >
                  {currentPublicationState === "published"
                    ? "Publicado"
                    : currentPublicationState === "pending_sync"
                      ? "Aguardando sincronização"
                      : "Não publicado"}
                </span>
              )}
            </div>

            {isAdmin && current && (
              <p
                data-admin-episode-meta="true"
                className="mt-1 truncate text-[11px] text-purple-200/75"
              >
                {`Admin · Hikari Player ID: ${hikariPlayerEpisodeId ?? "não definido"} · Fontes: ${currentVideoSourcesCount}`}
              </p>
            )}
          </div>

          {currentEpisodeThumbnail && (
            <div
              data-episode-thumbnail={currentEpisodeThumbnail}
              className="relative aspect-video w-20 sm:w-28 shrink-0 overflow-hidden border border-white/15 bg-[#0a0812]"
            >
              <img
                src={anilistImage(currentEpisodeThumbnail, 320)}
                alt={current?.title?.trim() || `Episódio ${current?.number ?? targetEpNum}`}
                width={160}
                height={90}
                loading="lazy"
                decoding="async"
                className="size-full object-cover"
              />
            </div>
          )}
        </section>

        {/* ================================================== */}
        {/* NAVEGAÇÃO DOS EPISÓDIOS                           */}
        {/* ================================================== */}

        <div className="mt-3.5 flex items-center justify-between gap-2 sm:gap-4 rounded-2xl sm:rounded-3xl border border-[#a855f7]/25 bg-gradient-to-r from-[#141022] via-[#110f1c] to-[#141022] sm:bg-[#141022]/90 p-2.5 sm:p-3 backdrop-blur-none sm:backdrop-blur-md shadow-[0_8px_30px_rgba(0,0,0,0.4)]">
          {prev ? (
            <Button
              asChild
              variant="outline"
              size="sm"
              className="flex-1 min-w-0 rounded-xl border-white/10 bg-white/[0.04] px-2.5 sm:px-4 py-2 text-xs sm:text-sm font-medium text-white/90 hover:bg-white/[0.09] hover:text-white hover:border-[#a855f7]/40 active:scale-95 transition-all shadow-sm"
            >
              <Link
                to="/watch/$id/$ep"
                replace
                params={{ id: anime.id, ep: `ep-${prev.number}` }}
                onClick={triggerMonetagSmartLinkOnNavigationClick}
              >
                <ChevronLeft className="size-4 mr-1.5 shrink-0 text-[#c084fc]" />
                <span className="truncate">Episódio anterior</span>
              </Link>
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled
              className="flex-1 min-w-0 rounded-xl border-white/5 bg-white/[0.01] px-2.5 sm:px-4 py-2 text-xs sm:text-sm text-white/30 cursor-not-allowed"
            >
              <ChevronLeft className="size-4 mr-1.5 shrink-0" />
              <span className="truncate">Episódio anterior</span>
            </Button>
          )}

          <Button
            asChild
            variant="outline"
            size="sm"
            className="shrink-0 w-10 sm:w-12 h-9 sm:h-10 rounded-full sm:rounded-2xl border-[#a855f7]/50 bg-[#a855f7]/20 p-0 flex items-center justify-center text-lg sm:text-xl font-bold text-[#d8b4fe] hover:bg-[#a855f7]/30 hover:border-[#a855f7]/80 active:scale-95 transition-all shadow-[0_0_15px_rgba(168,85,247,0.25)]"
          >
            <Link
              to="/anime/$id"
              params={{ id: anime.id }}
              onClick={triggerMonetagSmartLinkOnNavigationClick}
              className="flex size-full items-center justify-center text-center font-bold leading-none select-none"
              aria-label="Ver detalhes do anime"
              title="Ver detalhes do anime"
            >
              =
            </Link>
          </Button>

          {next ? (
            <Button
              asChild
              size="sm"
              className="flex-1 min-w-0 rounded-xl border border-purple-400/40 bg-gradient-to-r from-[#8b5cf6] to-[#a855f7] px-2.5 sm:px-4 py-2 text-xs sm:text-sm font-semibold text-white hover:brightness-110 hover:shadow-[0_0_20px_rgba(168,85,247,0.5)] active:scale-95 transition-all shadow-[0_0_15px_rgba(168,85,247,0.3)]"
            >
              <Link
                to="/watch/$id/$ep"
                replace
                params={{ id: anime.id, ep: `ep-${next.number}` }}
                onClick={triggerMonetagSmartLinkOnNavigationClick}
              >
                <span className="truncate">Próximo episódio</span>
                <ChevronRight className="size-4 ml-1.5 shrink-0 text-white" />
              </Link>
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              disabled
              className="flex-1 min-w-0 rounded-xl border-white/5 bg-white/[0.01] px-2.5 sm:px-4 py-2 text-xs sm:text-sm text-white/30 cursor-not-allowed"
            >
              <span className="truncate">Próximo episódio</span>
              <ChevronRight className="size-4 ml-1.5 shrink-0" />
            </Button>
          )}
        </div>

        <div className="mt-2.5 flex items-center justify-end">
          <button
            type="button"
            onClick={() => setIsReportModalOpen(true)}
            className="inline-flex h-8 items-center gap-1.5 rounded-xl border border-[#a855f7]/30 bg-[#141022]/85 px-3 text-xs font-medium text-[#d8b4fe] transition-colors hover:border-[#a855f7]/60 hover:bg-[#a855f7]/15 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] cursor-pointer"
          >
            <Flag className="size-3.5 shrink-0 text-[#c084fc]" aria-hidden="true" />
            <span>Reportar problema</span>
          </button>
        </div>

        <EpisodeReportModal
          open={isReportModalOpen}
          onOpenChange={setIsReportModalOpen}
          animeId={anime.id}
          internalAnimeId={anime.serverCatalogId ?? null}
          animeTitle={title}
          episodeId={current?.id ?? null}
          episodeNumber={current?.number ?? targetEpNum}
          hikariPlayerEpisodeId={hikariPlayerEpisodeId}
        />

        {/* ================================================== */}
        {/* AVISO ANTES DOS COMENTÁRIOS                        */}
        {/* ================================================== */}

        <aside
          aria-label="Aviso antes de comentar"
          className="relative mt-4 overflow-hidden rounded-2xl border border-[#a855f7]/25 bg-gradient-to-b from-[#151124] to-[#0f0d18] sm:from-[#151124]/95 sm:to-[#0f0d18]/95 px-3.5 py-3 sm:px-4 sm:py-3.5 shadow-md sm:shadow-[0_8px_28px_rgba(0,0,0,0.35)] backdrop-blur-none sm:backdrop-blur-md"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#a855f7]/50 to-transparent"
          />

          <div className="flex items-center gap-2">
            <ShieldAlert
              className="size-4 shrink-0 text-[#c084fc]"
              aria-hidden="true"
            />
            <h2 className="text-xs sm:text-sm font-bold tracking-tight text-white">
              Antes de comentar, atenção!
            </h2>
          </div>

          <p className="mt-2 flex items-start gap-2 text-xs sm:text-[13px] font-medium leading-relaxed text-[#f3e8ff]">
            <EyeOff
              className="mt-[3px] size-3.5 shrink-0 text-[#c084fc]"
              aria-hidden="true"
            />
            <span>
              Os comentários podem conter{" "}
              <strong className="font-semibold text-[#d8b4fe]">
                spoilers deste episódio
              </strong>
              . Se ainda não terminou de assistir, leia com cuidado!
            </span>
          </p>

          <div className="mt-2.5 space-y-1.5 border-t border-[#a855f7]/15 pt-2.5 text-xs leading-relaxed text-zinc-300/90">
            <p>
              Respeite a opinião dos outros, seja gentil com a comunidade e evite ofensas, provocações e discussões desnecessárias.
            </p>
            <p className="flex items-start gap-1.5 font-medium text-[#d8b4fe]/90">
              <HeartHandshake
                className="mt-[3px] size-3.5 shrink-0 text-[#c084fc]"
                aria-hidden="true"
              />
              <span>Vamos manter o Hikari um espaço agradável para todos!</span>
            </p>
          </div>
        </aside>

        {/* ================================================== */}
        {/* COMENTÁRIOS */}
        {/* ================================================== */}

        {current?.id ? (
          <SectionReveal
            key={`${anime.id}-${current.id}`}
            minHeight="300px"
            rootMargin="300px 0px"
            lazy={!commentQuery}
          >
            <Suspense fallback={<CommentsLoadingFallback />}>
              <EpisodeCommentsSection
                key={`${anime.id}-${current.id}`}
                animeId={anime.id}
                episodeId={current.id}
                animeTitle={title}
                episodeNumber={current.number ?? targetEpNum}
                targetCommentId={commentQuery}
              />
            </Suspense>
          </SectionReveal>
        ) : (
          <div className="mt-10 border-t border-purple-500/20 pt-8 text-center text-sm text-zinc-500">
            Selecione um episódio para carregar os comentários.
          </div>
        )}

      </main>
    </div>
  );
}


function CommentsLoadingFallback() {
  return (
    <section
      aria-label="Carregando comentários"
      className="mt-10 border-t border-[#a855f7]/20 pt-8 sm:pt-10"
    >
      <div
        role="status"
        aria-live="polite"
        className="relative overflow-hidden rounded-2xl sm:rounded-3xl border border-[#a855f7]/25 bg-gradient-to-b from-[#130f24] via-[#0c0a15] to-[#08070d] sm:from-[#130f24]/90 sm:via-[#0c0a15]/95 sm:to-[#08070d] p-6 sm:p-8 text-center shadow-md sm:shadow-[0_8px_32px_rgba(0,0,0,0.65),0_0_35px_rgba(168,85,247,0.12)] backdrop-blur-none sm:backdrop-blur-md"
      >
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-64 h-24 bg-[#a855f7]/15 rounded-full blur-3xl"
          aria-hidden="true"
        />

        <div className="relative z-10 flex items-center justify-center gap-2.5 py-4">
          <div
            className="size-5 rounded-full border-2 border-[#a855f7]/25 border-t-[#c084fc] animate-spin shadow-[0_0_12px_rgba(168,85,247,0.45)] shrink-0"
            aria-hidden="true"
          />
          <p className="text-sm font-medium tracking-wide text-white/85 select-none">
            Carregando os comentários...
          </p>
        </div>
      </div>
    </section>
  );
}
