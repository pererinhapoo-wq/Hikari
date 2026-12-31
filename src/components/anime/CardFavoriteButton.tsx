import { Heart } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface CardFavoriteButtonProps {
  isFavorite: boolean;
  onToggle: (e?: React.MouseEvent<HTMLButtonElement>) => void | Promise<void>;
  loading?: boolean;
  ariaLabel?: string;
  className?: string;
  /**
   * When true, the button is controlled by its parent photo container's
   * hover (desktop fine-pointer) or press-and-hold (touch) reveal state.
   */
  photoOverlay?: boolean;
  /**
   * Marks the button so a touch long-press release directly over this button
   * can safely invoke the favorite toggle without triggering parent navigation.
   */
  dataFavoriteButtonId?: string;
}

export const CardFavoriteButton = memo(function CardFavoriteButton({
  isFavorite,
  onToggle,
  loading = false,
  ariaLabel,
  className,
  photoOverlay = true,
  dataFavoriteButtonId,
}: CardFavoriteButtonProps) {
  const [pulseKey, setPulseKey] = useState(0);
  const [animatingDepop, setAnimatingDepop] = useState(false);
  const prevFavoriteRef = useRef(isFavorite);

  useEffect(() => {
    if (!prevFavoriteRef.current && isFavorite) {
      setPulseKey((k) => k + 1);
      setAnimatingDepop(false);
    } else if (prevFavoriteRef.current && !isFavorite) {
      setAnimatingDepop(true);
      const timer = window.setTimeout(() => setAnimatingDepop(false), 320);
      prevFavoriteRef.current = isFavorite;
      return () => window.clearTimeout(timer);
    }
    prevFavoriteRef.current = isFavorite;
  }, [isFavorite]);

  const stopBubble = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (loading) return;
    void onToggle(e);
  };

  return (
    <button
      type="button"
      data-favorite-btn={dataFavoriteButtonId ?? "true"}
      aria-pressed={isFavorite}
      aria-label={
        ariaLabel ||
        (isFavorite ? "Remover dos favoritos" : "Adicionar aos favoritos")
      }
      disabled={loading}
      onClick={handleClick}
      onPointerDown={stopBubble}
      onPointerUp={stopBubble}
      onTouchStart={stopBubble}
      onTouchEnd={stopBubble}
      onMouseDown={stopBubble}
      className={cn(
        "group/fav absolute top-1 right-1 z-20 flex size-7 items-center justify-center rounded-md border select-none cursor-pointer",
        "backdrop-blur-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 focus-visible:ring-offset-1 focus-visible:ring-offset-black/70",
        "transition-[color,background-color,border-color,opacity,transform] duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] active:scale-90 motion-reduce:transition-none motion-reduce:transform-none",
        photoOverlay && "fav-photo-overlay",
        isFavorite
          ? "border-rose-400/75 bg-[#3f091d]/92 text-rose-100 shadow-[0_2px_10px_rgba(244,63,94,0.38)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-rose-300 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[#520c26]/95"
          : "border-white/20 bg-black/78 text-zinc-200 shadow-[0_2px_8px_rgba(0,0,0,0.45)] [@media(hover:hover)_and_(pointer:fine)]:hover:border-rose-400/60 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-black/90 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white",
        loading && "opacity-65 pointer-events-none",
        className,
      )}
    >
      {/* Subtle one-shot expansion ring when favorited */}
      {pulseKey > 0 && isFavorite && (
        <span
          key={pulseKey}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-md border border-rose-400/80 motion-safe:animate-[favRingPulse_380ms_cubic-bezier(0.16,1,0.3,1)_forwards]"
        />
      )}

      {/* Layered outline + animated fill heart SVG */}
      <span
        aria-hidden="true"
        className={cn(
          "relative flex size-3.5 items-center justify-center transition-transform duration-180 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
          isFavorite
            ? "scale-105 motion-safe:animate-[bookmarkPop_320ms_cubic-bezier(0.34,1.56,0.64,1)]"
            : "[@media(hover:hover)_and_(pointer:fine)]:group-hover/fav:scale-110",
          animatingDepop &&
            "motion-safe:animate-[bookmarkDepop_280ms_cubic-bezier(0.34,1.56,0.64,1)]",
        )}
      >
        <Heart
          className={cn(
            "absolute inset-0 size-3.5 transition-[color,opacity] duration-180 ease-out motion-reduce:transition-none",
            isFavorite
              ? "text-rose-400 opacity-0"
              : "text-zinc-200 opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/fav:text-rose-300",
          )}
          strokeWidth={2}
        />
        <Heart
          className={cn(
            "absolute inset-0 size-3.5 fill-rose-500 text-rose-400 transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] motion-reduce:transition-none motion-reduce:transform-none",
            isFavorite ? "opacity-100 scale-100" : "opacity-0 scale-50",
          )}
          strokeWidth={1.75}
        />
      </span>
    </button>
  );
});
