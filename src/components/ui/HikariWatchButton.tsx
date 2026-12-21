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
    chamber: string;
    icon: string;
    label: string;
  }
> = {
  hero: {
    root: cn(
      "h-10 sm:h-11 rounded-[14px] sm:rounded-2xl pl-1.5 pr-4 sm:pl-1.5 sm:pr-5.5 gap-2 sm:gap-2.5",
      "shadow-[0_10px_28px_-8px_rgba(0,0,0,0.78),0_0_24px_-4px_rgba(168,85,247,0.5),inset_0_1px_0_rgba(255,255,255,0.28)]",
      "[@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[0_14px_34px_-8px_rgba(0,0,0,0.82),0_0_32px_-2px_rgba(168,85,247,0.68),inset_0_1px_0_rgba(255,255,255,0.4)]",
    ),
    chamber: "size-7 sm:size-8 rounded-[9px] sm:rounded-[10px]",
    icon: "size-3.5 sm:size-4",
    label: "text-[13px] sm:text-sm",
  },
  details: {
    root: cn(
      "h-11 sm:h-12 rounded-2xl pl-1.5 pr-5 sm:pl-2 sm:pr-6 gap-2.5 sm:gap-3",
      "shadow-[0_8px_24px_-6px_rgba(0,0,0,0.62),0_0_22px_-4px_rgba(168,85,247,0.46),inset_0_1px_0_rgba(255,255,255,0.26)]",
      "[@media(hover:hover)_and_(pointer:fine)]:hover:shadow-[0_12px_30px_-6px_rgba(0,0,0,0.68),0_0_30px_-2px_rgba(168,85,247,0.64),inset_0_1px_0_rgba(255,255,255,0.36)]",
    ),
    chamber: "size-8 rounded-[10px]",
    icon: "size-4",
    label: "text-sm sm:text-[15px]",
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
        "group relative inline-flex max-w-full shrink-0 items-center justify-center overflow-hidden border border-[#d8b4fe]/35",
        "bg-[linear-gradient(135deg,#6d28d9_0%,#9333ea_44%,#a855f7_100%)]",
        "text-white cursor-pointer select-none whitespace-nowrap touch-manipulation [-webkit-tap-highlight-color:transparent]",
        "transition-[transform,box-shadow,border-color,filter] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
        "before:pointer-events-none before:absolute before:inset-x-3 before:top-0 before:z-[2] before:h-px before:bg-gradient-to-r before:from-transparent before:via-white/65 before:to-transparent before:opacity-80 before:transition-opacity before:duration-200",
        "[@media(hover:hover)_and_(pointer:fine)]:hover:-translate-y-px [@media(hover:hover)_and_(pointer:fine)]:hover:border-[#e9d5ff]/55 [@media(hover:hover)_and_(pointer:fine)]:hover:before:opacity-100",
        "active:scale-[0.97] active:translate-y-0 active:brightness-[1.06]",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc] focus-visible:ring-offset-2 focus-visible:ring-offset-[#08070d]",
        "motion-reduce:transition-none motion-reduce:transform-none",
        styles.root,
        className,
      )}
    >
      {/* Camada de profundidade e contraste interno */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(180deg,rgba(255,255,255,0.16)_0%,rgba(255,255,255,0)_44%,rgba(28,7,54,0.32)_100%)]"
      />

      {/* Iluminação ambiente superior roxa */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-0 bg-[radial-gradient(ellipse_at_24%_0%,rgba(233,213,255,0.36),rgba(168,85,247,0.1)_55%,transparent_80%)] opacity-65 transition-opacity duration-200 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-reduce:transition-none"
      />

      {/* Brilho especular discreto ao passar o mouse no desktop */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 -left-14 z-[1] w-14 skew-x-[-20deg] bg-gradient-to-r from-transparent via-white/25 to-transparent opacity-0 transition-[transform,opacity] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] [@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-[620%] [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-reduce:hidden"
      />

      {/* Câmara visual dedicada ao ícone Play */}
      <span
        aria-hidden="true"
        className={cn(
          "relative z-[2] inline-flex shrink-0 items-center justify-center bg-white text-[#7e22ce]",
          "shadow-[0_2px_10px_rgba(24,4,48,0.36),inset_0_1px_0_rgba(255,255,255,1),inset_0_-1px_2px_rgba(168,85,247,0.18)]",
          "transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          "[@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-[1.06]",
          "motion-reduce:transition-none motion-reduce:transform-none",
          styles.chamber,
        )}
      >
        <Play
          className={cn(
            "pointer-events-none translate-x-[0.5px] fill-[#7e22ce] text-[#7e22ce] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
            "[@media(hover:hover)_and_(pointer:fine)]:group-hover:translate-x-[1.5px]",
            "motion-reduce:transition-none motion-reduce:transform-none",
            styles.icon,
          )}
        />
      </span>

      {/* Texto principal com hierarquia limpa e excelente legibilidade */}
      <span
        id={labelId}
        suppressHydrationWarning={suppressHydrationWarning}
        className={cn(
          "relative z-[2] truncate font-sans font-bold leading-none tracking-[0.012em] text-white [text-shadow:0_1px_2px_rgba(20,6,42,0.5)]",
          styles.label,
        )}
      >
        {label}
      </span>
    </Link>
  );
}
