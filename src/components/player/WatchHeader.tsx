/* eslint-disable react-hooks/set-state-in-effect, react-hooks/preserve-manual-memoization */
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link } from "@tanstack/react-router";
import {
  Bell,
  CheckCheck,
  Loader2,
  Search,
  X,
} from "lucide-react";

import { Logo } from "@/components/logo";
import { ProfileDropdownMenu } from "@/components/profile/ProfileDropdownMenu";
import {
  VisitorDropdownMenu,
  prefetchLoginMenu,
} from "@/components/profile/VisitorDropdownMenu";
import type { NotificationItem } from "@/components/notifications/notification-item-card";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { getBearerToken } from "@/lib/auth/client";
import {
  emitNotificationsSummary,
  invalidateNotificationsSync,
  subscribeNotificationsSummary,
} from "@/lib/notifications-client-sync";
import { isScrollLocked } from "@/lib/scroll-lock";
import { useHikariStore } from "@/lib/store";
import { cn } from "@/lib/utils";

let searchModalModulePromise: Promise<
  typeof import("@/components/search/SearchModal")
> | null = null;
function prefetchSearchModal() {
  if (!searchModalModulePromise) {
    searchModalModulePromise = import("@/components/search/SearchModal");
  }
  return searchModalModulePromise;
}

const LazySearchModal = lazy(() =>
  prefetchSearchModal().then((mod) => ({ default: mod.SearchModal })),
);

const LazyLoginMenu = lazy(() =>
  prefetchLoginMenu().then((mod) => ({ default: mod.LoginMenu })),
);

const LazyNotificationItemCard = lazy(() =>
  import("@/components/notifications/notification-item-card").then((mod) => ({
    default: mod.NotificationItemCard,
  })),
);

function useNotificationPanelPresence(open: boolean, exitMs = 170) {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setMounted(false);
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  return {
    mounted: open || mounted,
    visible: open,
    closing: !open && mounted,
  };
}

const PANEL_BATCH_SIZE = 10;

