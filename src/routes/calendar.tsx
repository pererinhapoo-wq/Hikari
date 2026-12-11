import { createFileRoute, Link } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import {
  AlertCircle,
  Calendar as CalendarIcon,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { getResponsiveCoverAttrs } from "@/lib/image-utils";
import {
  getDayKeySaoPaulo,
  getWeekInfoSaoPaulo,
  type WeekDayInfo,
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
import { AnimeCard } from "@/components/anime-card";
import type { SlimAnime } from "@/lib/types";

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
   COMPONENTE DO TOPO: MOSAICO CINEMATOGRÁFICO DA TEMPORADA
========================================================= */

function SeasonMosaicBanner({ items }: { items: AiringScheduleItem[] }) {
  const uniqueAnimeMap = new Map<string, AiringScheduleItem>();
  for (const item of items) {
    const canonicalId = item.media.animeId || String(item.media.id);
    const cover =
      item.media.coverImage?.large ||
      item.media.coverImage?.medium ||
      item.media.coverImage?.extraLarge;
    if (canonicalId && cover && !uniqueAnimeMap.has(canonicalId)) {
      uniqueAnimeMap.set(canonicalId, item);
    }
  }
  const mosaicItems = Array.from(uniqueAnimeMap.values()).slice(0, 10);
  if (mosaicItems.length === 0) return null;

  return (
    <header className="relative overflow-hidden rounded-3xl border border-purple-500/25 bg-gradient-to-r from-[#141022] via-[#0d0c16] to-[#090812] p-6 sm:p-8 shadow-[0_20px_50px_rgba(0,0,0,0.7)] backdrop-blur-xl">
      <div className="absolute -right-12 -top-12 size-64 rounded-full bg-purple-500/10 blur-3xl pointer-events-none" />
      <div className="absolute -left-12 -bottom-12 size-64 rounded-full bg-indigo-500/10 blur-3xl pointer-events-none" />

      <div className="relative z-10 flex flex-col gap-6">
        <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 rounded-xl border border-purple-500/35 bg-purple-500/15 px-3 py-1 font-outfit text-xs font-semibold text-purple-300 shadow-sm backdrop-blur-md">
              <CalendarIcon className="size-3.5 text-purple-400" />
              <span>Programação Oficial Hikari</span>
            </div>
            <h1 className="font-outfit text-2xl sm:text-3xl md:text-4xl font-extrabold tracking-tight text-fg">
              Agenda de Animes
            </h1>
            <p className="font-inter text-xs sm:text-sm text-muted">
              Acompanhe a agenda semanal de episódios com destaques da temporada atual.
            </p>
          </div>
        </div>

        {/* Mosaico Horizontal Cinemático com gradientes nas bordas */}
        <div className="relative w-full overflow-hidden rounded-2xl border border-white/10 bg-[#08070d]/80 p-3 sm:p-4 shadow-inner">
          <div className="absolute inset-y-0 left-0 w-12 bg-gradient-to-r from-[#0d0c16] to-transparent z-10 pointer-events-none" />
          <div className="absolute inset-y-0 right-0 w-12 bg-gradient-to-l from-[#0d0c16] to-transparent z-10 pointer-events-none" />

          <div className="flex gap-2.5 sm:gap-3.5 overflow-x-auto no-scrollbar py-1 px-2">
            {mosaicItems.map((item, index) => {
              const title =
                item.media.title.english ||
                item.media.title.romaji ||
                "Anime";
              const cover =
                item.media.coverImage?.large ||
                item.media.coverImage?.medium ||
                item.media.coverImage?.extraLarge ||
                "";
              const targetId = item.media.animeId || String(item.media.id);
              return (
                <Link
                  key={`${targetId}-${index}`}
                  to="/anime/$id"
                  params={{ id: targetId }}
                  onClick={triggerMonetagSmartLinkOnNavigationClick}
                  className="group relative flex flex-col w-[90px] sm:w-[110px] md:w-[125px] aspect-[2/3] shrink-0 overflow-hidden rounded-xl border border-purple-500/20 bg-[#08070d] shadow-md transition-transform duration-300 hover:scale-105 hover:border-purple-400/60"
                >
                  <HikariImage
                    src={cover}
                    alt={title}
                    width={120}
                    height={180}
                    className="size-full object-cover transition-transform duration-500 group-hover:scale-110"
                    loading="lazy"
                    decoding="async"
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent opacity-80 group-hover:opacity-90 transition-opacity" />
                  <div className="absolute inset-x-0 bottom-0 p-1.5 text-center">
                    <span className="line-clamp-1 font-outfit text-[10px] font-medium text-white/90 group-hover:text-purple-300">
                      {title}
                    </span>
                  </div>
                </Link>
              );
            })}
          </div>
        </div>
      </div>
    </header>
  );
}

/* =========================================================
   INDICADOR LATERAL DOS DIAS (LINHA VERTICAL COM PULSAÇÃO)
========================================================= */

function SideDayIndicatorRail({ days }: { days: WeekDayInfo[] }) {
  return (
    <aside aria-label="Indicador dos dias da semana" className="hidden lg:flex flex-col shrink-0 w-28 pr-4 sticky top-24 self-start">
      <div className="flex flex-col gap-3 rounded-2xl border border-purple-500/20 bg-[#0d0c16]/80 p-3.5 backdrop-blur-md shadow-lg">
        <span className="font-outfit text-[10px] font-bold uppercase tracking-wider text-purple-300 text-center pb-2 border-b border-white/10">
          Semana
        </span>
        <div className="relative flex flex-col gap-2">
          {/* Linha vertical discreta */}
          <div className="absolute left-[7px] top-2 bottom-2 w-0.5 bg-purple-500/15 pointer-events-none" />

          {days.map((day) => (
            <div
              key={day.dateKey}
              className={`relative flex items-center justify-between px-2.5 py-2 rounded-xl transition-colors ${
                day.isToday
                  ? "bg-purple-500/15 border border-purple-500/40 text-fg shadow-sm"
                  : "text-muted hover:text-fg"
              }`}
            >
              <span className="font-outfit text-xs font-bold tracking-wider">
                {day.shortName.toUpperCase()}
              </span>
              <div className="flex items-center justify-center size-3 relative z-10">
                {day.isToday && (
                  <span className="absolute size-3 rounded-full bg-emerald-500 animate-ping opacity-75" />
                )}
                <span className={`size-2 rounded-full ${day.isToday ? "bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.8)]" : "bg-white/20"}`} />
              </div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}

/* =========================================================
   COMPONENTE DO CARROSSEL INDEPENDENTE POR DIA (USANDO AnimeCard)
========================================================= */

function DayCarouselSection({
  day,
  items,
}: {
  day: WeekDayInfo;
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
    <section className="space-y-3">
      <div className="flex items-center justify-between border-b border-purple-500/20 pb-2.5 px-0.5">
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
            <span className="font-outfit inline-flex items-center gap-1.5 rounded-full bg-gradient-to-r from-emerald-600 to-teal-600 px-3 py-0.5 text-[10px] font-extrabold text-white uppercase tracking-wider leading-none shadow-md shadow-emerald-500/30 animate-pulse">
              <span className="size-2 rounded-full bg-white animate-ping" />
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
          className="rail -mx-4 px-4 sm:-mx-6 sm:px-6 gap-3 sm:gap-4 py-2 overscroll-x-contain select-none cursor-grab touch-pan-y"
        >
          {items.map((item) => {
            const slimAnime: SlimAnime = {
              id: item.media.animeId || String(item.media.id),
              anilistId: item.media.id > 0 ? item.media.id : undefined,
              titles: {
                romaji: item.media.title.romaji || "",
                english: item.media.title.english || "",
                native: item.media.title.native || "",
              },
              cover:
                item.media.coverImage?.large ||
                item.media.coverImage?.medium ||
                item.media.coverImage?.extraLarge ||
                "",
              banner: item.media.bannerImage || "",
              synopsis: "",
              score: null,
              genres: item.media.genres || [],
              format: item.media.format || "ANIME",
              status: item.media.status || "RELEASING",
              episodesCount: null,
              season: null,
              year: null,
              trailerId: null,
              hasEpisode: item.media.hasEpisode,
              isDubbed: item.media.isDubbed,
              todayEpisode: {
                number: item.episode,
                airingAt: item.airingAt,
              },
            };

            return (
              <div key={item.id} className="shrink-0">
                <AnimeCard anime={slimAnime} size="md" showBookmark={true} />
              </div>
            );
          })}
          <div className="w-1 shrink-0 -ml-1 sm:w-2 sm:-ml-2 pointer-events-none" aria-hidden="true" />
        </div>
      )}
    </section>
  );
}

/* =========================================================
   COMPONENTE PRINCIPAL DO CALENDÁRIO
========================================================= */

function CalendarPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const loaderData = Route.useLoaderData();

  const schedules = useMemo(
    () => loaderData?.schedules ?? [],
    [loaderData?.schedules],
  );
  const initialLoaderError = Boolean(loaderData?.loaderError);
  const weekOffset = loaderData?.weekOffset ?? 0;
  const targetDateKey = loaderData?.targetDateKey ?? getDayKeySaoPaulo(new Date());

  useEffect(() => {
    if (!search.date) {
      navigate({
        search: { date: targetDateKey },
        replace: true,
      });
    }
  }, [search.date, targetDateKey, navigate]);

  const weekInfo = useMemo(() => getWeekInfoSaoPaulo(weekOffset), [weekOffset]);

  const lastNavigationRef = useRef<number>(0);

  const handleWeekChange = (deltaWeeks: number) => {
    const now = Date.now();
    if (now - lastNavigationRef.current < 120) {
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
      {/* Topo com Mosaico Cinemático de Animes da Temporada */}
      <SeasonMosaicBanner items={visibleSchedules} />

      {/* Controles de Navegação entre Semanas */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 px-1">
        <div className="flex items-center gap-2 text-xs text-muted">
          <span className="font-inter font-medium">
            Período: <strong className="font-outfit text-fg font-semibold">Semana de {weekInfo.weekRangeLabel}</strong>
          </span>
          <span className="text-white/20">•</span>
          <span className="font-inter tabular-nums text-purple-300 font-medium">
            {initialLoaderError ? "Erro ao carregar" : `${totalWeekEpisodes} lançamentos programados`}
          </span>
        </div>

        <div className="flex items-center gap-2 bg-[#08070d]/70 border border-purple-500/20 rounded-2xl p-1.5 backdrop-blur-md shadow-inner self-start sm:self-auto">
          <button
            type="button"
            onClick={() => handleWeekChange(-1)}
            className="inline-flex items-center gap-1.5 font-outfit px-3 py-2 rounded-xl bg-white/5 hover:bg-purple-500/20 hover:text-purple-200 text-xs font-semibold text-muted transition-colors"
            title="Semana anterior"
          >
            <ChevronLeft className="size-4" />
            <span>Anterior</span>
          </button>
          {weekOffset !== 0 && (
            <button
              type="button"
              onClick={handleToday}
              className="inline-flex items-center gap-1.5 font-outfit px-3 py-2 rounded-xl bg-purple-500 text-white hover:bg-purple-600 text-xs font-semibold transition-colors shadow-md shadow-purple-500/25"
              title="Ir para hoje"
            >
              <CalendarIcon className="size-3.5" />
              <span>Hoje</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => handleWeekChange(1)}
            className="inline-flex items-center gap-1.5 font-outfit px-3 py-2 rounded-xl bg-white/5 hover:bg-purple-500/20 hover:text-purple-200 text-xs font-semibold text-muted transition-colors"
            title="Próxima semana"
          >
            <span>Próxima</span>
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      {initialLoaderError && (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-red-500/30 bg-red-500/10 p-8 text-center">
          <AlertCircle className="size-10 text-red-400" />
          <p className="mt-3 font-outfit text-base font-semibold text-red-200">
            Não foi possível carregar os lançamentos da semana.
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

      {!initialLoaderError && (
        <div className="flex gap-8 items-start">
          {/* Rail lateral esquerda de indicação dos dias */}
          <SideDayIndicatorRail days={weekInfo.days} />

          {/* Conteúdo principal dos carrosséis por dia */}
          <div className="flex-1 min-w-0 space-y-8">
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
        </div>
      )}
    </div>
  );
}
