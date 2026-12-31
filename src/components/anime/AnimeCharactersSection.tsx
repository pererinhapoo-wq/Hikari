import { memo } from "react";
import { FavoritePhotoFrame } from "@/components/anime/PhotoFavoriteOverlay";
import { HikariImage } from "@/components/ui/hikari-image";
import type { AnimeCharacter } from "@/lib/types";
import { cn } from "@/lib/utils";

function roleLabelPt(role: string | null | undefined): string {
  const norm = (role || "").trim().toUpperCase();
  if (norm === "MAIN") return "Protagonista";
  if (norm === "SUPPORTING") return "Secundário";
  if (norm === "BACKGROUND") return "Figurante";
  return role?.trim() || "Personagem";
}

function getInitials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() || "")
    .join("");
}

export interface AnimeCharactersSectionProps {
  characters: AnimeCharacter[];
  isCharacterFavorite: (id: number) => boolean;
  onToggleCharacterFavorite: (character: AnimeCharacter) => void;
  onSelectCharacter?: (character: AnimeCharacter) => void;
  className?: string;
}

export const AnimeCharactersSection = memo(function AnimeCharactersSection({
  characters,
  isCharacterFavorite,
  onToggleCharacterFavorite,
  onSelectCharacter,
  className,
}: AnimeCharactersSectionProps) {
  if (!characters || characters.length === 0) {
    return null;
  }

  return (
    <section
      aria-labelledby="characters-heading"
      className={cn("space-y-3", className)}
    >
      <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.07] pb-2">
        <div className="flex items-baseline gap-2.5 min-w-0">
          <h2
            id="characters-heading"
            className="font-display text-base sm:text-lg font-semibold tracking-tight text-fg"
          >
            Personagens
          </h2>
          <span className="text-xs font-medium tabular-nums text-subtle">
            {characters.length}
          </span>
        </div>
        <span className="hidden sm:inline text-[11px] text-subtle whitespace-nowrap">
          Passe o mouse na foto para favoritar
        </span>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3 sm:gap-2.5">
        {characters.map((character) => {
          const fav = isCharacterFavorite(character.id);
          const roleText = roleLabelPt(character.role);
          const isMain = (character.role || "").toUpperCase() === "MAIN";
          const displayName = character.name.full;
          const nativeName = character.name.native?.trim();

          return (
            <article
              key={character.id}
              onClick={
                onSelectCharacter
                  ? () => onSelectCharacter(character)
                  : undefined
              }
              className={cn(
                "group relative flex items-center gap-3 rounded-xl border border-white/[0.07] bg-surface/80 p-2 min-w-0",
                "transition-[background-color,border-color,transform] duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-400/35 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-elevated/90",
                onSelectCharacter && "cursor-pointer",
              )}
            >
              {/* Small compact 1:1 square photo with subtle rounded corners (never circular) */}
              <FavoritePhotoFrame
                favoriteId={`char-${character.id}`}
                isFavorite={fav}
                favoriteAriaLabel={
                  fav
                    ? `Remover ${displayName} dos favoritos`
                    : `Adicionar ${displayName} aos favoritos`
                }
                onToggleFavorite={() => onToggleCharacterFavorite(character)}
                className="size-14 sm:size-[60px] rounded-lg border border-white/10 bg-[#141122]"
              >
                <HikariImage
                  src={character.image}
                  alt={displayName}
                  width={60}
                  height={60}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="size-full object-cover object-top transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:transform-none"
                  fallback={
                    <div className="flex size-full items-center justify-center bg-gradient-to-br from-[#1d1730] to-[#0f0c1a] text-xs font-semibold tracking-wide text-purple-200/80">
                      {getInitials(displayName)}
                    </div>
                  }
                />
              </FavoritePhotoFrame>

              {/* Right-hand compact character metadata (clean unboxed text) */}
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 py-0.5">
                <h3
                  className="truncate text-[13px] sm:text-sm font-semibold leading-tight text-fg [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none"
                  title={displayName}
                >
                  {displayName}
                </h3>

                <p className="flex items-center gap-1.5 truncate text-[11.5px] leading-snug text-muted">
                  <span
                    className={cn(
                      isMain ? "font-medium text-purple-300/95" : "text-muted",
                    )}
                  >
                    {roleText}
                  </span>
                  {nativeName && (
                    <>
                      <span aria-hidden="true" className="text-white/20">
                        ·
                      </span>
                      <span className="truncate font-normal text-subtle font-[var(--font-jp)]">
                        {nativeName}
                      </span>
                    </>
                  )}
                </p>
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
});
