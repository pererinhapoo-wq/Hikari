import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  Calendar as CalendarIcon,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { getResponsiveCoverAttrs } from "@/lib/image-utils";
import {
  getDayKeySaoPaulo,
  getWeekInfoSaoPaulo,
} from "@/lib/calendar-timezone";
import { HikariImage } from "@/components/ui/hikari-image";
import { triggerMonetagSmartLinkOnNavigationClick } from "@/lib/monetag-smartlink";
import { buildCleanCanonical, DEFAULT_OG_IMAGE } from "@/lib/seo";
import { isAnimeDubbed } from "@/lib/published-episodes";
import { useHikariStore } from "@/lib/store";
import {
  buildClientVisibilityContext,
  isPubliclyBlockedAnime,
  isPubliclyBlockedId,
} from "@/lib/public-visibility";

/* =========================================================
   TIPOS DE DADOS DO CALENDÁRIO
========================================================= */

export type AiringMedia = {
  id: number;
  animeId?: string | null;
  idMal?: number | null;
  isAdult?: boolean;
  format?: string | null;
  title: {
    romaji?: string | null;
    english?: string | null;
    native?: string | null;
  };
  coverImage?: {
    extraLarge?: string | null;
    large?: string | null;
    medium?: string | null;
    color?: string | null;
  } | null;
  bannerImage?: string | null;
  genres?: string[] | null;
  status?: string | null;
  hasEpisode?: boolean;
  isDubbed?: boolean;
};

export type AiringScheduleItem = {
  id: number;
  airingAt: number;
  timeUntilAiring?: number;
  episode: number;
  isRecurring?: boolean;
  recurrenceId?: string;
  media: AiringMedia;
};

/* =========================================================
   SERVER FUNCTION COM CACHE (UPSTASH REDIS E NEON/FALLBACK)
========================================================= */

export const fetchWeeklyScheduleFn = createServerFn({ method: "GET" })
  .validator((d: { start: number; end: number; weekKey?: string }) => d)
  .handler(async ({ data }): Promise<AiringScheduleItem[]> => {
    const { getWeeklyScheduleFromDbAndRedis } = await import(
      "@/lib/calendar-schedule.server"
    );
    return getWeeklyScheduleFromDbAndRedis({
      startTimestamp: data.start,
      endTimestamp: data.end,
      weekKey: data.weekKey,
    });
  });

/* =========================================================
   HELPERS DE DATA E OFFSET DE SEMANA
========================================================= */

function getMondayKey(dateKey: string): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
  const dayOfWeek = d.getUTCDay();
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return d.toISOString().slice(0, 10);
}

function getWeekOffsetAndDayKey(targetDateKey?: string | null): { weekOffset: number; dateKey: string } {
  const todayKey = getDayKeySaoPaulo(new Date());
  const validTarget = targetDateKey && /^\d{4}-\d{2}-\d{2}$/.test(targetDateKey) ? targetDateKey : todayKey;
  
  const todayWeek = getWeekInfoSaoPaulo(0);
  const todayMondayKey = todayWeek.days[0].dateKey;
  const targetMondayKey = getMondayKey(validTarget);
  
  const diffDays = (new Date(targetMondayKey + "T00:00:00Z").getTime() - new Date(todayMondayKey + "T00:00:00Z").getTime()) / (1000 * 60 * 60 * 24);
  const weekOffset = Math.round(diffDays / 7);
  
  return { weekOffset, dateKey: validTarget };
}

function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [year, month, day] = dateKey.split("-").map(Number);
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return d.toISOString().slice(0, 10);
}

/* =========================================================
   ROTA DO CALENDÁRIO COM SEARCH PARAMS E LOADER
========================================================= */

export type CalendarSearch = {
  date?: string;
};

