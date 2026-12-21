import { Link } from "@tanstack/react-router";
import { Play } from "lucide-react";
import type { FocusEventHandler, PointerEventHandler } from "react";
import { cn } from "@/lib/utils";

export type HikariWatchButtonVariant = "hero" | "details";

export interface HikariWatchButtonProps {
  to: "/watch/$id/$ep";
  params: {
    id: string;
    ep: string;
  };
  label?: string;
  labelId?: string;
  suppressHydrationWarning?: boolean;
  variant?: HikariWatchButtonVariant;
  preload?: false | "intent" | "render" | "viewport";
  resetScroll?: boolean;
  onFocus?: FocusEventHandler<HTMLAnchorElement>;
  onPointerDown?: PointerEventHandler<HTMLAnchorElement>;
  className?: string;
}

const VARIANT_STYLES: Record<
  HikariWatchButtonVariant,
  {
    root: string;
    icon: string;
    label: string;
  }
> = {
  hero: {
    root: cn(
      "h-9 sm:h-10 rounded-xl sm:rounded-2xl px-4 sm:px-5 gap-2",
      "border-[#a855f7]/55 bg-[#160e26]/92 backdrop-blur-md",
      "shadow-[0_4px_14px_rgba(0,0,0,0.55)]",
      "[@media(hover:hover)_and_(pointer:fine)]:hover:border-[#c084fc]/75 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[#22153a]/95",
      "active:bg-[#291946]/95",
    ),
    icon: "size-3.5 sm:size-4",
    label: "text-xs sm:text-sm tracking-[0.005em]",
  },
  details: {
    root: cn(
      "h-11 sm:h-12 rounded-2xl px-5 sm:px-6 gap-2 sm:gap-2.5",
      "border-[#a855f7]/45 bg-[#1a112b]",
      "shadow-[0_2px_10px_rgba(0,0,0,0.45)]",
      "[@media(hover:hover)_and_(pointer:fine)]:hover:border-[#a855f7]/70 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[#24173c]",
      "active:bg-[#291b44]",
    ),
    icon: "size-4",
    label: "text-sm sm:text-[15px] tracking-[-0.01em]",
  },
};

export function HikariWatchButton({
  to,
  params,
  label = "Assistir agora",
  labelId,
  suppressHydrationWarning,
  variant = "details",
  preload,
  resetScroll = true,
  onFocus,
  onPointerDown,
  className,
}: HikariWatchButtonProps) {
  const styles = VARIANT_STYLES[variant];

  return (
    <Link
      to={to}
      params={params}
      preload={preload}
      resetScroll={resetScroll}
      onFocus={onFocus}
      onPointerDown={onPointerDown}
      className={cn(
        "group inline-flex max-w-full shrink-0 items-center justify-center border",
        "text-[#f5f3ff] cursor-pointer select-none whitespace-nowrap touch-manipulation [-webkit-tap-highlight-color:transparent]",
        "transition-[background-color,border-color,color,transform] duration-150 ease-out",
        "active:scale-[0.98]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/70 focus-visible:ring-offset-2 focus-visible:ring-offset-[#08070d]",
        "motion-reduce:transition-none motion-reduce:transform-none",
        styles.root,
        className,
      )}
    >
      <Play
        aria-hidden="true"
        className={cn(
          "pointer-events-none shrink-0 translate-x-[0.5px] fill-[#c084fc] text-[#c084fc]",
          "transition-colors duration-150 ease-out",
          "[@media(hover:hover)_and_(pointer:fine)]:group-hover:fill-[#e9d5ff] [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-[#e9d5ff]",
          "motion-reduce:transition-none",
          styles.icon,
        )}
      />

      <span
        id={labelId}
        suppressHydrationWarning={suppressHydrationWarning}
        className={cn(
          "min-w-0 truncate font-sans font-semibold leading-none text-[#f5f3ff]",
          "transition-colors duration-150 ease-out",
          "[@media(hover:hover)_and_(pointer:fine)]:group-hover:text-white",
          "motion-reduce:transition-none",
          styles.label,
        )}
      >
        {label}
      </span>
    </Link>
  );
}
