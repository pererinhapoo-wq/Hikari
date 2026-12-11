import { memo, useEffect, useRef, useState } from "react";
import { CircleUserRound, LogIn, UserPlus } from "lucide-react";
import { useDropdownScrollLock } from "@/lib/scroll-lock";
import { cn } from "@/lib/utils";

let loginMenuModulePromise: Promise<
  typeof import("@/components/LoginMenu")
> | null = null;

// eslint-disable-next-line react-refresh/only-export-components
export function prefetchLoginMenu() {
  if (!loginMenuModulePromise) {
    loginMenuModulePromise = import("@/components/LoginMenu");
    void import("@/lib/auth/auth-collage").then((mod) => {
      mod.warmAuthCollageImages();
    });
  }
  return loginMenuModulePromise;
}

export interface VisitorDropdownMenuProps {
  onOpenLogin: (mode?: "login" | "register") => void;
  onOpenChange?: (open: boolean) => void;
}

export const VisitorDropdownMenu = memo(function VisitorDropdownMenu({
  onOpenLogin,
  onOpenChange,
}: VisitorDropdownMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [coords, setCoords] = useState<{ top: number; right: number } | null>(null);

  const handleToggle = () => {
    if (!open && buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      setCoords({
        top: rect.bottom + 10,
        right: window.innerWidth - rect.right,
      });
    }
    setOpen((prev) => !prev);
  };

  useDropdownScrollLock(open);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const handleMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={menuRef} className="relative inline-block shrink-0 text-left font-sans">
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        onFocus={() => void prefetchLoginMenu()}
        onPointerDown={(e) => {
          if (e.button === 0) void prefetchLoginMenu();
        }}
        className={cn(
          "group relative flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full select-none cursor-pointer",
          "motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-95 motion-reduce:transition-none motion-reduce:transform-none",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
          open
            ? "ring-2 ring-[#c084fc] shadow-[0_0_20px_rgba(192,132,252,0.45)]"
            : "ring-1 ring-purple-500/30",
        )}
        aria-label="Opções de conta"
        aria-expanded={open}
        aria-haspopup="menu"
      >
        {!open && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-purple-400/60 shadow-[0_0_16px_rgba(168,85,247,0.25)] opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-safe:transition-opacity motion-safe:duration-200 motion-reduce:transition-none"
          />
        )}
        <CircleUserRound className="size-5 sm:size-5.5 text-[#c084fc] motion-safe:transition-transform motion-safe:duration-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-105 motion-reduce:transition-none motion-reduce:transform-none" />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Menu de visitante"
          style={coords ? { top: `${coords.top}px`, right: `${coords.right}px` } : undefined}
          className={cn(
            "fixed w-56 origin-top-right overflow-hidden rounded-2xl border border-purple-500/25 bg-[#0b0914]/98 p-2 shadow-[0_20px_60px_rgba(0,0,0,0.85)] backdrop-blur-2xl z-50 font-sans touch-none",
            "animate-in fade-in zoom-in-95 duration-200 ease-[cubic-bezier(0.16,1,0.3,1)]",
          )}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-purple-400/60 to-transparent"
          />
          <div className="space-y-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenLogin("login");
              }}
              className={cn(
                "group flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs sm:text-[13px] font-medium text-zinc-200",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white cursor-pointer",
                "motion-safe:transition-[background-color,color,transform] motion-safe:duration-150 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
              )}
            >
              <div className="flex size-7 items-center justify-center rounded-lg bg-purple-500/15 text-purple-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200 transition-colors motion-reduce:transition-none">
                <LogIn className="size-4" />
              </div>
              <span className="truncate">Entrar</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onOpenLogin("register");
              }}
              className={cn(
                "group flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs sm:text-[13px] font-medium text-purple-200",
                "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white cursor-pointer",
                "motion-safe:transition-[background-color,color,transform] motion-safe:duration-150 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
              )}
            >
              <div className="flex size-7 items-center justify-center rounded-lg bg-purple-500/20 text-purple-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/30 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-white transition-colors motion-reduce:transition-none">
                <UserPlus className="size-4" />
              </div>
              <span className="truncate">Criar conta</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