export const Route = createFileRoute("/calendar")({
  validateSearch: (search: Record<string, unknown>): CalendarSearch => {
    const date =
      typeof search.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(search.date.trim())
        ? search.date.trim()
        : undefined;
    return { date };
  },
  loaderDeps: ({ search }) => ({
    date: search.date,
  }),
  staleTime: 1000 * 60,
  loader: async ({ deps }) => {
    const todayKey = getDayKeySaoPaulo(new Date());
    const targetDateKey =
      deps.date && /^\d{4}-\d{2}-\d{2}$/.test(deps.date) ? deps.date : todayKey;
    const { weekOffset } = getWeekOffsetAndDayKey(targetDateKey);
    const weekInfo = getWeekInfoSaoPaulo(weekOffset);
    try {
      const schedules = await fetchWeeklyScheduleFn({
        data: {
          start: weekInfo.startTimestamp,
          end: weekInfo.endTimestamp,
          weekKey: weekInfo.weekKey,
        },
      });
      return {
        schedules: schedules || [],
        loaderError: false,
        weekOffset,
        targetDateKey,
        weekKey: weekInfo.weekKey,
      };
    } catch (err) {
      console.error("[Hikari] Falha no loader do calendário semanal:", err);
      return {
        schedules: [] as AiringScheduleItem[],
        loaderError: true,
        weekOffset,
        targetDateKey,
        weekKey: weekInfo.weekKey,
      };
    }
  },
  head: () => {
    const title = "Calendário de lançamentos da semana — HIKARI";
    const description =
      "Confira os dias e horários de transmissão dos novos episódios de animes da semana no calendário oficial do HIKARI.";
    const url = buildCleanCanonical("/calendar");
    const image = DEFAULT_OG_IMAGE;

    return {
      meta: [
        { title },
        { name: "description", content: description },
        { property: "og:title", content: title },
        { property: "og:description", content: description },
        { property: "og:image", content: image },
        { property: "og:url", content: url },
        { property: "og:type", content: "website" },
        { property: "og:locale", content: "pt_BR" },
        { property: "og:site_name", content: "HIKARI" },
        { name: "twitter:card", content: "summary_large_image" },
        { name: "twitter:title", content: title },
        { name: "twitter:description", content: description },
        { name: "twitter:image", content: image },
      ],
      links: [
        {
          rel: "canonical",
          href: url,
        },
        {
          rel: "preconnect",
          href: "https://fonts.googleapis.com",
        },
        {
          rel: "preconnect",
          href: "https://fonts.gstatic.com",
          crossOrigin: "anonymous",
        },
        {
          rel: "stylesheet",
          href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=Outfit:wght@500;600;700;800&display=swap",
        },
      ],
    };
  },
  component: CalendarPage,
});

/* =========================================================
   COMPONENTE DO CARD DE ANIME NO CALENDÁRIO (ALINHAMENTO UNIFORME)
========================================================= */

