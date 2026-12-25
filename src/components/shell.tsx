import {
  Link,
  Outlet,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";

import {
  Bell,
  Calendar,
  CalendarDays,
  CheckCheck,
  CircleUserRound,
  House,
  Loader2,
  LogIn,
  Menu,
  MessageSquare,
  Search,
  Settings2,
  Tags,
  UserPlus,
  Wrench,
  X,
} from "lucide-react";
import { Logo } from "@/components/logo";
import { GlobalNavigationTransitionOverlay } from "@/components/GlobalNavigationTransition";
import { GlobalNoticeBanner } from "@/components/GlobalNoticeBanner";
import {
  navigationTransitionController,
  useNavigationTransitionState,
} from "@/lib/navigation-transition";
import { resolveMaintenanceViewMode } from "@/lib/settings/maintenance-guard";
import { usePublicSettings } from "@/lib/settings/use-public-settings";
import { ProfileSaveNotification } from "@/components/profile/ProfileSaveNotification";
import { ProfileDropdownMenu } from "@/components/profile/ProfileDropdownMenu";
import type { NotificationItem } from "@/components/notifications/notification-item-card";
import { isHikariAdmin } from "@/lib/auth/admin";
import { getBearerToken } from "@/lib/auth/client";
import { useAdminAccess } from "@/lib/auth/use-admin-access";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { setKnownViewerId } from "@/lib/profile-client-cache";
import { useHikariStore } from "@/lib/store";
import {
  cn,
  currentAnimeSeason,
} from "@/lib/utils";
import {
  getNavigationScrollLockPhase,
  isScrollLocked,
  useDropdownScrollLock,
  useScrollLock,
} from "@/lib/scroll-lock";
import {
  setShellUiReady,
  useNotificationsPresentationReady,
} from "@/lib/presentation-sync";
import {
  emitNotificationsSummary,
  fetchNotificationsSingleflight,
  invalidateNotificationsSync,
  isDocumentHidden,
  isNotificationsPageMounted,
  markNotificationSyncActivity,
  NOTIFICATION_POLL_INTERVAL_MS,
  setActiveNotificationsSyncUser,
  shouldSkipFocusNotificationSync,
  subscribeNotificationsSummary,
} from "@/lib/notifications-client-sync";
import {
  getAdaptiveChallengeState,
  recheckVisitorTrustIfExpired,
  subscribeAdaptiveChallenge,
} from "@/lib/security/adaptive-challenge-client";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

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

let loginMenuModulePromise: Promise<
  typeof import("@/components/LoginMenu")
> | null = null;
function prefetchLoginMenu() {
  if (!loginMenuModulePromise) {
    loginMenuModulePromise = import("@/components/LoginMenu");
    void import("@/lib/auth/auth-collage").then((mod) => {
      mod.warmAuthCollageImages();
    });
  }
  return loginMenuModulePromise;
}

const LazyLoginMenu = lazy(() =>
  prefetchLoginMenu().then((mod) => ({ default: mod.LoginMenu })),
);



const LazyNotificationItemCard = lazy(() =>
  import("@/components/notifications/notification-item-card").then((mod) => ({
    default: mod.NotificationItemCard,
  })),
);

const LazyAdaptiveChallengeModal = lazy(() =>
  import("@/components/security/AdaptiveChallengeModal").then((mod) => ({
    default: mod.AdaptiveChallengeModal,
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

function useDrawerPresence(open: boolean, exitMs = 200) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      const frameId = window.requestAnimationFrame(() => {
        setVisible(true);
      });
      return () => {
        window.cancelAnimationFrame(frameId);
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
  };
}

const PANEL_BATCH_SIZE = 10;

function dedupeNotificationItems(list: NotificationItem[]): NotificationItem[] {
  const seenIds = new Set<string>();
  const seenGroupedFollowerIds = new Set<string>();
  const result: NotificationItem[] = [];

  for (const item of list) {
    if (!item?.id || seenIds.has(item.id)) continue;

    if (item.type === "grouped_followers" && Array.isArray(item.groupedIds)) {
      for (const gid of item.groupedIds) {
        seenGroupedFollowerIds.add(gid);
      }
    } else if (item.type === "new_follower" && seenGroupedFollowerIds.has(item.id)) {
      continue;
    }

    seenIds.add(item.id);
    result.push(item);
  }

  return result;
}

const ShellMain = memo(function ShellMain({
  isBannerPage,
}: {
  isBannerPage: boolean;
}) {
  return (
    <main
      className={cn(
        "mx-auto w-full max-w-6xl px-4 pb-5 sm:px-6 sm:pb-8 flex-1 min-h-[calc(100dvh-5rem)]",
        isBannerPage && "-mt-16 sm:-mt-[78px] md:-mt-[84px] lg:-mt-[90px]",
      )}
    >
      <Outlet />
    </main>
  );
});

const ShellHeaderWrapper = memo(function ShellHeaderWrapper({
  pathname,
  isBannerPage,
  keepVisible,
  children,
}: {
  pathname: string;
  isBannerPage: boolean;
  keepVisible: boolean;
  children: React.ReactNode;
}) {
  const headerRef = useRef<HTMLElement>(null);
  const isScrolledRef = useRef(false);
  const showHeaderRef = useRef(true);
  const isScrollingRef = useRef(false);

  // Mantém o cabeçalho imediatamente visível e alinhado antes da pintura ao navegar
  useIsomorphicLayoutEffect(() => {
    const nextScrolled = window.scrollY > (isBannerPage ? 70 : 20);
    showHeaderRef.current = true;
    isScrolledRef.current = nextScrolled;
    isScrollingRef.current = false;
    const el = headerRef.current;
    if (el) {
      el.dataset.hidden = "false";
      el.dataset.scrolled = nextScrolled ? "true" : "false";
      el.dataset.scrolling = "false";
    }
  }, [pathname, isBannerPage]);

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
      const navPhase = getNavigationScrollLockPhase();
      if (navPhase === "covering") {
        // Durante a cortina opaca, sincroniza o estado do cabeçalho com o ScrollRestoration
        const settledY = window.scrollY;
        const nextScrolled = settledY > (isBannerPage ? 70 : 20);
        commitHeaderDataset(nextScrolled, true);
        lastScrollY = settledY;
        return;
      }

      if (navPhase !== "idle" || isScrollLocked()) {
        if (keepVisible && !showHeaderRef.current && navPhase === "idle") {
          commitHeaderDataset(isScrolledRef.current, true);
        }
        return;
      }

      const currentScrollY = window.scrollY;

      // Se qualquer painel/menu/busca estiver aberto, mantém o cabeçalho visível
      if (keepVisible) {
        commitHeaderDataset(currentScrollY > 20, true);
        lastScrollY = currentScrollY;
        return;
      }

      let nextShow = showHeaderRef.current;
      const scrollDelta = currentScrollY - lastScrollY;

      // 1. No topo da página (<= 40px no banner, <= 20px sem banner), exibir o cabeçalho normalmente
      const topThreshold = isBannerPage ? 40 : 20;
      if (currentScrollY <= topThreshold) {
        nextShow = true;
      } else if (scrollDelta > 12 && currentScrollY > 60) {
        // 2. Quando o usuário rolar para baixo com intenção clara, ocultar o cabeçalho
        nextShow = false;
      } else if (scrollDelta < -12) {
        // 3. Ao rolar para cima com intenção clara, mostrar novamente o cabeçalho
        nextShow = true;
      }

      // No banner, evita acionar backdrop-blur/fundo escuro transitório enquanto perto do topo
      let nextScrolled = currentScrollY > (isBannerPage ? 70 : 20);
      if (isBannerPage && !nextShow) {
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
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      if (scrollIdleTimer !== null) {
        clearTimeout(scrollIdleTimer);
      }
      setScrollingActive(false);
    };
  }, [keepVisible, isBannerPage]);

  return (
    <header
      ref={headerRef}
      data-r6="1"
      data-r7="1"
      data-scrolled="false"
      data-hidden="false"
      data-scrolling="false"
      className={cn(
        "group/header sticky top-0 z-40 transition-transform duration-150 ease-out",
        "data-[scrolling=true]:will-change-transform",
        "data-[hidden=false]:translate-y-0 data-[hidden=false]:pointer-events-auto",
        "data-[hidden=true]:-translate-y-full data-[hidden=true]:pointer-events-none",
        isBannerPage
          ? "border-b data-[scrolled=false]:border-transparent data-[scrolled=false]:bg-transparent data-[scrolled=true]:border-purple-500/15 data-[scrolled=true]:bg-black/75 md:data-[scrolled=true]:bg-black/60 md:data-[scrolled=true]:backdrop-blur-md data-[scrolled=true]:shadow-[0_4px_24px_rgba(0,0,0,0.6)]"
          : "border-b data-[scrolled=false]:border-border data-[scrolled=true]:border-purple-500/15 data-[scrolled=true]:shadow-[0_4px_24px_rgba(0,0,0,0.6)] bg-bg/95 md:bg-bg/85 md:backdrop-blur-md",
      )}
    >
      {/* Degradê sutil de proteção para contraste no topo do banner */}
      {isBannerPage && (
        <div
          className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/80 via-black/35 to-transparent transition-opacity duration-150 -z-10 opacity-100 group-data-[scrolled=true]/header:opacity-0"
          aria-hidden="true"
        />
      )}
      {children}
    </header>
  );
});

const ShellDesktopNav = memo(function ShellDesktopNav({
  pathname,
  calendarEnabled,
}: {
  pathname: string;
  calendarEnabled: boolean;
}) {
  const router = useRouter();
  const lastPreloadAtRef = useRef<Record<string, number>>({});

  const triggerRoutePreload = useCallback((to: "/" | "/calendar") => {
    const now = Date.now();
    const last = lastPreloadAtRef.current[to] ?? 0;
    if (now - last < 500) return;
    lastPreloadAtRef.current[to] = now;
    void router.preloadRoute({ to }).catch(() => {});
  }, [router]);

  const isHome = pathname === "/";
  const isCalendar = pathname.startsWith("/calendar");

  return (
    <nav className="hidden md:flex items-center gap-1" aria-label="Navegação principal">
      {/* Início */}
      <Link
        to="/"
        preload={false}
        onFocus={() => {
          if (!isHome) triggerRoutePreload("/");
        }}
        onPointerDown={(e) => {
          if (e.button === 0 && !isHome) triggerRoutePreload("/");
        }}
        className={cn(
          "flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]",
          isHome
            ? "bg-[#a855f7]/15 text-[#c084fc] font-semibold shadow-[inset_0_0_0_1px_rgba(168,85,247,0.3)]"
            : "text-muted [@media(hover:hover)_and_(pointer:fine)]:hover:bg-elevated/70 [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg",
        )}
      >
        <House className="size-4" />
        <span>Início</span>
      </Link>

      {/* Calendário */}
      {calendarEnabled && (
        <Link
          to="/calendar"
          preload={false}
          onFocus={() => {
            if (!isCalendar) triggerRoutePreload("/calendar");
          }}
          onPointerDown={(e) => {
            if (e.button === 0 && !isCalendar) triggerRoutePreload("/calendar");
          }}
          className={cn(
            "flex items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-medium transition-colors duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]",
            isCalendar
              ? "bg-[#a855f7]/15 text-[#c084fc] font-semibold shadow-[inset_0_0_0_1px_rgba(168,85,247,0.3)]"
              : "text-muted [@media(hover:hover)_and_(pointer:fine)]:hover:bg-elevated/70 [@media(hover:hover)_and_(pointer:fine)]:hover:text-fg",
          )}
        >
          <Calendar className="size-4" />
          <span>Calendário</span>
        </Link>
      )}
    </nav>
  );
});

const NotificationsListContent = memo(function NotificationsListContent({
  notifications,
  onMarkAsRead,
  onDelete,
  onNavigate,
}: {
  notifications: NotificationItem[];
  onMarkAsRead: (id: string) => void;
  onDelete: (id: string) => void;
  onNavigate: () => void;
}) {
  const localAnimes = useHikariStore((s) => s.animes);

  return (
    <>
      {notifications.map((notification) => (
        <LazyNotificationItemCard
          key={notification.id}
          notification={notification}
          localAnimes={localAnimes}
          compact
          onMarkAsRead={onMarkAsRead}
          onDelete={onDelete}
          onNavigate={onNavigate}
        />
      ))}
    </>
  );
});

function HomeFooterLazy() {
  const { settings } = usePublicSettings();
  return (
    <footer className="relative mt-12 w-full border-t border-purple-500/15 bg-gradient-to-b from-[#08070d] via-[#0d0b17] to-[#05040a] text-xs text-muted shadow-[0_-2px_12px_rgba(0,0,0,0.35)] md:shadow-[0_-4px_24px_rgba(0,0,0,0.5)] [content-visibility:auto] [contain-intrinsic-size:auto_480px]">
      {/* Brilho decorativo sutil no topo do rodapé */}
          <div
            className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[#a855f7]/30 to-transparent"
            aria-hidden="true"
          />

          <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 sm:py-12">
            <div className="grid grid-cols-1 gap-8 md:grid-cols-12 md:gap-8">
              {/* Identidade Hikari / Descrição */}
              <div className="space-y-3.5 md:col-span-5">
                <div className="flex items-center">
                  <Logo size="lg" loading="lazy" fetchPriority="low" pauseWhenOffscreen={true} />
                </div>
                <p className="max-w-sm text-xs sm:text-sm leading-relaxed text-muted">
                  {settings.site_description}
                </p>
                <p className="text-[11px] leading-relaxed text-subtle">
                  {settings.site_slogan || "Acompanhe os lançamentos semanais da temporada japonesa sincronizados com o horário de Brasília."}
                </p>
              </div>

              {/* Links organizados em colunas */}
              <div className="grid grid-cols-2 gap-6 sm:grid-cols-2 md:col-span-7">
                {/* Coluna 1: Institucional */}
                <div>
                  <h3 className="mb-3 text-[11px] font-bold uppercase tracking-wider text-fg">
                    Institucional
                  </h3>
                  <ul className="space-y-2.5 text-xs sm:text-sm">
                    <li>
                      <Link
                        to="/sobre"
                        className="text-muted [@media(hover:hover)_and_(pointer:fine)]:transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#c084fc] motion-reduce:transition-none"
                      >
                        Sobre o Hikari
                      </Link>
                    </li>
                    <li>
                      <Link
                        to="/contato"
                        className="text-muted [@media(hover:hover)_and_(pointer:fine)]:transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#c084fc] motion-reduce:transition-none"
                      >
                        Fale Conosco
                      </Link>
                    </li>
                  </ul>
                </div>

                {/* Coluna 2: Legal */}
                <div>
                  <h3 className="mb-3 text-[11px] font-bold uppercase tracking-wider text-fg">
                    Legal
                  </h3>
                  <ul className="space-y-2.5 text-xs sm:text-sm">
                    <li>
                      <Link
                        to="/termos"
                        className="text-muted [@media(hover:hover)_and_(pointer:fine)]:transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#c084fc] motion-reduce:transition-none"
                      >
                        Termos de Uso
                      </Link>
                    </li>
                    <li>
                      <Link
                        to="/privacidade"
                        className="text-muted [@media(hover:hover)_and_(pointer:fine)]:transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#c084fc] motion-reduce:transition-none"
                      >
                        Privacidade &amp; LGPD
                      </Link>
                    </li>
                    <li>
                      <Link
                        to="/dmca"
                        className="text-muted [@media(hover:hover)_and_(pointer:fine)]:transition-colors [@media(hover:hover)_and_(pointer:fine)]:hover:text-[#c084fc] motion-reduce:transition-none"
                      >
                        DMCA / Direitos
                      </Link>
                    </li>
                  </ul>
                </div>
              </div>
            </div>

            {/* Divisor */}
            <div className="my-8 border-t border-white/5" />

            {/* Rodapé inferior: Aviso legal de terceiros e Copyright */}
            <div className="flex flex-col gap-4 text-[11px] leading-relaxed text-subtle sm:flex-row sm:items-center sm:justify-between">
              <p className="max-w-2xl">
                <strong>Isenção de Responsabilidade:</strong> O Hikari não hospeda nenhum arquivo de vídeo em seus servidores. Todos os episódios e vídeos são incorporados a partir de provedores externos independentes. Metadados e imagens fornecidos via AniList.
              </p>
              <p className="shrink-0 text-zinc-400">
                &copy; {new Date().getFullYear()} Hikari. Todos os direitos reservados.
              </p>
            </div>
          </div>
        </footer>
  );
}

const VisitorDropdownMenu = memo(function VisitorDropdownMenu({
  onOpenLogin,
  onOpenChange,
}: {
  onOpenLogin: (mode?: "login" | "register") => void;
  onOpenChange?: (open: boolean) => void;
}) {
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

export function Shell() {
  const { pathname, resolvedPathname, routerStatus } =
    useRouterState({
      select: (s) => ({
        pathname: s.location.pathname,
        resolvedPathname: s.resolvedLocation?.pathname ?? s.location.pathname,
        routerStatus: s.status,
      }),
    });

  const navTransition = useNavigationTransitionState();
  useEffect(() => {
    navigationTransitionController.handleRouterStatusChange(routerStatus);
  }, [routerStatus]);
  const currentSeasonInfo = currentAnimeSeason();
  const isOnSeasonRoute = resolvedPathname.startsWith("/browse/season");

  const { user, isPending: authPending } =
    useCurrentUserState();
  const adminAccess = useAdminAccess();
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (authPending) return;
    const nextUserId = user?.id ?? null;
    setKnownViewerId(nextUserId);
    useHikariStore.getState().setCurrentUserId(nextUserId);
  }, [authPending, user?.id]);

  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [visitorMenuOpen, setVisitorMenuOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const drawerPanel = useDrawerPresence(menuOpen, 200);

  const [loginModalOpen, setLoginModalOpen] =
    useState(false);

  const [loginModalMode, setLoginModalMode] =
    useState<"login" | "register">("login");

  const [
    notificationsOpen,
    setNotificationsOpen,
  ] = useState(false);

  const [
    notifications,
    setNotifications,
  ] = useState<NotificationItem[]>([]);

  const [
    unreadCount,
    setUnreadCount,
  ] = useState(0);

  const [
    notificationsLoading,
    setNotificationsLoading,
  ] = useState(false);

  const [
    notificationsLoadingMore,
    setNotificationsLoadingMore,
  ] = useState(false);

  const [
    notificationsHasMore,
    setNotificationsHasMore,
  ] = useState(false);

  const notificationsPanel =
    useNotificationPanelPresence(notificationsOpen, 170);
  const notificationsPresentationReady = useNotificationsPresentationReady();

  useIsomorphicLayoutEffect(() => {
    setShellUiReady(false);

    if (authPending) {
      return;
    }

    let cancelled = false;
    let secondFrameId: number | null = null;
    const firstFrameId = window.requestAnimationFrame(() => {
      if (cancelled) return;
      secondFrameId = window.requestAnimationFrame(() => {
        if (cancelled) return;
        setShellUiReady(true);
      });
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(firstFrameId);
      if (secondFrameId !== null) {
        window.cancelAnimationFrame(secondFrameId);
      }
      setShellUiReady(false);
    };
  }, [resolvedPathname, authPending]);

  const notificationsRef = useRef<NotificationItem[]>([]);
  notificationsRef.current = notifications;

  const notificationsOpenRef = useRef(notificationsOpen);
  notificationsOpenRef.current = notificationsOpen;

  const notificationsLoadingRef = useRef(notificationsLoading);
  notificationsLoadingRef.current = notificationsLoading;

  const notificationsHasMoreRef = useRef(false);
  notificationsHasMoreRef.current = notificationsHasMore;

  const loadingMoreRef = useRef(false);
  const notificationsNextOffsetRef = useRef(0);
  const loadedExtraBatchesRef = useRef(false);
  const hasLoadedNotificationsRef = useRef(false);
  const pendingReadTokensRef = useRef<Map<string, string>>(new Map());
  const notificationsScrollRef = useRef<HTMLDivElement | null>(null);
  const notificationsSentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setNotificationsOpen(false);
    setSearchOpen(false);
    setLoginModalOpen(false);
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (!notificationsOpen) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setNotificationsOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [notificationsOpen]);



  /* =========================================================
     BUSCA
  ========================================================== */

  const [searchOpen, setSearchOpen] = useState(false);
  const [visitorGateBlocking, setVisitorGateBlocking] = useState(() => {
    const initial = getAdaptiveChallengeState();
    return Boolean(initial.open && initial.blocking);
  });

  useEffect(() => {
    return subscribeAdaptiveChallenge((nextState) => {
      const nextBlocking = Boolean(nextState.open && nextState.blocking);
      setVisitorGateBlocking(nextBlocking);
      if (nextBlocking) {
        setSearchOpen(false);
        setLoginModalOpen(false);
        setNotificationsOpen(false);
        setMenuOpen(false);
      }
    });
  }, []);

  useEffect(() => {
    void recheckVisitorTrustIfExpired();
  }, [resolvedPathname]);

  useEffect(() => {
    if (visitorGateBlocking) {
      return;
    }

    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        void prefetchSearchModal();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [visitorGateBlocking]);

  const { settings } = usePublicSettings();

  const cinema = resolvedPathname.startsWith("/watch");

  const isBannerPage =
    resolvedPathname === "/" || resolvedPathname.startsWith("/anime/");

  const isHomePage = resolvedPathname === "/";

  /* =========================================================
     NOTIFICAÇÕES
  ========================================================== */

  const reconcileNotifications = useCallback(
    (rawList: NotificationItem[], rawUnread: number) => {
      let pendingOverrides = 0;

      const reconciled = rawList.map((item) => {
        const pendingCreatedAt = pendingReadTokensRef.current.get(item.id);
        if (pendingCreatedAt !== undefined) {
          if (item.read) {
            pendingReadTokensRef.current.delete(item.id);
            return item;
          }
          if (pendingCreatedAt === item.createdAt) {
            pendingOverrides += 1;
            return { ...item, read: true };
          }
          pendingReadTokensRef.current.delete(item.id);
        }
        return item;
      });

      return {
        notifications: reconciled,
        unreadCount: Math.max(0, rawUnread - pendingOverrides),
      };
    },
    [],
  );

  const userId = user?.id ?? null;
  const activeUserIdRef = useRef<string | null>(userId);
  activeUserIdRef.current = userId;

  const applyFirstBatchResponse = useCallback(
    (data: {
      notifications?: NotificationItem[];
      unreadCount?: number;
      hasMore?: boolean;
      nextOffset?: number;
    }) => {
      const reconciled = reconcileNotifications(
        data.notifications ?? [],
        Number(data.unreadCount ?? 0),
      );
      const firstBatch = dedupeNotificationItems(reconciled.notifications);
      const serverNextOffset =
        typeof data.nextOffset === "number"
          ? data.nextOffset
          : firstBatch.length;
      const serverHasMore = Boolean(data.hasMore);

      if (!loadedExtraBatchesRef.current || !notificationsOpenRef.current) {
        notificationsNextOffsetRef.current = serverNextOffset;
        notificationsHasMoreRef.current = serverHasMore;
        setNotificationsHasMore(serverHasMore);
        setNotifications(firstBatch);
        setUnreadCount(reconciled.unreadCount);
        return;
      }

      // Painel aberto com lotes adicionais carregados: atualiza o topo preservando os itens antigos rolados
      setNotifications((prev) => {
        if (!serverHasMore || firstBatch.length === 0) {
          notificationsNextOffsetRef.current = serverNextOffset;
          notificationsHasMoreRef.current = serverHasMore;
          setNotificationsHasMore(serverHasMore);
          return firstBatch;
        }

        const firstBatchIds = new Set(firstBatch.map((item) => item.id));
        const oldestFirstTime = Math.min(
          ...firstBatch.map((item) => {
            const parsed = Date.parse(item.createdAt);
            return Number.isNaN(parsed) ? Infinity : parsed;
          }),
        );

        const preservedTail = prev.filter((item) => {
          if (firstBatchIds.has(item.id)) return false;
          const itemTime = Date.parse(item.createdAt);
          if (Number.isNaN(itemTime) || oldestFirstTime === Infinity) return false;
          return itemTime < oldestFirstTime;
        });

        return dedupeNotificationItems([...firstBatch, ...preservedTail]);
      });
      setUnreadCount(reconciled.unreadCount);
    },
    [reconcileNotifications],
  );

  const loadFirstNotificationsBatch = useCallback(
    async (options?: {
      force?: boolean;
      isCancelled?: () => boolean;
      expectedUserId?: string;
    }) => {
      const currentUserId = options?.expectedUserId ?? activeUserIdRef.current;
      if (!currentUserId) {
        return;
      }
      if (!options?.force && isDocumentHidden()) {
        return;
      }

      markNotificationSyncActivity();
      const data = await fetchNotificationsSingleflight({
        userId: currentUserId,
        limit: PANEL_BATCH_SIZE,
        offset: 0,
        filter: "all",
      });

      if (
        !data ||
        options?.isCancelled?.() ||
        activeUserIdRef.current !== currentUserId
      ) {
        return;
      }

      hasLoadedNotificationsRef.current = true;
      applyFirstBatchResponse(data);
    },
    [applyFirstBatchResponse],
  );

  useEffect(() => {
    setActiveNotificationsSyncUser(userId);

    if (!userId) {
      hasLoadedNotificationsRef.current = false;
      loadedExtraBatchesRef.current = false;
      loadingMoreRef.current = false;
      notificationsNextOffsetRef.current = 0;
      notificationsHasMoreRef.current = false;
      pendingReadTokensRef.current.clear();
      setNotifications([]);
      setNotificationsHasMore(false);
      setNotificationsLoadingMore(false);
      setUnreadCount(0);
      return;
    }

    let cancelled = false;
    let pendingVisibleSync = false;
    let intervalId: number | null = null;

    const unsubscribeSummary = subscribeNotificationsSummary((summary) => {
      if (cancelled || summary.userId !== userId) {
        return;
      }
      setUnreadCount(summary.unreadCount);
    });

    const stopPolling = () => {
      if (intervalId !== null) {
        window.clearInterval(intervalId);
        intervalId = null;
      }
    };

    const startPolling = () => {
      if (isDocumentHidden()) {
        stopPolling();
        return;
      }
      if (intervalId !== null) {
        return;
      }
      intervalId = window.setInterval(() => {
        if (cancelled || isDocumentHidden()) {
          stopPolling();
          return;
        }
        void loadFirstNotificationsBatch({
          force: true,
          isCancelled: () => cancelled,
          expectedUserId: userId,
        });
      }, NOTIFICATION_POLL_INTERVAL_MS);
    };

    if (!isDocumentHidden()) {
      void loadFirstNotificationsBatch({
        isCancelled: () => cancelled,
        expectedUserId: userId,
      });
      startPolling();
    } else {
      pendingVisibleSync = true;
    }

    const handleVisibilityOrSync = (event?: Event) => {
      if (cancelled) {
        return;
      }

      const isCustomUpdate = event?.type === "hikari:notifications-updated";
      if (isCustomUpdate) {
        const detail =
          event instanceof CustomEvent &&
          event.detail &&
          typeof event.detail === "object"
            ? (event.detail as { source?: string; unreadCount?: number })
            : undefined;

        if (
          detail?.source === "shell-mark-read" ||
          detail?.source === "shell-mark-all" ||
          (detail?.source === "shell-delete" && !notificationsHasMoreRef.current)
        ) {
          return;
        }

        if (detail?.source === "notifications-page") {
          if (typeof detail.unreadCount === "number") {
            setUnreadCount(detail.unreadCount);
          }
          if (!notificationsOpenRef.current) {
            return;
          }
        }

        if (isDocumentHidden()) {
          pendingVisibleSync = true;
          stopPolling();
          return;
        }

        pendingVisibleSync = false;
        void loadFirstNotificationsBatch({
          force: true,
          isCancelled: () => cancelled,
          expectedUserId: userId,
        });
        return;
      }

      if (isDocumentHidden()) {
        stopPolling();
        return;
      }

      startPolling();

      if (isNotificationsPageMounted() && !notificationsOpenRef.current) {
        return;
      }

      if (!pendingVisibleSync && shouldSkipFocusNotificationSync()) {
        return;
      }

      pendingVisibleSync = false;
      void loadFirstNotificationsBatch({
        isCancelled: () => cancelled,
        expectedUserId: userId,
      });
    };

    window.addEventListener("focus", handleVisibilityOrSync);
    document.addEventListener("visibilitychange", handleVisibilityOrSync);
    window.addEventListener(
      "hikari:notifications-updated",
      handleVisibilityOrSync,
    );

    return () => {
      cancelled = true;
      stopPolling();
      unsubscribeSummary();
      window.removeEventListener("focus", handleVisibilityOrSync);
      document.removeEventListener("visibilitychange", handleVisibilityOrSync);
      window.removeEventListener(
        "hikari:notifications-updated",
        handleVisibilityOrSync,
      );
      invalidateNotificationsSync();
    };
  }, [userId, loadFirstNotificationsBatch]);

  const markNotificationsAsRead = useCallback(
    async (ids: string[]) => {
      if (!user || ids.length === 0) {
        return;
      }

      const requestedSet = new Set(ids);
      const targets = notificationsRef.current.filter(
        (item) =>
          requestedSet.has(item.id) &&
          !item.read &&
          pendingReadTokensRef.current.get(item.id) !== item.createdAt,
      );

      if (targets.length === 0) {
        return;
      }

      const targetIdSet = new Set<string>();
      for (const item of targets) {
        if (item.groupedIds && item.groupedIds.length > 0) {
          for (const gid of item.groupedIds) {
            targetIdSet.add(gid);
            pendingReadTokensRef.current.set(gid, item.createdAt);
          }
        }
        targetIdSet.add(item.id);
        pendingReadTokensRef.current.set(item.id, item.createdAt);
      }
      const targetIds = Array.from(targetIdSet);

      setNotifications((current) =>
        current.map((notification) =>
          targetIdSet.has(notification.id)
            ? { ...notification, read: true }
            : notification,
        ),
      );

      setUnreadCount((current) =>
        Math.max(0, current - targetIds.length),
      );

      try {
        const { getBearerToken } = await import("@/lib/auth/client");
        const bearer = getBearerToken();
        const response = await fetch("/api/notifications", {
          method: "PATCH",
          credentials: "include",
          headers: {
            "Content-Type": "application/json",
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
          },
          body: JSON.stringify({ ids: targetIds }),
        });

        invalidateNotificationsSync();

        if (!response.ok) {
          for (const id of targetIds) {
            pendingReadTokensRef.current.delete(id);
          }
          window.dispatchEvent(
            new CustomEvent("hikari:notifications-updated"),
          );
          return;
        }

        const data = (await response.json()) as {
          unreadCount?: number;
        };

        for (const id of targetIds) {
          pendingReadTokensRef.current.delete(id);
        }

        const otherPendingCount = pendingReadTokensRef.current.size;
        const resolvedUnreadCount = Math.max(
          0,
          Number(data.unreadCount ?? 0) - otherPendingCount,
        );
        setUnreadCount(resolvedUnreadCount);
        emitNotificationsSummary({
          userId: user.id,
          unreadCount: resolvedUnreadCount,
        });

        window.dispatchEvent(
          new CustomEvent("hikari:notifications-updated", {
            detail: { source: "shell-mark-read", unreadCount: resolvedUnreadCount },
          }),
        );
      } catch {
        for (const id of targetIds) {
          pendingReadTokensRef.current.delete(id);
        }
      }
    },
    [user],
  );

  const markAllNotificationsAsReadAction = useCallback(async () => {
    if (!user || unreadCount === 0) return;
    setNotifications((prev) => prev.map((item) => ({ ...item, read: true })));
    setUnreadCount(0);
    try {
      const { getBearerToken } = await import("@/lib/auth/client");
      const bearer = getBearerToken();
      const res = await fetch("/api/notifications", {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ all: true }),
      });
      invalidateNotificationsSync();
      if (res.ok) {
        emitNotificationsSummary({ userId: user.id, unreadCount: 0 });
        window.dispatchEvent(
          new CustomEvent("hikari:notifications-updated", {
            detail: { source: "shell-mark-all", unreadCount: 0 },
          }),
        );
      } else {
        window.dispatchEvent(new CustomEvent("hikari:notifications-updated"));
      }
    } catch {
      // Falha não-bloqueante
    }
  }, [user, unreadCount]);

  const deleteNotificationAction = useCallback(
    async (id: string) => {
      if (!user) return;
      const target = notifications.find((i) => i.id === id);
      const wasUnread = target ? !target.read : false;
      const removedCount = wasUnread ? (target?.groupedIds?.length || 1) : 0;
      setNotifications((prev) => prev.filter((item) => item.id !== id));
      if (removedCount > 0) {
        setUnreadCount((c) => Math.max(0, c - removedCount));
      }
      try {
        const { getBearerToken } = await import("@/lib/auth/client");
        const bearer = getBearerToken();
        const res = target?.groupedIds?.length
          ? await fetch("/api/notifications", {
              method: "DELETE",
              credentials: "include",
              headers: {
                "Content-Type": "application/json",
                ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
              },
              body: JSON.stringify({ ids: target.groupedIds }),
            })
          : await fetch(`/api/notifications?id=${encodeURIComponent(id)}`, {
              method: "DELETE",
              credentials: "include",
              headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
            });
        invalidateNotificationsSync();
        if (res.ok) {
          const data = (await res.json()) as { unreadCount?: number };
          const nextUnread =
            typeof data.unreadCount === "number" ? data.unreadCount : undefined;
          if (typeof nextUnread === "number") {
            setUnreadCount(nextUnread);
            emitNotificationsSummary({ userId: user.id, unreadCount: nextUnread });
          }
          window.dispatchEvent(
            new CustomEvent("hikari:notifications-updated", {
              detail: { source: "shell-delete", unreadCount: nextUnread },
            }),
          );
        }
      } catch {
        // Falha não-bloqueante
      }
    },
    [user, notifications],
  );

  const loadMoreNotifications = useCallback(async () => {
    const currentUserId = activeUserIdRef.current;
    if (
      !currentUserId ||
      !notificationsOpenRef.current ||
      notificationsLoadingRef.current ||
      loadingMoreRef.current ||
      !notificationsHasMoreRef.current
    ) {
      return;
    }

    const offsetToFetch = notificationsNextOffsetRef.current;
    loadingMoreRef.current = true;
    setNotificationsLoadingMore(true);

    try {
      const { getBearerToken } = await import("@/lib/auth/client");
      const bearer = getBearerToken();
      const response = await fetch(
        `/api/notifications?limit=${PANEL_BATCH_SIZE}&offset=${offsetToFetch}`,
        {
          method: "GET",
          credentials: "include",
          headers: bearer ? { Authorization: `Bearer ${bearer}` } : undefined,
        },
      );

      if (
        !response.ok ||
        activeUserIdRef.current !== currentUserId ||
        !notificationsOpenRef.current
      ) {
        return;
      }

      const data = (await response.json()) as {
        notifications?: NotificationItem[];
        unreadCount?: number;
        hasMore?: boolean;
        nextOffset?: number;
      };

      const incomingRaw = data.notifications ?? [];
      const reconciled = reconcileNotifications(
        incomingRaw,
        Number(data.unreadCount ?? 0),
      );

      let addedNewItems = false;
      setNotifications((prev) => {
        const merged = dedupeNotificationItems([
          ...prev,
          ...reconciled.notifications,
        ]);
        addedNewItems = merged.length > prev.length;
        return merged;
      });
      setUnreadCount(reconciled.unreadCount);

      const serverNextOffset =
        typeof data.nextOffset === "number"
          ? data.nextOffset
          : offsetToFetch + incomingRaw.length;
      const madeProgress =
        serverNextOffset > offsetToFetch || addedNewItems;
      const nextHasMore = Boolean(data.hasMore) && madeProgress && incomingRaw.length > 0;

      notificationsNextOffsetRef.current = serverNextOffset;
      notificationsHasMoreRef.current = nextHasMore;
      setNotificationsHasMore(nextHasMore);
      loadedExtraBatchesRef.current = true;
    } catch {
      // Falha silenciosa sem entrar em loop automático
    } finally {
      loadingMoreRef.current = false;
      setNotificationsLoadingMore(false);
    }
  }, [reconcileNotifications]);

  // Carregamento automático por proximidade do fim da lista via IntersectionObserver
  useEffect(() => {
    if (
      !notificationsOpen ||
      notificationsLoading ||
      !notificationsHasMore ||
      !user
    ) {
      return;
    }

    const rootEl = notificationsScrollRef.current;
    const sentinelEl = notificationsSentinelRef.current;
    if (!rootEl || !sentinelEl || typeof IntersectionObserver === "undefined") {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          void loadMoreNotifications();
        }
      },
      {
        root: rootEl,
        rootMargin: "120px 0px",
        threshold: 0,
      },
    );

    observer.observe(sentinelEl);
    return () => observer.disconnect();
  }, [
    notificationsOpen,
    notificationsLoading,
    notificationsHasMore,
    notifications.length,
    user,
    loadMoreNotifications,
  ]);

  const handleNotificationsScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      if (
        loadingMoreRef.current ||
        !notificationsHasMoreRef.current ||
        notificationsLoadingRef.current
      ) {
        return;
      }
      const el = e.currentTarget;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distanceFromBottom <= 120) {
        void loadMoreNotifications();
      }
    },
    [loadMoreNotifications],
  );

  // Marca automaticamente como lidas as notificações exibidas ao abrir o sino
  useEffect(() => {
    if (!notificationsOpen || notificationsLoading || !user) {
      return;
    }

    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }

    const displayedUnreadIds: string[] = [];
    for (const item of notifications.slice(0, PANEL_BATCH_SIZE)) {
      if (
        !item.read &&
        pendingReadTokensRef.current.get(item.id) !== item.createdAt
      ) {
        if (item.groupedIds && item.groupedIds.length > 0) {
          displayedUnreadIds.push(...item.groupedIds);
        } else {
          displayedUnreadIds.push(item.id);
        }
      }
    }

    if (displayedUnreadIds.length > 0) {
      void markNotificationsAsRead(displayedUnreadIds);
    }
  }, [
    notificationsOpen,
    notificationsLoading,
    notifications,
    user,
    markNotificationsAsRead,
  ]);

  const openNotifications = async () => {
    setNotificationsOpen(true);
    loadedExtraBatchesRef.current = false;
    loadingMoreRef.current = false;

    if (notificationsScrollRef.current) {
      notificationsScrollRef.current.scrollTop = 0;
    }

    if (!user?.id) {
      return;
    }

    const showInitialLoader = !hasLoadedNotificationsRef.current;
    if (showInitialLoader) {
      setNotificationsLoading(true);
    }

    try {
      await loadFirstNotificationsBatch({
        force: true,
        expectedUserId: user.id,
      });
    } finally {
      if (showInitialLoader) {
        setNotificationsLoading(false);
      }
    }
  };

  const handleOpenLogin = useCallback(
    (mode: "login" | "register" = "login") => {
      setLoginModalMode(mode);
      setLoginModalOpen(true);
    },
    [],
  );

  const handleNotificationMarkAsRead = useCallback(
    (id: string) => {
      void markNotificationsAsRead([id]);
    },
    [markNotificationsAsRead],
  );

  const handleNotificationDelete = useCallback(
    (id: string) => {
      void deleteNotificationAction(id);
    },
    [deleteNotificationAction],
  );

  const handleNotificationNavigate = useCallback(() => {
    setNotificationsOpen(false);
  }, []);


  const hasRealUser = Boolean(
    user && !user.isDevFallback && user.id && user.id !== "dev-user",
  );
  const hasServerResolvedAdminFlag =
    hasRealUser && typeof user?.isAdmin === "boolean";
  const hasClientBearerPending =
    mounted && !user && authPending && Boolean(getBearerToken());
  const showAuthPendingSkeleton = hasClientBearerPending;

  const isCheckingAdmin =
    hasClientBearerPending ||
    Boolean(
      mounted &&
        hasRealUser &&
        !hasServerResolvedAdminFlag &&
        adminAccess.isPending,
    );

  const isServerVerifiedAdmin = hasServerResolvedAdminFlag
    ? Boolean(user?.isAdmin)
    : Boolean(adminAccess.isAuthenticated && adminAccess.isAdmin);

  const maintenanceViewMode = resolveMaintenanceViewMode({
    pathname: resolvedPathname,
    maintenanceActive: settings.maintenance.active,
    maintenanceUnavailable: Boolean(
      settings.maintenance.unavailable ||
        settings.maintenance.failClosed ||
        settings.maintenance.status === "unavailable",
    ),
    allowAdminBypass: settings.maintenance.allow_admin_bypass,
    isServerVerifiedAdmin,
    isCheckingAdmin,
  });

  const renderNavigationShell = (content: React.ReactNode) => {
    const isTransitionActive = navTransition.phase !== "idle";
    const stageClassName =
      navTransition.phase === "idle"
        ? undefined
        : navTransition.phase === "exiting" || navTransition.phase === "covering"
          ? "hikari-nav-stage hikari-nav-stage--hidden"
          : "hikari-nav-stage hikari-nav-stage--visible";

    return (
      <>
        <div
          data-hikari-nav-stage={navTransition.phase}
          data-visitor-gate-blocked={visitorGateBlocking ? "true" : undefined}
          className={stageClassName}
          inert={isTransitionActive || visitorGateBlocking}
        >
          {content}
        </div>
        <GlobalNavigationTransitionOverlay phase={navTransition.phase} />
        <Suspense
          fallback={
            visitorGateBlocking ? (
              <div
                aria-hidden="true"
                className="fixed inset-0 z-[130] bg-[#08070d]/95 backdrop-blur-md"
              />
            ) : null
          }
        >
          <LazyAdaptiveChallengeModal />
        </Suspense>
      </>
    );
  };

  if (maintenanceViewMode === "admin_route") {
    return renderNavigationShell(<Outlet />);
  }

  if (maintenanceViewMode === "login_isolated") {
    return renderNavigationShell(
      <div className="min-h-dvh bg-bg text-fg">
        <Outlet />
      </div>,
    );
  }

  if (maintenanceViewMode === "checking_admin") {
    return renderNavigationShell(
      <div
        className="flex min-h-dvh items-center justify-center bg-[#08070d] text-fg"
        aria-busy="true"
      />,
    );
  }

  if (maintenanceViewMode === "blocked" || maintenanceViewMode === "unavailable") {
    const isUnavailable = maintenanceViewMode === "unavailable";
    return renderNavigationShell(
      <div className="flex min-h-dvh flex-col items-center justify-center bg-[#08070d] px-4 py-12 text-center text-fg selection:bg-purple-600/30 selection:text-white">
        <div className="mx-auto max-w-lg space-y-6 rounded-3xl border border-rose-500/35 bg-gradient-to-b from-rose-950/30 to-[#0e0c17] p-8 shadow-2xl backdrop-blur-xl">
          <div className="mx-auto grid size-16 place-items-center rounded-2xl border border-rose-500/40 bg-rose-500/15 text-rose-400 shadow-lg shadow-rose-500/10">
            <Wrench className="size-8 animate-pulse" />
          </div>

          <div className="space-y-2">
            <div className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-semibold text-rose-300 uppercase tracking-widest">
              <span>
                {isUnavailable
                  ? "Verificação Indisponível"
                  : "Manutenção Programada"}
              </span>
            </div>
            <h1 className="font-display text-2xl font-bold tracking-tight text-white sm:text-3xl">
              {isUnavailable
                ? `${settings.site_name || "Hikari"} Temporariamente Indisponível`
                : `${settings.site_name || "Hikari"} em Manutenção`}
            </h1>
            <p className="text-sm text-[var(--color-muted)] leading-relaxed">
              {settings.maintenance.message ||
                (isUnavailable
                  ? "Não foi possível verificar o estado de manutenção no momento. O acesso público foi temporariamente restrito por segurança; tente novamente em instantes."
                  : "O Hikari está passando por manutenções preventivas e atualizações no momento. Retornaremos em breve!")}
            </p>
          </div>
        </div>
      </div>,
    );
  }

  if (cinema) {
    return renderNavigationShell(<Outlet />);
  }

  return renderNavigationShell(
    <div className="flex min-h-dvh flex-col bg-bg text-fg">
      <GlobalNoticeBanner />

      {/* =========================================================
          HEADER
          - No topo: transparente sobre o banner
          - Ao rolar para baixo: oculta o cabeçalho inteiro suavemente
          - Ao rolar para cima: reaparece o cabeçalho inteiro com fundo translúcido
      ========================================================== */}
      <ShellHeaderWrapper
        pathname={resolvedPathname}
        isBannerPage={isBannerPage}
        keepVisible={
          searchOpen ||
          notificationsOpen ||
          notificationsPanel.mounted ||
          drawerPanel.mounted ||
          profileMenuOpen ||
          visitorMenuOpen
        }
      >
        <div className="relative mx-auto flex h-16 max-w-6xl items-center justify-between gap-1.5 min-[380px]:gap-3 px-3 min-[380px]:px-4 sm:h-[78px] md:h-[84px] lg:h-[90px] sm:px-6">

          {/* LADO ESQUERDO: Menu e navegação */}
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setMenuOpen(true)}
              className="flex md:hidden size-9 sm:size-10 shrink-0 items-center justify-center rounded-full bg-white/[0.04] ring-1 ring-purple-500/30 text-zinc-300 hover:text-white transition-colors"
              aria-label="Abrir menu de navegação"
              aria-expanded={menuOpen}
            >
              <Menu className="size-4.5 text-purple-300" />
            </button>
            <ShellDesktopNav
              pathname={resolvedPathname}
              calendarEnabled={settings.modules.calendar}
            />
          </div>

          {/* CENTRO: LOGO OFICIAL HIKARI (EXATAMENTE CENTRALIZADO) */}
          <div className="pointer-events-none absolute inset-y-0 left-1/2 flex -translate-x-1/2 items-center justify-center">
            <div className="pointer-events-auto flex shrink-0 items-center">
              <Logo size="lg" fetchPriority="high" />
            </div>
          </div>

          {/* AÇÕES DA DIREITA */}
          <div className="flex shrink-0 items-center gap-1 min-[380px]:gap-1.5 sm:gap-2">
            {/* BUSCA — escondida na área de Notícias */}
            {!resolvedPathname.startsWith("/news") && (
              <button
                type="button"
                onClick={() => {
                  setSearchOpen((value) => !value);
                }}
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
            )}

            {/* NOTIFICAÇÕES (APENAS PARA USUÁRIOS AUTENTICADOS OU PENDENTES) */}
            {user ? (
              <button
                type="button"
                onClick={() => {
                  if (notificationsOpen) {
                    setNotificationsOpen(false);
                  } else {
                    void openNotifications();
                  }
                }}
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
            ) : showAuthPendingSkeleton ? (
              <div className="flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full bg-white/[0.04] ring-1 ring-purple-500/30 animate-pulse" aria-hidden="true" />
            ) : null}

            {/* PERFIL (QUANDO AUTENTICADO), PLACEHOLDER (APENAS BEARER CLIENT-SIDE PENDENTE) OU BOTÃO DE CONTA (QUANDO VISITANTE) */}
            {user ? (
              <ProfileDropdownMenu user={user} onOpenChange={setProfileMenuOpen} />
            ) : showAuthPendingSkeleton ? (
              <div className="flex size-9 sm:size-10 shrink-0 items-center justify-center rounded-full bg-white/[0.04] ring-1 ring-purple-500/30 animate-pulse" aria-hidden="true" />
            ) : (
              <VisitorDropdownMenu onOpenLogin={handleOpenLogin} onOpenChange={setVisitorMenuOpen} />
            )}
          </div>
        </div>
      </ShellHeaderWrapper>

      {/* =========================================================
          PAINEL DE BUSCA REFORMULADO (ANIMES E USUÁRIOS)
      ========================================================== */}
      {searchOpen && (
        <Suspense fallback={null}>
          <LazySearchModal
            isOpen={searchOpen}
            onClose={() => setSearchOpen(false)}
          />
        </Suspense>
      )}

      {/* =========================================================
          PAINEL FLUTUANTE DE NOTIFICAÇÕES (COMPACTO E REFINADO)
      ========================================================== */}
      {notificationsPanel.mounted && (
        <>
          {/* Backdrop invisível para clique fora sem cobrir ou escurecer a página de trás */}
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
            {/* LINHA DE ACENTO VIOLETA ELEGANTE NO TOPO */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-transparent via-purple-400/70 to-transparent"
            />

            {/* CABEÇALHO REFINADO COM ÍCONE GLOW */}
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

            {/* CORPO DO PAINEL COM ROLAGEM VERTICAL E CARREGAMENTO AUTOMÁTICO */}
            {notificationsLoading || !notificationsPresentationReady ? (
              <div className="flex min-h-40 flex-1 items-center justify-center px-4 py-8 text-center">
                <div className="flex flex-col items-center gap-2">
                  <Loader2 className="size-5 animate-spin text-purple-400" />
                  <p className="text-xs font-medium text-zinc-400">Carregando notificações...</p>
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
              <div
                ref={notificationsScrollRef}
                onScroll={handleNotificationsScroll}
                className="max-h-[min(500px,calc(100dvh-8rem))] min-h-0 flex-1 overflow-y-auto overscroll-contain custom-scrollbar"
              >
                <Suspense fallback={null}>
                  <NotificationsListContent
                    notifications={notifications}
                    onMarkAsRead={handleNotificationMarkAsRead}
                    onDelete={handleNotificationDelete}
                    onNavigate={handleNotificationNavigate}
                  />
                </Suspense>

                {/* SENTINELA INVISÍVEL PARA CARREGAMENTO AUTOMÁTICO POR LOTES */}
                {notificationsHasMore && (
                  <div
                    ref={notificationsSentinelRef}
                    className="h-1 w-full shrink-0"
                    aria-hidden="true"
                  />
                )}

                {notificationsLoadingMore && (
                  <div className="flex items-center justify-center gap-2 border-t border-white/[0.05] py-2.5 text-[11px] text-zinc-400">
                    <Loader2 className="size-3.5 animate-spin text-purple-300" />
                    <span>Carregando notificações antigas...</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* =========================================================
          MENU LATERAL
      ========================================================== */}
      {drawerPanel.mounted && (
        <>
          <button
            type="button"
            onClick={() => setMenuOpen(false)}
            className={cn(
              "fixed inset-0 z-50 bg-black/70 backdrop-blur-[3px]",
              "motion-safe:transition-opacity motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
              drawerPanel.visible
                ? "opacity-100"
                : "pointer-events-none opacity-0",
            )}
            aria-label="Fechar menu"
          />

          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Menu de navegação"
            className={cn(
              "fixed inset-y-0 left-0 z-[60] flex w-[min(84vw,20.5rem)] flex-col overflow-hidden border-r border-purple-500/20 bg-gradient-to-b from-[#0e0b1a] via-[#090811] to-[#06050a] text-zinc-100 shadow-[20px_0_60px_rgba(0,0,0,0.85)] backdrop-blur-md",
              "motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
              drawerPanel.visible
                ? "translate-x-0"
                : "pointer-events-none -translate-x-full",
            )}
          >
            {/* Brilho sutil de acento violeta no topo */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-purple-400/60 to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-20 -left-20 size-52 rounded-full bg-purple-600/[0.08] blur-3xl"
            />

            {/* CABEÇALHO DO MENU */}
            <div className="relative flex h-16 shrink-0 items-center justify-between border-b border-white/[0.07] px-5 sm:h-[78px]">
              <div onClick={() => setMenuOpen(false)}>
                <Logo size="lg" />
              </div>

              <button
                type="button"
                onClick={() => setMenuOpen(false)}
                className={cn(
                  "flex size-11 items-center justify-center rounded-xl border border-white/[0.08] bg-white/[0.03] text-zinc-400",
                  "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/30 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500/12 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white",
                  "motion-safe:transition-[background-color,border-color,color,transform] motion-safe:duration-150 motion-safe:active:scale-95 motion-reduce:transition-none motion-reduce:transform-none",
                  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                )}
                aria-label="Fechar menu"
              >
                <X className="size-5" />
              </button>
            </div>

            <nav
              aria-label="Menu principal"
              className="flex-1 overflow-y-auto overscroll-contain px-3.5 py-4 custom-scrollbar"
            >
              <ul className="space-y-1.5">
                {/* 1. Início */}
                <li>
                  <Link
                    to="/"
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                      "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                      resolvedPathname === "/"
                        ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                        : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                        "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                        resolvedPathname === "/"
                          ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                          : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                      )}
                    >
                      <House className="size-[18px]" />
                    </span>
                    <span className="truncate whitespace-nowrap">Início</span>
                  </Link>
                </li>

                {/* 2. Calendário */}
                {settings.modules.calendar && (
                  <li>
                    <Link
                      to="/calendar"
                      onClick={() => setMenuOpen(false)}
                      className={cn(
                        "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                        "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                        resolvedPathname.startsWith("/calendar")
                          ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                          : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                      )}
                    >
                      <span
                        className={cn(
                          "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                          "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                          resolvedPathname.startsWith("/calendar")
                            ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                            : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                        )}
                      >
                        <Calendar className="size-[18px]" />
                      </span>
                      <span className="truncate whitespace-nowrap">Calendário</span>
                    </Link>
                  </li>
                )}

                {/* 3. Admin */}
                {user &&
                  (isServerVerifiedAdmin ||
                    user.isAdmin ||
                    isHikariAdmin(user.primaryEmail)) && (
                    <li>
                      <Link
                        to="/admin"
                        preload={false}
                        onClick={() => setMenuOpen(false)}
                        className={cn(
                          "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                          "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                          resolvedPathname.startsWith("/admin")
                            ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                            : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                        )}
                      >
                        <span
                          className={cn(
                            "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                            "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                            resolvedPathname.startsWith("/admin")
                              ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                              : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                          )}
                        >
                          <Settings2 className="size-[18px]" />
                        </span>
                        <span className="truncate whitespace-nowrap">Admin</span>
                      </Link>
                    </li>
                  )}

                {/* 4. Temporadas */}
                <li>
                  <Link
                    to="/browse/$section"
                    params={{ section: "season" }}
                    search={{
                      season: currentSeasonInfo.season,
                      year: currentSeasonInfo.year,
                      page: 1,
                    }}
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                      "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                      isOnSeasonRoute
                        ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                        : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                        "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                        isOnSeasonRoute
                          ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                          : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                      )}
                    >
                      <CalendarDays className="size-[18px]" />
                    </span>
                    <span className="truncate whitespace-nowrap">Temporadas</span>
                  </Link>
                </li>

                {/* 5. Gêneros */}
                <li>
                  <Link
                    to="/browse/$section"
                    params={{ section: "genres" }}
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                      "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                      resolvedPathname.startsWith("/browse/genres")
                        ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                        : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                        "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                        resolvedPathname.startsWith("/browse/genres")
                          ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                          : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                      )}
                    >
                      <Tags className="size-[18px]" />
                    </span>
                    <span className="truncate whitespace-nowrap">Gêneros</span>
                  </Link>
                </li>

                {/* 6. Feedback */}
                <li>
                  <Link
                    to="/feedback"
                    onClick={() => setMenuOpen(false)}
                    className={cn(
                      "group relative flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border px-3 py-2.5 text-[15px] tracking-[-0.01em]",
                      "motion-safe:transition-[background-color,border-color,color,box-shadow,transform] motion-safe:duration-150 motion-reduce:transition-none active:scale-[0.98]",
                      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                      resolvedPathname.startsWith("/feedback")
                        ? "border-purple-400/30 bg-gradient-to-r from-purple-500/18 via-purple-500/10 to-transparent font-semibold text-purple-100 shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_18px_rgba(168,85,247,0.12)] active:bg-purple-500/25"
                        : "border-transparent font-medium text-zinc-300 [@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/[0.045] [@media(hover:hover)_and_(pointer:fine)]:hover:text-white active:bg-white/10 active:text-white",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-9 shrink-0 items-center justify-center rounded-lg border",
                        "motion-safe:transition-[background-color,border-color,color] motion-safe:duration-150 motion-reduce:transition-none",
                        resolvedPathname.startsWith("/feedback")
                          ? "border-purple-400/35 bg-purple-500/25 text-purple-200 shadow-[0_0_14px_rgba(168,85,247,0.22)]"
                          : "border-white/[0.06] bg-white/[0.035] text-zinc-400 [@media(hover:hover)_and_(pointer:fine)]:group-hover:border-purple-500/25 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/15 [@media(hover:hover)_and_(pointer:fine)]:group-hover:text-purple-200",
                      )}
                    >
                      <MessageSquare className="size-[18px]" />
                    </span>
                    <span className="truncate whitespace-nowrap">Feedback</span>
                  </Link>
                </li>
              </ul>
            </nav>

            {!user && !authPending && (
              <div className="shrink-0 border-t border-white/[0.07] bg-black/25 p-3.5">
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    setLoginModalMode("login");
                    setLoginModalOpen(true);
                  }}
                  onFocus={() => void prefetchLoginMenu()}
                  onPointerDown={(e) => {
                    if (e.button === 0) void prefetchLoginMenu();
                  }}
                  className={cn(
                    "group flex w-full min-h-[46px] items-center gap-3.5 rounded-xl border border-purple-500/25 bg-purple-500/12 px-3 py-2.5 text-left text-[15px] font-semibold tracking-[-0.01em] text-purple-100",
                    "[@media(hover:hover)_and_(pointer:fine)]:hover:border-purple-400/40 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-purple-500/20 [@media(hover:hover)_and_(pointer:fine)]:hover:text-white",
                    "motion-safe:transition-[background-color,border-color,color,transform] motion-safe:duration-150 motion-safe:active:scale-[0.98] motion-reduce:transition-none motion-reduce:transform-none",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
                  )}
                >
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-purple-400/30 bg-purple-500/20 text-purple-200 [@media(hover:hover)_and_(pointer:fine)]:group-hover:bg-purple-500/30">
                    <LogIn className="size-[18px]" />
                  </span>
                  <span className="truncate whitespace-nowrap">Entrar</span>
                </button>
              </div>
            )}
          </aside>
        </>
      )}

      {/* =========================================================
          CONTEÚDO PRINCIPAL
      ========================================================== */}
      <ShellMain isBannerPage={isBannerPage} />

      {/* =========================================================
          MODAL DE ENTRAR NA CONTA
      ========================================================== */}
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

      {/* =========================================================
          RODAPÉ INSTITUCIONAL EXCLUSIVO DA PÁGINA INICIAL ("/")
          - Carregamento sob demanda via IntersectionObserver
          - Visível exclusivamente na rota inicial ("/")
          - Ocultado em todas as demais rotas sem deixar espaços ou margens vazias
      ========================================================== */}
      {isHomePage && <HomeFooterLazy />}

      {/* =========================================================
          NOTIFICAÇÃO MODERNA DE SALVAMENTO DO PERFIL (CANTO SUPERIOR)
      ========================================================== */}
      <ProfileSaveNotification />

    </div>,
  );
}
