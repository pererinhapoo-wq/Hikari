import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { CardFavoriteButton } from "@/components/anime/CardFavoriteButton";
import { cn } from "@/lib/utils";

const LONG_PRESS_MS = 260;
const MOVE_CANCEL_PX = 8;

export interface FavoritePhotoFrameProps {
  children: ReactNode;
  isFavorite: boolean;
  onToggleFavorite: () => void | Promise<void>;
  favoriteAriaLabel: string;
  favoriteId: string;
  loading?: boolean;
  className?: string;
  buttonClassName?: string;
}

/**
 * Square (or custom) photo wrapper implementing Hikari's discreet favorite heart behavior:
 * - Hidden by default on every device.
 * - Desktop (hover:hover + pointer:fine): reveals smoothly on photo hover / keyboard focus.
 * - Touch devices: reveals smoothly on press-and-hold (260ms, cancelled by scrolling > 8px).
 * - Disappears immediately when finger is lifted; releasing directly over the heart toggles favorite.
 * - Suppresses ghost clicks so long-press / favorite interactions never open the anime or card.
 */
export const FavoritePhotoFrame = memo(function FavoritePhotoFrame({
  children,
  isFavorite,
  onToggleFavorite,
  favoriteAriaLabel,
  favoriteId,
  loading = false,
  className,
  buttonClassName,
}: FavoritePhotoFrameProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [touchRevealed, setTouchRevealed] = useState(false);

  const pressTimerRef = useRef<number | null>(null);
  const pointerIdRef = useRef<number | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressTriggeredRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  const clearPressTimer = useCallback(() => {
    if (pressTimerRef.current !== null) {
      window.clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
  }, []);

  const clearSuppressTimer = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPressTimer();
      clearSuppressTimer();
    };
  }, [clearPressTimer, clearSuppressTimer]);

  const scheduleClickSuppression = useCallback(() => {
    suppressNextClickRef.current = true;
    clearSuppressTimer();
    suppressTimerRef.current = window.setTimeout(() => {
      suppressNextClickRef.current = false;
      suppressTimerRef.current = null;
    }, 450);
  }, [clearSuppressTimer]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") return;

      // Ignore if press started directly on the favorite button itself
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-favorite-btn]")) return;

      pointerIdRef.current = e.pointerId;
      startPosRef.current = { x: e.clientX, y: e.clientY };
      longPressTriggeredRef.current = false;

      clearPressTimer();
      pressTimerRef.current = window.setTimeout(() => {
        pressTimerRef.current = null;
        longPressTriggeredRef.current = true;
        setTouchRevealed(true);
        scheduleClickSuppression();
      }, LONG_PRESS_MS);
    },
    [clearPressTimer, scheduleClickSuppression],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType !== "touch") return;
      if (pointerIdRef.current !== e.pointerId || !startPosRef.current) return;

      const dx = e.clientX - startPosRef.current.x;
      const dy = e.clientY - startPosRef.current.y;
      if (!longPressTriggeredRef.current && Math.hypot(dx, dy) > MOVE_CANCEL_PX) {
        clearPressTimer();
        pointerIdRef.current = null;
        startPosRef.current = null;
      }
    },
    [clearPressTimer],
  );

  const finishTouch = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      if (e.pointerType !== "touch") return;
      if (pointerIdRef.current !== null && pointerIdRef.current !== e.pointerId) {
        return;
      }

      clearPressTimer();

      const wasRevealed = longPressTriggeredRef.current;
      pointerIdRef.current = null;
      startPosRef.current = null;
      longPressTriggeredRef.current = false;

      if (wasRevealed && !cancelled) {
        // Allow slide-and-release directly onto the revealed heart button
        const elAtPoint =
          typeof document !== "undefined"
            ? document.elementFromPoint(e.clientX, e.clientY)
            : null;
        const heartBtn = elAtPoint?.closest("[data-favorite-btn]");
        if (
          heartBtn &&
          containerRef.current &&
          containerRef.current.contains(heartBtn)
        ) {
          scheduleClickSuppression();
          void onToggleFavorite();
        }
      }

      setTouchRevealed(false);
    },
    [clearPressTimer, onToggleFavorite, scheduleClickSuppression],
  );

  const handleClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressNextClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressNextClickRef.current = false;
      clearSuppressTimer();
    }
  }, [clearSuppressTimer]);

  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (longPressTriggeredRef.current || touchRevealed) {
      e.preventDefault();
    }
  }, [touchRevealed]);

  return (
    <div
      ref={containerRef}
      data-fav-revealed={touchRevealed ? "true" : "false"}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(e) => finishTouch(e, false)}
      onPointerCancel={(e) => finishTouch(e, true)}
      onClickCapture={handleClickCapture}
      onContextMenu={handleContextMenu}
      className={cn(
        "fav-photo-trigger fav-photo-touch-surface relative shrink-0 overflow-hidden",
        className,
      )}
    >
      {children}

      {/* Soft dark scrim strictly while heart is visible so contrast stays crisp */}
      <div
        aria-hidden="true"
        className={cn(
          "fav-photo-scrim pointer-events-none absolute inset-0 bg-gradient-to-bl from-black/55 via-black/15 to-transparent",
        )}
      />

      <CardFavoriteButton
        isFavorite={isFavorite}
        loading={loading}
        ariaLabel={favoriteAriaLabel}
        dataFavoriteButtonId={favoriteId}
        photoOverlay={true}
        onToggle={() => onToggleFavorite()}
        className={buttonClassName}
      />
    </div>
  );
});