function CalendarAnimeCard({ item }: { item: AiringScheduleItem }) {
  const title =
    item.media.title.english?.trim() ||
    item.media.title.romaji?.trim() ||
    item.media.title.native?.trim() ||
    "Anime";

  const cover =
    item.media.coverImage?.large ||
    item.media.coverImage?.medium ||
    item.media.coverImage?.extraLarge ||
    "";
  const coverVariant = "card-md";
  const coverAttrs = getResponsiveCoverAttrs(cover, coverVariant);
  const targetAnimeParam =
    item.media.id > 0
      ? String(item.media.id)
      : item.media.animeId || String(item.media.id);
  const isDub = useMemo(
    () =>
      isAnimeDubbed({
        id: item.media.animeId || String(item.media.id),
        titles: item.media.title,
        hasEpisode: item.media.hasEpisode,
        isDubbed: item.media.isDubbed,
      }),
    [item.media],
  );

  return (
    <Link
      to="/anime/$id"
      params={{ id: targetAnimeParam }}
      onClick={triggerMonetagSmartLinkOnNavigationClick}
      className="group relative flex flex-col h-full w-full overflow-hidden rounded-xl border border-purple-500/18 bg-[#0d0c16] p-1.5 transition-all duration-200 hover:border-purple-400/50 hover:bg-[#141022] hover:shadow-[0_8px_24px_rgba(168,85,247,0.2)] active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400/50"
    >
      {/* Imagem de Capa */}
      <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg bg-[#08070d] shrink-0">
        <HikariImage
          src={cover ? coverAttrs.src : null}
          srcSet={cover ? coverAttrs.srcSet : undefined}
          sizes="(min-width: 1024px) 165px, (min-width: 768px) 150px, 130px"
          fallbackSrc={coverAttrs.fallbackSrc}
          alt={title}
          width={140}
          height={210}
          fallbackClassName="bg-[#08070d]"
          className="size-full object-cover transition-transform duration-300 group-hover:scale-105"
          loading="lazy"
          decoding="async"
        />

        {/* Selo DUB */}
        {isDub && (
          <div className="absolute top-1 left-1 flex items-center z-10 select-none pointer-events-none">
            <span
              data-badge="dub"
              className="inline-flex items-center justify-center h-4 px-1 rounded bg-emerald-600/95 border border-emerald-300/40 font-outfit text-[8px] font-bold tracking-wider text-white shadow-sm leading-none uppercase"
            >
              DUB
            </span>
          </div>
        )}
      </div>

      {/* Informações do Anime */}
      <div className="flex min-w-0 flex-1 flex-col justify-between pt-1.5">
        <div className="min-w-0 space-y-1">
          {/* Badge de Episódio com altura fixa */}
          <div className="flex items-center min-h-[18px]">
            {typeof item.episode === "number" && item.episode > 0 && (
              <span className="inline-flex items-center rounded border border-purple-500/30 bg-purple-500/20 px-1.5 py-0.5 font-inter text-[9px] font-semibold text-purple-300 shrink-0 leading-none">
                Ep. {item.episode}
              </span>
            )}
          </div>

          {/* Título com altura fixa para exatamente duas linhas */}
          <div className="h-[2.5rem] flex items-start overflow-hidden">
            <h3
              className="line-clamp-2 font-outfit text-xs font-semibold text-fg leading-snug transition-colors group-hover:text-purple-300 break-words text-left w-full"
              title={title}
            >
              {title}
            </h3>
          </div>
        </div>

        {/* Gêneros com região inferior fixa */}
        <div className="mt-1 border-t border-white/5 pt-1 font-inter text-[9px] text-muted truncate h-[18px] flex items-center text-left">
          {item.media.genres && item.media.genres.length > 0
            ? item.media.genres.slice(0, 2).join(" • ")
            : item.media.format || "Anime"}
        </div>
      </div>
    </Link>
  );
}

/* =========================================================
   COMPONENTE DO CARROSSEL INDEPENDENTE POR DIA
========================================================= */

function DayCarouselSection({
  day,
  items,
}: {
  day: { dateKey: string; cleanName: string; fullDateStr: string; isToday: boolean };
  items: AiringScheduleItem[];
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const isDownRef = useRef(false);
  const startXRef = useRef(0);
  const startScrollLeftRef = useRef(0);
  const hasDraggedRef = useRef(false);

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!railRef.current) return;
    isDownRef.current = true;
    hasDraggedRef.current = false;
    startXRef.current = e.pageX - railRef.current.offsetLeft;
    startScrollLeftRef.current = railRef.current.scrollLeft;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isDownRef.current || !railRef.current) return;
    const x = e.pageX - railRef.current.offsetLeft;
    const walk = x - startXRef.current;
    if (Math.abs(walk) > 5) {
      if (!hasDraggedRef.current) {
        hasDraggedRef.current = true;
        railRef.current.classList.add("cursor-grabbing");
        railRef.current.classList.remove("cursor-grab");
      }
      railRef.current.scrollLeft = startScrollLeftRef.current - walk;
    }
  };

  const handleMouseUp = () => {
    isDownRef.current = false;
    if (railRef.current) {
      railRef.current.classList.remove("cursor-grabbing");
      railRef.current.classList.add("cursor-grab");
    }
    setTimeout(() => {
      hasDraggedRef.current = false;
    }, 60);
  };

  const handleClickCapture = (e: React.MouseEvent) => {
    if (hasDraggedRef.current) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <section className="space-y-2.5">
      <div className="flex items-center justify-between border-b border-purple-500/20 pb-2 px-0.5">
        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="flex items-center gap-2">
            <h2 className="font-outfit text-base sm:text-lg font-bold text-fg capitalize tracking-tight">
              {day.cleanName}
            </h2>
            <span className="font-inter text-xs text-muted font-medium">
              {day.fullDateStr}
            </span>
          </div>
          {day.isToday && (
            <span className="font-outfit inline-flex items-center gap-1 rounded-full bg-gradient-to-r from-purple-600 to-indigo-600 px-3 py-0.5 text-[10px] font-extrabold text-white uppercase tracking-wider leading-none shadow-md shadow-purple-500/30 animate-pulse">
              <Sparkles className="size-3 text-purple-200" />
              Hoje
            </span>
          )}
        </div>
        <span className="font-inter text-xs text-muted font-medium tabular-nums">
          {items.length} {items.length === 1 ? "lançamento" : "lançamentos"}
        </span>
      </div>

      {items.length === 0 ? (
        <div className="rounded-xl border border-purple-500/15 bg-[#0d0c16]/70 px-4 py-4 font-inter text-xs sm:text-sm text-muted">
          Nenhum lançamento previsto para este dia.
        </div>
      ) : (
        <div
          ref={railRef}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={handleMouseUp}
          onClickCapture={handleClickCapture}
          className="rail -mx-4 px-4 sm:-mx-6 sm:px-6 gap-2.5 sm:gap-3.5 md:gap-4 py-2 overscroll-x-contain select-none cursor-grab touch-pan-y"
        >
          {items.map((item) => (
            <div key={item.id} className="w-[130px] sm:w-[150px] md:w-[165px] shrink-0 flex">
              <CalendarAnimeCard item={item} />
            </div>
          ))}
          <div className="w-1 shrink-0 -ml-1 sm:w-2 sm:-ml-2 pointer-events-none" aria-hidden="true" />
        </div>
      )}
    </section>
  );
}

