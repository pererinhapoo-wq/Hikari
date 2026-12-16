import { FALLBACK_ANIMES } from "@/lib/fallback-catalog";
import { isExternalAniListEnabled } from "@/lib/anilist-mode";
import { stripHtml } from "@/lib/utils";
import {
  EMPTY_PUBLIC_VISIBILITY_CONTEXT,
  getSharedPublicVisibilityEpoch,
  isConfirmedDonghuaOrigin,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
  type VisibilityIndexContext,
} from "@/lib/public-visibility";

export const CANONICAL_DOMAIN = "https://hikaritv.cc.cd";
export const DEFAULT_OG_IMAGE = `${CANONICAL_DOMAIN}/og.jpg`;

export function truncateSynopsis(synopsis?: string | null, maxChars = 155): string {
  const clean = stripHtml(synopsis || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

  if (!clean) {
    return "Confira a sinopse, elenco, episódios e onde assistir a este anime online em alta definição no HIKARI.";
  }

  if (clean.length <= maxChars) {
    return clean;
  }

  return clean.slice(0, maxChars - 1).trim() + "…";
}

export function buildCleanCanonical(path: string): string {
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${CANONICAL_DOMAIN}${cleanPath}`;
}

export interface SchemaTVSeriesInput {
  name: string;
  alternateName?: string[];
  image?: string;
  description?: string;
  numberOfEpisodes?: number | null;
  datePublished?: string;
  genre?: string[];
  score?: number | null;
  studio?: string;
}

export function buildTVSeriesJsonLd(input: SchemaTVSeriesInput) {
  const schema: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "TVSeries",
    name: input.name,
    inLanguage: "pt-BR",
  };

  if (input.alternateName && input.alternateName.length > 0) {
    schema.alternateName = input.alternateName;
  }

  if (input.image) {
    schema.image = input.image;
  }

  if (input.description) {
    schema.description = input.description;
  }

  if (input.numberOfEpisodes && input.numberOfEpisodes > 0) {
    schema.numberOfEpisodes = input.numberOfEpisodes;
  }

  if (input.datePublished) {
    schema.datePublished = input.datePublished;
  }

  if (input.genre && input.genre.length > 0) {
    schema.genre = input.genre;
  }

  if (input.score && input.score > 0) {
    schema.aggregateRating = {
      "@type": "AggregateRating",
      ratingValue: (input.score / 10).toFixed(1),
      bestRating: "10",
      worstRating: "1",
      ratingCount: Math.max(10, Math.round(input.score * 12)),
    };
  }

  if (input.studio) {
    schema.productionCompany = {
      "@type": "Organization",
      name: input.studio,
    };
  }

  return schema;
}

export interface SchemaWatchInput {
  animeId: string;
  animeTitle: string;
  episodeNumber: number | string;
  episodeTitle?: string;
  image?: string;
  description?: string;
}

export function buildWatchJsonLd(input: SchemaWatchInput) {
  const epNum = Number(input.episodeNumber) || 1;
  const canonicalEpisodeUrl = `${CANONICAL_DOMAIN}/watch/${input.animeId}/ep-${epNum}`;
  const canonicalSeriesUrl = `${CANONICAL_DOMAIN}/anime/${input.animeId}`;

  const tvEpisode = {
    "@context": "https://schema.org",
    "@type": "TVEpisode",
    name: input.episodeTitle || `Episódio ${epNum} — ${input.animeTitle}`,
    episodeNumber: epNum,
    description: input.description || `Assista ao episódio ${epNum} de ${input.animeTitle} online no HIKARI.`,
    image: input.image || DEFAULT_OG_IMAGE,
    partOfSeries: {
      "@type": "TVSeries",
      name: input.animeTitle,
      url: canonicalSeriesUrl,
    },
  };

  const breadcrumb = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      {
        "@type": "ListItem",
        "position": 1,
        "name": "Início",
        "item": `${CANONICAL_DOMAIN}/`,
      },
      {
        "@type": "ListItem",
        "position": 2,
        "name": input.animeTitle,
        "item": canonicalSeriesUrl,
      },
      {
        "@type": "ListItem",
        "position": 3,
        "name": `Episódio ${epNum}`,
        "item": canonicalEpisodeUrl,
      },
    ],
  };

  return [tvEpisode, breadcrumb];
}

export function buildHomeJsonLd() {
  return {
    "@context": "https://schema.org",
    "@type": "WebSite",
    name: "HIKARI",
    url: `${CANONICAL_DOMAIN}/`,
    description: "HIKARI — Assista animes online legendados e dublados",
    inLanguage: "pt-BR",
    potentialAction: {
      "@type": "SearchAction",
      target: {
        "@type": "EntryPoint",
        urlTemplate: `${CANONICAL_DOMAIN}/search?q={search_term_string}`,
      },
      "query-input": "required name=search_term_string",
    },
  };
}

/* =========================================================
   GERAÇÃO DE SITEMAPS DINÂMICOS COM CACHE DIÁRIO
========================================================= */

interface SitemapAnimeItem {
  id: string;
  episodesCount: number;
  lastmod: string;
}

let sitemapCache: {
  timestamp: number;
  animes: SitemapAnimeItem[];
  epoch: number;
} | null = null;
let sitemapInFlightPromise: Promise<SitemapAnimeItem[]> | null = null;
let sitemapCacheEpoch = 0;

function readSitemapL1TtlMs(): number {
  if (typeof process !== "undefined" && process.env?.HIKARI_SITEMAP_L1_TTL_MS) {
    const parsed = Number(process.env.HIKARI_SITEMAP_L1_TTL_MS);
    if (Number.isFinite(parsed) && parsed >= 5_000 && parsed <= 86_400_000) {
      return Math.floor(parsed);
    }
  }
  return 3_600_000;
}

function canonicalizeSitemapId(
  rawId: string,
  visCtx: VisibilityIndexContext,
): string {
  const forward = visCtx.aliasToCanonicalId;
  if (!forward || forward.size === 0) return rawId;
  let cur = rawId;
  const visited = new Set<string>([cur]);
  for (let i = 0; i < 10; i += 1) {
    const next = forward.get(cur);
    if (!next || visited.has(next)) break;
    visited.add(next);
    cur = next;
  }
  return cur;
}

export function invalidateSitemapCache(): void {
  sitemapCacheEpoch += 1;
  sitemapCache = null;
  sitemapInFlightPromise = null;
}

export async function invalidateSitemapCacheAsync(
  redisOverride?: import("@/lib/redis").RedisEvalClient | null,
  sourceScope?: import("@/lib/redis").RedisCatalogReadSource,
): Promise<import("@/lib/redis").RedisInvalidationResult> {
  if (typeof window !== "undefined") {
    invalidateSitemapCache();
    return { ok: true, skipped: true };
  }
  try {
    const mod = "@/lib/redis";
    const { invalidateRedisSitemap, getActiveRedisCatalogSource } = await import(
      /* @vite-ignore */ mod
    );
    if (!sourceScope || getActiveRedisCatalogSource() === sourceScope) {
      invalidateSitemapCache();
    }
    return await invalidateRedisSitemap(redisOverride, sourceScope);
  } catch (err) {
    invalidateSitemapCache();
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function createSitemapLockOwnerToken(): string {
  return `sitemap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function waitSitemapJitter(ms = 50): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveSafeSitemapVisibilityContext(
  redisOverride?: import("@/lib/redis").RedisEvalClient | null,
): Promise<{ ctx: VisibilityIndexContext; epoch: number }> {
  if (typeof window !== "undefined") {
    return { ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT, epoch: getSharedPublicVisibilityEpoch() };
  }
  try {
    const modName = "@/lib/public-visibility-server";
    const { getServerPublicVisibilityContext } = await import(
      /* @vite-ignore */ modName
    );
    const ctx = await getServerPublicVisibilityContext(undefined, { redisOverride });
    return { ctx, epoch: getSharedPublicVisibilityEpoch() };
  } catch {
    return { ctx: EMPTY_PUBLIC_VISIBILITY_CONTEXT, epoch: getSharedPublicVisibilityEpoch() };
  }
}

export interface SitemapOptions {
  redisOverride?: import("@/lib/redis").RedisEvalClient | null;
}

export async function getSitemapAnimeCatalog(
  options?: SitemapOptions,
): Promise<SitemapAnimeItem[]> {
  const now = Date.now();
  const currentVisEpoch = getSharedPublicVisibilityEpoch();
  const l1TtlMs = readSitemapL1TtlMs();

  // 1. Tenta RAM L1 ANTES de qualquer consulta de visibilidade, Redis ou Neon
  if (
    sitemapCache &&
    sitemapCache.epoch === currentVisEpoch &&
    now - sitemapCache.timestamp < l1TtlMs
  ) {
    if (typeof window === "undefined") {
      const modName = "@/lib/redis";
      const { emitCacheDiagnostic } = await import(/* @vite-ignore */ modName);
      if (typeof emitCacheDiagnostic === "function") {
        emitCacheDiagnostic({ domain: "sitemap", event: "l1_hit" });
      }
    }
    return sitemapCache.animes;
  }

  // 2. Singleflight local por instância (evita rebuilds duplicados concorrentes)
  if (sitemapInFlightPromise) {
    return sitemapInFlightPromise;
  }

  const redisOverride = options?.redisOverride;
  const staleCacheSnapshot =
    sitemapCache && sitemapCache.epoch === currentVisEpoch && sitemapCache.animes.length > 0
      ? sitemapCache.animes
      : null;
  const requestEpoch = sitemapCacheEpoch;
  let flightRef: Promise<SitemapAnimeItem[]> | null = null;

  const flight = (async (): Promise<SitemapAnimeItem[]> => {
    const startMs = performance.now();
    try {
      const { ctx: visCtx, epoch: visEpoch } = await resolveSafeSitemapVisibilityContext(
        redisOverride,
      );

      if (typeof window === "undefined") {
        const modName = "@/lib/redis";
        const {
          getRedisSitemapCatalogWithFence,
          setRedisSitemapCatalogWithFence,
          acquireSitemapLock,
          releaseSitemapLock,
          getSitemapL1TtlMs,
          emitCacheDiagnostic,
          resolveRedisReadDiagnosticStatus,
        } = await import(/* @vite-ignore */ modName);

        const resolvedL1TtlMs =
          typeof getSitemapL1TtlMs === "function" ? getSitemapL1TtlMs() : l1TtlMs;

        // Revalida L1 após resolver visibilidade caso outra requisição tenha preenchido
        if (
          sitemapCache &&
          sitemapCache.epoch === visEpoch &&
          Date.now() - sitemapCache.timestamp < resolvedL1TtlMs
        ) {
          if (typeof emitCacheDiagnostic === "function") {
            emitCacheDiagnostic({ domain: "sitemap", event: "l1_hit", status: "revalidated" });
          }
          return sitemapCache.animes;
        }

        // 3. Tenta Redis L2 compartilhado antes de consultar AniList/Neon
        const l2Read = await getRedisSitemapCatalogWithFence({ redisOverride });
        if (l2Read.status === "hit" && l2Read.data) {
          const animes = (l2Read.data as SitemapAnimeItem[]).filter(
            (item: SitemapAnimeItem) => !isPubliclyBlockedId(item.id, visCtx),
          );
          if (
            requestEpoch === sitemapCacheEpoch &&
            visEpoch === getSharedPublicVisibilityEpoch()
          ) {
            sitemapCache = { timestamp: Date.now(), animes, epoch: visEpoch };
          }
          emitCacheDiagnostic({
            domain: "sitemap",
            event: "l2_hit",
            durationMs: performance.now() - startMs,
          });
          return animes;
        }

        emitCacheDiagnostic({
          domain: "sitemap",
          event: "miss",
          status:
            typeof resolveRedisReadDiagnosticStatus === "function"
              ? resolveRedisReadDiagnosticStatus(l2Read)
              : l2Read.status,
        });

        const rebuildCatalog = async (): Promise<{
          items: SitemapAnimeItem[];
          complete: boolean;
        }> => {
          const itemsMap = new Map<string, SitemapAnimeItem>();
          const todayIso = new Date().toISOString().split("T")[0];

          for (const fallback of FALLBACK_ANIMES) {
            if (isPubliclyBlockedAnime(fallback, visCtx)) continue;
            const canonicalId = canonicalizeSitemapId(fallback.id, visCtx);
            if (isPubliclyBlockedId(canonicalId, visCtx)) continue;
            itemsMap.set(canonicalId, {
              id: canonicalId,
              episodesCount: Math.max(1, fallback.episodesCount || 12),
              lastmod: todayIso,
            });
          }

          let anilistSucceededCount = 0;
          if (!isExternalAniListEnabled()) {
            try {
              const overlayModName = "@/lib/catalog-server-overlay.server";
              const { loadCatalogIndex } = await import(/* @vite-ignore */ overlayModName);
              const catalogIndex =
                typeof loadCatalogIndex === "function"
                  ? await loadCatalogIndex({ redisOverride })
                  : null;
              if (catalogIndex && catalogIndex.byId?.size > 0) {
                for (const row of catalogIndex.byId.values()) {
                  if (row.hidden) continue;
                  if (isConfirmedDonghuaOrigin(row.countryOfOrigin ?? row.country_of_origin)) {
                    continue;
                  }
                  const canonicalId = canonicalizeSitemapId(String(row.id), visCtx);
                  if (
                    isPubliclyBlockedId(row.id, visCtx) ||
                    isPubliclyBlockedId(canonicalId, visCtx)
                  ) {
                    continue;
                  }
                  const updatedMs =
                    typeof row.updatedAt === "number"
                      ? row.updatedAt
                      : row.updatedAt
                        ? Date.parse(String(row.updatedAt))
                        : Number.NaN;
                  const lastmod =
                    Number.isFinite(updatedMs) && updatedMs > 0
                      ? new Date(updatedMs).toISOString().split("T")[0]
                      : todayIso;
                  itemsMap.set(canonicalId, {
                    id: canonicalId,
                    episodesCount: Math.max(1, Math.min(row.episodesCount || 12, 150)),
                    lastmod,
                  });
                }
              }
            } catch (err) {
              console.warn("[sitemap] Falha ao carregar catálogo local do banco:", err);
            }
          } else {
            try {
              const query = `
                query SitemapCatalog($page: Int) {
                  Page(page: $page, perPage: 50) {
                    pageInfo { hasNextPage }
                    media(type: ANIME, sort: POPULARITY_DESC, isAdult: false) {
                      id
                      countryOfOrigin
                      episodes
                      updatedAt
                    }
                  }
                }
              `;
              const pagesToFetch = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
              const results = await Promise.allSettled(
                pagesToFetch.map(async (page) => {
                  const res = await fetch("https://graphql.anilist.co", {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify({ query, variables: { page } }),
                    signal: AbortSignal.timeout(8000),
                  });
                  if (!res.ok) return [];
                  const json = (await res.json()) as {
                    data?: {
                      Page?: {
                        media?: Array<{
                          id: number;
                          countryOfOrigin?: string | null;
                          episodes?: number | null;
                          updatedAt?: number | null;
                        }>;
                      };
                    };
                  };
                  return json.data?.Page?.media ?? [];
                }),
              );

              for (const result of results) {
                if (
                  result.status === "fulfilled" &&
                  Array.isArray(result.value) &&
                  result.value.length > 0
                ) {
                  anilistSucceededCount += 1;
                  for (const m of result.value) {
                    if (!m?.id) continue;
                    if (isConfirmedDonghuaOrigin(m.countryOfOrigin)) continue;
                    if (isPubliclyBlockedId(m.id, visCtx)) continue;
                    const canonicalId = canonicalizeSitemapId(String(m.id), visCtx);
                    if (isPubliclyBlockedId(canonicalId, visCtx)) continue;
                    const lastmod = m.updatedAt
                      ? new Date(m.updatedAt * 1000).toISOString().split("T")[0]
                      : todayIso;
                    itemsMap.set(canonicalId, {
                      id: canonicalId,
                      episodesCount: Math.max(1, Math.min(m.episodes || 12, 150)),
                      lastmod,
                    });
                  }
                }
              }
            } catch (err) {
              emitCacheDiagnostic({
                domain: "sitemap",
                event: "rebuild_failure",
                error: err instanceof Error ? err.message : String(err),
              });
              console.warn("[sitemap] Falha ao consultar AniList em lote:", err);
            }

            if (anilistSucceededCount === 0) {
              emitCacheDiagnostic({
                domain: "sitemap",
                event: "rebuild_failure",
                status: "incomplete_anilist_zero_pages",
              });
              const emergencyFallback = Array.from(itemsMap.values()).filter(
                (item) => !isPubliclyBlockedId(item.id, visCtx),
              );
              return {
                items:
                  staleCacheSnapshot && staleCacheSnapshot.length > 0
                    ? staleCacheSnapshot.filter((item) => !isPubliclyBlockedId(item.id, visCtx))
                    : emergencyFallback,
                complete: false,
              };
            }
          }

          const filtered = Array.from(itemsMap.values()).filter(
            (item) => !isPubliclyBlockedId(item.id, visCtx),
          );
          return { items: filtered, complete: filtered.length > 0 };
        };

        const ownerToken = createSitemapLockOwnerToken();
        const lock = await acquireSitemapLock(ownerToken, { redisOverride });

        if (lock.acquired) {
          try {
            const doubleCheck = await getRedisSitemapCatalogWithFence({ redisOverride });
            if (doubleCheck.status === "hit" && doubleCheck.data) {
              const animes = (doubleCheck.data as SitemapAnimeItem[]).filter(
                (item: SitemapAnimeItem) => !isPubliclyBlockedId(item.id, visCtx),
              );
              if (
                requestEpoch === sitemapCacheEpoch &&
                visEpoch === getSharedPublicVisibilityEpoch()
              ) {
                sitemapCache = { timestamp: Date.now(), animes, epoch: visEpoch };
              }
              emitCacheDiagnostic({ domain: "sitemap", event: "l2_hit", status: "double_check" });
              return animes;
            }

            const expectedGens = doubleCheck.status === "miss" ? doubleCheck.gens : lock.generations;
            const rebuilt = await rebuildCatalog();

            if (
              rebuilt.complete &&
              requestEpoch === sitemapCacheEpoch &&
              visEpoch === getSharedPublicVisibilityEpoch()
            ) {
              sitemapCache = { timestamp: Date.now(), animes: rebuilt.items, epoch: visEpoch };
              await setRedisSitemapCatalogWithFence(rebuilt.items, expectedGens, {
                redisOverride,
              });
              emitCacheDiagnostic({
                domain: "sitemap",
                event: "rebuild",
                count: rebuilt.items.length,
                durationMs: performance.now() - startMs,
              });
            }
            return rebuilt.items;
          } finally {
            await releaseSitemapLock(ownerToken, { redisOverride });
          }
        }

        if (lock.status === "busy") {
          await waitSitemapJitter(50);
          const retryRead = await getRedisSitemapCatalogWithFence({ redisOverride });
          if (retryRead.status === "hit" && retryRead.data) {
            const animes = (retryRead.data as SitemapAnimeItem[]).filter(
              (item: SitemapAnimeItem) => !isPubliclyBlockedId(item.id, visCtx),
            );
            if (
              requestEpoch === sitemapCacheEpoch &&
              visEpoch === getSharedPublicVisibilityEpoch()
            ) {
              sitemapCache = { timestamp: Date.now(), animes, epoch: visEpoch };
            }
            emitCacheDiagnostic({ domain: "sitemap", event: "l2_hit", status: "after_lock_wait" });
            return animes;
          }
        }

        const rebuilt = await rebuildCatalog();
        if (
          rebuilt.complete &&
          requestEpoch === sitemapCacheEpoch &&
          visEpoch === getSharedPublicVisibilityEpoch()
        ) {
          sitemapCache = { timestamp: Date.now(), animes: rebuilt.items, epoch: visEpoch };
          if (l2Read.status === "miss" && l2Read.gens) {
            await setRedisSitemapCatalogWithFence(rebuilt.items, l2Read.gens, { redisOverride });
          }
          emitCacheDiagnostic({
            domain: "sitemap",
            event: "rebuild",
            count: rebuilt.items.length,
            durationMs: performance.now() - startMs,
          });
        } else if (!rebuilt.complete) {
          emitCacheDiagnostic({
            domain: "sitemap",
            event: "fallback",
            status: staleCacheSnapshot ? "stale" : "emergency_fallback",
            count: rebuilt.items.length,
          });
        }
        return rebuilt.items;
      }

      return FALLBACK_ANIMES.filter((f) => !isPubliclyBlockedAnime(f, visCtx)).map((f) => ({
        id: f.id,
        episodesCount: f.episodesCount || 12,
        lastmod: new Date().toISOString().split("T")[0],
      }));
    } finally {
      if (sitemapInFlightPromise === flightRef) {
        sitemapInFlightPromise = null;
      }
    }
  })();

  flightRef = flight;
  sitemapInFlightPromise = flight;
  return flight;
}

export function generateSitemapIndexXml(animesCount: number, episodesCount: number): string {
  const today = new Date().toISOString().split("T")[0];
  const animePages = Math.max(1, Math.ceil(animesCount / 50000));
  const episodePages = Math.max(1, Math.ceil(episodesCount / 50000));

  let sitemapsXml = `  <sitemap>\n    <loc>${CANONICAL_DOMAIN}/sitemap-static.xml</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;

  for (let i = 1; i <= animePages; i++) {
    sitemapsXml += `  <sitemap>\n    <loc>${CANONICAL_DOMAIN}/sitemap-animes-${i}.xml</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;
  }

  for (let i = 1; i <= episodePages; i++) {
    sitemapsXml += `  <sitemap>\n    <loc>${CANONICAL_DOMAIN}/sitemap-episodios-${i}.xml</loc>\n    <lastmod>${today}</lastmod>\n  </sitemap>\n`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${sitemapsXml}</sitemapindex>\n`;
}

export function generateStaticSitemapXml(): string {
  const today = new Date().toISOString().split("T")[0];

  const staticUrls = [
    { loc: `${CANONICAL_DOMAIN}/`, changefreq: "daily", priority: "1.0" },
    { loc: `${CANONICAL_DOMAIN}/calendar`, changefreq: "daily", priority: "0.8" },
    { loc: `${CANONICAL_DOMAIN}/browse/popular`, changefreq: "daily", priority: "0.8" },
    { loc: `${CANONICAL_DOMAIN}/search`, changefreq: "weekly", priority: "0.5" },
    { loc: `${CANONICAL_DOMAIN}/sobre`, changefreq: "monthly", priority: "0.4" },
    { loc: `${CANONICAL_DOMAIN}/contato`, changefreq: "monthly", priority: "0.4" },
    { loc: `${CANONICAL_DOMAIN}/termos`, changefreq: "monthly", priority: "0.3" },
    { loc: `${CANONICAL_DOMAIN}/privacidade`, changefreq: "monthly", priority: "0.3" },
    { loc: `${CANONICAL_DOMAIN}/dmca`, changefreq: "monthly", priority: "0.3" },
  ];

  const urlsXml = staticUrls
    .map(
      (u) =>
        `  <url>\n    <loc>${u.loc}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`,
    )
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`;
}

export function generateAnimeSitemapXml(
  animes: SitemapAnimeItem[],
  pageNumber = 1,
  pageSize = 50000,
): string {
  const start = (pageNumber - 1) * pageSize;
  const chunk = animes.slice(start, start + pageSize);

  const urlsXml = chunk
    .map((anime) => {
      const loc = `${CANONICAL_DOMAIN}/anime/${anime.id}`;
      return `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${anime.lastmod}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>0.8</priority>\n  </url>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`;
}

export function generateEpisodeSitemapXml(
  animes: SitemapAnimeItem[],
  pageNumber = 1,
  pageSize = 50000,
): string {
  const episodeUrls: Array<{ loc: string; lastmod: string }> = [];

  for (const anime of animes) {
    const totalEp = Math.max(1, anime.episodesCount);
    for (let ep = 1; ep <= totalEp; ep++) {
      episodeUrls.push({
        loc: `${CANONICAL_DOMAIN}/watch/${anime.id}/ep-${ep}`,
        lastmod: anime.lastmod,
      });
    }
  }

  const start = (pageNumber - 1) * pageSize;
  const chunk = episodeUrls.slice(start, start + pageSize);

  const urlsXml = chunk
    .map((item) => {
      return `  <url>\n    <loc>${item.loc}</loc>\n    <lastmod>${item.lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.6</priority>\n  </url>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urlsXml}\n</urlset>\n`;
}
