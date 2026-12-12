import { useEffect, useRef, useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { User, ShieldCheck, LogOut, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { isHikariAdmin } from "@/lib/auth/admin";
import { signOut } from "@/lib/auth/client";
import type { AppUser } from "@/lib/auth/use-current-user";
import { getProfile } from "@/lib/profile.functions";
import {
  fetchProfileMetaOnce,
  getCachedProfileMeta,
  setCachedProfileMeta,
} from "@/lib/profile-client-cache";
import { useDropdownScrollLock } from "@/lib/scroll-lock";
import { isPererinhaUser } from "@/lib/identity/pererinha";
import { PererinhaIdentity } from "@/components/ui/PererinhaIdentity";
import { cn } from "@/lib/utils";

interface ProfileDropdownMenuProps {
  user: AppUser;
  onOpenChange?: (open: boolean) => void;
}

function useDropdownPresence(open: boolean, exitMs = 150) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      setVisible(false);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  return {
    mounted: open || mounted,
    visible,
    closing: !open && mounted,
  };
}

export function ProfileDropdownMenu({ user, onOpenChange }: ProfileDropdownMenuProps) {
  const [open, setOpen] = useState(false);

  useDropdownScrollLock(open);

  useEffect(() => {
    onOpenChange?.(open);
  }, [open, onOpenChange]);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [customAvatar, setCustomAvatar] = useState<string | null>(
    () => getCachedProfileMeta(user.id)?.image ?? user.profileImageUrl ?? null,
  );
  const [customNick, setCustomNick] = useState<string | null>(
    () => getCachedProfileMeta(user.id)?.nick ?? user.profileNick ?? null,
  );
  const [imgError, setImgError] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [coords, setCoords] = useState<{ top: number; right: number } | null>(null);
  const dropdown = useDropdownPresence(open, 150);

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

  const pathname = useRouterState({
    select: (s) => s.location.pathname,
  });
  const isOnAccountRoute = pathname.startsWith("/account");

  // Fecha o menu ao navegar para qualquer página
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Carrega avatar customizado e nick do perfil (reutiliza session context, /account e cache compartilhado)
  useEffect(() => {
    if (!user.id) return;
    let active = true;

    const cachedMeta = getCachedProfileMeta(user.id);
    if (cachedMeta) {
      setCustomAvatar(cachedMeta.image ?? null);
      setCustomNick(cachedMeta.nick ?? null);
      setImgError(false);
    } else {
      setCustomAvatar(user.profileImageUrl ?? null);
      setCustomNick(user.profileNick ?? null);
      setImgError(false);
    }

    const hasSsrMeta = Boolean(user.profileNick);
    if (hasSsrMeta && !cachedMeta) {
      setCachedProfileMeta(user.id, {
        image: user.profileImageUrl ?? null,
        nick: user.profileNick ?? null,
      });
      if (user.profileImageUrl) {
        setCustomAvatar(user.profileImageUrl);
      }
      if (user.profileNick) {
        setCustomNick(user.profileNick);
      }
    }

    // Não duplicar getProfile() quando já estamos em /account (o bundle /account popula o cache)
    if (!hasSsrMeta && !cachedMeta && !isOnAccountRoute) {
      void fetchProfileMetaOnce(user.id, () => getProfile())
        .then((data) => {
          if (!active || !data) return;
          if (data.image) {
            setCustomAvatar(data.image);
            setImgError(false);
          }
          if (data.nick) setCustomNick(data.nick);
        })
        .catch(() => {});
    }

    const handleProfileUpdated = (event: Event) => {
      const customEvent = event as CustomEvent<{ image?: string | null; nick?: string }>;
      const prev = getCachedProfileMeta(user.id) ?? {
        image: customAvatar,
        nick: customNick,
      };
      const nextImage =
        customEvent.detail?.image !== undefined ? customEvent.detail.image : prev.image;
      const nextNick =
        customEvent.detail?.nick !== undefined ? customEvent.detail.nick : prev.nick;
      setCachedProfileMeta(user.id, { image: nextImage ?? null, nick: nextNick ?? null });
      if (customEvent.detail?.image !== undefined) {
        setCustomAvatar(customEvent.detail.image);
        setImgError(false);
      }
      if (customEvent.detail?.nick) {
        setCustomNick(customEvent.detail.nick);
      }
    };

    window.addEventListener("hikari:profile-updated", handleProfileUpdated);
    return () => {
      active = false;
      window.removeEventListener("hikari:profile-updated", handleProfileUpdated);
    };
  }, [user.id, user.profileNick, user.profileImageUrl, isOnAccountRoute]);

  // Fecha ao clicar fora ou pressionar Escape
  useEffect(() => {
    if (!open) return;

    const handleMouseDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const avatarSrc = !imgError ? customAvatar || user.profileImageUrl || null : null;

  useEffect(() => {
    setImgError(false);
  }, [customAvatar, user.profileImageUrl]);

  const displayName = user.displayName || customNick || "Membro";
  const initial = (user.displayName || customNick || user.primaryEmail || "U")
    .trim()
    .charAt(0)
    .toUpperCase();

  const isProfileActive = pathname.startsWith("/account") || pathname.startsWith("/profile");

  const handleLogout = async () => {
    if (isLoggingOut) return;
    try {
      setIsLoggingOut(true);
      await signOut();
    } catch (err: unknown) {
      setIsLoggingOut(false);
      const msg =
        err instanceof Error
          ? err.message
          : "Não foi possível encerrar a sessão. Tente novamente.";
      toast.error(msg);
    }
  };

  return (
    <div ref={menuRef} className="relative inline-block shrink-0 text-left">
      {/* Botão de Perfil: Avatar Circular Premium com Halo Ametista */}
      <button
        ref={buttonRef}
        type="button"
        onClick={handleToggle}
        className={cn(
          "group relative flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full select-none cursor-pointer",
          "motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-95 motion-reduce:transition-none motion-reduce:transform-none",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
          open
            ? "ring-2 ring-[#c084fc] shadow-[0_0_20px_rgba(192,132,252,0.45)]"
            : "ring-1 ring-purple-500/30",
        )}
        aria-label="Menu de perfil do usuário"
        aria-expanded={open}
        aria-haspopup="menu"
      >
        {!open && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-purple-400/60 shadow-[0_0_16px_rgba(168,85,247,0.25)] opacity-0 motion-safe:transition-opacity motion-safe:duration-200 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-reduce:transition-none"
          />
        )}
        {avatarSrc ? (
          <img
            src={avatarSrc}
            alt={displayName}
            width={40}
            height={40}
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setImgError(true)}
            className="size-full rounded-full object-cover object-center motion-safe:transition-transform motion-safe:duration-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-105 motion-reduce:transition-none motion-reduce:transform-none"
          />
        ) : (
          <div className="flex size-full items-center justify-center rounded-full bg-gradient-to-br from-[#261b45] to-[#120f24] text-xs sm:text-sm font-bold text-[#c084fc] shadow-inner ring-1 ring-purple-400/30">
            {initial}
          </div>
        )}
      </button>

      {/* Menu Suspenso Reformulado — Dark Obsidian & Amethyst */}
      {dropdown.mounted && (
        <div
          role="menu"
          aria-label="Opções do perfil"
          style={coords ? { top: `${coords.top}px`, right: `${coords.right}px` } : undefined}
          className={cn(
            "fixed w-52 sm:w-60 origin-top-right overflow-hidden rounded-2xl border border-purple-500/25 bg-[#0b0914]/98 p-1.5 sm:p-2 shadow-[0_20px_60px_rgba(0,0,0,0.85)] backdrop-blur-2xl z-50 font-sans touch-none",
            "motion-safe:transition-[opacity,transform] motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
            dropdown.visible
              ? "opacity-100 translate-y-0 scale-100"
              : "opacity-0 -translate-y-2 scale-[0.95]",
            dropdown.closing && "pointer-events-none",
          )}
        >
          {/* Linha de acento violeta elegante no topo */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-purple-400/60 to-transparent"
          />

          {/* Cabeçalho do Card com Identificação do Usuário */}
          <div className="mb-1.5 flex items-center gap-2.5 border-b border-white/[0.08] px-2.5 py-2 bg-white/[0.02] rounded-xl">
            {avatarSrc ? (
              <img
                src={avatarSrc}
                alt=""
                width={32}
                height={32}
                decoding="async"
                referrerPolicy="no-referrer"
                onError={() => setImgError(true)}
                className="size-8 shrink-0 rounded-full object-cover object-center ring-2 ring-purple-500/40 shadow-md"
              />
            ) : (
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#261b45] to-[#120f24] text-xs font-bold text-[#c084fc] ring-2 ring-purple-500/40 shadow-inner">
                {initial}
              </div>
            )}
            <div className="min-w-0 flex-1">
              {isPererinhaUser(user.id) ? (
                <div className="flex items-center min-w-0">
                  <PererinhaIdentity size="sm" animated className="max-w-full" />
                </div>
              ) : (
                <p className="truncate text-xs sm:text-[13px] font-bold leading-tight tracking-tight text-white">
                  {displayName}
                </p>
              )}
              {user.primaryEmail && (
                <p className="mt-0.5 truncate text-[10px] sm:text-[11px] leading-snug text-purple-300/80 font-medium">
                  {user.primaryEmail}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-0.5 sm:space-y-1">
            {/* 1. Meu Perfil */}
            <Link
              to="/account"
              preload={false}
              role="menuitem"
              onClick={() => setOpen(false)}
              className={cn(
                "group flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs sm:text-[13px] font-medium",
                "motion-safe:transition-[background-color,color,transform,box-shadow] motion-safe:duration-150 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
                isProfileActive
                  ? "bg-purple-500/20 text-purple-100 font-semibold ring-1 ring-purple-400/35 shadow-[0_0_12px_rgba(168,85,247,0.2)]"
                  : "text-zinc-200 hover:bg-white/[0.08] hover:text-white",
              )}
            >
              <div className="flex size-6 sm:size-7 items-center justify-center rounded-lg bg-purple-500/15 text-purple-300 group-hover:bg-purple-500/25 group-hover:text-purple-200 transition-colors">
                <User className="size-3.5 sm:size-4" />
              </div>
              <span className="truncate">Meu Perfil</span>
            </Link>

            {/* 2. Painel Admin (quando autorizado) */}
            {user.primaryEmail && isHikariAdmin(user.primaryEmail) && (
              <Link
                to="/admin"
                preload={false}
                role="menuitem"
                onClick={() => setOpen(false)}
                className={cn(
                  "group flex items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs sm:text-[13px] font-medium text-amber-300/90",
                  "hover:bg-amber-500/12 hover:text-amber-200",
                  "motion-safe:transition-[background-color,color,transform] motion-safe:duration-150 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
                )}
              >
                <div className="flex size-6 sm:size-7 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400 group-hover:bg-amber-500/25 group-hover:text-amber-300 transition-colors">
                  <ShieldCheck className="size-3.5 sm:size-4" />
                </div>
                <span className="truncate">Painel Admin</span>
              </Link>
            )}

            {/* Separador sutil */}
            <div aria-hidden="true" className="my-1 h-px bg-white/[0.07]" />

            {/* 3. Sair (Logout) */}
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleLogout()}
              disabled={isLoggingOut}
              className={cn(
                "group flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs sm:text-[13px] font-medium text-rose-300/90",
                "hover:bg-rose-500/12 hover:text-rose-200 cursor-pointer disabled:opacity-50",
                "motion-safe:transition-[background-color,color,transform] motion-safe:duration-150 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
              )}
            >
              <div className="flex size-6 sm:size-7 items-center justify-center rounded-lg bg-rose-500/15 text-rose-400 group-hover:bg-rose-500/25 group-hover:text-rose-300 transition-colors">
                {isLoggingOut ? (
                  <Loader2 className="size-3.5 sm:size-4 animate-spin text-rose-400" />
                ) : (
                  <LogOut className="size-3.5 sm:size-4" />
                )}
              </div>
              <span className="truncate">Sair</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