/* =========================================================
   CLIENT-SIDE WEEK CACHE & PREFETCH CONFIG
========================================================= */

const CLIENT_WEEK_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes TTL
const MAX_CACHED_WEEKS = 30;

interface CachedWeekEntry {
  schedules: AiringScheduleItem[];
  timestamp: number;
}

const clientWeekCache = new Map<number, CachedWeekEntry>();
const prefetchingWeeks = new Set<number>();

/* =========================================================
   COMPONENTE PRINCIPAL DO CALENDÁRIO
========================================================= */

function CalendarPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const loaderData = Route.useLoaderData();

  const initialSchedules = useMemo(
    () => loaderData?.schedules ?? [],
    [loaderData?.schedules],
  );
  const initialLoaderError = Boolean(loaderData?.loaderError);
  const weekOffset = loaderData?.weekOffset ?? 0;
  const targetDateKey = loaderData?.targetDateKey ?? getDayKeySaoPaulo(new Date());

  // Store in client-side cache and manage size
  useEffect(() => {
    if (initialSchedules.length > 0) {
      if (clientWeekCache.size >= MAX_CACHED_WEEKS) {
        const oldestKey = clientWeekCache.keys().next().value;
        if (oldestKey !== undefined) {
          clientWeekCache.delete(oldestKey);
        }
      }
      clientWeekCache.set(weekOffset, {
        schedules: initialSchedules,
        timestamp: Date.now(),
      });
    }
  }, [weekOffset, initialSchedules]);

  // Background prefetch adjacent weeks (weekOffset - 1 and weekOffset + 1)
  useEffect(() => {
    const adjacentOffsets = [weekOffset - 1, weekOffset + 1];
    for (const adj of adjacentOffsets) {
      const cached = clientWeekCache.get(adj);
      const isFresh = cached && Date.now() - cached.timestamp <= CLIENT_WEEK_CACHE_TTL_MS;
      if (!isFresh && !prefetchingWeeks.has(adj)) {
        prefetchingWeeks.add(adj);
        const adjWeekInfo = getWeekInfoSaoPaulo(adj);
        fetchWeeklyScheduleFn({
          data: {
            start: adjWeekInfo.startTimestamp,
            end: adjWeekInfo.endTimestamp,
            weekKey: adjWeekInfo.weekKey,
          },
        })
          .then((res) => {
            if (Array.isArray(res) && res.length > 0) {
              clientWeekCache.set(adj, {
                schedules: res,
                timestamp: Date.now(),
              });
            }
          })
          .catch(() => {})
          .finally(() => {
            prefetchingWeeks.delete(adj);
          });
      }
    }
  }, [weekOffset]);

  useEffect(() => {
    if (!search.date) {
      navigate({
        search: { date: targetDateKey },
        replace: true,
      });
    }
  }, [search.date, targetDateKey, navigate]);

  const weekInfo = useMemo(() => getWeekInfoSaoPaulo(weekOffset), [weekOffset]);

  // Resolve active schedules instantly from client cache if available and fresh
  const activeSchedules = useMemo(() => {
    const cached = clientWeekCache.get(weekOffset);
    if (cached && Date.now() - cached.timestamp <= CLIENT_WEEK_CACHE_TTL_MS) {
      return cached.schedules;
    }
    return initialSchedules;
  }, [weekOffset, initialSchedules]);

  const [schedules, setSchedules] = useState<AiringScheduleItem[]>(activeSchedules);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(
    initialLoaderError ? "Não foi possível carregar os lançamentos da semana." : null,
  );

  useEffect(() => {
    setSchedules(activeSchedules);
    setLoading(false);
    setError(
      initialLoaderError
        ? "Não foi possível carregar os lançamentos da semana."
        : null,
    );
  }, [activeSchedules, initialLoaderError, weekOffset]);

  const lastNavigationRef = useRef<number>(0);

  const handleWeekChange = (deltaWeeks: number) => {
    const now = Date.now();
    if (now - lastNavigationRef.current < 120) {
      // Debounce rapid clicks to prevent thrashing
      return;
    }
    lastNavigationRef.current = now;

    const currentSelected = search.date || targetDateKey;
    const shifted = shiftDateKey(currentSelected, deltaWeeks * 7);
    navigate({
      search: { date: shifted },
      replace: true,
    });
  };

  const handleToday = () => {
    const todayKey = getDayKeySaoPaulo(new Date());
    navigate({
      search: { date: todayKey },
      replace: true,
    });
  };

  const locals = useHikariStore((s) => s.animes);
  const visibleSchedules = useMemo(() => {
    const visCtx = buildClientVisibilityContext(locals);
    return schedules.filter((item) => {
      const candidateId = item.media.animeId || String(item.media.id);
      if (isPubliclyBlockedId(candidateId, visCtx)) {
        return false;
      }
      return !isPubliclyBlockedAnime(
        {
          id: candidateId,
          anilistId: item.media.id > 0 ? item.media.id : null,
          malId: item.media.idMal ?? null,
          countryOfOrigin:
            (item.media as { countryOfOrigin?: string | null })
              .countryOfOrigin ?? null,
        },
        visCtx,
      );
    });
  }, [schedules, locals]);

  const episodesByDay = useMemo(() => {
    const map = new Map<string, AiringScheduleItem[]>();

    for (const day of weekInfo.days) {
      map.set(day.dateKey, []);
    }

    for (const item of visibleSchedules) {
      const localKey = getDayKeySaoPaulo(item.airingAt);
      const list = map.get(localKey);
      if (list) {
        list.push(item);
      }
    }

    for (const [, list] of map.entries()) {
      list.sort((a, b) => a.airingAt - b.airingAt);
    }

    return map;
  }, [visibleSchedules, weekInfo.days]);

  const totalWeekEpisodes = useMemo(() => {
    let count = 0;
    for (const list of episodesByDay.values()) {
      count += list.length;
    }
    return count;
  }, [episodesByDay]);

  return (
    <div className="space-y-8 pb-16 font-sans">
      {/* Cabeçalho Premium com identidade visual exclusiva */}
      <header className="relative overflow-hidden rounded-3xl border border-purple-500/25 bg-gradient-to-r from-[#141022] via-[#0d0c16] to-[#090812] p-6 sm:p-8 shadow-[0_20px_50px_rgba(0,0,0,0.7)] backdrop-blur-xl">
        <div className="absolute -right-12 -top-12 size-64 rounded-full bg-purple-500/10 blur-3xl pointer-events-none" />
        <div className="absolute -left-12 -bottom-12 size-64 rounded-full bg-indigo-500/10 blur-3xl pointer-events-none" />
        
        <div className="relative z-10 flex flex-col md:flex-row md:items-center md:justify-between gap-5">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 rounded-xl border border-purple-500/35 bg-purple-500/15 px-3 py-1 font-outfit text-xs font-semibold text-purple-300 shadow-sm backdrop-blur-md">
              <CalendarIcon className="size-3.5 text-purple-400" />
              <span>Programação Oficial Hikari</span>
            </div>
            <h1 className="font-outfit text-2xl sm:text-3xl md:text-4xl font-extrabold tracking-tight text-fg">
              Calendário de Lançamentos
            </h1>
            <p className="font-inter text-xs sm:text-sm text-muted">
              Acompanhe a agenda semanal de episódios atualizada em tempo real.
            </p>
          </div>

          <div className="flex items-center gap-2 self-start md:self-auto bg-[#08070d]/70 border border-purple-500/20 rounded-2xl p-1.5 backdrop-blur-md shadow-inner">
            <button
              type="button"
              onClick={() => handleWeekChange(-1)}
              className="font-outfit px-3 py-2 rounded-xl bg-white/5 hover:bg-purple-500/20 hover:text-purple-200 text-xs font-semibold text-muted transition-colors"
            >
              Semana Anterior
            </button>
            {weekOffset !== 0 && (
              <button
                type="button"
                onClick={handleToday}
                className="font-outfit px-3 py-2 rounded-xl bg-purple-500 text-white hover:bg-purple-600 text-xs font-semibold transition-colors shadow-md shadow-purple-500/25"
              >
                Hoje
              </button>
            )}
            <button
              type="button"
              onClick={() => handleWeekChange(1)}
              className="font-outfit px-3 py-2 rounded-xl bg-white/5 hover:bg-purple-500/20 hover:text-purple-200 text-xs font-semibold text-muted transition-colors"
            >
              Próxima Semana
            </button>
          </div>
        </div>
      </header>

      {/* Período e Resumo */}
      <div className="flex items-center justify-between px-1 text-xs text-muted">
        <span className="font-inter font-medium">
          Período: <strong className="font-outfit text-fg font-semibold">Semana de {weekInfo.weekRangeLabel}</strong>
        </span>
        <span className="font-inter tabular-nums text-purple-300 font-medium">
          {loading ? "Carregando..." : `${totalWeekEpisodes} lançamentos programados`}
        </span>
      </div>

      {/* Estados */}
      {loading && (
        <div className="space-y-6">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="space-y-3">
              <div className="h-6 w-48 animate-pulse rounded bg-white/10" />
              <div className="flex gap-3 overflow-hidden">
                {Array.from({ length: 4 }).map((_, j) => (
                  <div key={j} className="w-[150px] shrink-0 h-60 animate-pulse rounded-xl bg-white/10" />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && error && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-red-500/30 bg-red-500/10 p-8 text-center">
          <AlertCircle className="size-10 text-red-400" />
          <p className="mt-3 font-outfit text-base font-semibold text-red-200">
            {error}
          </p>
          <button
            type="button"
            onClick={() => {
              navigate({ search: { date: targetDateKey } });
            }}
            className="mt-4 flex items-center gap-2 rounded-xl bg-red-500/20 px-4 py-2 font-outfit text-xs font-semibold text-red-200 hover:bg-red-500/30 transition-colors"
          >
            <RotateCcw className="size-3.5" />
            Tentar novamente
          </button>
        </div>
      )}

      {!loading && !error && (
        <div className="space-y-8">
          {weekInfo.days.map((day) => {
            const dayEpisodes = episodesByDay.get(day.dateKey) || [];
            return (
              <DayCarouselSection
                key={day.dateKey}
                day={day}
                items={dayEpisodes}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