export const WatchHeader = memo(function WatchHeader() {
  const { user, isPending: authPending } = useCurrentUserState();
  const localAnimes = useHikariStore((s) => s.animes);

  const headerRef = useRef<HTMLElement>(null);
  const isScrolledRef = useRef(false);
  const showHeaderRef = useRef(true);
  const isScrollingRef = useRef(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [visitorMenuOpen, setVisitorMenuOpen] = useState(false);

  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginModalMode, setLoginModalMode] =
    useState<"login" | "register">("login");

  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [_notificationsHasMore, setNotificationsHasMore] = useState(false);
  const notificationsNextOffsetRef = useRef(0);
  const hasLoadedNotificationsRef = useRef(false);

  const notificationsPanel = useNotificationPanelPresence(notificationsOpen, 170);

  const keepVisible =
    searchOpen ||
    notificationsOpen ||
    notificationsPanel.mounted ||
    profileMenuOpen ||
    visitorMenuOpen;

  const handleOpenLogin = useCallback(
    (mode: "login" | "register" = "login") => {
      setLoginModalMode(mode);
      setLoginModalOpen(true);
    },
    [],
  );

  // Subscribe to real-time notifications summary
  useEffect(() => {
    if (!user?.id) {
      setUnreadCount(0);
      return;
    }
    return subscribeNotificationsSummary((summary) => {
      if (summary.userId === user.id) {
        setUnreadCount(summary.unreadCount);
      }
    });
  }, [user?.id]);

  // Global Ctrl+K shortcut for search
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        void prefetchSearchModal();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, []);

  // Escape key closes notifications
  useEffect(() => {
    if (!notificationsOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setNotificationsOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [notificationsOpen]);

  // Header scroll behavior (transparent at top, smooth hide on scroll down, reveal on scroll up)
  useEffect(() => {
    let lastScrollY = window.scrollY;
    let rafId: number | null = null;
    let scrollIdleTimer: ReturnType<typeof setTimeout> | null = null;

    const commitHeaderDataset = (nextScrolled: boolean, nextShow: boolean) => {
      const el = headerRef.current;
      if (isScrolledRef.current !== nextScrolled) {
        isScrolledRef.current = nextScrolled;
        if (el) {
          el.dataset.scrolled = nextScrolled ? "true" : "false";
        }
      }
      if (showHeaderRef.current !== nextShow) {
        showHeaderRef.current = nextShow;
        if (el) {
          el.dataset.hidden = nextShow ? "false" : "true";
        }
      }
    };

    const setScrollingActive = (active: boolean) => {
      if (isScrollingRef.current === active) return;
      isScrollingRef.current = active;
      const el = headerRef.current;
      if (el) {
        el.dataset.scrolling = active ? "true" : "false";
      }
    };

    const evaluateScroll = () => {
      rafId = null;
      if (isScrollLocked()) {
        if (keepVisible && !showHeaderRef.current) {
          commitHeaderDataset(isScrolledRef.current, true);
        }
        return;
      }

      const currentScrollY = window.scrollY;

      if (keepVisible) {
        commitHeaderDataset(currentScrollY > 20, true);
        lastScrollY = currentScrollY;
        return;
      }

      let nextShow = showHeaderRef.current;
      const scrollDelta = currentScrollY - lastScrollY;

      if (currentScrollY <= 40) {
        nextShow = true;
      } else if (scrollDelta > 12 && currentScrollY > 60) {
        nextShow = false;
      } else if (scrollDelta < -12) {
        nextShow = true;
      }

      let nextScrolled = currentScrollY > 70;
      if (!nextShow) {
        nextScrolled = false;
      }

      commitHeaderDataset(nextScrolled, nextShow);
      lastScrollY = currentScrollY;
    };

    const handleScroll = () => {
      setScrollingActive(true);
      if (scrollIdleTimer !== null) {
        clearTimeout(scrollIdleTimer);
      }
      scrollIdleTimer = setTimeout(() => {
        scrollIdleTimer = null;
        setScrollingActive(false);
      }, 160);

      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(evaluateScroll);
    };

    evaluateScroll();
    window.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", handleScroll);
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (scrollIdleTimer !== null) clearTimeout(scrollIdleTimer);
      setScrollingActive(false);
    };
  }, [keepVisible]);

  // Notifications loader
  const loadNotificationsBatch = useCallback(async (isInitial = true) => {
    if (!user?.id) return;
    const offset = isInitial ? 0 : notificationsNextOffsetRef.current;
    if (isInitial) {
      setNotificationsLoading(true);
    }
    try {
      const bearer = getBearerToken();
      const response = await fetch(
        `/api/notifications?limit=${PANEL_BATCH_SIZE}&offset=${offset}`,
        {
          method: "GET",
          credentials: "include",
          headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
        },
      );
      if (!response.ok) return;

      const data = (await response.json()) as {
        notifications?: NotificationItem[];
        unreadCount?: number;
        hasMore?: boolean;
        nextOffset?: number;
      };

      const items = data.notifications ?? [];
      setNotifications((prev) => (isInitial ? items : [...prev, ...items]));
      if (typeof data.unreadCount === "number") {
        setUnreadCount(data.unreadCount);
      }
      setNotificationsHasMore(Boolean(data.hasMore));
      notificationsNextOffsetRef.current =
        typeof data.nextOffset === "number"
          ? data.nextOffset
          : offset + items.length;
      hasLoadedNotificationsRef.current = true;
    } catch {
      // Ignora erro de rede temporário
    } finally {
      if (isInitial) {
        setNotificationsLoading(false);
      }
    }
  }, [user?.id]);

  const handleNotificationsClick = () => {
    if (!user?.id) {
      handleOpenLogin("login");
      return;
    }
    if (notificationsOpen) {
      setNotificationsOpen(false);
    } else {
      setNotificationsOpen(true);
      if (!hasLoadedNotificationsRef.current) {
        void loadNotificationsBatch(true);
      }
    }
  };

  const handleNotificationMarkAsRead = useCallback(
    async (id: string) => {
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read: true } : n)),
      );
      setUnreadCount((c) => Math.max(0, c - 1));
      try {
        const bearer = getBearerToken();
        await fetch("/api/notifications", {
          method: "PATCH",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify({ ids: [id] }),
        });
        invalidateNotificationsSync();
        if (user?.id) {
          emitNotificationsSummary({
            userId: user.id,
            unreadCount: Math.max(0, unreadCount - 1),
          });
        }
      } catch {
        // Falha não-bloqueante
      }
    },
    [user?.id, unreadCount],
  );

  const handleNotificationDelete = useCallback(
    async (id: string) => {
      setNotifications((prev) => prev.filter((n) => n.id !== id));
      try {
        const bearer = getBearerToken();
        await fetch("/api/notifications", {
          method: "DELETE",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify({ id }),
        });
      } catch {
        // Falha não-bloqueante
      }
    },
    [],
  );

  const markAllNotificationsAsReadAction = useCallback(async () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    setUnreadCount(0);
    try {
      const bearer = getBearerToken();
      await fetch("/api/notifications", {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ all: true }),
      });
      invalidateNotificationsSync();
      if (user?.id) {
        emitNotificationsSummary({
          userId: user.id,
          unreadCount: 0,
        });
      }
    } catch {
      // Falha não-bloqueante
    }
  }, [user?.id]);

  return (
    <>
      <header
        ref={headerRef}
        data-scrolled="false"
        data-hidden="false"
        data-scrolling="false"
        className={cn(
          "group/header sticky top-0 z-40 transition-transform duration-150 ease-out",
          "data-[scrolling=true]:will-change-transform",
          "data-[hidden=false]:translate-y-0 data-[hidden=false]:pointer-events-auto",
          "data-[hidden=true]:-translate-y-full data-[hidden=true]:pointer-events-none",
          "border-b data-[scrolled=false]:border-transparent data-[scrolled=false]:bg-transparent data-[scrolled=true]:border-purple-500/15 data-[scrolled=true]:bg-black/75 md:data-[scrolled=true]:bg-black/60 md:data-[scrolled=true]:backdrop-blur-md data-[scrolled=true]:shadow-[0_4px_24px_rgba(0,0,0,0.6)]",
        )}
      >
        {/* Degradê sutil de proteção para contraste no topo do banner (idêntico à Home) */}
        <div
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/80 via-black/35 to-transparent transition-opacity duration-150 -z-10 opacity-100 group-data-[scrolled=true]/header:opacity-0"
          aria-hidden="true"
        />

        <div className="relative mx-auto flex h-16 max-w-6xl items-center justify-between gap-1.5 min-[380px]:gap-3 px-3 min-[380px]:px-4 sm:h-[78px] md:h-[84px] lg:h-[90px] sm:px-6">
          {/* LADO ESQUERDO: Vazio, sem menu e sem botão */}
          <div className="flex min-w-0 shrink-0 items-center w-9 sm:w-10" aria-hidden="true" />

          {/* CENTRO: LOGO OFICIAL HIKARI COM ELIZABETH (EXATAMENTE CENTRALIZADO) */}
          <div className="pointer-events-none absolute inset-y-0 left-1/2 flex -translate-x-1/2 items-center justify-center">
            <div className="pointer-events-auto flex shrink-0 items-center">
              <Logo size="lg" fetchPriority="high" />
            </div>
          </div>

          {/* LADO DIREITO: Ícones de pesquisa, notificações e perfil na mesma linha */}
          <div className="flex shrink-0 items-center gap-1 min-[380px]:gap-1.5 sm:gap-2">
            {/* 1. BUSCA */}
            <button
              type="button"
              onClick={() => setSearchOpen((value) => !value)}
              onFocus={() => void prefetchSearchModal()}
              onPointerDown={(e) => {
                if (e.button === 0) void prefetchSearchModal();
              }}
              className={cn(
                "group relative flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white cursor-pointer select-none",
                "motion-safe:transition-[transform,background-color,color] motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-95 motion-reduce:transition-none motion-reduce:transform-none",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                searchOpen
                  ? "bg-purple-500/20 text-white ring-2 ring-[#c084fc] shadow-[0_0_20px_rgba(192,132,252,0.4)]"
                  : "bg-white/[0.04] ring-1 ring-purple-500/30 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.08]",
              )}
              aria-label="Buscar"
              title="Buscar (Ctrl+K)"
              aria-expanded={searchOpen}
            >
              {!searchOpen && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-purple-400/60 shadow-[0_0_16px_rgba(168,85,247,0.25)] opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-safe:transition-opacity motion-safe:duration-200 motion-reduce:transition-none"
                />
              )}
              <Search className="size-4 sm:size-4.5 text-purple-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-white transition-colors motion-reduce:transition-none" />
            </button>

            {/* 2. NOTIFICAÇÕES */}
            <button
              type="button"
              onClick={handleNotificationsClick}
              className={cn(
                "group relative flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white cursor-pointer select-none",
                "motion-safe:transition-[transform,background-color,color] motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-safe:active:scale-95 motion-reduce:transition-none motion-reduce:transform-none",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                notificationsOpen
                  ? "bg-purple-500/20 text-white ring-2 ring-[#c084fc] shadow-[0_0_20px_rgba(192,132,252,0.4)]"
                  : "bg-white/[0.04] ring-1 ring-purple-500/30 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.08]",
              )}
              aria-label="Notificações"
              aria-expanded={notificationsOpen}
            >
              {!notificationsOpen && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-purple-400/60 shadow-[0_0_16px_rgba(168,85,247,0.25)] opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover:opacity-100 motion-safe:transition-opacity motion-safe:duration-200 motion-reduce:transition-none"
                />
              )}
              <Bell className="size-4 sm:size-4.5 text-purple-300 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-white transition-colors motion-reduce:transition-none" />

              {unreadCount > 0 && (
                <span className="absolute -right-0.5 -top-0.5 flex min-w-4 h-4 sm:min-w-5 sm:h-5 items-center justify-center rounded-full bg-gradient-to-r from-purple-600 to-rose-600 px-1 text-[9px] sm:text-[10px] font-bold leading-none text-white ring-2 ring-[#08070d] shadow-md tabular-nums animate-pulse">
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              )}
            </button>

            {/* 3. PERFIL (AUTENTICADO, PENDENTE OU VISITANTE) */}
            {user ? (
              <ProfileDropdownMenu
                key={user.id}
                user={user}
                onOpenChange={setProfileMenuOpen}
              />
            ) : authPending ? (
              <div
                className="flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full bg-white/[0.04] ring-1 ring-purple-500/30 animate-pulse"
                aria-hidden="true"
              />
            ) : (
              <VisitorDropdownMenu
                onOpenLogin={handleOpenLogin}
                onOpenChange={setVisitorMenuOpen}
              />
            )}
          </div>
        </div>
      </header>

      {/* PAINEL DE BUSCA (MODAL) */}
      {searchOpen && (
        <Suspense fallback={null}>
          <LazySearchModal
            isOpen={searchOpen}
            onClose={() => setSearchOpen(false)}
          />
        </Suspense>
      )}

      {/* PAINEL FLUTUANTE DE NOTIFICAÇÕES */}
      {notificationsPanel.mounted && (
        <>
          <div
            className={cn(
              "fixed inset-0 z-40 bg-transparent",
              notificationsPanel.closing && "pointer-events-none",
            )}
            onClick={() => setNotificationsOpen(false)}
            aria-hidden="true"
          />

          <div
            role="dialog"
            aria-label="Painel de notificações"
            className={cn(
              "fixed right-3 sm:right-6 top-16 sm:top-[78px] md:top-[84px] lg:top-[90px] z-50 flex w-[calc(100vw-1.5rem)] sm:w-[420px] max-w-[430px] origin-top-right flex-col overflow-hidden rounded-2xl border border-purple-500/25 bg-[#0a0815]/98 shadow-[0_24px_70px_rgba(0,0,0,0.85)] backdrop-blur-2xl",
              "motion-safe:transition-[opacity,transform] motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
              notificationsPanel.visible
                ? "opacity-100 translate-y-0 scale-100"
                : "opacity-0 -translate-y-2 scale-[0.95]",
              notificationsPanel.closing && "pointer-events-none",
            )}
          >
            {/* LINHA DE ACENTO VIOLETA */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-purple-400/70 to-transparent"
            />

            {/* CABEÇALHO DO PAINEL */}
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-white/[0.08] bg-white/[0.02] px-3.5 py-2.5">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-purple-500/20 to-purple-900/15 border border-purple-500/30 text-purple-300 shadow-[0_0_10px_rgba(168,85,247,0.2)]">
                  <Bell className="size-4" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[13px] font-bold tracking-tight text-white">
                      Notificações
                    </h2>
                    {unreadCount > 0 && (
                      <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-purple-500/25 border border-purple-400/40 text-purple-200 shadow-sm tabular-nums">
                        {unreadCount} {unreadCount === 1 ? "nova" : "novas"}
                      </span>
                    )}
                  </div>
                  <p className="text-[10.5px] text-zinc-400 truncate">
                    Atividades e interações da sua conta
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={markAllNotificationsAsReadAction}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-purple-500/30 bg-purple-500/15 px-2 text-[11px] font-semibold text-purple-200 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white transition-[background-color,color,transform] duration-150 active:scale-95 motion-reduce:transition-none motion-reduce:transform-none cursor-pointer shadow-sm whitespace-nowrap"
                    title="Marcar todas como lidas"
                  >
                    <CheckCheck className="size-3" />
                    <span>Marcar lidas</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setNotificationsOpen(false)}
                  className="flex size-7 items-center justify-center rounded-md border border-white/5 bg-white/[0.04] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.08] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white transition-colors motion-reduce:transition-none cursor-pointer"
                  aria-label="Fechar notificações"
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>

            {/* CORPO DO PAINEL */}
            {notificationsLoading ? (
              <div className="flex min-h-40 flex-1 items-center justify-center px-4 py-8 text-center">
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="size-5 animate-spin text-purple-400" />
                  <p className="text-xs font-medium text-zinc-400">
                    Carregando notificações...
                  </p>
                </div>
              </div>
            ) : notifications.length === 0 ? (
              <div className="flex min-h-40 flex-1 items-center justify-center px-4 py-8 text-center">
                <div className="max-w-[240px]">
                  <div className="mx-auto mb-2.5 flex size-11 items-center justify-center rounded-2xl border border-purple-500/25 bg-gradient-to-br from-purple-500/15 to-purple-900/10 text-purple-300 shadow-[0_0_16px_rgba(168,85,247,0.15)]">
                    <Bell className="size-5" />
                  </div>
                  <p className="text-xs font-bold text-white">Nenhuma notificação</p>
                  <p className="mt-1 text-[11px] text-zinc-400 leading-relaxed">
                    Novos seguidores, comentários e curtidas aparecerão aqui.
                  </p>
                </div>
              </div>
            ) : (
              <div className="max-h-[min(480px,calc(100dvh-8rem))] min-h-0 flex-1 overflow-y-auto overscroll-contain custom-scrollbar divide-y divide-white/[0.04]">
                <Suspense fallback={null}>
                  {notifications.map((n) => (
                    <LazyNotificationItemCard
                      key={n.id}
                      notification={n}
                      localAnimes={localAnimes}
                      compact
                      onMarkAsRead={handleNotificationMarkAsRead}
                      onDelete={handleNotificationDelete}
                      onNavigate={() => setNotificationsOpen(false)}
                    />
                  ))}
                </Suspense>
              </div>
            )}

            {/* RODAPÉ DO PAINEL COM LINK PARA TODAS AS NOTIFICAÇÕES */}
            <div className="border-t border-white/[0.08] bg-white/[0.02] p-2 text-center">
              <Link
                to="/notifications"
                onClick={() => setNotificationsOpen(false)}
                className="text-xs font-medium text-purple-300 hover:text-white transition-colors"
              >
                Ver todas as notificações
              </Link>
            </div>
          </div>
        </>
      )}

      {/* MODAL DE AUTENTICAÇÃO COM COLAGEM DE ANIMES */}
      {loginModalOpen && (
        <Suspense fallback={null}>
          <LazyLoginMenu
            isOpen={loginModalOpen}
            onClose={() => setLoginModalOpen(false)}
            isModal={true}
            initialMode={loginModalMode}
          />
        </Suspense>
      )}
    </>
  );
});
