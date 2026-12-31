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
      className={cn("space-y-2.5", className)}
    >
      <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.06] pb-1.5">
        <div className="flex items-baseline gap-2 min-w-0">
          <h2
            id="characters-heading"
            className="font-display text-[15px] sm:text-[17px] font-semibold tracking-tight text-fg"
          >
            Personagens
          </h2>
          <span className="text-[11.5px] font-medium tabular-nums text-subtle">
            {characters.length}
          </span>
        </div>
        <span className="hidden sm:inline text-[11px] text-subtle/85 whitespace-nowrap">
          Passe o mouse na foto para favoritar
        </span>
      </div>

      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3 sm:gap-2">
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
                "group relative flex items-center gap-2.5 rounded-lg border border-white/[0.06] bg-gradient-to-br from-[#120f1e]/95 to-[#0c0a14]/90 p-1.5 min-w-0",
                "shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]",
                "transition-[background-color,background-image,border-color,box-shadow] duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-400/30 [@media(hover:hover)_and_(pointer:fine)]:hover:from-[#171327] [@media(hover:hover)_and_(pointer:fine)]:hover:to-[#100d1b] [@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[0_4px_16px_rgba(0,0,0,0.32),inset_0_1px_0_rgba(192,132,252,0.08)]",
                onSelectCharacter && "cursor-pointer",
              )}
            >
              {/* Compact 1:1 square photo with discreet rounded corners */}
              <FavoritePhotoFrame
                favoriteId={`char-${character.id}`}
                isFavorite={fav}
                favoriteAriaLabel={
                  fav
                    ? `Remover ${displayName} dos favoritos`
                    : `Adicionar ${displayName} aos favoritos`
                }
                onToggleFavorite={() => onToggleCharacterFavorite(character)}
                className="size-12 sm:size-[52px] rounded-md border border-white/[0.08] bg-[#141122] ring-1 ring-inset ring-black/20"
              >
                <HikariImage
                  src={character.image}
                  alt={displayName}
                  width={52}
                  height={52}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  className="size-full object-cover object-top transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.04] motion-reduce:transition-none motion-reduce:transform-none"
                  fallback={
                    <div className="flex size-full items-center justify-center bg-gradient-to-br from-[#1d1730] to-[#0f0c1a] text-[11px] font-semibold tracking-wide text-purple-200/80">
                      {getInitials(displayName)}
                    </div>
                  }
                />
              </FavoritePhotoFrame>

              {/* Compact, cleanly legible character metadata */}
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-0.5 pr-1">
                <h3
                  className="truncate text-[13px] font-semibold leading-snug tracking-[-0.01em] text-fg/95 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors duration-150 motion-reduce:transition-none"
                  title={displayName}
                >
                  {displayName}
                </h3>

                <p className="flex items-center gap-1.5 truncate text-[11px] leading-tight text-muted/90">
                  <span
                    className={cn(
                      isMain ? "font-medium text-purple-300/90" : "text-muted/90",
                    )}
                  >
                    {roleText}
                  </span>
                  {nativeName && (
                    <>
                      <span aria-hidden="true" className="text-white/18">
                        ·
                      </span>
                      <span className="truncate font-normal text-subtle/90 font-[var(--font-jp)]">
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
