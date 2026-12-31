import { Link } from "@tanstack/react-router";
import { Play, Star, Tv } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { AnimeCharactersSection } from "@/components/anime/AnimeCharactersSection";
import { AnimeStaffSection } from "@/components/anime/AnimeStaffSection";
import { AnimeVoiceActorsSection } from "@/components/anime/AnimeVoiceActorsSection";
import { FavoritePhotoFrame } from "@/components/anime/PhotoFavoriteOverlay";
import { HikariImage } from "@/components/ui/hikari-image";
import { CATALOG_ANIMES, FEATURED_ANIME_ID } from "@/lib/anime-details-data";
import {
  formatLabel,
  genreLabel,
  scoreLabel,
  seasonLabel,
  statusLabel,
} from "@/lib/labels";
import { displayTitle, type Anime, type AnimeCharacter, type AnimeStaff } from "@/lib/types";
import { useDetailFavorites } from "@/lib/use-detail-favorites";

export interface AnimeDetailViewProps {
  anime: Anime;
}

export function AnimeDetailView({ anime }: AnimeDetailViewProps) {
  const { isFavorite, toggleFavorite } = useDetailFavorites();
  const [selectedNote, setSelectedNote] = useState<string | null>(null);

  const title = displayTitle(anime);
  const scoreText = anime.score != null ? scoreLabel(anime.score) : null;
  const seasonText = anime.season ? seasonLabel(anime.season, anime.year) : anime.year ? String(anime.year) : "";
  const statusText = statusLabel(anime.status);
  const formatText = formatLabel(anime.format);
  const studioName = anime.studios?.[0] ?? "";
  const episodesText = anime.episodesCount
    ? `${anime.episodesCount} ${anime.episodesCount === 1 ? "episódio" : "episódios"}`
    : "Em lançamento";

  const isAnimeFav = isFavorite("anime", anime.id);

  const handleToggleAnimeFav = useCallback(
    (targetId: string, targetTitle: string) => {
      const added = toggleFavorite("anime", targetId);
      toast(
        added
          ? `${targetTitle} adicionado aos favoritos.`
          : `${targetTitle} removido dos favoritos.`,
      );
    },
    [toggleFavorite],
  );

  const handleToggleCharacterFav = useCallback(
    (character: AnimeCharacter) => {
      const added = toggleFavorite("character", character.id);
      toast(
        added
          ? `${character.name.full} adicionado aos favoritos.`
          : `${character.name.full} removido dos favoritos.`,
      );
    },
    [toggleFavorite],
  );

  const handleToggleVoiceActorFav = useCallback(
    (entry: { actorId: string | number; actorName: string }) => {
      const added = toggleFavorite("dublador", entry.actorId);
      toast(
        added
          ? `${entry.actorName} adicionado aos favoritos.`
          : `${entry.actorName} removido dos favoritos.`,
      );
    },
    [toggleFavorite],
  );

  const handleSelectCharacter = useCallback((character: AnimeCharacter) => {
    setSelectedNote(
      `${character.name.full}${character.name.native ? ` (${character.name.native})` : ""} · ${
        character.role === "MAIN" ? "Protagonista" : "Secundário"
      }`,
    );
  }, []);

  const handleSelectVoiceActor = useCallback((entry: { actorName: string }) => {
    setSelectedNote(`Dublador selecionado: ${entry.actorName}`);
  }, []);

  const handleSelectStaff = useCallback((member: AnimeStaff) => {
    setSelectedNote(`${member.name} · ${member.role}`);
  }, []);

  const recommendations = CATALOG_ANIMES.filter((item) => item.id !== anime.id).slice(0, 6);

  return (
    <div className="min-h-dvh bg-bg text-fg">
      {/* Clean single-row 3-zone top bar */}
      <header className="sticky top-0 z-40 border-b border-white/[0.06] bg-bg/90 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-8 px-4 sm:px-6">
          <Link
            to="/"
            className="font-display text-lg font-bold tracking-tight text-fg whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 rounded-md"
          >
            Hikari
          </Link>

          <nav
            aria-label="Navegação da página"
            className="hidden md:flex items-center gap-6 text-sm font-medium text-muted"
          >
            <a
              href="#personagens"
              className="hover:text-fg transition-colors duration-150 whitespace-nowrap shrink-0"
            >
              Personagens
            </a>
            <a
              href="#dubladores"
              className="hover:text-fg transition-colors duration-150 whitespace-nowrap shrink-0"
            >
              Dubladores
            </a>
            <a
              href="#equipe"
              className="hover:text-fg transition-colors duration-150 whitespace-nowrap shrink-0"
            >
              Equipe
            </a>
            <a
              href="#catalogo"
              className="hover:text-fg transition-colors duration-150 whitespace-nowrap shrink-0"
            >
              Catálogo
            </a>
          </nav>

          <div className="flex items-center shrink-0">
            <a
              href="#personagens"
              className="inline-flex items-center gap-1.5 rounded-lg bg-purple-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors duration-150 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
            >
              <Play className="size-3.5 fill-current" aria-hidden="true" />
              <span>Explorar elenco</span>
            </a>
          </div>
        </div>
      </header>

      {/* Atmospheric anime banner hero */}
      <section className="relative w-full overflow-hidden border-b border-white/[0.06]">
        <div className="absolute inset-0">
          <HikariImage
            src={anime.banner || anime.cover}
            alt={title}
            loading="eager"
            fetchPriority="high"
            referrerPolicy="no-referrer"
            className="size-full object-cover object-center opacity-55"
            fallback={
              <div className="size-full bg-gradient-to-br from-[#191230] via-[#0d0a1a] to-[#08070d]" />
            }
          />
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-t from-bg via-bg/82 to-bg/35"
          />
        </div>

        <div className="relative mx-auto flex max-w-6xl flex-col gap-5 px-4 py-8 sm:flex-row sm:items-end sm:gap-7 sm:px-6 sm:py-10">
          {/* Anime poster with discreet hover/long-press favorite heart */}
          <FavoritePhotoFrame
            favoriteId={`anime-${anime.id}`}
            isFavorite={isAnimeFav}
            favoriteAriaLabel={
              isAnimeFav
                ? `Remover ${title} dos favoritos`
                : `Adicionar ${title} aos favoritos`
            }
            onToggleFavorite={() => handleToggleAnimeFav(anime.id, title)}
            className="w-28 sm:w-36 md:w-40 aspect-[3/4] rounded-xl border border-white/15 bg-surface shadow-[0_12px_36px_rgba(0,0,0,0.55)]"
          >
            <HikariImage
              src={anime.cover}
              alt={title}
              width={160}
              height={213}
              loading="eager"
              referrerPolicy="no-referrer"
              className="size-full object-cover object-top"
              fallback={
                <div className="flex size-full flex-col items-center justify-center bg-gradient-to-br from-[#23193f] to-[#0d0a18] p-3 text-center">
                  <Tv className="mb-2 size-6 text-purple-300/60" aria-hidden="true" />
                  <span className="text-[11px] font-medium text-zinc-300 line-clamp-2">
                    {title}
                  </span>
                </div>
              }
            />
          </FavoritePhotoFrame>

          {/* Compact title, unboxed metadata, synopsis */}
          <div className="flex min-w-0 flex-1 flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              {scoreText && (
                <span className="inline-flex items-center gap-1 font-semibold tabular-nums text-amber-300">
                  <Star className="size-3.5 fill-amber-400 text-amber-400" aria-hidden="true" />
                  {scoreText}
                </span>
              )}
              {formatText && (
                <>
                  <span aria-hidden="true" className="text-white/25">·</span>
                  <span>{formatText}</span>
                </>
              )}
              {seasonText && (
                <>
                  <span aria-hidden="true" className="text-white/25">·</span>
                  <span>{seasonText}</span>
                </>
              )}
              <span aria-hidden="true" className="text-white/25">·</span>
              <span className="tabular-nums">{episodesText}</span>
              {statusText && (
                <>
                  <span aria-hidden="true" className="text-white/25">·</span>
                  <span>{statusText}</span>
                </>
              )}
              {studioName && (
                <>
                  <span aria-hidden="true" className="text-white/25">·</span>
                  <span className="text-zinc-300">{studioName}</span>
                </>
              )}
            </div>

            <h1 className="font-display text-2xl sm:text-3xl md:text-4xl font-bold tracking-tight text-fg [text-wrap:balance]">
              {title}
            </h1>

            {anime.titles.native && (
              <p className="text-xs sm:text-sm text-subtle font-[var(--font-jp)]">
                {anime.titles.native}
              </p>
            )}

            <p className="max-w-2xl text-[13.5px] sm:text-sm leading-relaxed text-zinc-300/95">
              {anime.synopsis}
            </p>

            {anime.genres.length > 0 && (
              <p className="pt-0.5 text-xs text-muted">
                {anime.genres.map((g) => genreLabel(g)).join(" · ")}
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Main redesigned sections */}
      <main className="mx-auto max-w-6xl space-y-9 px-4 py-8 sm:space-y-11 sm:px-6 sm:py-10">
        {selectedNote && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-3 rounded-lg border border-purple-400/20 bg-purple-950/25 px-3.5 py-2 text-xs text-purple-100"
          >
            <span className="truncate">{selectedNote}</span>
            <button
              type="button"
              onClick={() => setSelectedNote(null)}
              className="shrink-0 text-xs font-medium text-purple-300 hover:text-white transition-colors whitespace-nowrap"
            >
              Fechar
            </button>
          </div>
        )}

        <div id="personagens" className="scroll-mt-20">
          <AnimeCharactersSection
            characters={anime.characters ?? []}
            isCharacterFavorite={(id) => isFavorite("character", id)}
            onToggleCharacterFavorite={handleToggleCharacterFav}
            onSelectCharacter={handleSelectCharacter}
          />
        </div>

        <div id="dubladores" className="scroll-mt-20">
          <AnimeVoiceActorsSection
            characters={anime.characters ?? []}
            isVoiceActorFavorite={(id) => isFavorite("dublador", id)}
            onToggleVoiceActorFavorite={handleToggleVoiceActorFav}
            onSelectVoiceActor={handleSelectVoiceActor}
          />
        </div>

        <div id="equipe" className="scroll-mt-20">
          <AnimeStaffSection
            staff={anime.staff ?? []}
            onSelectStaff={handleSelectStaff}
          />
        </div>

        {/* Compact related anime strip verifying safe heart clicks inside navigation cards */}
        <section id="catalogo" aria-labelledby="catalog-heading" className="space-y-3 scroll-mt-20">
          <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.07] pb-2">
            <div className="flex items-baseline gap-2.5">
              <h2
                id="catalog-heading"
                className="font-display text-base sm:text-lg font-semibold tracking-tight text-fg"
              >
                Mais no catálogo
              </h2>
              <span className="text-xs font-medium tabular-nums text-subtle">
                {recommendations.length}
              </span>
            </div>
            <Link
              to="/anime/$id"
              params={{ id: FEATURED_ANIME_ID }}
              className="text-xs font-medium text-purple-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-purple-200 transition-colors whitespace-nowrap"
            >
              Voltar ao destaque
            </Link>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-6">
            {recommendations.map((item) => {
              const itemTitle = displayTitle(item);
              const fav = isFavorite("anime", item.id);
              return (
                <article key={item.id} className="group min-w-0">
                  <Link
                    to="/anime/$id"
                    params={{ id: item.id }}
                    className="block rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
                  >
                    <FavoritePhotoFrame
                      favoriteId={`rec-${item.id}`}
                      isFavorite={fav}
                      favoriteAriaLabel={
                        fav
                          ? `Remover ${itemTitle} dos favoritos`
                          : `Adicionar ${itemTitle} aos favoritos`
                      }
                      onToggleFavorite={() => handleToggleAnimeFav(item.id, itemTitle)}
                      className="aspect-[2/3] w-full rounded-lg border border-white/[0.08] bg-surface transition-colors duration-180 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-400/45 motion-reduce:transition-none"
                    >
                      <HikariImage
                        src={item.cover}
                        alt={itemTitle}
                        loading="lazy"
                        decoding="async"
                        referrerPolicy="no-referrer"
                        className="size-full object-cover transition-transform duration-200 [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.03] motion-reduce:transition-none motion-reduce:transform-none"
                        fallback={
                          <div className="flex size-full flex-col items-center justify-center bg-gradient-to-br from-[#1d1633] via-[#120e21] to-[#0a0812] p-2.5 text-center">
                            <span className="text-[11px] font-semibold leading-snug text-zinc-200 line-clamp-3">
                              {itemTitle}
                            </span>
                            {item.year && (
                              <span className="mt-1 text-[10px] tabular-nums text-subtle">
                                {item.year}
                              </span>
                            )}
                          </div>
                        }
                      />
                    </FavoritePhotoFrame>

                    <div className="mt-1.5 min-w-0 px-0.5">
                      <h3 className="truncate text-xs font-medium text-fg [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150">
                        {itemTitle}
                      </h3>
                      <p className="truncate text-[11px] text-subtle">
                        {item.genres[0] ? genreLabel(item.genres[0]) : formatLabel(item.format)}
                        {item.year ? ` · ${item.year}` : ""}
                      </p>
                    </div>
                  </Link>
                </article>
              );
            })}
          </div>
        </section>
      </main>

      <footer className="border-t border-white/[0.06] py-6">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 text-xs text-subtle sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span>Hikari · Plataforma de streaming de animes</span>
          <span>Detalhes do catálogo, elenco e equipe técnica</span>
        </div>
      </footer>
    </div>
  );
}
