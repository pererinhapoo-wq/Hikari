import { memo, useCallback, useEffect, useState } from "react";
import {
  AUTH_COLLAGE_TILES,
  warmAuthCollageImages,
} from "@/lib/auth/auth-collage";
import { cn } from "@/lib/utils";

export const AuthCollageBackground = memo(function AuthCollageBackground() {
  const [failedIds, setFailedIds] = useState<Record<string, true>>({});

  useEffect(() => {
    warmAuthCollageImages();
  }, []);

  const handleTileError = useCallback((id: string) => {
    setFailedIds((prev) => (prev[id] ? prev : { ...prev, [id]: true }));
  }, []);

  return (
    <div
      aria-hidden="true"
      data-auth-collage-bg="true"
      className="pointer-events-none absolute inset-0 overflow-hidden select-none bg-[#090711]"
    >
      {/* Mosaico fixo inclinado com 16 capas de animes em tamanhos variados */}
      <div className="absolute -inset-7 sm:-inset-8 -rotate-[4deg] scale-[1.06] transform-gpu">
        <div className="grid h-full w-full grid-cols-4 grid-rows-7 gap-1.5 sm:gap-2">
          {AUTH_COLLAGE_TILES.map((tile) => {
            const isFailed = Boolean(failedIds[tile.id]);
            return (
              <div
                key={tile.id}
                data-collage-tile={tile.id}
                className={cn(
                  "relative overflow-hidden rounded-md sm:rounded-lg",
                  "bg-gradient-to-br from-[#19132b] via-[#120e21] to-[#0a0813]",
                  "ring-1 ring-white/[0.06]",
                  tile.gridClass,
                )}
              >
                <img
                  src={tile.coverUrl}
                  alt=""
                  width={230}
                  height={326}
                  loading="eager"
                  decoding="async"
                  fetchPriority="low"
                  draggable={false}
                  referrerPolicy="no-referrer"
                  onError={() => handleTileError(tile.id)}
                  className={cn(
                    "h-full w-full object-cover transition-opacity duration-300",
                    tile.objectPosition ?? "object-top",
                    isFailed ? "opacity-0" : "opacity-100",
                  )}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* Camada escura semitransparente + identidade roxa Hikari + vinheta de legibilidade */}
      <div className="absolute inset-0 bg-[#090711]/66 backdrop-blur-[1.5px]" />
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_92%_58%_at_50%_0%,rgba(168,85,247,0.28),transparent_72%),radial-gradient(ellipse_85%_48%_at_50%_100%,rgba(126,34,206,0.22),transparent_74%)]" />
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_78%_72%_at_50%_52%,rgba(9,7,17,0.58)_0%,rgba(9,7,17,0.28)_68%,rgba(13,10,24,0.48)_100%)]" />
    </div>
  );
});
