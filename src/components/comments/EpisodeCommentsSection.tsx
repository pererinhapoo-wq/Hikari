import React, {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  getKnownViewerId,
  invalidateAccountProfileCache,
  invalidatePublicProfileCacheByUserId,
} from "@/lib/profile-client-cache";
import { invalidateRouterRoutes } from "@/lib/router-invalidation";
import {
  AlertTriangle,
  ArrowUp,
  Ban,
  CheckCircle2,
  ChevronDown,
  Edit3,
  EyeOff,
  Flag,
  Forward,
  Image as ImageIcon,
  Loader2,
  LogIn,
  LogOut,
  MessageCircle,
  MessageSquare,
  MoreVertical,
  Pin,
  Search,
  Send,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  UserCircle,
  UserPlus,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { signOut, getBearerToken } from "@/lib/auth/client";
import {
  cleanupAbandonedUploads,
  isManagedVercelBlobUrlClient,
} from "@/lib/storage/image-storage-client";

const LazyLoginMenu = lazy(() =>
  import("@/components/LoginMenu").then((mod) => ({
    default: mod.LoginMenu,
  })),
);
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { usePublicSettings } from "@/lib/settings/use-public-settings";
import { getProfile } from "@/lib/profile.functions";
import { isHikariAdmin } from "@/lib/auth/admin";
import { cn } from "@/lib/utils";
import { useScrollLock } from "@/lib/scroll-lock";
import { TypingIndicator } from "@/components/comments/TypingIndicator";
import { useCommentTyping } from "@/components/comments/useCommentTyping";
import {
  type AppliedNewCommentsPayload,
  useCommentUpdates,
} from "@/components/comments/useCommentUpdates";
import { fetchWithAdaptiveChallenge } from "@/lib/security/adaptive-challenge-client";
import {
  PererinhaIdentity,
  PERERINHA_WORDMARK_LINE_CLASSES,
} from "@/components/ui/PererinhaIdentity";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import {
  isPererinhaUser,
  resolveReplyTargetIdentity,
} from "@/lib/identity/pererinha";

/* ========================================================= */
/* TIPO DO COMENTÁRIO                                        */
/* ========================================================= */
export type Comment = {
  id: string;
  animeId: string;
  episodeId: string;
  content: string;
  imageUrl: string | null;
  parentId: string | null;
  isSpoiler: boolean;
  isPinned?: boolean;
  pinnedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  userId: string;
  userName: string | null;
  userImage: string | null;
  userNick?: string | null;
  likes: number;
  dislikes: number;
  liked: boolean;
  disliked: boolean;
  userReaction?: "like" | "dislike" | null;
};

/* ========================================================= */
/* TIPO DA ORDENAÇÃO                                         */
/* ========================================================= */
export type SortBy = "highlight" | "recent" | "oldest";

/* ========================================================= */
/* TIPO DA DENÚNCIA                                          */
/* ========================================================= */
export type ReportReason =
  | "spam"
  | "hate"
  | "spoiler"
  | "sexual"
  | "harassment"
  | "other";

export interface EpisodeCommentsSectionProps {
  animeId: string;
  episodeId: string;
  animeTitle: string;
  episodeNumber?: number;
  targetCommentId?: string;
  hideCommunityAndSettings?: boolean;
}

/* ========================================================= */
/* TRANSIÇÕES DISCRETAS COM SUPORTE A REDUCED MOTION         */
/* ========================================================= */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function usePresence(open: boolean, exitMs = 135) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (open) {
      setMounted(true);
      if (prefersReducedMotion()) {
        setVisible(true);
        return;
      }
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs);
    return () => window.clearTimeout(timer);
  }, [open, exitMs]);

  return {
    mounted: open || mounted,
    visible: open && visible,
    closing: !open && mounted,
  };
}

function useModalPresence<T>(value: T | null, exitMs = 150) {
  const [cachedItem, setCachedItem] = useState<T | null>(value);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (value !== null) {
      setCachedItem(value);
      if (prefersReducedMotion()) {
        setVisible(true);
        return;
      }
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    if (prefersReducedMotion()) {
      setCachedItem(null);
      return;
    }
    const timer = window.setTimeout(() => setCachedItem(null), exitMs);
    return () => window.clearTimeout(timer);
  }, [value, exitMs]);

  return {
    item: value ?? cachedItem,
    visible: value !== null && visible,
    closing: value === null && cachedItem !== null,
  };
}

/* ========================================================= */
/* TEMPO RELATIVO AUTOMÁTICO (SEM TIMERS DUPLICADOS)         */
/* ========================================================= */
function parseCommentDate(value: string): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const hasExplicitTimezone = /(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(trimmed);
  const normalized =
    !hasExplicitTimezone &&
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed;

  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatRelativeCommentTime(value: string, nowMs: number): string {
  const date = parseCommentDate(value);
  if (!date) return "";

  const publishedMs = date.getTime();
  const diffMs = nowMs - publishedMs;

  if (diffMs < 60_000) {
    return "Agora";
  }

  const diffMinutes = Math.floor(diffMs / 60_000);
  if (diffMinutes < 60) {
    return diffMinutes === 1 ? "1 minuto" : `${diffMinutes} minutos`;
  }

  const diffHours = Math.floor(diffMs / 3_600_000);
  if (diffHours < 24) {
    return diffHours === 1 ? "1 hora" : `${diffHours} horas`;
  }

  const nowDate = new Date(nowMs);
  let totalMonths =
    (nowDate.getFullYear() - date.getFullYear()) * 12 +
    (nowDate.getMonth() - date.getMonth());

  if (totalMonths > 0) {
    const maxDayInNowMonth = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth() + 1,
      0,
    ).getDate();
    const targetDay = Math.min(date.getDate(), maxDayInNowMonth);
    const anniversaryInCurrentMonth = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      targetDay,
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
      date.getMilliseconds(),
    ).getTime();

    if (nowMs < anniversaryInCurrentMonth) {
      totalMonths -= 1;
    }
  }

  if (totalMonths >= 12) {
    const years = Math.floor(totalMonths / 12);
    return years === 1 ? "1 ano" : `${years} anos`;
  }

  if (totalMonths >= 1) {
    return totalMonths === 1 ? "1 mês" : `${totalMonths} meses`;
  }

  const days = Math.max(1, Math.floor(diffMs / 86_400_000));
  return days === 1 ? "1 dia" : `${days} dias`;
}

function getNextRelativeTickDelayMs(
  items: ReadonlyArray<{ createdAt: string }>,
  nowMs: number,
): number | null {
  if (items.length === 0) return null;

  let minDelayMs = 300_000;

  for (const item of items) {
    const date = parseCommentDate(item.createdAt);
    if (!date) continue;

    const elapsedMs = nowMs - date.getTime();
    let delayMs: number;

    if (elapsedMs < 0) {
      delayMs = 60_000 - elapsedMs;
    } else if (elapsedMs < 3_600_000) {
      delayMs = 60_000 - (elapsedMs % 60_000);
    } else if (elapsedMs < 86_400_000) {
      delayMs = 3_600_000 - (elapsedMs % 3_600_000);
    } else {
      delayMs = 86_400_000 - (elapsedMs % 86_400_000);
    }

    if (delayMs < minDelayMs) {
      minDelayMs = delayMs;
    }
  }

  return Math.max(1_000, minDelayMs + 80);
}

function useRelativeTimeNow(
  items: ReadonlyArray<{ createdAt: string }>,
): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const nowMsRef = useRef(nowMs);
  nowMsRef.current = nowMs;

  useEffect(() => {
    if (typeof window === "undefined" || items.length === 0) {
      return;
    }

    let timerId: number | null = null;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const syncIfChanged = (forceFreshOnStale = false) => {
      const currentNow = Date.now();
      const prevNow = nowMsRef.current;
      const changed =
        (forceFreshOnStale && currentNow - prevNow > 5_000) ||
        items.some(
          (item) =>
            formatRelativeCommentTime(item.createdAt, prevNow) !==
            formatRelativeCommentTime(item.createdAt, currentNow),
        );
      if (changed) {
        nowMsRef.current = currentNow;
        setNowMs(currentNow);
      }
      return currentNow;
    };

    const scheduleNext = (referenceNow: number) => {
      clearTimer();
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        return;
      }
      const delay = getNextRelativeTickDelayMs(items, referenceNow);
      if (delay === null) return;

      timerId = window.setTimeout(() => {
        const updatedNow = syncIfChanged(false);
        scheduleNext(updatedNow);
      }, delay);
    };

    const initialNow = syncIfChanged(true);
    scheduleNext(initialNow);

    const handleVisibilityOrFocus = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        clearTimer();
        return;
      }
      const updatedNow = syncIfChanged();
      scheduleNext(updatedNow);
    };

    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
    window.addEventListener("focus", handleVisibilityOrFocus);

    return () => {
      clearTimer();
      document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
      window.removeEventListener("focus", handleVisibilityOrFocus);
    };
  }, [items]);

  return nowMs;
}

/* ========================================================= */
/* TELA DE CARREGAMENTO DOS COMENTÁRIOS COM ELIZABETH (HIKARI) */
/* ========================================================= */
export function ElizabethCommentsLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="py-8 px-4 flex items-center justify-center gap-3 text-center"
    >
      <div
        className="size-5 rounded-full border-2 border-[#a855f7]/25 border-t-[#c084fc] animate-spin shadow-[0_0_12px_rgba(168,85,247,0.45)] shrink-0"
        aria-hidden="true"
      />
      <p className="text-sm font-medium tracking-wide text-white/85 select-none">
        Carregando os comentários...
      </p>
    </div>
  );
}

/* ========================================================= */
/* COMENTÁRIOS DO EPISÓDIO (HIKARI / WATCH)                  */
/* ========================================================= */
export function EpisodeCommentsSection({
  animeId,
  episodeId,
  animeTitle,
  episodeNumber,
  targetCommentId,
  hideCommunityAndSettings = false,
}: EpisodeCommentsSectionProps) {
  const { settings } = usePublicSettings();

  const [text, setText] =
    useState("");

  const [isSpoiler, setIsSpoiler] =
    useState(false);

  const [comments, setComments] =
    useState<Comment[]>([]);

  const [loading, setLoading] =
    useState(true);

  const [sending, setSending] =
    useState(false);

  const [pendingReactionIds, setPendingReactionIds] =
    useState<Record<string, boolean>>({});

  const inFlightReactionsRef =
    useRef<Set<string>>(new Set());

  const [rootOrder, setRootOrder] =
    useState<string[]>([]);

  const [replyingId, setReplyingId] =
    useState<string | null>(null);

  const [replyText, setReplyText] =
    useState("");

  const [replyIsSpoiler, setReplyIsSpoiler] =
    useState(false);

  const [replySending, setReplySending] =
    useState(false);

  const [error, setError] =
    useState("");

  /* Paginação progressiva do backend */
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [totalRoots, setTotalRoots] = useState<number | null>(null);
  const requestIdRef = useRef<number>(0);

  const [loginOpen, setLoginOpen] =
    useState(false);

  const [sessionLoadingState, setSessionLoadingState] =
    useState(true);

  const commentsSectionRef =
    useRef<HTMLElement | null>(null);

  const [newCommentId, setNewCommentId] =
    useState<string | null>(null);

  const newCommentTimeoutRef =
    useRef<number | null>(null);

  const [commentsBaselineSince, setCommentsBaselineSince] =
    useState<string | null>(null);

  const [revealedCommentIds, setRevealedCommentIds] =
    useState<Record<string, boolean>>({});

  const [collapsedCommentIds, setCollapsedCommentIds] = useState<Set<string>>(() => new Set());
  const [collapsedReplyIds, setCollapsedReplyIds] = useState<Set<string>>(() => new Set());
  const [collapsedThreadIds, setCollapsedThreadIds] = useState<Set<string>>(() => new Set());

  const toggleCommentCollapse = useCallback((id: string) => {
    setCollapsedCommentIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleReplyCollapse = useCallback((id: string) => {
    setCollapsedReplyIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleThreadCollapse = useCallback((id: string) => {
    setCollapsedThreadIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const revealedTimerRef =
    useRef<number | null>(null);

  const ownCommentIdsRef =
    useRef<Set<string>>(new Set());

  const loadedCommentIds = useMemo(
    () => new Set(comments.map((c) => c.id)),
    [comments],
  );

  useEffect(() => {
    ownCommentIdsRef.current.clear();
    if (revealedTimerRef.current !== null) {
      window.clearTimeout(revealedTimerRef.current);
      revealedTimerRef.current = null;
    }
    setRevealedCommentIds({});
  }, [animeId, episodeId]);

  useEffect(() => {
    return () => {
      if (revealedTimerRef.current !== null) {
        window.clearTimeout(revealedTimerRef.current);
      }
    };
  }, []);



  /* ====================================================== */
  /* IMAGEM DO COMENTÁRIO                                   */
  /* ====================================================== */

  const [commentImage, setCommentImage] =
    useState<File | null>(null);

  const [commentImagePreview, setCommentImagePreview] =
    useState<string | null>(null);

  const [imageUploading, setImageUploading] =
    useState(false);

  const imageInputRef =
    useRef<HTMLInputElement | null>(null);

  /* ====================================================== */
  /* GIF                                                     */
  /* ====================================================== */

  const [gifOpen, setGifOpen] =
    useState(false);

  // Bloqueio e restauração da rolagem gerenciados de forma unificada abaixo para todas as janelas

  const [gifSearch, setGifSearch] =
    useState("");

  const [gifResults, setGifResults] =
    useState<
      Array<{
        id: string;
        url: string;
        preview: string;
        title: string;
      }>
    >([]);

  const [gifLoading, setGifLoading] =
    useState(false);

  const [gifError, setGifError] =
    useState("");

  const [selectedGifUrl, setSelectedGifUrl] =
    useState<string | null>(null);

  const gifSearchInputRef =
    useRef<HTMLInputElement | null>(null);

  const gifGalleryInputRef =
    useRef<HTMLInputElement | null>(null);

  const gifCacheRef = useRef<
    Map<
      string,
      Array<{
        id: string;
        url: string;
        preview: string;
        title: string;
      }>
    >
  >(new Map());

  const gifAbortRef = useRef<AbortController | null>(null);
  const gifRequestIdRef = useRef(0);
  const lastGifQueryRef = useRef<string | null>(null);
  const gifInFlightQueryRef = useRef<string | null>(null);
  const gifDebounceRef = useRef<number | null>(null);

  /* ====================================================== */
  /* IMAGEM E GIF DAS RESPOSTAS                             */
  /* ====================================================== */

  const [replyCommentImage, setReplyCommentImage] =
    useState<File | null>(null);

  const [replyCommentImagePreview, setReplyCommentImagePreview] =
    useState<string | null>(null);

  const [replyImageUploading, setReplyImageUploading] =
    useState(false);

  const replyImageInputRef =
    useRef<HTMLInputElement | null>(null);

  const [replySelectedGifUrl, setReplySelectedGifUrl] =
    useState<string | null>(null);

  const [replyError, setReplyError] =
    useState("");

  const [gifPickerTarget, setGifPickerTarget] =
    useState<"root" | "reply">("root");

  const clearReplyImageState = useCallback(() => {
    setReplyCommentImage(null);
    setReplyCommentImagePreview(null);
  }, []);

  useEffect(() => {
    if (!replyCommentImagePreview) return;
    return () => {
      URL.revokeObjectURL(replyCommentImagePreview);
    };
  }, [replyCommentImagePreview]);

  const handleSelectReplyImage = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;

    if (
      ![
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
      ].includes(file.type)
    ) {
      setReplyError("Escolha uma imagem JPG, PNG, WebP ou GIF.");
      event.target.value = "";
      return;
    }

    if (file.size > 10 * 1024 * 1024) {
      setReplyError("A imagem pode ter no máximo 10 MB.");
      event.target.value = "";
      return;
    }

    setReplyError("");
    setError("");
    setReplySelectedGifUrl(null);
    const previewUrl = URL.createObjectURL(file);
    setReplyCommentImage(file);
    setReplyCommentImagePreview(previewUrl);
    event.target.value = "";
  };

  const handleRemoveReplyImage = () => {
    setReplyError("");
    clearReplyImageState();
  };

  const handleRemoveReplyGif = () => {
    setReplyError("");
    setReplySelectedGifUrl(null);
  };

  const handleTriggerReplyImageSelect = useCallback(() => {
    replyImageInputRef.current?.click();
  }, []);

  /* ====================================================== */
  /* USUÁRIO ATUAL & SESSÃO                                  */
  /* ====================================================== */

  const { user: authUser, isPending: authUserPending } =
    useCurrentUserState();

  const getProfileFn =
    useServerFn(getProfile);

  const [userNick, setUserNick] =
    useState<string | null>(null);

  const [userMenuOpen, setUserMenuOpen] =
    useState(false);

  const [showMedia, setShowMedia] =
    useState<boolean>(() => {
      if (typeof window === "undefined") return true;
      try {
        const saved = localStorage.getItem("hikari_show_comment_media");
        return saved === null ? true : saved !== "false";
      } catch {
        return true;
      }
    });

  const handleToggleShowMedia = useCallback(() => {
    setShowMedia((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("hikari_show_comment_media", String(next));
      } catch {
        /* ignore storage error */
      }
      return next;
    });
  }, []);

  const [currentUserId, setCurrentUserId] =
    useState<string | null>(null);

  const [currentUserEmail, setCurrentUserEmail] =
    useState<string | null>(null);

  const [currentUserName, setCurrentUserName] =
    useState<string | null>(null);

  const [currentUserImage, setCurrentUserImage] =
    useState<string | null>(null);

  // Busca o nick real do perfil caso disponível
  useEffect(() => {
    if (!authUser?.id) {
      setUserNick(null);
      return;
    }
    let active = true;
    getProfileFn()
      .then((p) => {
        if (active && p?.nick) {
          setUserNick(p.nick);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [authUser?.id, getProfileFn]);

  // Tecla Escape gerenciada de forma unificada abaixo para menus e janelas

  const effectiveUserId =
    authUser?.id ?? currentUserId;

  const effectiveUserEmail =
    authUser?.primaryEmail ?? currentUserEmail;

  const effectiveUserName =
    authUser?.displayName ||
    userNick ||
    currentUserName ||
    (effectiveUserEmail
      ? effectiveUserEmail.split("@")[0]
      : "Usuário");

  const effectiveUserImage =
    authUser?.profileImageUrl ?? currentUserImage;

  const sessionLoading =
    (authUserPending || sessionLoadingState) && !effectiveUserId;

  const isAdmin =
    isHikariAdmin(
      effectiveUserEmail,
    );

  const {
    remoteTyping,
    remoteTypingCount,
    notifyTypingInput,
    stopTypingNow,
  } = useCommentTyping({
    animeId,
    episodeId,
    viewerUserId: effectiveUserId ?? null,
    sessionReady: !sessionLoading,
    containerRef: commentsSectionRef,
    enabled: settings.modules.comments,
    externalPolling: false,
  });

  const handleApplyNewComments = useCallback(
    (payload: AppliedNewCommentsPayload) => {
      if (payload.comments.length > 0) {
        setComments((prev) => {
          const existingIds = new Set(prev.map((c) => c.id));
          const newRoots: Comment[] = [];
          const newNonRoots: Comment[] = [];

          for (const item of payload.comments) {
            if (existingIds.has(item.id)) continue;
            existingIds.add(item.id);
            if (!item.parentId) {
              newRoots.push(item);
            } else {
              newNonRoots.push(item);
            }
          }

          if (newRoots.length === 0 && newNonRoots.length === 0) {
            return prev;
          }

          newRoots.sort(
            (a, b) =>
              new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
          );

          return [...newRoots, ...prev, ...newNonRoots];
        });

        setRootOrder((prev) => {
          const existingSet = new Set(prev);
          const incomingRoots = payload.comments
            .filter((c) => !c.parentId && !existingSet.has(c.id))
            .sort(
              (a, b) =>
                new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
            )
            .map((c) => c.id);

          if (incomingRoots.length === 0) return prev;
          return [...incomingRoots, ...prev];
        });
      }

      if (payload.totalCount !== null) {
        setTotalCount(payload.totalCount);
      }
      if (payload.totalRoots !== null) {
        setTotalRoots(payload.totalRoots);
      }
      if (payload.serverTime) {
        setCommentsBaselineSince(payload.serverTime);
      }

      if (payload.newIds.length > 0) {
        const highlightMap: Record<string, boolean> = {};
        for (const id of payload.newIds) {
          highlightMap[id] = true;
        }
        setRevealedCommentIds(highlightMap);
        if (revealedTimerRef.current !== null) {
          window.clearTimeout(revealedTimerRef.current);
        }
        revealedTimerRef.current = window.setTimeout(() => {
          setRevealedCommentIds({});
          revealedTimerRef.current = null;
        }, 3200);
      }
    },
    [],
  );

  const {
    pendingNewCount,
    isRevealingNewComments,
    revealNewComments,
  } = useCommentUpdates({
    animeId,
    episodeId,
    viewerUserId: effectiveUserId ?? null,
    sessionReady: !sessionLoading,
    baselineSince: commentsBaselineSince,
    loadedCommentIds,
    ownCommentIdsRef,
    containerRef: commentsSectionRef,
    enabled: settings.modules.comments,
    includeTyping: false,
    onApplyNewComments: handleApplyNewComments,
  });

  /* ====================================================== */
  /* DESTAQUE DA NOTIFICAÇÃO                                */
  /* ====================================================== */

  const [
    highlightedCommentId,
    setHighlightedCommentId,
  ] = useState<string | null>(
    null,
  );

  /* ====================================================== */
  /* ORDENAÇÃO / FILTRO                                      */
  /* ====================================================== */

  const [sortBy, setSortBy] =
    useState<SortBy>("highlight");

  const [sortDropdownOpen, setSortDropdownOpen] =
    useState(false);

  /* ====================================================== */
  /* MODERAÇÃO                                               */
  /* ====================================================== */

  const [menuOpenId, setMenuOpenId] =
    useState<string | null>(null);

  const [moderatingId, setModeratingId] =
    useState<string | null>(null);

  const [reportingComment, setReportingComment] =
    useState<Comment | null>(null);

  const [reportReason, setReportReason] =
    useState<ReportReason | "">("");

  const [reportSending, setReportSending] =
    useState(false);

  const [spamComment, setSpamComment] =
    useState<Comment | null>(null);

  const [moderationSuccess, setModerationSuccess] =
    useState("");
  const [moderationSuccessVisible, setModerationSuccessVisible] =
    useState(false);
  const successTimerRef = useRef<number | null>(null);
  const exitTimerRef = useRef<number | null>(null);

  const clearModerationSuccess = useCallback(() => {
    if (successTimerRef.current) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }
    setModerationSuccessVisible(false);
    setModerationSuccess("");
  }, []);

  const showModerationSuccess = useCallback((message: string) => {
    if (successTimerRef.current) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
    if (exitTimerRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = null;
    }

    setModerationSuccess(message);
    setModerationSuccessVisible(false);

    window.requestAnimationFrame(() => {
      setModerationSuccessVisible(true);
    });

    successTimerRef.current = window.setTimeout(() => {
      setModerationSuccessVisible(false);
      exitTimerRef.current = window.setTimeout(() => {
        setModerationSuccess("");
      }, 350);
    }, 4500);
  }, []);

  const handleDismissSuccess = useCallback(() => {
    if (successTimerRef.current) {
      window.clearTimeout(successTimerRef.current);
      successTimerRef.current = null;
    }
    setModerationSuccessVisible(false);
    exitTimerRef.current = window.setTimeout(() => {
      setModerationSuccess("");
    }, 350);
  }, []);

  useEffect(() => {
    return () => {
      if (successTimerRef.current) window.clearTimeout(successTimerRef.current);
      if (exitTimerRef.current) window.clearTimeout(exitTimerRef.current);
    };
  }, []);

  /* ====================================================== */
  /* EDIÇÃO                                                  */
  /* ====================================================== */

  const [editingComment, setEditingComment] =
    useState<Comment | null>(null);

  const [editText, setEditText] =
    useState("");

  const [editIsSpoiler, setEditIsSpoiler] =
    useState(false);

  const [editSaving, setEditSaving] =
    useState(false);

  /* ====================================================== */
  /* EXCLUSÃO                                                */
  /* ====================================================== */

  const [deletingComment, setDeletingComment] =
    useState<Comment | null>(null);

  const [deleteSending, setDeleteSending] =
    useState(false);

  // Controla o bloqueio e restauração da rolagem da página quando qualquer janela estiver aberta
  const isAnyModalOpen = Boolean(
    gifOpen ||
    editingComment ||
    deletingComment ||
    reportingComment ||
    spamComment,
  );

  const userDropdownMenu = usePresence(userMenuOpen, 135);
  const gifModal = usePresence(gifOpen, 150);
  const editModal = useModalPresence(editingComment, 150);
  const deleteModal = useModalPresence(deletingComment, 150);
  const reportModal = useModalPresence(reportingComment, 150);
  const spamModal = useModalPresence(spamComment, 150);
  const activeEditingComment = editModal.item;
  const activeDeletingComment = deleteModal.item;
  const activeReportingComment = reportModal.item;
  const activeSpamComment = spamModal.item;

  useScrollLock(isAnyModalOpen);

  const handleCancelEdit = () => {
    if (!editSaving) {
      setEditingComment(null);
      setEditText("");
      setEditIsSpoiler(false);
      setMenuOpenId(null);
      setUserMenuOpen(false);
      setSortDropdownOpen(false);
    }
  };

  const handleCancelDelete = () => {
    if (!deleteSending) {
      setDeletingComment(null);
      setMenuOpenId(null);
      setUserMenuOpen(false);
      setSortDropdownOpen(false);
    }
  };

  const handleCancelReport = () => {
    if (!reportSending) {
      setReportingComment(null);
      setReportReason("");
      setMenuOpenId(null);
      setUserMenuOpen(false);
      setSortDropdownOpen(false);
    }
  };

  const handleCancelSpam = () => {
    if (!moderatingId) {
      setSpamComment(null);
      setMenuOpenId(null);
      setUserMenuOpen(false);
      setSortDropdownOpen(false);
    }
  };

  // Tecla Escape para fechar menus, submenus e janelas de ações
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        if (!editSaving && editingComment) {
          setEditingComment(null);
          setEditText("");
          setEditIsSpoiler(false);
        }
        if (!deleteSending && deletingComment) {
          setDeletingComment(null);
        }
        if (!reportSending && reportingComment) {
          setReportingComment(null);
          setReportReason("");
        }
        if (!moderatingId && spamComment) {
          setSpamComment(null);
        }
        if (gifOpen) {
          setGifOpen(false);
        }
        setMenuOpenId(null);
        setUserMenuOpen(false);
        setLoginOpen(false);
        setSortDropdownOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () =>
      window.removeEventListener("keydown", handleKeyDown);
  }, [
    userMenuOpen,
    loginOpen,
    sortDropdownOpen,
    menuOpenId,
    editingComment,
    editSaving,
    deletingComment,
    deleteSending,
    reportingComment,
    reportSending,
    spamComment,
    moderatingId,
    gifOpen,
  ]);

  /* ====================================================== */
  /* LIMPAR PREVIEW QUANDO A IMAGEM MUDA                     */
  /* ====================================================== */

  useEffect(() => {
    if (!commentImage) {
      setCommentImagePreview(null);
      return;
    }

    const previewUrl =
      URL.createObjectURL(
        commentImage,
      );

    setCommentImagePreview(
      previewUrl,
    );

    return () => {
      URL.revokeObjectURL(
        previewUrl,
      );
    };
  }, [
    commentImage,
  ]);

  /* ====================================================== */
  /* SELECIONAR IMAGEM                                      */
  /* ====================================================== */

  const handleSelectImage = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file =
      event.target.files?.[0];

    if (!file) {
      return;
    }

    if (
      ![
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/gif",
      ].includes(file.type)
    ) {
      setError(
        "Escolha uma imagem JPG, PNG, WebP ou GIF.",
      );

      event.target.value = "";

      return;
    }

    if (
      file.size >
      10 * 1024 * 1024
    ) {
      setError(
        "A imagem pode ter no máximo 10 MB.",
      );

      event.target.value = "";

      return;
    }

    setError("");
    setSelectedGifUrl(null);

    setCommentImage(
      file,
    );
  };

  /* ====================================================== */
  /* REMOVER IMAGEM                                         */
  /* ====================================================== */

  const handleRemoveImage = () => {
    setCommentImage(
      null,
    );

    setCommentImagePreview(
      null,
    );

    if (imageInputRef.current) {
      imageInputRef.current.value =
        "";
    }
  };

  /* ====================================================== */
  /* UPLOAD DA IMAGEM                                       */
  /* ====================================================== */

  const cleanupOrphanCommentImage = useCallback(
    async (asset: { fileId: string | null; url: string }) => {
      if (!asset.fileId) return;
      try {
        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (bearer) {
          headers["Authorization"] = `Bearer ${bearer}`;
        }

        await fetch("/api/upload-comment-image", {
          method: "DELETE",
          credentials: "include",
          headers,
          body: JSON.stringify({
            fileId: asset.fileId,
            url: asset.url,
          }),
          keepalive: true,
        });
      } catch {
        // Fail-open: falha na limpeza nunca interrompe o tratamento de erro do envio
      }
    },
    [],
  );

  const uploadCommentImage = async (
    file: File,
  ): Promise<{ url: string; fileId: string | null }> => {
    if (typeof window === "undefined") {
      throw new Error("Navegador necessário.");
    }

    const lowerName = (file.name || "").toLowerCase();
    const mimeType =
      file.type ||
      (lowerName.endsWith(".gif")
        ? "image/gif"
        : lowerName.endsWith(".png")
          ? "image/png"
          : lowerName.endsWith(".webp")
            ? "image/webp"
            : lowerName.endsWith(".jpg") || lowerName.endsWith(".jpeg")
              ? "image/jpeg"
              : "");

    const bearer = getBearerToken();
    const authHeaders: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (bearer) {
      authHeaders["Authorization"] = `Bearer ${bearer}`;
    }

    const authResponse = await fetch("/api/upload-comment-image", {
      method: "POST",
      credentials: "include",
      headers: authHeaders,
      body: JSON.stringify({
        filename: file.name || "comment-image.jpg",
        mimeType,
        sizeBytes: file.size,
      }),
    });

    let authData: {
      error?: string;
      authVersion?: string;
      uploadUrl?: string;
      token?: string;
      checks?: string;
      folder?: string;
      fileName?: string;
      useUniqueFileName?: string;
    } = {};

    try {
      authData = await authResponse.json();
    } catch {
      authData = {};
    }

    if (!authResponse.ok) {
      throw new Error(
        authData?.error ||
          `Não foi possível autorizar o envio da imagem (${authResponse.status}).`,
      );
    }

    if (!authData.uploadUrl || !authData.token || !authData.fileName) {
      throw new Error(
        "Resposta de autorização de upload do ImageKit incompleta.",
      );
    }

    const formData = new FormData();
    formData.append("file", file, authData.fileName);
    formData.append("fileName", authData.fileName);
    formData.append("folder", authData.folder || "/hikari/comments");
    formData.append("useUniqueFileName", authData.useUniqueFileName || "true");
    if (authData.checks) {
      formData.append("checks", authData.checks);
    }
    formData.append("token", authData.token);

    const uploadResponse = await fetch(authData.uploadUrl, {
      method: "POST",
      body: formData,
    });

    let uploadData: {
      url?: string;
      fileId?: string;
      message?: string;
    } = {};

    try {
      uploadData = await uploadResponse.json();
    } catch {
      uploadData = {};
    }

    if (!uploadResponse.ok || !uploadData.url) {
      throw new Error(
        uploadData?.message ||
          "Não foi possível concluir o envio da imagem para o ImageKit.",
      );
    }

    return {
      url: uploadData.url,
      fileId: typeof uploadData.fileId === "string" ? uploadData.fileId : null,
    };
  };

  /* ====================================================== */
  /* GIF                                                      */
  /* ====================================================== */

  const searchGifs = useCallback(
    async (query: string, force = false) => {
      const apiKey = import.meta.env.VITE_KLIPY_API_KEY?.trim();

      if (!apiKey) {
        setGifError(
          "Configure VITE_KLIPY_API_KEY no Vercel para usar a busca de GIFs.",
        );
        setGifResults([]);
        return;
      }

      const trimmed = query.trim();
      const cacheKey = trimmed.toLowerCase();

      if (!force) {
        const cached = gifCacheRef.current.get(cacheKey);
        if (cached) {
          gifAbortRef.current?.abort();
          gifAbortRef.current = null;
          lastGifQueryRef.current = cacheKey;
          setGifError("");
          setGifLoading(false);
          setGifResults(cached);
          return;
        }
      }

      gifAbortRef.current?.abort();
      const controller = new AbortController();
      gifAbortRef.current = controller;
      gifInFlightQueryRef.current = cacheKey;
      const requestId = ++gifRequestIdRef.current;

      try {
        setGifLoading(true);
        setGifError("");

        const encodedKey = encodeURIComponent(apiKey);
        const endpoint = trimmed
          ? `https://api.klipy.com/api/v1/${encodedKey}/gifs/search`
          : `https://api.klipy.com/api/v1/${encodedKey}/gifs/trending`;

        const params = new URLSearchParams({
          per_page: "24",
          content_filter: "medium",
          locale: "br",
        });

        if (trimmed) {
          params.set("q", trimmed);
        }

        const response = await fetch(`${endpoint}?${params.toString()}`, {
          signal: controller.signal,
        });

        const data = await response.json();

        if (
          controller.signal.aborted ||
          gifRequestIdRef.current !== requestId
        ) {
          return;
        }

        if (!response.ok || data?.result === false) {
          throw new Error(
            data?.message || data?.error || "Não foi possível buscar GIFs.",
          );
        }

        const rawList = Array.isArray(data?.data?.data)
          ? data.data.data
          : Array.isArray(data?.data)
            ? data.data
            : Array.isArray(data)
              ? data
              : [];

        const results = rawList
          .map((gif: any) => {
            if (gif?.type === "ad") return null;
            const mediaBag = gif?.file ?? gif?.files ?? gif?.formats;

            const url =
              mediaBag?.md?.gif?.url ||
              mediaBag?.hd?.gif?.url ||
              mediaBag?.sm?.gif?.url ||
              mediaBag?.md?.webp?.url ||
              mediaBag?.hd?.webp?.url ||
              gif?.url;

            const preview =
              mediaBag?.sm?.gif?.url ||
              mediaBag?.xs?.gif?.url ||
              mediaBag?.md?.gif?.url ||
              mediaBag?.sm?.webp?.url ||
              mediaBag?.preview?.url ||
              url;

            const id = String(gif?.id ?? gif?.slug ?? "");
            const title = typeof gif?.title === "string" ? gif.title : "GIF";

            if (!id || typeof url !== "string" || typeof preview !== "string") {
              return null;
            }

            return {
              id,
              url,
              preview,
              title,
            };
          })
          .filter(
            (
              gif: any,
            ): gif is {
              id: string;
              url: string;
              preview: string;
              title: string;
            } => Boolean(gif),
          );

        if (gifCacheRef.current.size >= 30) {
          const oldestKey = gifCacheRef.current.keys().next().value;
          if (typeof oldestKey === "string") {
            gifCacheRef.current.delete(oldestKey);
          }
        }
        gifCacheRef.current.set(cacheKey, results);
        lastGifQueryRef.current = cacheKey;
        setGifResults(results);
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        const safeErrMsg =
          err instanceof Error
            ? err.message.split(apiKey).join("[REDACTED]")
            : "Não foi possível buscar GIFs.";
        console.error("ERRO AO BUSCAR GIFS KLIPY:", safeErrMsg);

        if (gifRequestIdRef.current === requestId) {
          setGifResults([]);
          setGifError(safeErrMsg);
        }
      } finally {
        if (gifRequestIdRef.current === requestId) {
          gifInFlightQueryRef.current = null;
          setGifLoading(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (!gifOpen) {
      if (gifDebounceRef.current !== null) {
        window.clearTimeout(gifDebounceRef.current);
        gifDebounceRef.current = null;
      }
      gifAbortRef.current?.abort();
      gifAbortRef.current = null;
      gifInFlightQueryRef.current = null;
      return;
    }

    const normalized = gifSearch.trim().toLowerCase();
    if (
      lastGifQueryRef.current === normalized ||
      gifInFlightQueryRef.current === normalized
    ) {
      return;
    }

    if (gifDebounceRef.current !== null) {
      window.clearTimeout(gifDebounceRef.current);
    }

    gifDebounceRef.current = window.setTimeout(() => {
      gifDebounceRef.current = null;
      void searchGifs(gifSearch);
    }, 350);

    return () => {
      if (gifDebounceRef.current !== null) {
        window.clearTimeout(gifDebounceRef.current);
        gifDebounceRef.current = null;
      }
    };
  }, [gifOpen, gifSearch, searchGifs]);

  useEffect(() => {
    return () => {
      if (gifDebounceRef.current !== null) {
        window.clearTimeout(gifDebounceRef.current);
      }
      gifAbortRef.current?.abort();
    };
  }, []);

  const openGifPicker = useCallback(() => {
    setGifOpen(true);
    setGifError("");

    const normalized = gifSearch.trim().toLowerCase();
    if (
      (gifResults.length === 0 || lastGifQueryRef.current !== normalized) &&
      gifInFlightQueryRef.current !== normalized
    ) {
      void searchGifs(gifSearch);
    }

    window.setTimeout(() => {
      gifSearchInputRef.current?.focus();
    }, 0);
  }, [gifResults.length, gifSearch, searchGifs]);

  const closeGifPicker = useCallback(() => {
    if (gifDebounceRef.current !== null) {
      window.clearTimeout(gifDebounceRef.current);
      gifDebounceRef.current = null;
    }
    gifAbortRef.current?.abort();
    gifAbortRef.current = null;
    gifInFlightQueryRef.current = null;
    setGifOpen(false);
    setGifError("");
    setMenuOpenId(null);
    setUserMenuOpen(false);
    setSortDropdownOpen(false);
  }, []);

  const handleSelectGif = useCallback(
    (url: string) => {
      if (gifPickerTarget === "reply") {
        setReplyError("");
        setReplySelectedGifUrl(url);
        clearReplyImageState();
      } else {
        setSelectedGifUrl(url);
        setCommentImage(null);
        setCommentImagePreview(null);

        if (imageInputRef.current) {
          imageInputRef.current.value = "";
        }
      }

      closeGifPicker();
    },
    [gifPickerTarget, clearReplyImageState, closeGifPicker],
  );

  const handleSelectGifFromGallery = (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file =
      event.target.files?.[0];

    if (!file) {
      return;
    }

    const isReplyTarget = gifPickerTarget === "reply";

    if (
      file.type !== "image/gif" &&
      !file.name.toLowerCase().endsWith(".gif")
    ) {
      if (isReplyTarget) {
        setReplyError("Escolha um arquivo GIF.");
      } else {
        setError("Escolha um arquivo GIF.");
      }

      event.target.value = "";

      return;
    }

    if (
      file.size >
      10 * 1024 * 1024
    ) {
      if (isReplyTarget) {
        setReplyError("O GIF pode ter no máximo 10 MB.");
      } else {
        setError("O GIF pode ter no máximo 10 MB.");
      }

      event.target.value = "";

      return;
    }

    if (isReplyTarget) {
      setReplyError("");
      setError("");
      setReplySelectedGifUrl(null);
      const previewUrl = URL.createObjectURL(file);
      setReplyCommentImage(file);
      setReplyCommentImagePreview(previewUrl);
      event.target.value = "";
    } else {
      setError("");
      setSelectedGifUrl(null);
      setCommentImage(file);
    }

    closeGifPicker();
  };

  const handleRemoveGif = () => {
    setSelectedGifUrl(null);
  };

  /* ====================================================== */
  /* CARREGAR SESSÃO                                         */
  /* ====================================================== */

  useEffect(() => {
    let cancelled = false;

    async function loadSession() {
      try {
        setSessionLoadingState(true);

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetch(
            "/api/auth/get-session",
            {
              method: "GET",
              credentials: "include",
              headers,
            },
          );

        if (!response.ok) {
          if (!cancelled) {
            setCurrentUserId(null);
            setCurrentUserEmail(null);
            setCurrentUserName(null);
            setCurrentUserImage(null);
          }

          return;
        }

        const data =
          await response.json();

        if (!cancelled) {
          setCurrentUserId(
            typeof data?.user?.id ===
              "string"
              ? data.user.id
              : null,
          );

          setCurrentUserEmail(
            typeof data?.user?.email ===
              "string"
              ? data.user.email
              : null,
          );

          setCurrentUserName(
            typeof data?.user?.name ===
              "string"
              ? data.user.name
              : null,
          );

          setCurrentUserImage(
            typeof data?.user?.image ===
              "string"
              ? data.user.image
              : null,
          );
        }
      } catch (err) {
        console.error(
          "ERRO AO CARREGAR SESSÃO:",
          err,
        );

        if (!cancelled) {
          setCurrentUserId(null);
          setCurrentUserEmail(null);
          setCurrentUserName(null);
          setCurrentUserImage(null);
        }
      } finally {
        if (!cancelled) {
          setSessionLoadingState(false);
        }
      }
    }

    if (!loginOpen) {
      void loadSession();
    }

    return () => {
      cancelled = true;
    };
  }, [loginOpen]);

  /* ====================================================== */
  /* CARREGAR COMENTÁRIOS COM PAGINAÇÃO PROGRESSIVA         */
  /* ====================================================== */

  const fetchComments = useCallback(
    async (targetSort: SortBy, cursor: string | null = null) => {
      if (!animeId || !episodeId) return;

      const isInitial = !cursor;
      const currentRequestId = ++requestIdRef.current;

      try {
        if (isInitial) {
          setLoading(true);
          setError("");
          setComments([]);
          setRootOrder([]);
          setNextCursor(null);
          setHasMore(false);
          setCommentsBaselineSince(null);
          setRevealedCommentIds({});
        } else {
          setLoadingMore(true);
          setLoadMoreError(null);
        }

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const params = new URLSearchParams({
          animeId,
          episodeId,
          sortBy: targetSort,
          limit: "25",
        });

        if (cursor) {
          params.set("cursor", cursor);
        } else if (targetCommentId) {
          params.set("targetCommentId", targetCommentId);
        }

        const response = await fetchWithAdaptiveChallenge(
          `/api/comments?${params.toString()}`,
          {
            method: "GET",
            credentials: "include",
            headers,
          },
        );

        if (!response.ok) {
          const errData = await response.json().catch(() => null);
          throw new Error(
            errData?.error || "Não foi possível carregar os comentários.",
          );
        }

        const data = await response.json();

        // Evita que respostas de requisições antigas sobrescrevam o episódio ou ordenação atual
        if (requestIdRef.current !== currentRequestId) {
          return;
        }

        const loaded: Comment[] = Array.isArray(data?.comments)
          ? data.comments
          : [];
        const newNextCursor: string | null =
          typeof data?.nextCursor === "string" ? data.nextCursor : null;
        const newHasMore: boolean = Boolean(data?.hasMore);
        const newTotalCount: number | null =
          typeof data?.totalCount === "number" ? data.totalCount : null;
        const newTotalRoots: number | null =
          typeof data?.totalRoots === "number" ? data.totalRoots : null;

        if (isInitial) {
          setComments(loaded);
          const roots = loaded.filter((c: Comment) => !c.parentId);
          setRootOrder(roots.map((c) => c.id));
          const resolvedBaseline =
            typeof data?.serverTime === "string" && data.serverTime.trim()
              ? data.serverTime.trim()
              : new Date().toISOString();
          setCommentsBaselineSince(resolvedBaseline);
        } else {
          setComments((prev) => {
            const existingIds = new Set(prev.map((c) => c.id));
            const newUnique = loaded.filter((c) => !existingIds.has(c.id));
            return [...prev, ...newUnique];
          });
          setRootOrder((prev) => {
            const existingSet = new Set(prev);
            const extraRoots = loaded
              .filter((c: Comment) => !c.parentId && !existingSet.has(c.id))
              .map((c) => c.id);
            return [...prev, ...extraRoots];
          });
        }

        setNextCursor(newNextCursor);
        setHasMore(newHasMore);
        if (newTotalCount !== null) setTotalCount(newTotalCount);
        if (newTotalRoots !== null) setTotalRoots(newTotalRoots);

        if (
          typeof data?.currentUserId === "string" &&
          data.currentUserId !== "dev-user"
        ) {
          setCurrentUserId(data.currentUserId);
        } else if (isInitial) {
          setCurrentUserId(null);
        }

        if (
          typeof data?.isAdmin === "boolean" &&
          data.isAdmin &&
          currentUserEmail
        ) {
          setCurrentUserEmail(currentUserEmail);
        }
      } catch (err) {
        if (requestIdRef.current !== currentRequestId) return;
        console.error(err);
        const msg =
          err instanceof Error
            ? err.message
            : "Não foi possível carregar os comentários.";
        if (isInitial) {
          setError(msg);
        } else {
          setLoadMoreError(msg);
        }
      } finally {
        if (requestIdRef.current === currentRequestId) {
          if (isInitial) {
            setLoading(false);
          } else {
            setLoadingMore(false);
          }
        }
      }
    },
    [animeId, episodeId, targetCommentId, currentUserEmail],
  );

  useEffect(() => {
    if (!animeId || !episodeId) return;
    void fetchComments(sortBy, null);
  }, [animeId, episodeId, sortBy, fetchComments]);

  const handleLoadMore = useCallback(() => {
    if (loadingMore || !hasMore || !nextCursor) {
      return;
    }
    void fetchComments(sortBy, nextCursor);
  }, [loadingMore, hasMore, nextCursor, sortBy, fetchComments]);

  /* ====================================================== */
  /* IR PARA O COMENTÁRIO DA NOTIFICAÇÃO                    */
  /* ====================================================== */

  const hasScrolledTargetRef = useRef<string | null>(null);
  const refetchedMissingTargetRef = useRef<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  const focusCommentElement = useCallback((commentId: string) => {
    const element = document.getElementById(`comment-${commentId}`);
    if (!element) {
      return false;
    }

    hasScrolledTargetRef.current = commentId;
    setHighlightedCommentId(commentId);

    element.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "center",
    });

    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedCommentId(null);
      highlightTimerRef.current = null;
    }, 4000);

    return true;
  }, []);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (
      loading ||
      !targetCommentId ||
      hasScrolledTargetRef.current === targetCommentId
    ) {
      return;
    }

    const existsInLoaded = comments.some((c) => c.id === targetCommentId);
    let cancelled = false;

    if (!existsInLoaded) {
      if (
        refetchedMissingTargetRef.current !== targetCommentId &&
        animeId &&
        episodeId
      ) {
        refetchedMissingTargetRef.current = targetCommentId;
        void (async () => {
          try {
            const bearer = getBearerToken();
            const response = await fetch(
              `/api/comments?animeId=${encodeURIComponent(
                animeId,
              )}&episodeId=${encodeURIComponent(
                episodeId,
              )}&targetCommentId=${encodeURIComponent(targetCommentId)}`,
              {
                method: "GET",
                credentials: "include",
                headers: bearer
                  ? { Authorization: `Bearer ${bearer}` }
                  : undefined,
              },
            );
            if (!response.ok || cancelled) return;
            const data = await response.json();
            if (cancelled || !Array.isArray(data?.comments)) return;
            const loaded: Comment[] = data.comments;
            setComments(loaded);
            setRootOrder((prev) => {
              const seen = new Set(prev);
              const extraRoots = loaded
                .filter((c) => !c.parentId && !seen.has(c.id))
                .map((c) => c.id);
              return extraRoots.length > 0 ? [...extraRoots, ...prev] : prev;
            });
          } catch {
            // Ignora falha silenciosa de sincronização.
          }
        })();
      }
      return () => {
        cancelled = true;
      };
    }

    const firstFrame = window.requestAnimationFrame(() => {
      if (!cancelled) {
        focusCommentElement(targetCommentId);
      }
    });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(firstFrame);
    };
  }, [
    loading,
    comments,
    targetCommentId,
    animeId,
    episodeId,
    focusCommentElement,
  ]);

  useEffect(() => {
    const handleFocusEvent = (event: Event) => {
      const commentId = (event as CustomEvent<{ commentId?: string }>)?.detail
        ?.commentId;
      if (!commentId) return;

      hasScrolledTargetRef.current = null;
      if (!focusCommentElement(commentId)) {
        refetchedMissingTargetRef.current = null;
      }
    };

    window.addEventListener("hikari:focus-comment", handleFocusEvent);
    return () => {
      window.removeEventListener("hikari:focus-comment", handleFocusEvent);
    };
  }, [focusCommentElement]);

  /* ====================================================== */
  /* ENVIAR COMENTÁRIO                                      */
  /* ====================================================== */

  const handleComment =
    async () => {
      const value =
        text.trim();

      if (!effectiveUserId) {
        setLoginOpen(true);
        return;
      }

      if (
        (!value &&
          !commentImage &&
          !selectedGifUrl) ||
        !animeId ||
        !episodeId ||
        sending ||
        imageUploading
      ) {
        return;
      }

      let uploadedBlobUrl: string | null = null;
      let uploadedCommentAsset: { fileId: string | null; url: string } | null =
        null;

      try {
        setSending(true);
        setError("");
        stopTypingNow();

        let imageUrl:
          | string
          | null = null;

        if (commentImage) {
          setImageUploading(true);

          const uploaded = await uploadCommentImage(commentImage);
          imageUrl = uploaded.url;
          if (uploaded.fileId) {
            uploadedCommentAsset = uploaded;
          } else if (isManagedVercelBlobUrlClient(imageUrl)) {
            uploadedBlobUrl = imageUrl;
          }
        } else if (selectedGifUrl) {
          imageUrl =
            selectedGifUrl;
        }

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetchWithAdaptiveChallenge(
            "/api/comments",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                animeId,
                episodeId,
                content: value,
                imageUrl,
                parentId: null,
                isSpoiler,
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data?.error ||
              "Não foi possível publicar o comentário.",
          );
        }

        if (data.comment) {
          ownCommentIdsRef.current.add(data.comment.id);
          setComments((current) => {
            if (current.some((c) => c.id === data.comment.id)) return current;
            return [data.comment, ...current];
          });
          setRootOrder((current) => {
            if (current.includes(data.comment.id)) return current;
            return [data.comment.id, ...current];
          });
          setTotalCount((c) => (c !== null ? c + 1 : 1));
          setTotalRoots((r) => (r !== null ? r + 1 : 1));
          setNewCommentId(data.comment.id);
          if (newCommentTimeoutRef.current) {
            window.clearTimeout(newCommentTimeoutRef.current);
          }
          newCommentTimeoutRef.current = window.setTimeout(() => {
            setNewCommentId(null);
          }, 3200);
        }

        setText("");
        setIsSpoiler(false);
        handleRemoveImage();
        setSelectedGifUrl(null);
      } catch (err) {
        console.error(err);
        if (uploadedCommentAsset) {
          void cleanupOrphanCommentImage(uploadedCommentAsset);
        } else if (uploadedBlobUrl) {
          void cleanupAbandonedUploads([uploadedBlobUrl]);
        }

        setError(
          err instanceof Error
            ? err.message
            : "Não foi possível publicar o comentário.",
        );
      } finally {
        setSending(false);
        setImageUploading(false);
      }
    };

  /* ====================================================== */
  /* ENVIAR RESPOSTA                                        */
  /* ====================================================== */

  const handleReply =
    async (
      parentId: string,
    ) => {
      const value =
        replyText.trim();

      if (!effectiveUserId) {
        setLoginOpen(true);
        return;
      }

      if (
        (!value &&
          !replyCommentImage &&
          !replySelectedGifUrl) ||
        !animeId ||
        !episodeId ||
        replySending ||
        replyImageUploading
      ) {
        return;
      }

      let uploadedBlobUrl: string | null = null;
      let uploadedCommentAsset: { fileId: string | null; url: string } | null =
        null;

      try {
        setReplySending(true);
        setReplyError("");
        setError("");
        stopTypingNow();

        let imageUrl:
          | string
          | null = null;

        if (replyCommentImage) {
          setReplyImageUploading(true);

          const uploaded = await uploadCommentImage(replyCommentImage);
          imageUrl = uploaded.url;
          if (uploaded.fileId) {
            uploadedCommentAsset = uploaded;
          } else if (isManagedVercelBlobUrlClient(imageUrl)) {
            uploadedBlobUrl = imageUrl;
          }
        } else if (replySelectedGifUrl) {
          imageUrl =
            replySelectedGifUrl;
        }

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetchWithAdaptiveChallenge(
            "/api/comments",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                animeId,
                episodeId,
                content: value,
                imageUrl,
                parentId,
                isSpoiler:
                  replyIsSpoiler,
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data?.error ||
              "Não foi possível publicar a resposta.",
          );
        }

        if (data.comment) {
          ownCommentIdsRef.current.add(data.comment.id);
          const viewerId = getKnownViewerId();
          if (viewerId) {
            invalidateAccountProfileCache(viewerId);
            invalidatePublicProfileCacheByUserId(viewerId);
          }
          void invalidateRouterRoutes(["/account", "/profile/$nick"], { includeCommitted: false });
          setComments((current) => {
            if (current.some((c) => c.id === data.comment.id)) return current;
            return [...current, data.comment];
          });
          setTotalCount((c) => (c !== null ? c + 1 : 1));
          setNewCommentId(data.comment.id);
          if (newCommentTimeoutRef.current) {
            window.clearTimeout(newCommentTimeoutRef.current);
          }
          newCommentTimeoutRef.current = window.setTimeout(() => {
            setNewCommentId(null);
          }, 3200);
        }

        setReplyText("");
        setReplyIsSpoiler(false);
        setReplyError("");
        clearReplyImageState();
        setReplySelectedGifUrl(null);
        setReplyingId(null);
      } catch (err) {
        console.error(err);
        if (uploadedCommentAsset) {
          void cleanupOrphanCommentImage(uploadedCommentAsset);
        } else if (uploadedBlobUrl) {
          void cleanupAbandonedUploads([uploadedBlobUrl]);
        }

        const errMessage =
          err instanceof Error
            ? err.message
            : "Não foi possível publicar a resposta.";
        setReplyError(errMessage);
        setError(errMessage);
      } finally {
        setReplySending(false);
        setReplyImageUploading(false);
      }
    };

  /* ====================================================== */
  /* CURTIR / NÃO CURTIR (LIKE / DISLIKE)                  */
  /* ====================================================== */

  const handleReaction =
    async (
      commentId: string,
      reaction: "like" | "dislike",
    ) => {
      if (!effectiveUserId) {
        setLoginOpen(true);
        return;
      }

      if (inFlightReactionsRef.current.has(commentId)) {
        return;
      }

      inFlightReactionsRef.current.add(commentId);
      setPendingReactionIds((prev) => ({ ...prev, [commentId]: true }));

      // Snapshot para restauração em caso de erro
      const previousComments = [...comments];

      // Atualização otimista imediata para resposta tátil instantânea
      setComments((current) =>
        current.map((c) => {
          if (c.id !== commentId) return c;

          const isCancelling =
            (reaction === "like" && c.liked) ||
            (reaction === "dislike" && c.disliked);

          if (isCancelling) {
            return {
              ...c,
              liked: false,
              disliked: false,
              userReaction: null,
              likes: reaction === "like" ? Math.max(0, c.likes - 1) : c.likes,
              dislikes: reaction === "dislike" ? Math.max(0, c.dislikes - 1) : c.dislikes,
            };
          } else {
            const wasLiked = c.liked;
            const wasDisliked = c.disliked;
            return {
              ...c,
              liked: reaction === "like",
              disliked: reaction === "dislike",
              userReaction: reaction,
              likes:
                reaction === "like"
                  ? c.likes + 1
                  : wasLiked
                    ? Math.max(0, c.likes - 1)
                    : c.likes,
              dislikes:
                reaction === "dislike"
                  ? c.dislikes + 1
                  : wasDisliked
                    ? Math.max(0, c.dislikes - 1)
                    : c.dislikes,
            };
          }
        }),
      );

      try {
        setError("");

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetchWithAdaptiveChallenge(
            "/api/comments/like",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                commentId,
                reaction,
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          // Reverte o estado otimista
          setComments(previousComments);
          if (response.status === 401) {
            setLoginOpen(true);
          }
          throw new Error(
            data?.error ||
              "Não foi possível registrar a reação.",
          );
        }

        // Reconcilia com os números exatos persistidos no banco
        setComments(
          (current) =>
            current.map(
              (comment) =>
                comment.id ===
                commentId
                  ? {
                      ...comment,
                      likes:
                        Number(
                          data.likes,
                        ) || 0,
                      dislikes:
                        Number(
                          data.dislikes,
                        ) || 0,
                      liked:
                        Boolean(
                          data.liked,
                        ),
                      disliked:
                        Boolean(
                          data.disliked,
                        ),
                      userReaction:
                        data.userReaction ??
                        null,
                    }
                  : comment,
            ),
        );
      } catch (err) {
        console.error(err);
        setComments(previousComments);

        setError(
          err instanceof Error
            ? err.message
            : "Não foi possível registrar a reação.",
        );
      } finally {
        inFlightReactionsRef.current.delete(commentId);
        setPendingReactionIds((prev) => {
          const next = { ...prev };
          delete next[commentId];
          return next;
        });
      }
    };

  /* ====================================================== */
  /* EDITAR COMENTÁRIO                                      */
  /* ====================================================== */

  const openEdit = (comment: Comment) => {
    if (!effectiveUserId) {
      setLoginOpen(true);
      return;
    }
    if (comment.userId !== effectiveUserId && !isAdmin) {
      return;
    }
    setMenuOpenId(null);
    setEditingComment(comment);
    setEditText(comment.content);
    setEditIsSpoiler(comment.isSpoiler);
    setError("");
    clearModerationSuccess();
  };

  const handleEdit =
    async () => {
      if (
        !editingComment ||
        !editText.trim() ||
        editSaving
      ) {
        return;
      }

      try {
        setEditSaving(true);
        setError("");

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetchWithAdaptiveChallenge(
            "/api/comments/edit",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                commentId:
                  editingComment.id,
                action: "edit",
                content:
                  editText.trim(),
                isSpoiler:
                  editIsSpoiler,
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data?.error ||
              "Não foi possível editar o comentário.",
          );
        }

        if (data.comment) {
          const viewerId = getKnownViewerId();
          if (viewerId) {
            invalidateAccountProfileCache(viewerId);
            invalidatePublicProfileCacheByUserId(viewerId);
          }
          void invalidateRouterRoutes(["/account", "/profile/$nick"], { includeCommitted: false });
          setComments(
            (current) =>
              current.map(
                (comment) =>
                  comment.id ===
                  editingComment.id
                    ? {
                        ...comment,
                        ...data.comment,
                        liked:
                          comment.liked,
                        likes:
                          comment.likes,
                      }
                    : comment,
              ),
          );
        }

        setEditingComment(
          null,
        );

        setEditText("");

        setEditIsSpoiler(
          false,
        );

        setMenuOpenId(null);
        setUserMenuOpen(false);
        setSortDropdownOpen(false);

        showModerationSuccess(
          "Comentário editado com sucesso.",
        );
      } catch (err) {
        console.error(err);

        setError(
          err instanceof Error
            ? err.message
            : "Não foi possível editar o comentário.",
        );
      } finally {
        setEditSaving(false);
      }
    };

  /* ====================================================== */
  /* EXCLUIR COMENTÁRIO                                     */
  /* ====================================================== */

  const openDelete = (comment: Comment) => {
    if (!effectiveUserId) {
      setLoginOpen(true);
      return;
    }
    if (comment.userId !== effectiveUserId && !isAdmin) {
      return;
    }
    setMenuOpenId(null);
    setDeletingComment(comment);
    setError("");
    clearModerationSuccess();
  };

  const handleDelete =
    async () => {
      if (
        !deletingComment ||
        deleteSending
      ) {
        return;
      }

      try {
        setDeleteSending(true);
        setError("");

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetchWithAdaptiveChallenge(
            "/api/comments/edit",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                commentId:
                  deletingComment.id,
                action: "delete",
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data?.error ||
              "Não foi possível excluir o comentário.",
          );
        }

        const viewerId = getKnownViewerId();
        if (viewerId) {
          invalidateAccountProfileCache(viewerId);
          invalidatePublicProfileCacheByUserId(viewerId);
        }
        void invalidateRouterRoutes(["/account", "/profile/$nick"], { includeCommitted: false });

        setComments((current) => {
          const toRemove = new Set<string>([deletingComment.id]);
          let added = true;
          while (added) {
            added = false;
            for (const item of current) {
              if (
                item.parentId &&
                toRemove.has(item.parentId) &&
                !toRemove.has(item.id)
              ) {
                toRemove.add(item.id);
                added = true;
              }
            }
          }
          setTotalCount((c) => (c !== null ? Math.max(0, c - toRemove.size) : null));
          if (!deletingComment.parentId) {
            setTotalRoots((r) => (r !== null ? Math.max(0, r - 1) : null));
            setRootOrder((currentOrder) => currentOrder.filter((id) => id !== deletingComment.id));
          }
          return current.filter((comment) => !toRemove.has(comment.id));
        });

        if (
          replyingId ===
          deletingComment.id
        ) {
          setReplyingId(null);
          setReplyText("");
          setReplyIsSpoiler(false);
        }

        setDeletingComment(
          null,
        );
        setMenuOpenId(null);
        setUserMenuOpen(false);
        setSortDropdownOpen(false);
      } catch (err) {
        console.error(err);

        setError(
          err instanceof Error
            ? err.message
            : "Não foi possível excluir o comentário.",
        );
      } finally {
        setDeleteSending(false);
      }
    };

  /* ====================================================== */
  /* MODERAÇÃO                                               */
  /* ====================================================== */

  const handleModeration =
    async (
      commentId: string,
      action:
        | "spoiler"
        | "report"
        | "spam"
        | "pin"
        | "unpin",
      reason?: ReportReason,
    ) => {
      if (moderatingId) {
        return;
      }

      if ((action === "spoiler" || action === "pin" || action === "unpin") && !isAdmin) {
        setError("Apenas administradores do Hikari podem realizar esta ação.");
        return;
      }

      try {
        setModeratingId(
          commentId,
        );

        setError("");
        clearModerationSuccess();

        if (action === "report") {
          setReportSending(true);
        }

        const bearer = getBearerToken();
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        };

        const response =
          await fetch(
            "/api/comments/moderation",
            {
              method: "POST",
              credentials:
                "include",
              headers,
              body: JSON.stringify({
                commentId,
                action,
                ...(reason
                  ? { reason }
                  : {}),
              }),
            },
          );

        const data =
          await response.json();

        if (!response.ok) {
          throw new Error(
            data?.error ||
              "Não foi possível realizar esta ação.",
          );
        }

        if (
          action ===
          "spoiler"
        ) {
          setComments(
            (current) =>
              current.map(
                (comment) =>
                  comment.id ===
                  commentId
                    ? {
                        ...comment,
                        isSpoiler:
                          true,
                      }
                    : comment,
              ),
          );

          showModerationSuccess(
            "Comentário marcado como spoiler.",
          );
        }

        if (action === "pin") {
          setComments((current) =>
            current.map((comment) => {
              if (comment.id === commentId) {
                return { ...comment, isPinned: true };
              }
              if (!comment.parentId && comment.isPinned) {
                return { ...comment, isPinned: false };
              }
              return comment;
            }),
          );
          showModerationSuccess("Comentário fixado no topo.");
        }

        if (action === "unpin") {
          setComments((current) =>
            current.map((comment) =>
              comment.id === commentId
                ? { ...comment, isPinned: false }
                : comment,
            ),
          );
          showModerationSuccess("Comentário desafixado.");
        }

        if (
          action ===
          "spam"
        ) {
          showModerationSuccess(
            "Comentário sinalizado como spam.",
          );
        }

        if (
          action ===
          "report"
        ) {
          showModerationSuccess(
            "Denúncia enviada. Obrigado por ajudar a manter a comunidade do Hikari segura.",
          );
        }

        setMenuOpenId(null);
        setUserMenuOpen(false);
        setSortDropdownOpen(false);
        setSpamComment(null);
        setReportingComment(null);
        setReportReason("");
      } catch (err) {
        console.error(err);

        setError(
          err instanceof Error
            ? err.message
            : "Não foi possível realizar esta ação.",
        );
      } finally {
        setModeratingId(
          null,
        );

        setReportSending(
          false,
        );
      }
    };

  /* ====================================================== */
  /* ABRIR DENÚNCIA                                         */
  /* ====================================================== */

  const openReport = (comment: Comment) => {
    if (!effectiveUserId) {
      setLoginOpen(true);
      return;
    }
    if (comment.userId === effectiveUserId) {
      return;
    }
    setMenuOpenId(null);
    setReportingComment(comment);
    setReportReason("");
    setError("");
    clearModerationSuccess();
  };

  /* ====================================================== */
  /* DATA                                                    */
  /* ====================================================== */

  const relativeNowMs = useRelativeTimeNow(comments);

  const formatCommentDate = (value: string) => {
    const date = parseCommentDate(value);

    if (!date) {
      return { date: "", time: "" };
    }

    const day = date.getDate().toString().padStart(2, "0");
    const months = [
      "jan.",
      "fev.",
      "mar.",
      "abr.",
      "mai.",
      "jun.",
      "jul.",
      "ago.",
      "set.",
      "out.",
      "nov.",
      "dez.",
    ];
    const month = months[date.getMonth()] || "";
    const year = date.getFullYear();

    const hours = date.getHours().toString().padStart(2, "0");
    const minutes = date.getMinutes().toString().padStart(2, "0");

    return {
      date: `${day} ${month} ${year}`,
      time: `às ${hours}:${minutes}`,
    };
  };



  /* ====================================================== */
  /* RESPOSTAS                                               */
  /* ====================================================== */

  const repliesFor =
    (parentId: string) =>
      comments.filter(
        (comment) =>
          comment.parentId ===
          parentId,
      );

  /* ====================================================== */
  /* COMENTÁRIOS FILTRADOS / ORDENADOS                       */
  /* ====================================================== */



  const displayedRootComments = useMemo(() => {
    const rootMap = new Map<string, Comment>();
    let pinnedComment: Comment | null = null;

    for (const comment of comments) {
      if (!comment.parentId) {
        if (comment.isPinned) {
          pinnedComment = comment;
        } else {
          rootMap.set(comment.id, comment);
        }
      }
    }

    const result: Comment[] = [];
    const seen = new Set<string>();

    if (pinnedComment) {
      result.push(pinnedComment);
      seen.add(pinnedComment.id);
    }

    for (const id of rootOrder) {
      const c = rootMap.get(id);
      if (c && !seen.has(id)) {
        result.push(c);
        seen.add(id);
      }
    }

    // Se houver algum comentário novo não presente em rootOrder, insere no topo (abaixo do fixado)
    for (const [id, c] of rootMap.entries()) {
      if (!seen.has(id)) {
        if (pinnedComment) {
          result.splice(1, 0, c);
        } else {
          result.unshift(c);
        }
        seen.add(id);
      }
    }

    return result;
  }, [comments, rootOrder]);

  /* ====================================================== */
  /* RENDER                                                   */
  /* ====================================================== */

  if (!settings.modules.comments) {
    return (
      <section className="mt-10 border-t border-purple-500/20 pt-8 sm:pt-10">
        <div className="rounded-xl border border-white/10 bg-white/[0.02] p-8 text-center text-sm text-[var(--color-muted)]">
          <MessageCircle className="mx-auto mb-2 size-6 text-purple-400 opacity-60" />
          <p className="font-semibold text-fg">Comentários Temporariamente Desativados</p>
          <p className="mt-1 text-xs text-muted max-w-md mx-auto">
            A seção de comentários foi pausada pela administração para moderação ou manutenção da comunidade.
          </p>
        </div>
      </section>
    );
  }

  if (!episodeId || !episodeId.trim()) {
    return (
      <div className="mt-10 border-t border-purple-500/20 pt-8 text-center text-sm text-zinc-500">
        Selecione um episódio para carregar os comentários.
      </div>
    );
  }

  return (
    <section
      ref={commentsSectionRef}
      className="mt-10 border-t border-[#a855f7]/20 pt-8 sm:pt-10"
    >
      <div className="grid gap-6 sm:gap-8">

          <div className="min-w-0">

          {/* =============================================== */}
          {/* CABEÇALHO DOS COMENTÁRIOS ESTILO DISQUS/HIKARI  */}
          {/* =============================================== */}

          <div className="border-b border-white/[0.08] pb-3 space-y-3">

            {/* Primeira linha: Título com contagem à esquerda e Foto/Nome (ou Entrar) à direita */}
            <div className="flex items-center justify-between gap-3">

              <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
                <div className="flex size-7 sm:size-8 items-center justify-center rounded-lg bg-[#a855f7]/15 border border-[#a855f7]/30 text-[#c084fc] shrink-0">
                  <MessageCircle className="size-3.5 sm:size-4" />
                </div>
                <h2 className="font-display text-base sm:text-lg font-bold tracking-tight text-white">
                  Comentários
                </h2>
                <span
                  className="text-xs font-semibold px-2 py-0.5 rounded-full bg-[#a855f7]/15 border border-[#a855f7]/30 text-[#c084fc] shrink-0"
                  title={
                    totalCount !== null && totalRoots !== null
                      ? `${totalRoots} principais • ${Math.max(0, totalCount - totalRoots)} respostas`
                      : undefined
                  }
                >
                  {totalCount ?? comments.length}
                </span>
              </div>

            {/* Lado direito: Login OU Menu da pessoa autenticada (Foto e Nome) */}
            <div className="flex items-center min-w-0 relative">

              {!effectiveUserId ? (
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setLoginOpen(true);
                    }}
                    className="inline-flex min-h-8 sm:min-h-9 items-center gap-1.5 rounded-xl border border-[#a855f7]/35 bg-[#a855f7]/10 px-3 py-1 text-xs sm:text-sm font-semibold text-[#c084fc] hover:bg-[#a855f7]/20 hover:text-white hover:border-[#a855f7]/55 active:bg-[#a855f7]/25 active:[transform:scale(0.97)] transition-[color,background-color,border-color,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none touch-manipulation shadow-sm cursor-pointer"
                    aria-expanded={loginOpen}
                    aria-haspopup="dialog"
                  >
                    <LogIn className="size-3.5" />
                    <span>Entrar</span>
                  </button>
                </div>
              ) : (
                /* Usuário autenticado: Avatar real + Nome + Menu com 5 opções */
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setUserMenuOpen((prev) => !prev)}
                    className="inline-flex min-h-8 sm:min-h-9 items-center gap-2 rounded-xl border border-white/10 bg-[#16161b] px-2.5 py-1 text-xs sm:text-sm font-medium text-white/90 hover:border-[#a855f7]/40 hover:bg-white/[0.06] active:bg-white/[0.09] active:[transform:scale(0.97)] transition-[color,background-color,border-color,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none touch-manipulation shadow-sm max-w-[180px] sm:max-w-[240px]"
                    aria-expanded={userMenuOpen}
                    aria-haspopup="menu"
                  >
                    <div className="flex size-6 sm:size-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#1b1b22] ring-1 ring-[#a855f7]/40 text-xs font-semibold text-white">
                      {effectiveUserImage ? (
                        <img
                          src={effectiveUserImage}
                          alt=""
                          className="size-full object-cover"
                        />
                      ) : (
                        <span className="text-[#c084fc] font-bold text-[11px]">
                          {effectiveUserName.charAt(0).toUpperCase()}
                        </span>
                      )}
                    </div>
                    {isPererinhaUser(effectiveUserId) ? (
                      <span className="inline-flex items-center min-w-0 py-0.5">
                        <PererinhaIdentity size="sm" animated />
                      </span>
                    ) : (
                      <span className="truncate text-xs sm:text-sm text-white/95 font-medium">
                        {effectiveUserName}
                      </span>
                    )}
                    <ChevronDown
                      className={cn(
                        "size-3 text-white/50 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
                        userMenuOpen && "rotate-180 text-[#c084fc]"
                      )}
                    />
                  </button>

                  {/* Menu da pessoa autenticada */}
                  {userDropdownMenu.mounted && (
                    <>
                      <div
                        className={cn(
                          "fixed inset-0 z-40",
                          userDropdownMenu.closing && "pointer-events-none",
                        )}
                        onClick={() => setUserMenuOpen(false)}
                      />
                      <div
                        role="menu"
                        className={cn(
                          "absolute right-0 top-[calc(100%+8px)] z-50 w-56 max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-white/10 bg-[#141419]/95 backdrop-blur-xl p-1.5 shadow-2xl origin-top-right transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
                          userDropdownMenu.visible
                            ? "opacity-100 [transform:translateY(0)_scale(1)]"
                            : "opacity-0 [transform:translateY(-4px)_scale(0.97)]",
                          userDropdownMenu.closing && "pointer-events-none",
                        )}
                      >
                        {/* Header do Menu com Nome e Email */}
                        <div className="px-3 py-2 border-b border-white/[0.08] mb-1">
                          {isPererinhaUser(effectiveUserId) ? (
                            <div className="flex items-center min-w-0 py-0.5">
                              <PererinhaIdentity size="sm" animated />
                            </div>
                          ) : (
                            <p className="text-xs font-semibold text-white truncate">
                              {effectiveUserName}
                            </p>
                          )}
                          {effectiveUserEmail && (
                            <p className="text-[11px] text-white/40 truncate">
                              {effectiveUserEmail}
                            </p>
                          )}
                        </div>

                        {/* 1. Seu perfil */}
                        <Link
                          to="/account"
                          preload={false}
                          onClick={() => setUserMenuOpen(false)}
                          className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-white/80 hover:bg-[#a855f7]/15 hover:text-white transition-colors"
                        >
                          <UserCircle className="size-4 text-[#c084fc] shrink-0" />
                          <span>Seu perfil</span>
                        </Link>

                        {/* 2. Exibir mídia */}
                        <button
                          type="button"
                          onClick={() => {
                            handleToggleShowMedia();
                          }}
                          className="flex w-full items-center justify-between rounded-xl px-3 py-2 text-xs font-medium text-white/80 hover:bg-[#a855f7]/15 hover:text-white transition-colors"
                        >
                          <div className="flex items-center gap-2.5">
                            <ImageIcon className="size-4 text-[#c084fc] shrink-0" />
                            <span>Exibir mídia</span>
                          </div>
                          <span
                            className={cn(
                              "text-[10px] px-1.5 py-0.5 rounded font-semibold",
                              showMedia
                                ? "bg-[#a855f7]/25 text-[#c084fc]"
                                : "bg-white/10 text-white/40"
                            )}
                          >
                            {showMedia ? "Ativo" : "Oculto"}
                          </span>
                        </button>

                        {/* Divisor */}
                        <div className="h-px bg-white/[0.08] my-1" />

                        {/* 5. Sair */}
                        <button
                          type="button"
                          onClick={async () => {
                            setUserMenuOpen(false);
                            try {
                              await signOut();
                            } catch (e) {
                              console.error("Erro ao sair:", e);
                            }
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-xs font-medium text-red-300 hover:bg-red-500/15 hover:text-red-200 transition-colors"
                        >
                          <LogOut className="size-4 text-red-400 shrink-0" />
                          <span>Sair</span>
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

            </div>

            </div>

            {/* Segunda linha: Três opções compactas alinhadas horizontalmente: Destaque, Recentes, Antigos */}
            <div className="flex items-center gap-1 sm:gap-1.5 text-xs sm:text-sm pt-1">
              <button
                type="button"
                onClick={() => setSortBy("highlight")}
                className={cn(
                  "px-2.5 sm:px-3 py-1 font-medium transition-all relative border-b-2",
                  sortBy === "highlight"
                    ? "border-[#a855f7] text-[#c084fc] font-semibold"
                    : "border-transparent text-white/50 hover:text-white/80"
                )}
              >
                Destaque
              </button>

              <button
                type="button"
                onClick={() => setSortBy("recent")}
                className={cn(
                  "px-2.5 sm:px-3 py-1 font-medium transition-all relative border-b-2",
                  sortBy === "recent"
                    ? "border-[#a855f7] text-[#c084fc] font-semibold"
                    : "border-transparent text-white/50 hover:text-white/80"
                )}
              >
                Recentes
              </button>

              <button
                type="button"
                onClick={() => setSortBy("oldest")}
                className={cn(
                  "px-2.5 sm:px-3 py-1 font-medium transition-all relative border-b-2",
                  sortBy === "oldest"
                    ? "border-[#a855f7] text-[#c084fc] font-semibold"
                    : "border-transparent text-white/50 hover:text-white/80"
                )}
              >
                Antigos
              </button>
            </div>

          </div>

          {/* =============================================== */}
          {/* CAMPO DE COMENTÁRIO                             */}
          {/* =============================================== */}

          {effectiveUserId ? (
            <div className="mt-4 rounded-2xl border border-white/10 bg-[#141418] p-3.5 sm:p-4 shadow-xl focus-within:border-[#a855f7]/50 focus-within:ring-1 focus-within:ring-[#a855f7]/20 transition-all">

            <div className="flex items-start gap-3">
              <div className="flex size-8 sm:size-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#1b1b22] text-xs font-semibold border border-white/10 text-white/80 mt-0.5">
                {effectiveUserImage ? (
                  <img
                    src={effectiveUserImage}
                    alt=""
                    className="size-full object-cover"
                  />
                ) : (
                  <span className="text-[#c084fc] font-bold">
                    {effectiveUserName.charAt(0).toUpperCase()}
                  </span>
                )}
              </div>

              <div className="min-w-0 flex-1">
                <textarea
              value={text}
              onChange={(
                event,
              ) => {
                const next = event.target.value;
                setText(next);
                notifyTypingInput(next.trim().length > 0);
              }}
              onKeyDown={(
                event,
              ) => {
                if (
                  event.key ===
                    "Enter" &&
                  !event.shiftKey
                ) {
                  event.preventDefault();

                  void handleComment();
                }
              }}
              placeholder="Escreva um comentário sobre o episódio..."
              rows={3}
              maxLength={2000}
              className="w-full resize-none rounded-xl border border-white/10 bg-[#0c0c10] px-4 py-3 text-sm text-fg outline-none placeholder:text-white/35 focus:border-[#a855f7]/40 transition-colors"
            />



            {gifModal.mounted && (
              <div
                className={cn(
                  "fixed inset-0 z-[110] flex items-end justify-center bg-black/80 backdrop-blur-sm p-0 sm:items-center sm:p-6 transition-opacity duration-150 ease-out motion-reduce:transition-none overscroll-contain",
                  gifModal.visible ? "opacity-100" : "opacity-0",
                  gifModal.closing && "pointer-events-none",
                )}
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget) {
                    closeGifPicker();
                  }
                }}
              >
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="gif-dialog-title"
                  className={cn(
                    "flex h-[88dvh] sm:h-[min(760px,84vh)] w-full max-w-4xl flex-col overflow-hidden rounded-t-[18px] sm:rounded-[16px] border border-white/[0.09] bg-[#0c0d10] font-sans text-[#f4f4f5] shadow-[0_24px_80px_rgba(0,0,0,0.75)] transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
                    gifModal.visible
                      ? "opacity-100 [transform:translateY(0)_scale(1)]"
                      : "opacity-0 [transform:translateY(8px)_scale(0.98)]",
                  )}
                >
                  <div
                    aria-hidden="true"
                    className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-white/15 sm:hidden"
                  />

                  <div className="flex items-center justify-between gap-4 border-b border-white/[0.08] px-4 py-3.5 sm:px-6 sm:py-4">
                    <div className="min-w-0 flex-1">
                      <h3
                        id="gif-dialog-title"
                        className="text-base font-semibold tracking-tight text-[#f4f4f5] sm:text-lg"
                      >
                        Selecionar GIF
                      </h3>
                      <p className="mt-0.5 truncate text-xs text-[#9ca3af]">
                        Pesquise na KLIPY ou envie um GIF da sua galeria.
                      </p>
                    </div>

                    <button
                      type="button"
                      onClick={closeGifPicker}
                      className="flex size-11 shrink-0 items-center justify-center rounded-[10px] border border-white/[0.08] bg-[#14161b] text-[#a1a1aa] transition-colors hover:border-white/20 hover:bg-[#1c1f26] hover:text-[#f4f4f5] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60"
                      aria-label="Fechar GIFs"
                    >
                      <X className="size-4" />
                    </button>
                  </div>

                  <div className="border-b border-white/[0.08] bg-[#101217] px-4 py-3 sm:px-6 sm:py-3.5">
                    <input
                      ref={gifGalleryInputRef}
                      type="file"
                      accept="image/gif,.gif"
                      onChange={handleSelectGifFromGallery}
                      className="hidden"
                    />

                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-2.5">
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          if (gifDebounceRef.current !== null) {
                            window.clearTimeout(gifDebounceRef.current);
                            gifDebounceRef.current = null;
                          }
                          void searchGifs(gifSearch);
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2"
                      >
                        <div className="relative min-w-0 flex-1">
                          <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-[#71717a]" />
                          <input
                            ref={gifSearchInputRef}
                            value={gifSearch}
                            onChange={(event) =>
                              setGifSearch(event.target.value)
                            }
                            placeholder="Search KLIPY"
                            className="h-11 w-full rounded-[10px] border border-white/[0.09] bg-[#161920] pl-10 pr-9 text-sm text-[#f4f4f5] outline-none placeholder:text-[#71717a] transition-colors focus:border-white/30 focus:bg-[#1a1e26]"
                          />
                          {gifSearch.length > 0 && (
                            <button
                              type="button"
                              onClick={() => {
                                setGifSearch("");
                                gifSearchInputRef.current?.focus();
                              }}
                              aria-label="Limpar pesquisa"
                              className="absolute right-1.5 top-1/2 flex size-8 -translate-y-1/2 items-center justify-center rounded-[7px] text-[#71717a] transition-colors hover:bg-white/[0.06] hover:text-[#f4f4f5]"
                            >
                              <X className="size-3.5" />
                            </button>
                          )}
                        </div>

                        <button
                          type="submit"
                          disabled={gifLoading}
                          className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] bg-[#f4f4f5] px-4 text-sm font-semibold text-[#0b0d10] transition-[background-color,transform,opacity] duration-150 hover:bg-white active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/70 whitespace-nowrap"
                        >
                          {gifLoading ? (
                            <>
                              <Loader2 className="size-3.5 animate-spin" />
                              <span>Buscando...</span>
                            </>
                          ) : (
                            "Buscar"
                          )}
                        </button>
                      </form>

                      <button
                        type="button"
                        onClick={() => gifGalleryInputRef.current?.click()}
                        disabled={
                          gifPickerTarget === "reply"
                            ? replySending || replyImageUploading
                            : sending || imageUploading
                        }
                        className="inline-flex h-11 shrink-0 items-center justify-center gap-2 rounded-[10px] border border-white/[0.1] bg-[#161920] px-4 text-sm font-medium text-[#e4e4e7] transition-colors hover:border-white/25 hover:bg-[#1e222b] hover:text-white active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 whitespace-nowrap"
                      >
                        <ImageIcon className="size-4 shrink-0 text-[#a1a1aa]" />
                        <span>Escolher GIF da galeria</span>
                      </button>
                    </div>
                  </div>

                  <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 sm:px-6 sm:py-4">
                    {gifError && (
                      <div className="flex flex-col gap-3 rounded-[12px] border border-red-400/20 bg-red-950/25 p-4 text-sm text-red-200 sm:flex-row sm:items-center sm:justify-between">
                        <div className="flex items-start gap-2.5">
                          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-400" />
                          <span>{gifError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void searchGifs(gifSearch, true)}
                          disabled={gifLoading}
                          className="inline-flex h-10 shrink-0 items-center justify-center rounded-[8px] border border-red-300/25 bg-red-500/10 px-3.5 text-xs font-semibold text-red-100 transition-colors hover:bg-red-500/20 disabled:opacity-50 whitespace-nowrap"
                        >
                          Tentar novamente
                        </button>
                      </div>
                    )}

                    {!gifError && gifLoading && gifResults.length === 0 && (
                      <div aria-live="polite" className="space-y-3">
                        <div className="flex items-center gap-2 text-xs text-[#9ca3af]">
                          <Loader2 className="size-3.5 animate-spin text-[#d4d4d8]" />
                          <span>Buscando GIFs...</span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 sm:gap-2 md:grid-cols-5">
                          {Array.from({ length: 15 }).map((_, index) => (
                            <div
                              key={index}
                              className="aspect-square rounded-[8px] border border-white/[0.04] bg-[#161920] animate-pulse"
                            />
                          ))}
                        </div>
                      </div>
                    )}

                    {!gifError && !gifLoading && gifResults.length === 0 && (
                      <div className="flex min-h-[240px] flex-col items-center justify-center px-4 py-10 text-center">
                        <div className="mb-3 flex size-11 items-center justify-center rounded-[10px] border border-white/[0.08] bg-[#14161b] text-[#9ca3af]">
                          <Search className="size-4" />
                        </div>
                        <p className="text-sm font-medium text-[#f4f4f5]">
                          Nenhum GIF encontrado.
                        </p>
                        <p className="mt-1 max-w-xs text-xs text-[#9ca3af]">
                          Tente outro termo na busca ou envie um GIF direto da sua galeria.
                        </p>
                      </div>
                    )}

                    {gifResults.length > 0 && (
                      <EpisodeGifPickerGrid
                        results={gifResults}
                        onSelect={handleSelectGif}
                      />
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-3 border-t border-white/[0.08] bg-[#0c0d10] px-4 py-2.5 text-[11px] text-[#71717a] sm:px-6">
                    <span className="tabular-nums">
                      {gifResults.length > 0
                        ? `${gifResults.length} resultados`
                        : gifSearch.trim()
                          ? "Busca KLIPY"
                          : "Em alta na KLIPY"}
                    </span>
                    <span>Powered by KLIPY</span>
                  </div>
                </div>
              </div>
            )}

            {/* ============================================= */}
            {/* PRÉVIA DA IMAGEM                               */}
            {/* ============================================= */}

            {commentImagePreview && (
              <div className="relative mt-3 w-fit max-w-full overflow-hidden rounded-xl border border-white/10 bg-bg">

                <MemoizedCommentMediaImg
                  src={commentImagePreview}
                  alt="Prévia da imagem do comentário"
                  loading="eager"
                  className="max-h-64 max-w-full object-contain"
                />

                <button
                  type="button"
                  onClick={
                    handleRemoveImage
                  }
                  disabled={
                    sending ||
                    imageUploading
                  }
                  aria-label="Remover imagem"
                  title="Remover imagem"
                  className="absolute right-2 top-2 flex size-9 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-sm transition-colors hover:bg-black disabled:opacity-50"
                >
                  <X className="size-4" />
                </button>

              </div>
            )}

            {selectedGifUrl && (
              <div className="relative mt-3 w-fit max-w-full overflow-hidden rounded-xl border border-white/10 bg-bg">
                <MemoizedCommentMediaImg
                  src={selectedGifUrl}
                  alt="GIF selecionado"
                  loading="eager"
                  className="max-h-64 max-w-full object-contain"
                />

                <button
                  type="button"
                  onClick={handleRemoveGif}
                  disabled={sending || imageUploading}
                  aria-label="Remover GIF"
                  title="Remover GIF"
                  className="absolute right-2 top-2 flex size-9 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-sm transition-colors hover:bg-black disabled:opacity-50"
                >
                  <X className="size-4" />
                </button>
              </div>
            )}

            {/* ============================================= */}
            {/* ============================================= */}
            {/* BARRA DE FERRAMENTAS E CONTROLES DO FORMULÁRIO */}
            {/* ============================================= */}

            <div className="mt-3 pt-2.5 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-x-1 gap-y-2 sm:gap-x-3">

              {/* Grupo esquerdo: Imagem, GIF único e Spoiler */}
              <div className="flex items-center gap-1 sm:gap-2 min-w-0">

                <input
                  ref={
                    imageInputRef
                  }
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  onChange={
                    handleSelectImage
                  }
                  className="hidden"
                />

                <input
                  ref={
                    replyImageInputRef
                  }
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  onChange={
                    handleSelectReplyImage
                  }
                  className="hidden"
                />

                {/* Botão Imagem */}
                <button
                  type="button"
                  onClick={() =>
                    imageInputRef.current?.click()
                  }
                  disabled={
                    sending ||
                    imageUploading
                  }
                  aria-label="Adicionar imagem"
                  title="Adicionar imagem"
                  className="inline-flex h-8 items-center gap-1 sm:gap-1.5 rounded-lg border border-white/10 bg-[#16161b] px-1.5 sm:px-2.5 text-[11px] sm:text-xs font-medium text-white/80 transition-all hover:border-[#a855f7]/40 hover:bg-[#a855f7]/10 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 shrink-0"
                >
                  <ImageIcon className="size-3 sm:size-3.5 text-[#c084fc] shrink-0" />
                  <span>Imagem</span>
                </button>

                {/* Botão GIF - com identificação única (sem duplicidade) */}
                <button
                  type="button"
                  onClick={() => {
                    setGifPickerTarget("root");
                    openGifPicker();
                  }}
                  disabled={
                    sending ||
                    imageUploading
                  }
                  aria-label="Adicionar GIF"
                  title="Adicionar GIF"
                  className="inline-flex h-8 items-center gap-1 rounded-lg border border-white/10 bg-[#16161b] px-1 sm:px-2.5 text-[11px] sm:text-xs font-medium text-white/80 transition-all hover:border-[#a855f7]/40 hover:bg-[#a855f7]/10 hover:text-white active:scale-95 disabled:cursor-not-allowed disabled:opacity-50 shrink-0"
                >
                  <span className="rounded bg-[#a855f7]/20 border border-[#a855f7]/35 px-1 sm:px-1.5 py-0.5 text-[9px] font-black tracking-wider text-[#c084fc] shrink-0">
                    GIF
                  </span>
                </button>

                {/* Separador vertical sutil */}
                <div className="hidden sm:block h-3.5 w-px bg-white/10 mx-0.5" />

                {/* Marcar como spoiler */}
                <label className="inline-flex h-8 cursor-pointer items-center gap-1 sm:gap-1.5 text-[11px] sm:text-xs text-white/70 hover:text-white select-none transition-colors shrink-0">
                  <input
                    type="checkbox"
                    checked={isSpoiler}
                    onChange={(
                      event,
                    ) => {
                      setIsSpoiler(
                        event.target
                          .checked,
                      );
                    }}
                    className="size-3 sm:size-3.5 rounded border-white/20 bg-[#0c0c10] text-[#a855f7] accent-[#a855f7] focus:ring-1 focus:ring-[#a855f7]"
                  />
                  <span className="truncate">
                    Spoiler
                  </span>
                </label>

              </div>

              {/* Grupo direito: Enviar */}
              <div className="flex items-center shrink-0 ml-auto">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void handleComment()}
                  disabled={
                    (!text.trim() &&
                      !commentImage &&
                      !selectedGifUrl) ||
                    sending ||
                    imageUploading
                  }
                  className="group relative inline-flex h-8 sm:h-9 items-center justify-center gap-1 sm:gap-2 rounded-lg border border-purple-500/35 bg-gradient-to-b from-[#1b1532] to-[#130f24] px-1.5 min-[375px]:px-2 sm:px-4 text-[11px] sm:text-sm font-semibold text-zinc-100 shadow-[0_2px_8px_rgba(0,0,0,0.5)] transition-all duration-200 hover:border-purple-400/70 hover:from-[#241c44] hover:to-[#1a1433] hover:text-white hover:shadow-[0_0_16px_rgba(168,85,247,0.3)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-purple-500/35 disabled:hover:from-[#1b1532] disabled:hover:to-[#130f24] disabled:hover:shadow-none select-none cursor-pointer shrink-0"
                >
                  {imageUploading || sending ? (
                    <>
                      <Loader2 className="size-3 sm:size-3.5 shrink-0 animate-spin text-purple-400" />
                      <span>{imageUploading ? "Enviando..." : "Publicando..."}</span>
                    </>
                  ) : (
                    <>
                      <MessageSquare className="size-3 sm:size-3.5 shrink-0 text-purple-400 transition-transform duration-200 group-hover:scale-110 group-hover:text-purple-300" />
                      <span>Comentar</span>
                    </>
                  )}
                </Button>
              </div>

            </div>

            {error && (
              <p className="mt-3 text-xs sm:text-sm text-red-400">
                {error}
              </p>
            )}

              </div>
            </div>

          </div>
        ) : null}

          {/* =============================================== */}
          {/* SUCESSO DE DENÚNCIA / MODERAÇÃO                   */}
          {/* =============================================== */}

          {moderationSuccess && (
            <div
              role="status"
              aria-live="polite"
              className={cn(
                "mt-4 flex items-center justify-between gap-3 rounded-xl border border-purple-500/30 bg-[#161224]/90 px-4 py-3 shadow-lg shadow-purple-950/25 backdrop-blur-md transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none",
                moderationSuccessVisible
                  ? "opacity-100 [transform:translateY(0)_scale(1)]"
                  : "opacity-0 [transform:translateY(-4px)_scale(0.98)] pointer-events-none",
              )}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-purple-500/20 text-[#c084fc]">
                  <CheckCircle2 className="size-3.5" />
                </div>
                <p className="text-xs sm:text-sm font-medium text-purple-100 leading-snug">
                  {moderationSuccess}
                </p>
              </div>

              <button
                type="button"
                onClick={handleDismissSuccess}
                className="flex size-6 shrink-0 items-center justify-center rounded-lg text-purple-300/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
                aria-label="Fechar notificação"
              >
                <X className="size-3.5" />
              </button>
            </div>
          )}

          {/* =============================================== */}
          {/* INDICADOR EM TEMPO REAL DE DIGITAÇÃO REMOTA     */}
          {/* =============================================== */}

          {remoteTyping && (
            <div className="mt-3 px-1">
              <TypingIndicator
                active={remoteTyping}
                typingCount={remoteTypingCount}
              />
            </div>
          )}

          {/* =============================================== */}
          {/* AVISO DISCRETO DE NOVOS COMENTÁRIOS PUBLICADOS  */}
          {/* =============================================== */}

          {pendingNewCount > 0 && (
            <div className="mt-3 flex items-center justify-center sm:justify-start px-1">
              <button
                type="button"
                onClick={() => {
                  void revealNewComments();
                }}
                disabled={isRevealingNewComments}
                data-testid="new-comments-notice"
                aria-live="polite"
                className="inline-flex items-center gap-1.5 rounded-full border border-[#a855f7]/35 bg-[#a855f7]/12 px-3 py-1 text-xs font-medium text-[#e9d5ff] hover:bg-[#a855f7]/22 hover:border-[#a855f7]/55 hover:text-white active:[transform:scale(0.98)] disabled:opacity-60 transition-[background-color,border-color,color,transform] duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none touch-manipulation shadow-sm cursor-pointer"
              >
                {isRevealingNewComments ? (
                  <Loader2 className="size-3 shrink-0 animate-spin text-[#c084fc]" />
                ) : (
                  <ArrowUp className="size-3 shrink-0 text-[#c084fc]" />
                )}
                <span>
                  {pendingNewCount === 1
                    ? "+1 novo comentário"
                    : `+${pendingNewCount} novos comentários`}
                </span>
              </button>
            </div>
          )}

          {/* =============================================== */}
          {/* LISTA DE COMENTÁRIOS REDESENHADA (SEM CARTÕES PESADOS) */}
          {/* =============================================== */}

          <div className="mt-4 divide-y divide-[#a855f7]/15 border-y border-[#a855f7]/15">

            {loading ? (
              <ElizabethCommentsLoading />
            ) : displayedRootComments.length ===
              0 ? (
              <div className="py-10 text-center text-sm text-white/45">
                Ainda não há comentários neste episódio.
                <br />
                Seja o primeiro a comentar!
              </div>
            ) : (
              displayedRootComments.map(
                (comment) => {
                  const isAuthor =
                    Boolean(
                      effectiveUserId &&
                      effectiveUserId === comment.userId,
                    );

                  const canEdit =
                    Boolean(
                      effectiveUserId &&
                      (isAuthor || isAdmin),
                    );

                  const canReport =
                    Boolean(!isAuthor);

                  const renderThreadReplies = (
                    parentComment: Comment,
                    depth = 1,
                  ): React.ReactNode => {
                    const childReplies = repliesFor(parentComment.id);
                    if (childReplies.length === 0) return null;

                    const isThreadCollapsed = collapsedThreadIds.has(parentComment.id);

                    return (
                      <div className={cn(depth === 1 ? "mt-2" : "mt-2")}>
                        {depth === 1 && (
                          <div
                            className={cn(
                              "flex items-center gap-1.5 px-0.5",
                              !isThreadCollapsed && "mb-1.5",
                            )}
                          >
                            <button
                              type="button"
                              onClick={() => toggleThreadCollapse(parentComment.id)}
                              aria-label={isThreadCollapsed ? "Expandir respostas" : "Recolher respostas"}
                              title={isThreadCollapsed ? "Expandir" : "Recolher"}
                              className="inline-flex size-7 items-center justify-center rounded-lg border border-[#a855f7]/25 bg-[#151221] text-xs font-semibold text-white/60 hover:text-white hover:bg-[#a855f7]/20 active:scale-95 touch-manipulation cursor-pointer transition-colors"
                            >
                              {isThreadCollapsed ? "+" : "−"}
                            </button>
                          </div>
                        )}
                        <div
                          className={cn(
                            "transition-all duration-150",
                            isThreadCollapsed
                              ? "invisible h-0 overflow-hidden opacity-0 pointer-events-none select-none m-0 p-0 border-0"
                              : cn(
                                  "border-l border-[#a855f7]/25 hover:border-[#a855f7]/45 space-y-2.5",
                                  depth === 1
                                    ? "ml-3.5 sm:ml-4 pl-2.5 sm:pl-3.5"
                                    : depth <= 3
                                      ? "ml-3 sm:ml-3.5 pl-2.5 sm:pl-3"
                                      : "ml-1.5 sm:ml-2.5 pl-2 sm:pl-2.5",
                                ),
                          )}
                        >
                        {childReplies.map((reply) => {
                          const isReplyAuthor = Boolean(
                            effectiveUserId &&
                              effectiveUserId === reply.userId,
                          );
                          const canEditReply = Boolean(
                            effectiveUserId && (isReplyAuthor || isAdmin),
                          );
                          const canReportReply = Boolean(!isReplyAuthor);
                          const {
                            replyToName: replyRecipient,
                            replyToUserId,
                          } = resolveReplyTargetIdentity({
                            depth,
                            content: reply.content,
                            parentUserId: parentComment.userId,
                            parentUserNick: parentComment.userNick,
                            parentUserName: parentComment.userName,
                          });

                          return (
                            <div key={reply.id}>
                              <CommentCard
                                comment={reply}
                                isCollapsed={collapsedReplyIds.has(reply.id)}
                                onToggleCollapse={() => toggleReplyCollapse(reply.id)}
                                replyToName={replyRecipient}
                                replyToUserId={replyToUserId}
                                isPendingReaction={Boolean(
                                  pendingReactionIds[reply.id],
                                )}
                                replyingId={replyingId}
                                replyText={replyText}
                                replyIsSpoiler={replyIsSpoiler}
                                replySending={replySending}
                                replyCommentImagePreview={replyCommentImagePreview}
                                replySelectedGifUrl={replySelectedGifUrl}
                                replyImageUploading={replyImageUploading}
                                replyError={replyError}
                                onTriggerReplyImageSelect={handleTriggerReplyImageSelect}
                                onRemoveReplyImage={handleRemoveReplyImage}
                                onRemoveReplyGif={handleRemoveReplyGif}
                                onOpenReplyGif={() => {
                                  setGifPickerTarget("reply");
                                  openGifPicker();
                                }}
                                formatDate={formatCommentDate}
                                nowMs={relativeNowMs}
                                onReaction={handleReaction}
                                onReplyChange={(next) => {
                                  setReplyText(next);
                                  notifyTypingInput(next.trim().length > 0);
                                }}
                                onReplySpoilerChange={setReplyIsSpoiler}
                                onStartReply={() => {
                                  if (!effectiveUserId) {
                                    setLoginOpen(true);
                                    return;
                                  }
                                  stopTypingNow();
                                  setReplyingId(reply.id);
                                  setReplyText("");
                                  setReplyIsSpoiler(false);
                                  setReplyError("");
                                  clearReplyImageState();
                                  setReplySelectedGifUrl(null);
                                }}
                                onCancelReply={() => {
                                  stopTypingNow();
                                  setReplyingId(null);
                                  setReplyText("");
                                  setReplyIsSpoiler(false);
                                  setReplyError("");
                                  clearReplyImageState();
                                  setReplySelectedGifUrl(null);
                                  setMenuOpenId(null);
                                }}
                                onSendReply={() => {
                                  void handleReply(reply.id);
                                }}
                                isReply
                                menuOpen={menuOpenId === reply.id}
                                onToggleMenu={() => {
                                  setMenuOpenId((current) =>
                                    current === reply.id ? null : reply.id,
                                  );
                                }}
                                onEdit={() => openEdit(reply)}
                                onDelete={() => openDelete(reply)}
                                onMarkSpoiler={() => {
                                  void handleModeration(reply.id, "spoiler");
                                }}
                                onReport={() => openReport(reply)}
                                onSpam={() => setSpamComment(reply)}
                                moderating={moderatingId === reply.id}
                                canEdit={canEditReply}
                                canReport={canReportReply}
                                isAdmin={isAdmin}
                                highlighted={highlightedCommentId === reply.id}
                                onRequireLogin={() => setLoginOpen(true)}
                                showMedia={showMedia}
                                isNew={
                                  newCommentId === reply.id ||
                                  Boolean(revealedCommentIds[reply.id])
                                }
                              />
                              {renderThreadReplies(reply, depth + 1)}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                };

                  return (
                    <div
                      key={
                        comment.id
                      }
                      className="py-2.5 sm:py-3 transition-colors"
                    >

                      <CommentCard
                        comment={
                          comment
                        }
                        isCollapsed={collapsedCommentIds.has(comment.id)}
                        onToggleCollapse={() => toggleCommentCollapse(comment.id)}
                        replyToName={
                          undefined
                        }
                        isPendingReaction={
                          Boolean(pendingReactionIds[comment.id])
                        }
                        replyingId={
                          replyingId
                        }
                        replyText={
                          replyText
                        }
                        replyIsSpoiler={
                          replyIsSpoiler
                        }
                        replySending={
                          replySending
                        }
                        replyCommentImagePreview={
                          replyCommentImagePreview
                        }
                        replySelectedGifUrl={
                          replySelectedGifUrl
                        }
                        replyImageUploading={
                          replyImageUploading
                        }
                        replyError={
                          replyError
                        }
                        onTriggerReplyImageSelect={
                          handleTriggerReplyImageSelect
                        }
                        onRemoveReplyImage={
                          handleRemoveReplyImage
                        }
                        onRemoveReplyGif={
                          handleRemoveReplyGif
                        }
                        onOpenReplyGif={() => {
                          setGifPickerTarget("reply");
                          openGifPicker();
                        }}
                        formatDate={
                          formatCommentDate
                        }
                        nowMs={
                          relativeNowMs
                        }
                        onReaction={
                          handleReaction
                        }
                        onReplyChange={(next) => {
                          setReplyText(next);
                          notifyTypingInput(next.trim().length > 0);
                        }}
                        onReplySpoilerChange={
                          setReplyIsSpoiler
                        }
                        onStartReply={() => {
                          if (!effectiveUserId) {
                            setLoginOpen(true);
                            return;
                          }
                          stopTypingNow();
                          setReplyingId(comment.id);
                          setReplyText("");
                          setReplyIsSpoiler(false);
                          setReplyError("");
                          clearReplyImageState();
                          setReplySelectedGifUrl(null);
                        }}
                        onCancelReply={() => {
                          stopTypingNow();
                          setReplyingId(null);
                          setReplyText("");
                          setReplyIsSpoiler(false);
                          setReplyError("");
                          clearReplyImageState();
                          setReplySelectedGifUrl(null);
                          setMenuOpenId(null);
                        }}
                        onSendReply={() => {
                          void handleReply(comment.id);
                        }}
                        menuOpen={menuOpenId === comment.id}
                        onToggleMenu={() => {
                          setMenuOpenId((current) =>
                            current === comment.id ? null : comment.id,
                          );
                        }}
                        onEdit={() => openEdit(comment)}
                        onDelete={() => openDelete(comment)}
                        onMarkSpoiler={() => {
                          void handleModeration(comment.id, "spoiler");
                        }}
                        onReport={() => openReport(comment)}
                        onSpam={() => setSpamComment(comment)}
                        moderating={moderatingId === comment.id}
                        canEdit={canEdit}
                        canReport={canReport}
                        isAdmin={isAdmin}
                        onPinToggle={() => void handleModeration(comment.id, comment.isPinned ? "unpin" : "pin")}
                        highlighted={highlightedCommentId === comment.id}
                        onRequireLogin={() => setLoginOpen(true)}
                        showMedia={showMedia}
                        isNew={
                          newCommentId === comment.id ||
                          Boolean(revealedCommentIds[comment.id])
                        }
                      />

                      {renderThreadReplies(comment, 1)}

                    </div>
                  );
                },
              )
            )}

          </div>

          {/* Controles de Paginação Progressiva (Carregar Mais) */}
          {hasMore && (
            <div className="mt-5 flex flex-col items-center justify-center gap-2 pb-2">
              {loadMoreError && (
                <div className="mb-1 flex items-center gap-2 rounded-xl border border-red-500/30 bg-red-950/40 px-3 py-1.5 text-xs text-red-200">
                  <span>{loadMoreError}</span>
                  <button
                    type="button"
                    onClick={() => setLoadMoreError(null)}
                    className="text-red-300 hover:text-white cursor-pointer"
                    aria-label="Fechar erro"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={handleLoadMore}
                disabled={loadingMore}
                className="inline-flex items-center gap-2 rounded-xl border border-purple-500/30 bg-purple-950/35 hover:bg-purple-950/60 hover:border-purple-500/50 active:scale-95 px-4 py-2 text-xs sm:text-sm font-medium text-purple-200 shadow-sm transition-all cursor-pointer disabled:opacity-60 select-none"
              >
                {loadingMore ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin text-purple-400" />
                    <span>Carregando mais comentários...</span>
                  </>
                ) : (
                  <>
                    <ChevronDown className="size-3.5 text-purple-400" />
                    <span>Carregar mais comentários</span>
                  </>
                )}
              </button>

              {totalRoots !== null && totalRoots > displayedRootComments.length && (
                <span className="text-[11px] text-white/40">
                  Exibindo {displayedRootComments.length} de {totalRoots} comentários principais
                </span>
              )}
            </div>
          )}

          {!hasMore && totalRoots !== null && totalRoots > 25 && displayedRootComments.length >= totalRoots && (
            <p className="mt-4 text-center text-xs text-white/30 pb-2">
              Todos os comentários foram carregados.
            </p>
          )}

        </div>

      </div>

      {/* ================================================== */}
      {/* MODAL DE EDIÇÃO                                    */}
      {/* ================================================== */}

      {activeEditingComment && (
        <div
          className={cn(
            "fixed inset-0 z-[100] flex items-end justify-center bg-black/80 p-3 sm:items-center sm:p-5 backdrop-blur-md transition-opacity duration-150 ease-out motion-reduce:transition-none overscroll-contain",
            editModal.visible ? "opacity-100" : "opacity-0",
            editModal.closing && "pointer-events-none",
          )}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCancelEdit();
            }
          }}
          onTouchMove={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-dialog-title"
            className={cn(
              "w-full max-w-lg rounded-2xl sm:rounded-3xl border border-[#a855f7]/30 bg-gradient-to-b from-[#18142a] via-[#110e1f] to-[#0a0814] p-5 sm:p-6 shadow-[0_20px_60px_rgba(0,0,0,0.85),0_0_35px_rgba(168,85,247,0.15)] transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transform-none motion-reduce:transition-none text-left",
              editModal.visible
                ? "opacity-100 [transform:translateY(0)_scale(1)]"
                : "opacity-0 [transform:translateY(6px)_scale(0.97)]",
            )}
          >
            {/* Cabeçalho */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex size-10 sm:size-11 shrink-0 items-center justify-center rounded-xl sm:rounded-2xl bg-[#a855f7]/15 border border-[#a855f7]/30 text-[#c084fc] shadow-[0_0_15px_rgba(168,85,247,0.2)]">
                  <Edit3 className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3
                    id="edit-dialog-title"
                    className="font-display text-base sm:text-lg font-bold text-white tracking-tight"
                  >
                    Editar comentário
                  </h3>
                  <p className="mt-0.5 text-xs sm:text-sm text-zinc-400">
                    Faça as alterações desejadas no texto da sua publicação.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleCancelEdit}
                disabled={editSaving}
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 cursor-pointer disabled:opacity-50"
                aria-label="Fechar"
              >
                <X className="size-4 sm:size-5" />
              </button>
            </div>

            {/* Campo de texto com contador */}
            <div className="mt-4">
              <textarea
                value={
                  editModal.closing
                    ? editText || activeEditingComment.content
                    : editText
                }
                onChange={(event) => setEditText(event.target.value)}
                rows={5}
                maxLength={2000}
                disabled={editSaving}
                placeholder="Escreva seu comentário..."
                className="w-full resize-none rounded-xl border border-white/10 bg-[#090714] p-3.5 sm:p-4 text-xs sm:text-sm text-white placeholder:text-zinc-500 outline-none focus:border-[#a855f7]/60 focus:ring-1 focus:ring-[#a855f7]/40 transition-colors duration-150 motion-reduce:transition-none disabled:opacity-60 shadow-inner"
              />

              <div className="mt-2.5 flex items-center justify-between text-xs text-zinc-500">
                <div>
                  {isAdmin ? (
                    <label className="flex cursor-pointer items-center gap-2 text-zinc-300 hover:text-white transition-colors select-none">
                      <input
                        type="checkbox"
                        checked={editIsSpoiler}
                        onChange={(event) => setEditIsSpoiler(event.target.checked)}
                        disabled={editSaving}
                        className="size-4 rounded accent-purple-600 cursor-pointer"
                      />
                      <span className="font-medium">Marcar como spoiler</span>
                    </label>
                  ) : activeEditingComment.isSpoiler ? (
                    <div className="flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs text-amber-300">
                      <AlertTriangle className="size-3.5 shrink-0" />
                      <span>Comentário sinalizado como spoiler</span>
                    </div>
                  ) : null}
                </div>

                <span className="font-mono text-[11px] sm:text-xs">
                  {(editModal.closing
                    ? editText || activeEditingComment.content
                    : editText
                  ).length} / 2000
                </span>
              </div>
            </div>

            {error && (
              <div className="mt-3 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                <AlertTriangle className="size-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            {/* Ações */}
            <div className="mt-5 sm:mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={handleCancelEdit}
                disabled={editSaving}
                className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-xs sm:text-sm font-medium text-zinc-300 hover:bg-white/10 hover:text-white active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 cursor-pointer"
              >
                Cancelar
              </Button>

              <Button
                type="button"
                onClick={() => void handleEdit()}
                disabled={!editText.trim() || editSaving}
                className="rounded-xl bg-[#a855f7] hover:bg-[#9333ea] active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 px-5 py-2 text-xs sm:text-sm font-semibold text-white shadow-[0_0_20px_rgba(168,85,247,0.35)] cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                <Edit3 className="size-4" />
                {editSaving ? "Salvando..." : "Salvar alterações"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================== */}
      {/* MODAL DE EXCLUSÃO                                  */}
      {/* ================================================== */}

      {activeDeletingComment && (
        <div
          className={cn(
            "fixed inset-0 z-[100] flex items-end justify-center bg-black/80 p-3 sm:items-center sm:p-5 backdrop-blur-md transition-opacity duration-150 ease-out motion-reduce:transition-none overscroll-contain",
            deleteModal.visible ? "opacity-100" : "opacity-0",
            deleteModal.closing && "pointer-events-none",
          )}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCancelDelete();
            }
          }}
          onTouchMove={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-dialog-title"
            className={cn(
              "w-full max-w-md rounded-2xl sm:rounded-3xl border border-red-500/35 bg-gradient-to-b from-[#1c1017] via-[#120a10] to-[#0a060a] p-5 sm:p-6 shadow-[0_20px_60px_rgba(0,0,0,0.85),0_0_35px_rgba(239,68,68,0.15)] transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transform-none motion-reduce:transition-none text-left",
              deleteModal.visible
                ? "opacity-100 [transform:translateY(0)_scale(1)]"
                : "opacity-0 [transform:translateY(6px)_scale(0.97)]",
            )}
          >
            {/* Cabeçalho de Perigo */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex size-10 sm:size-11 shrink-0 items-center justify-center rounded-xl sm:rounded-2xl bg-red-500/15 border border-red-500/35 text-red-400 shadow-[0_0_15px_rgba(239,68,68,0.25)]">
                  <Trash2 className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3
                    id="delete-dialog-title"
                    className="font-display text-base sm:text-lg font-bold text-white tracking-tight"
                  >
                    Excluir comentário?
                  </h3>
                  <p className="mt-0.5 text-xs sm:text-sm text-zinc-400">
                    Esta ação é permanente e não poderá ser desfeita.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleCancelDelete}
                disabled={deleteSending}
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 cursor-pointer disabled:opacity-50"
                aria-label="Fechar"
              >
                <X className="size-4 sm:size-5" />
              </button>
            </div>

            {/* Pré-visualização do conteúdo do comentário */}
            <div className="mt-4 rounded-xl border border-red-500/20 bg-black/40 p-3 sm:p-4">
              <p className="text-[11px] sm:text-xs text-zinc-400 mb-1 font-medium">
                Conteúdo a ser removido:
              </p>
              <p className="line-clamp-4 whitespace-pre-wrap text-xs sm:text-sm text-zinc-200 italic">
                "{activeDeletingComment.content}"
              </p>
              {activeDeletingComment.imageUrl && (
                <img
                  src={activeDeletingComment.imageUrl}
                  alt=""
                  className="mt-2.5 max-h-32 rounded-lg border border-white/10 object-contain"
                />
              )}
            </div>

            {error && (
              <div className="mt-3 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                <AlertTriangle className="size-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            {/* Ações */}
            <div className="mt-5 sm:mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={handleCancelDelete}
                disabled={deleteSending}
                className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-xs sm:text-sm font-medium text-zinc-300 hover:bg-white/10 hover:text-white active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30 cursor-pointer"
              >
                Cancelar
              </Button>

              <Button
                type="button"
                onClick={() => void handleDelete()}
                disabled={deleteSending}
                className="rounded-xl bg-red-600 hover:bg-red-500 active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500/60 px-5 py-2 text-xs sm:text-sm font-semibold text-white shadow-[0_0_20px_rgba(239,68,68,0.4)] cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                <Trash2 className="size-4" />
                {deleteSending ? "Excluindo..." : "Excluir comentário"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================== */}
      {/* MODAL DE DENÚNCIA                                  */}
      {/* ================================================== */}

      {activeReportingComment && (
        <div
          className={cn(
            "fixed inset-0 z-[100] flex items-end justify-center bg-black/80 p-3 sm:items-center sm:p-5 backdrop-blur-md transition-opacity duration-150 ease-out motion-reduce:transition-none overscroll-contain",
            reportModal.visible ? "opacity-100" : "opacity-0",
            reportModal.closing && "pointer-events-none",
          )}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCancelReport();
            }
          }}
          onTouchMove={(e) => {
            if (e.target === e.currentTarget) e.preventDefault();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="report-dialog-title"
            className={cn(
              "w-full max-w-lg rounded-2xl sm:rounded-3xl border border-[#a855f7]/30 bg-gradient-to-b from-[#18142a] via-[#110e1f] to-[#0a0814] p-5 sm:p-6 shadow-[0_20px_60px_rgba(0,0,0,0.85),0_0_35px_rgba(168,85,247,0.15)] transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transform-none motion-reduce:transition-none text-left",
              reportModal.visible
                ? "opacity-100 [transform:translateY(0)_scale(1)]"
                : "opacity-0 [transform:translateY(6px)_scale(0.97)]",
            )}
          >
            {/* Cabeçalho */}
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <div className="flex size-10 sm:size-11 shrink-0 items-center justify-center rounded-xl sm:rounded-2xl bg-[#a855f7]/15 border border-[#a855f7]/30 text-[#c084fc] shadow-[0_0_15px_rgba(168,85,247,0.2)]">
                  <Flag className="size-5" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3
                    id="report-dialog-title"
                    className="font-display text-base sm:text-lg font-bold text-white tracking-tight"
                  >
                    Denunciar comentário
                  </h3>
                  <p className="mt-0.5 text-xs sm:text-sm text-zinc-400">
                    Selecione o motivo que melhor descreve o problema com esta publicação.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleCancelReport}
                disabled={reportSending}
                className="flex size-8 shrink-0 items-center justify-center rounded-lg text-zinc-400 hover:text-white hover:bg-white/10 active:scale-95 transition-all duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 cursor-pointer disabled:opacity-50"
                aria-label="Fechar"
              >
                <X className="size-4 sm:size-5" />
              </button>
            </div>

            {/* Lista estruturada de motivos */}
            <div className="mt-4 space-y-2 max-h-[48vh] sm:max-h-[50vh] overflow-y-auto pr-1">
              {[
                {
                  value: "spam" as const,
                  label: "Spam ou propaganda",
                  description: "Mensagens repetitivas, links suspeitos ou promoções não autorizadas.",
                },
                {
                  value: "hate" as const,
                  label: "Discurso de ódio ou ofensa",
                  description: "Conteúdo discriminatório, preconceituoso ou agressivo.",
                },
                {
                  value: "spoiler" as const,
                  label: "Spoiler não marcado",
                  description: "Revelação de enredo ou acontecimentos cruciais sem aviso prévio.",
                },
                {
                  value: "sexual" as const,
                  label: "Conteúdo sexual ou impróprio",
                  description: "Imagens ou textos com teor explícito e inadequado para a plataforma.",
                },
                {
                  value: "harassment" as const,
                  label: "Assédio ou ameaça",
                  description: "Perseguição, intimidação, bullying ou ameaças direcionadas.",
                },
                {
                  value: "other" as const,
                  label: "Outro motivo",
                  description: "Outra violação das diretrizes de convivência da comunidade.",
                },
              ].map((item) => {
                const isSelected = reportReason === item.value;
                return (
                  <label
                    key={item.value}
                    className={cn(
                      "flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-left transition-[color,background-color,border-color,box-shadow,transform] duration-150 select-none active:[transform:scale(0.985)] motion-reduce:transform-none motion-reduce:transition-none focus-within:ring-2 focus-within:ring-[#a855f7]/60",
                      isSelected
                        ? "border-[#a855f7] bg-[#a855f7]/15 text-white ring-1 ring-[#a855f7]/50 shadow-[0_0_15px_rgba(168,85,247,0.2)]"
                        : "border-white/10 bg-white/[0.03] text-zinc-300 hover:border-[#a855f7]/30 hover:bg-white/[0.06] hover:text-white active:bg-white/[0.08]",
                    )}
                  >
                    <input
                      type="radio"
                      name="report-reason"
                      value={item.value}
                      checked={isSelected}
                      onChange={() => setReportReason(item.value)}
                      className="mt-0.5 size-4 shrink-0 accent-purple-600 cursor-pointer"
                    />
                    <div className="min-w-0 flex-1">
                      <span className="block text-xs sm:text-sm font-semibold tracking-wide text-white">
                        {item.label}
                      </span>
                      <span className="mt-0.5 block text-[11px] sm:text-xs text-zinc-400 leading-normal">
                        {item.description}
                      </span>
                    </div>
                  </label>
                );
              })}
            </div>

            <p className="mt-3 text-[11px] sm:text-xs text-zinc-400 leading-relaxed">
              As denúncias são confidenciais e avaliadas pela moderação para manter a comunidade do Hikari segura.
            </p>

            {error && (
              <div className="mt-3 flex items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
                <AlertTriangle className="size-4 shrink-0 text-red-400" />
                <span>{error}</span>
              </div>
            )}

            {/* Ações */}
            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button
                type="button"
                variant="outline"
                onClick={handleCancelReport}
                disabled={reportSending}
                className="rounded-xl border border-white/15 bg-white/5 px-4 py-2 text-xs sm:text-sm font-medium text-zinc-300 hover:bg-white/10 hover:text-white active:[transform:scale(0.96)] transition-[color,background-color,border-color,transform] duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 cursor-pointer"
              >
                Cancelar
              </Button>

              <Button
                type="button"
                onClick={() => {
                  if (reportingComment && reportReason) {
                    void handleModeration(
                      reportingComment.id,
                      "report",
                      reportReason,
                    );
                  }
                }}
                disabled={
                  !reportReason ||
                  reportSending ||
                  Boolean(moderatingId)
                }
                className="rounded-xl bg-[#a855f7] hover:bg-[#9333ea] active:[transform:scale(0.96)] transition-[color,background-color,box-shadow,transform,opacity] duration-150 motion-reduce:transform-none motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#a855f7]/60 px-5 py-2 text-xs sm:text-sm font-semibold text-white shadow-[0_0_20px_rgba(168,85,247,0.35)] cursor-pointer disabled:opacity-50 flex items-center gap-2"
              >
                <Flag className="size-4" />
                {reportSending ? "Enviando..." : "Enviar denúncia"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* ================================================== */}
      {/* MODAL DE SPAM                                      */}
      {/* ================================================== */}

      {activeSpamComment && (
        <div
          className={cn(
            "fixed inset-0 z-[100] flex items-end justify-center bg-black/80 p-3 sm:items-center sm:p-5 backdrop-blur-md transition-opacity duration-150 ease-out motion-reduce:transition-none overscroll-contain",
            spamModal.visible ? "opacity-100" : "opacity-0",
            spamModal.closing && "pointer-events-none",
          )}
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              handleCancelSpam();
            }
          }}
        >

          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="spam-dialog-title"
            className={cn(
              "w-full max-w-md rounded-2xl border border-white/10 bg-[#17171a] p-5 shadow-2xl transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transform-none motion-reduce:transition-none",
              spamModal.visible
                ? "opacity-100 [transform:translateY(0)_scale(1)]"
                : "opacity-0 [transform:translateY(6px)_scale(0.97)]",
            )}
          >

            <div className="flex items-start gap-3">

              <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-elevated">

                <Ban className="size-5" />

              </div>

              <div className="min-w-0 flex-1">

                <h3
                  id="spam-dialog-title"
                  className="font-display text-xl"
                >
                  Marcar como spam?
                </h3>

                <p className="mt-1 text-sm text-muted">
                  Este comentário será sinalizado para análise da moderação.
                </p>

              </div>

              <button
                type="button"
                onClick={handleCancelSpam}
                disabled={Boolean(moderatingId)}
                className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted hover:bg-elevated hover:text-fg transition-colors duration-150 motion-reduce:transition-none cursor-pointer"
                aria-label="Fechar"
              >
                <X className="size-5" />
              </button>

            </div>

            <div className="mt-4 rounded-lg border border-white/5 bg-surface p-3">

              <p className="line-clamp-4 whitespace-pre-wrap text-sm text-muted">
                {activeSpamComment.content}
              </p>

              {activeSpamComment.imageUrl && (
                <img
                  src={
                    activeSpamComment.imageUrl
                  }
                  alt=""
                  className="mt-3 max-h-40 rounded-lg object-contain"
                />
              )}

            </div>

            {error && (
              <p className="mt-3 text-sm text-red-400">
                {error}
              </p>
            )}

            <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">

              <Button
                type="button"
                variant="outline"
                onClick={handleCancelSpam}
                disabled={
                  Boolean(
                    moderatingId,
                  )
                }
              >
                Cancelar
              </Button>

              <Button
                type="button"
                onClick={() => {
                  if (spamComment) {
                    void handleModeration(
                      spamComment.id,
                      "spam",
                    );
                  }
                }}
                disabled={
                  Boolean(
                    moderatingId,
                  )
                }
              >
                <Ban className="size-4" />

                {moderatingId ===
                activeSpamComment.id
                  ? "Enviando..."
                  : "Marcar como spam"}
              </Button>

            </div>

          </div>

        </div>
      )}

      {/* ================================================== */}
      {/* MENU DE LOGIN COMPACTO                             */}
      {/* ================================================== */}

      {loginOpen && (
        <Suspense fallback={null}>
          <LazyLoginMenu
            isOpen={loginOpen}
            onClose={() => setLoginOpen(false)}
            callbackURL={
              typeof window !== "undefined"
                ? window.location.pathname + window.location.search
                : "/"
            }
          />
        </Suspense>
      )}

    </section>
  );
}

/* ========================================================= */
/* CARD DO COMENTÁRIO REDESENHADO (LEVE E MODERNO)          */
/* ========================================================= */

type CommentTextSegment =
  | { type: "text"; content: string }
  | { type: "spoiler"; content: string };

const EPISODE_INLINE_SPOILER_SOURCE =
  "\\|\\|([\\s\\S]+?)\\|\\||<spoiler>([\\s\\S]+?)<\\/spoiler>|\\[spoiler\\]([\\s\\S]+?)\\[\\/spoiler\\]|>!([\\s\\S]+?)!<|~!([\\s\\S]+?)!~";

function parseCommentSpoilers(
  content: string,
  isWholeSpoiler: boolean,
): CommentTextSegment[] {
  if (!content) return [];

  const segments: CommentTextSegment[] = [];
  const regex = new RegExp(EPISODE_INLINE_SPOILER_SOURCE, "gi");
  let hasInlineSpoiler = false;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(content)) !== null) {
    const spoilerBody =
      match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";

    if (!spoilerBody.trim()) {
      continue;
    }

    hasInlineSpoiler = true;

    if (match.index > lastIndex) {
      segments.push({
        type: "text",
        content: content.slice(lastIndex, match.index),
      });
    }

    segments.push({
      type: "spoiler",
      content: spoilerBody,
    });

    lastIndex = match.index + match[0].length;
  }

  if (hasInlineSpoiler) {
    if (lastIndex < content.length) {
      segments.push({
        type: "text",
        content: content.slice(lastIndex),
      });
    }
    return segments;
  }

  if (isWholeSpoiler) {
    return [{ type: "spoiler", content }];
  }

  return [{ type: "text", content }];
}

function SpoilerText({ content }: { content: string }) {
  const [revealed, setRevealed] = useState(false);

  const lines = content.split("\n");
  const isShort = content.trim().length <= 4;

  const handleReveal = (
    event:
      | React.MouseEvent<HTMLSpanElement>
      | React.KeyboardEvent<HTMLSpanElement>,
  ) => {
    event.stopPropagation();
    setRevealed((prev) => !prev);
  };

  return (
    <span
      role="button"
      tabIndex={0}
      aria-expanded={revealed}
      aria-label={
        revealed
          ? "Trecho com spoiler revelado. Toque para ocultar"
          : "Trecho com spoiler oculto. Toque para revelar"
      }
      title={
        revealed
          ? "Spoiler — toque para ocultar"
          : "Spoiler — toque para revelar"
      }
      onClick={handleReveal}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          handleReveal(event);
        }
      }}
      className={cn(
        "inline rounded-[5px] [overflow-wrap:anywhere] [-webkit-tap-highlight-color:transparent]",
        "group/spoiler cursor-pointer touch-manipulation select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#c084fc]",
      )}
    >
      <span aria-hidden={revealed ? undefined : true}>
        {lines.map((line, idx) => (
          <React.Fragment key={idx}>
            {line.trim().length > 0 ? (
              <span
                className={cn(
                  "box-decoration-clone [-webkit-box-decoration-break:clone] rounded-[5px] py-[1.5px] ring-1 ring-inset transition-[color,background-color,box-shadow,text-shadow] duration-150 ease-out motion-reduce:transition-none",
                  isShort ? "px-1.5 -mx-0.5" : "px-1 -mx-0.5",
                  revealed
                    ? "bg-transparent ring-transparent text-white/90 [text-shadow:0_0_0px_rgba(216,180,254,0)]"
                    : "bg-[#341b54]/95 ring-[#a855f7]/40 text-transparent [text-shadow:0_0_10px_rgba(216,180,254,0.24)] group-hover/spoiler:bg-[#402168] group-hover/spoiler:ring-[#c084fc]/60 group-active/spoiler:bg-[#4b277a] group-active/spoiler:ring-[#d8b4fe]/70",
                )}
              >
                {line}
              </span>
            ) : (
              line
            )}
            {idx < lines.length - 1 && <br />}
          </React.Fragment>
        ))}
      </span>
    </span>
  );
}

function CommentCard({
  comment,
  replyCount: _replyCount,
  replyToName,
  replyToUserId,
  isPendingReaction,
  replyingId,
  replyText,
  replyIsSpoiler,
  replySending,
  replyCommentImagePreview,
  replySelectedGifUrl,
  replyImageUploading,
  replyError,
  onTriggerReplyImageSelect,
  onRemoveReplyImage,
  onRemoveReplyGif,
  onOpenReplyGif,
  formatDate,
  nowMs,
  onReaction,
  onReplyChange,
  onReplySpoilerChange,
  onStartReply,
  onCancelReply,
  onSendReply,
  isReply = false,
  menuOpen,
  onToggleMenu,
  onEdit,
  onDelete,
  onMarkSpoiler,
  onReport,
  onSpam: _onSpam,
  moderating,
  canEdit,
  canReport = true,
  isAdmin = false,
  highlighted = false,
  onRequireLogin: _onRequireLogin,
  showMedia = true,
  isNew = false,
  isCollapsed = false,
  onToggleCollapse,
  onPinToggle,
}: {
  comment: Comment;
  replyCount?: number;
  replyToName?: string;
  replyToUserId?: string;
  isPendingReaction: boolean;
  replyingId: string | null;
  replyText: string;
  replyIsSpoiler: boolean;
  replySending: boolean;
  replyCommentImagePreview: string | null;
  replySelectedGifUrl: string | null;
  replyImageUploading: boolean;
  replyError: string;
  onTriggerReplyImageSelect: () => void;
  onRemoveReplyImage: () => void;
  onRemoveReplyGif: () => void;
  onOpenReplyGif: () => void;
  formatDate?: (value: string) => { date: string; time: string };
  nowMs?: number;
  onReaction: (id: string, reaction: "like" | "dislike") => void;
  onReplyChange: (value: string) => void;
  onReplySpoilerChange: (value: boolean) => void;
  onStartReply: () => void;
  onCancelReply: () => void;
  onSendReply: () => void;
  isReply?: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onMarkSpoiler: () => void;
  onReport: () => void;
  onSpam?: () => void;
  moderating: boolean;
  canEdit: boolean;
  canReport?: boolean;
  isAdmin?: boolean;
  highlighted?: boolean;
  onRequireLogin?: () => void;
  showMedia?: boolean;
  isNew?: boolean;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  onPinToggle?: () => void;
}) {
  const isReplying = replyingId === comment.id;
  const cardMenu = usePresence(menuOpen, 130);
  const [localMediaRevealed, setLocalMediaRevealed] = useState(false);
  const [mediaSpoilerRevealed, setMediaSpoilerRevealed] = useState(false);
  const isMediaSpoilerHidden = Boolean(
    comment.isSpoiler && !mediaSpoilerRevealed,
  );
  const isEdited = useMemo(() => {
    if (!comment.updatedAt || !comment.createdAt) return false;
    const createdMs = new Date(comment.createdAt).getTime();
    const updatedMs = new Date(comment.updatedAt).getTime();
    return !isNaN(createdMs) && !isNaN(updatedMs) && updatedMs > createdMs;
  }, [comment.createdAt, comment.updatedAt]);
  const parsedCreatedDate = parseCommentDate(comment.createdAt);
  const relativeTime = formatRelativeCommentTime(
    comment.createdAt,
    nowMs ?? Date.now(),
  );
  const formattedDate = formatDate
    ? formatDate(comment.createdAt)
    : { date: "", time: "" };
  const fullDateTitle = [formattedDate.date, formattedDate.time]
    .filter(Boolean)
    .join(" ");
  const cleanReplyToName = replyToName?.replace(/^@+/, "").trim();
  const authorName = comment.userName || "Usuário";
  const textSegments = useMemo(
    () => parseCommentSpoilers(comment.content, comment.isSpoiler),
    [comment.content, comment.isSpoiler],
  );

  return (
    <article
      id={`comment-${comment.id}`}
      className={cn(
        "group/comment relative motion-reduce:transition-none",
        highlighted &&
          "rounded-xl bg-[#a855f7]/10 p-2.5 border border-[#a855f7]/40 shadow-[0_0_15px_rgba(168,85,247,0.15)] transition-colors duration-300 ease-out",
        isNew
          ? "rounded-xl bg-[#a855f7]/15 border border-[#a855f7]/40 p-2.5 shadow-[0_0_15px_rgba(168,85,247,0.15)] transition-colors duration-700 ease-out"
          : !highlighted &&
              "border border-transparent transition-colors duration-500 ease-out",
      )}
    >
      <div className="flex items-start gap-2 sm:gap-2.5">
        {/* Avatar alinhado ao topo */}
        {comment.userNick ? (
          <Link
            to="/profile/$nick"
            params={{ nick: comment.userNick }}
            aria-label={`Perfil de ${authorName}`}
            className={cn(
              "relative mt-0.5 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#171326] ring-1 ring-[#a855f7]/25 text-xs font-semibold text-white/90 hover:ring-[#a855f7]/55 transition-colors",
              isReply ? "size-6 sm:size-7" : "size-7 sm:size-8",
            )}
          >
            {comment.userImage ? (
              <img
                src={comment.userImage}
                alt=""
                className="size-full object-cover"
              />
            ) : (
              <span className="text-[#c084fc] font-bold">
                {authorName.charAt(0).toUpperCase()}
              </span>
            )}
          </Link>
        ) : (
          <div
            className={cn(
              "relative mt-0.5 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#171326] ring-1 ring-[#a855f7]/25 text-xs font-semibold text-white/90",
              isReply ? "size-6 sm:size-7" : "size-7 sm:size-8",
            )}
          >
            {comment.userImage ? (
              <img
                src={comment.userImage}
                alt=""
                className="size-full object-cover"
              />
            ) : (
              <span className="text-[#c084fc] font-bold">
                {authorName.charAt(0).toUpperCase()}
              </span>
            )}
          </div>
        )}

        {/* Coluna principal: Cabeçalho, Conteúdo, Ações e Resposta */}
        <div className="min-w-0 flex-1">
          {/* Topo: Nome priorizado + etiqueta roxa de resposta na linha 1; data/hora na linha 2 */}
          <div className="flex items-start justify-between gap-1.5">
            <div className="min-w-0 flex-1">
              <div
                className={cn(
                  "flex flex-wrap gap-x-1.5 gap-y-1 min-w-0",
                  isPererinhaUser(comment.userId) ? "items-end" : "items-center",
                )}
              >
                {comment.userNick ? (
                  <Link
                    to="/profile/$nick"
                    params={{ nick: comment.userNick }}
                    preload={false}
                    className={cn(
                      "min-w-0 max-w-full leading-tight transition-colors",
                      isPererinhaUser(comment.userId)
                        ? "inline-flex items-center hover:brightness-110"
                        : "text-[13px] sm:text-sm font-bold text-white hover:text-[#c084fc] [overflow-wrap:anywhere]",
                    )}
                  >
                    {isPererinhaUser(comment.userId) ? (
                      <PererinhaIdentity size="sm" animated />
                    ) : (
                      authorName
                    )}
                  </Link>
                ) : isPererinhaUser(comment.userId) ? (
                  <PererinhaIdentity size="sm" animated />
                ) : (
                  <span className="min-w-0 max-w-full text-[13px] sm:text-sm font-bold text-white leading-tight [overflow-wrap:anywhere]">
                    {authorName}
                  </span>
                )}

                {isPererinhaUser(comment.userId) && (
                  <span
                    className={cn(
                      "inline-flex items-center shrink-0",
                      PERERINHA_WORDMARK_LINE_CLASSES.sm,
                    )}
                  >
                    <VerifiedBadge userId={comment.userId} size="xs" />
                  </span>
                )}

                {isReply && cleanReplyToName && (
                  <span
                    className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-md border border-[#a855f7]/30 bg-[#a855f7]/15 px-1.5 py-[2px] text-[11px] font-medium leading-tight text-[#d8b4fe]"
                    title={`Em resposta a ${cleanReplyToName}`}
                  >
                    <Forward className="size-3 shrink-0 text-[#c084fc]" />
                    {isPererinhaUser(replyToUserId) ? (
                      <PererinhaIdentity size="xs" inline animated showTitle={false} />
                    ) : (
                      <span className="min-w-0 truncate max-w-[135px] sm:max-w-[200px]">
                        {cleanReplyToName}
                      </span>
                    )}
                  </span>
                )}

                {comment.isPinned && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-[#a855f7]/35 bg-[#a855f7]/15 px-2 py-0.5 text-[11px] font-semibold text-[#c084fc] shadow-[0_0_10px_rgba(168,85,247,0.25)] shrink-0 ml-1">
                    <Pin className="size-3 text-[#c084fc]" />
                    <span>Fixado</span>
                  </span>
                )}
              </div>

              {relativeTime && (
                <p className="mt-0.5 text-[11px] leading-tight text-white/50 tabular-nums flex items-center gap-1.5">
                  <time
                    dateTime={
                      parsedCreatedDate
                        ? parsedCreatedDate.toISOString()
                        : undefined
                    }
                    title={fullDateTitle || undefined}
                  >
                    {relativeTime}
                  </time>
                  {isEdited && (
                    <span className="text-[10px] text-white/40 font-normal">
                      Editado
                    </span>
                  )}
                </p>
              )}
            </div>

            {/* Controles do topo direito (Recolher e Menu) */}
            <div className="flex items-center gap-1 shrink-0 -mt-0.5 -mr-1 sm:mr-0">
              {onToggleCollapse && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleCollapse();
                  }}
                  aria-label={isCollapsed ? "Expandir comentário" : "Recolher comentário"}
                  title={isCollapsed ? "Expandir" : "Recolher"}
                  className="flex size-8 sm:size-9 items-center justify-center rounded-lg text-white/45 hover:text-white hover:bg-white/[0.08] active:bg-[#a855f7]/15 active:text-[#e9d5ff] touch-manipulation [-webkit-tap-highlight-color:transparent] transition-colors cursor-pointer text-xs font-semibold"
                >
                  {isCollapsed ? "+" : "−"}
                </button>
              )}
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleMenu();
                  }}
                  disabled={moderating}
                  aria-label="Opções do comentário"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  className={cn(
                    "flex size-8 items-center justify-center rounded-lg text-white/45 hover:text-white hover:bg-white/[0.08] active:bg-[#a855f7]/15 active:text-[#e9d5ff] touch-manipulation [-webkit-tap-highlight-color:transparent] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#a855f7] motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer",
                    menuOpen && "bg-[#a855f7]/15 text-[#e9d5ff]",
                  )}
                >
                  <MoreVertical className="size-4" />
                </button>

              {cardMenu.mounted && (
                <>
                  {menuOpen && (
                    <div
                      className="fixed inset-0 z-40"
                      onClick={(e) => {
                        e.stopPropagation();
                        onToggleMenu();
                      }}
                    />
                  )}
                  <div
                    role="menu"
                    className={cn(
                      "absolute right-0 top-[calc(100%+4px)] z-50 w-52 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-[#a855f7]/25 bg-[#151221]/95 backdrop-blur-xl p-1 shadow-2xl origin-top-right transition-[opacity,transform] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none motion-reduce:transform-none",
                      cardMenu.visible
                        ? "opacity-100 [transform:translateY(0)_scale(1)]"
                        : "opacity-0 [transform:translateY(-4px)_scale(0.97)]",
                      cardMenu.closing && "pointer-events-none",
                    )}
                  >
                    {canEdit && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onToggleMenu();
                            onEdit();
                          }}
                          disabled={moderating}
                          className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-white/80 hover:bg-[#a855f7]/15 hover:text-white active:bg-[#a855f7]/25 active:![transform:scale(0.985)] touch-manipulation motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer"
                        >
                          <Edit3 className="size-3.5 shrink-0 text-[#c084fc]" />
                          <span>Editar comentário</span>
                        </button>

                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onToggleMenu();
                            onDelete();
                          }}
                          disabled={moderating}
                          className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-red-300 hover:bg-red-500/15 hover:text-red-200 active:bg-red-500/25 active:![transform:scale(0.985)] touch-manipulation motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer"
                        >
                          <Trash2 className="size-3.5 shrink-0 text-red-400" />
                          <span>Excluir comentário</span>
                        </button>
                      </>
                    )}

                    {isAdmin && !comment.parentId && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleMenu();
                          onPinToggle?.();
                        }}
                        disabled={moderating}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-purple-300 hover:bg-[#a855f7]/15 hover:text-white active:bg-[#a855f7]/25 active:![transform:scale(0.985)] touch-manipulation motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer"
                      >
                        <Pin className="size-3.5 shrink-0 text-[#c084fc]" />
                        <span>{comment.isPinned ? "Desafixar comentário" : "Fixar comentário no topo"}</span>
                      </button>
                    )}

                    {isAdmin && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleMenu();
                          onMarkSpoiler();
                        }}
                        disabled={comment.isSpoiler || moderating}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-amber-300 hover:bg-amber-500/15 hover:text-amber-200 active:bg-amber-500/25 active:![transform:scale(0.985)] touch-manipulation motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer"
                      >
                        <AlertTriangle className="size-3.5 shrink-0 text-amber-400" />
                        <span>
                          {moderating ? "Enviando..." : "Marcar como spoiler"}
                        </span>
                      </button>
                    )}

                    {canReport && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onToggleMenu();
                          onReport();
                        }}
                        disabled={moderating}
                        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs font-medium text-white/80 hover:bg-[#a855f7]/15 hover:text-white active:bg-[#a855f7]/25 active:![transform:scale(0.985)] touch-manipulation motion-reduce:transition-none motion-reduce:transform-none disabled:opacity-50 cursor-pointer"
                      >
                        <Flag className="size-3.5 shrink-0 text-purple-400" />
                        <span>Denunciar comentário</span>
                      </button>
                    )}
                  </div>
                </>
              )}
              </div>
            </div>
          </div>

          {/* =================================================== */}
          {/* CONTEÚDO (LOGO ABAIXO DO CABEÇALHO) COM SPOILER     */}
          {/* =================================================== */}

          <div
            className={cn(
              "text-xs sm:text-sm text-zinc-100/90 leading-[1.55] [overflow-wrap:anywhere] transition-all duration-150",
              isCollapsed
                ? "invisible h-0 overflow-hidden opacity-0 pointer-events-none select-none m-0 p-0 border-0"
                : "visible h-auto opacity-100 mt-1",
            )}
          >
            {textSegments.length > 0 && (
              <p className="whitespace-pre-wrap [overflow-wrap:anywhere] text-zinc-100/90">
                {textSegments.map((segment, idx) =>
                  segment.type === "spoiler" ? (
                    <SpoilerText
                      key={`${comment.id}-${comment.isSpoiler}-${idx}-${segment.content}`}
                      content={segment.content}
                    />
                  ) : (
                    <React.Fragment key={idx}>{segment.content}</React.Fragment>
                  ),
                )}
              </p>
            )}

            {/* Anexo de Imagem ou GIF com suporte a exibição/ocultação e proteção de spoiler */}
            {comment.imageUrl && (
              <div className={cn(textSegments.length > 0 ? "mt-2" : "mt-1")}>
                {!showMedia && !localMediaRevealed ? (
                  <div className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-[#0e0e14] px-3 py-2 text-xs text-white/60">
                    <ImageIcon className="size-3.5 text-[#c084fc] shrink-0" />
                    <span>Mídia oculta</span>
                    <span className="text-white/30">·</span>
                    <button
                      type="button"
                      onClick={() => setLocalMediaRevealed(true)}
                      className="font-medium text-[#c084fc] hover:text-white hover:underline transition-colors cursor-pointer"
                    >
                      Exibir
                    </button>
                  </div>
                ) : (
                  <div
                    className={cn(
                      "relative w-fit max-w-full overflow-hidden rounded-xl border transition-colors duration-200 motion-reduce:transition-none",
                      isMediaSpoilerHidden
                        ? "border-[#a855f7]/30 bg-[#140d22]"
                        : "border-white/10 bg-[#0a0a0e]",
                    )}
                    onClick={(e) => {
                      if (!isMediaSpoilerHidden) {
                        e.stopPropagation();
                        setMediaSpoilerRevealed(false);
                      }
                    }}
                  >
                    <a
                      href={comment.imageUrl}
                      target="_blank"
                      rel="noreferrer"
                      tabIndex={isMediaSpoilerHidden ? -1 : undefined}
                      aria-hidden={isMediaSpoilerHidden ? true : undefined}
                      className={cn(
                        "block w-fit max-w-full",
                        isMediaSpoilerHidden
                          ? "pointer-events-none select-none"
                          : "cursor-zoom-in",
                      )}
                      aria-label="Abrir imagem em tamanho maior"
                    >
                      <MemoizedCommentMediaImg
                        src={comment.imageUrl}
                        alt={isMediaSpoilerHidden ? "" : "Imagem anexada"}
                        loading={
                          comment.imageUrl.toLowerCase().includes(".gif") ||
                          comment.imageUrl.toLowerCase().includes("giphy.com") ||
                          comment.imageUrl.toLowerCase().includes("klipy.com") ||
                          comment.imageUrl.toLowerCase().includes("static.klipy.com")
                            ? "eager"
                            : "lazy"
                        }
                        className={cn(
                          "block max-h-72 sm:max-h-80 w-auto max-w-full object-contain rounded-lg",
                          comment.isSpoiler &&
                            "transition-[filter,transform] duration-200 ease-out motion-reduce:transition-none motion-reduce:transform-none",
                          isMediaSpoilerHidden &&
                            "blur-2xl [transform:scale(1.08)] brightness-50 saturate-75 select-none pointer-events-none",
                        )}
                      />
                    </a>
                    {comment.isSpoiler && (
                      <button
                        type="button"
                        tabIndex={0}
                        onClick={(e) => {
                          e.stopPropagation();
                          setMediaSpoilerRevealed((prev) => !prev);
                        }}
                        aria-label={
                          isMediaSpoilerHidden
                            ? "Imagem com spoiler oculto. Toque para revelar"
                            : "Imagem com spoiler revelado. Toque para ocultar"
                        }
                        title={
                          isMediaSpoilerHidden
                            ? "Spoiler — toque para revelar"
                            : "Spoiler — toque para ocultar"
                        }
                        className={cn(
                          "group/imgspoiler absolute inset-0 flex items-center justify-center bg-[#26143d]/65 hover:bg-[#311a4f]/60 active:bg-[#3a1f5e]/65 active:!transform-none transition-[opacity,background-color] duration-150 ease-out motion-reduce:transition-none touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#c084fc] [-webkit-tap-highlight-color:transparent]",
                          isMediaSpoilerHidden
                            ? "opacity-100 cursor-pointer pointer-events-auto"
                            : "opacity-0 pointer-events-none",
                        )}
                      >
                        <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#a855f7]/35 bg-[#160d26]/85 px-2.5 py-1 text-[11px] font-medium text-[#e9d5ff] backdrop-blur-sm transition-transform duration-150 ease-out group-active/imgspoiler:[transform:scale(0.95)] motion-reduce:transition-none motion-reduce:transform-none">
                          <EyeOff className="size-3 shrink-0 text-[#c084fc]" />
                          <span>Spoiler</span>
                        </span>
                      </button>
                    )}
                    {!isMediaSpoilerHidden && !showMedia && localMediaRevealed && (
                      <div className="border-t border-white/10 bg-[#0e0e14] px-2.5 py-1 text-right">
                        <button
                          type="button"
                          onClick={() => setLocalMediaRevealed(false)}
                          className="text-[11px] text-white/50 hover:text-white transition-colors motion-reduce:transition-none cursor-pointer"
                        >
                          Ocultar mídia
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* =================================================== */}
          {/* AÇÕES (LIKE, DISLIKE, RESPONDER)                   */}
          {/* =================================================== */}

          <div className="mt-1 -ml-1 flex flex-wrap items-center gap-1.5 text-xs">
            {/* Botão CURTIR compacto com área de toque confortável */}
            <button
              type="button"
              onClick={() => onReaction(comment.id, "like")}
              disabled={isPendingReaction}
              className={cn(
                "group/like relative inline-flex items-center gap-1 rounded-md px-1.5 py-[3px] text-[11px] sm:text-xs font-medium leading-none select-none cursor-pointer touch-manipulation [-webkit-tap-highlight-color:transparent] motion-reduce:transition-none motion-reduce:transform-none after:content-[''] after:absolute after:-inset-y-[7px] after:-inset-x-[3px]",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#a855f7]",
                comment.liked
                  ? "bg-[#a855f7]/[0.10] text-[#d8b4fe] border border-[#a855f7]/25 hover:bg-[#a855f7]/[0.15] active:bg-[#a855f7]/20"
                  : "text-white/55 hover:text-white/90 hover:bg-white/[0.05] border border-transparent active:bg-[#a855f7]/10 active:text-[#e9d5ff]",
                isPendingReaction && "opacity-60 pointer-events-none",
              )}
              aria-label={comment.liked ? "Remover curtida" : "Curtir comentário"}
            >
              <ThumbsUp
                className={cn(
                  "size-3 sm:size-[13px] shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none",
                  comment.liked
                    ? "fill-current text-[#c084fc] [transform:scale(1.06)]"
                    : "group-hover/like:[transform:scale(1.06)]",
                )}
              />
              <span className="font-semibold tabular-nums leading-none transition-colors duration-150 motion-reduce:transition-none">
                {comment.likes}
              </span>
            </button>

            {/* Botão NÃO CURTIR compacto com área de toque confortável */}
            <button
              type="button"
              onClick={() => onReaction(comment.id, "dislike")}
              disabled={isPendingReaction}
              className={cn(
                "group/dislike relative inline-flex items-center gap-1 rounded-md px-1.5 py-[3px] text-[11px] sm:text-xs font-medium leading-none select-none cursor-pointer touch-manipulation [-webkit-tap-highlight-color:transparent] motion-reduce:transition-none motion-reduce:transform-none after:content-[''] after:absolute after:-inset-y-[7px] after:-inset-x-[3px]",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#a855f7]",
                comment.disliked
                  ? "bg-[#a855f7]/[0.10] text-[#d8b4fe] border border-[#a855f7]/25 hover:bg-[#a855f7]/[0.15] active:bg-[#a855f7]/20"
                  : "text-white/55 hover:text-white/90 hover:bg-white/[0.05] border border-transparent active:bg-[#a855f7]/10 active:text-[#e9d5ff]",
                isPendingReaction && "opacity-60 pointer-events-none",
              )}
              aria-label={
                comment.disliked ? "Remover descurtida" : "Não curtir comentário"
              }
            >
              <ThumbsDown
                className={cn(
                  "size-3 sm:size-[13px] shrink-0 transition-transform duration-150 ease-out motion-reduce:transition-none motion-reduce:transform-none",
                  comment.disliked
                    ? "fill-current text-[#c084fc] [transform:scale(1.06)]"
                    : "group-hover/dislike:[transform:scale(1.06)]",
                )}
              />
              <span className="font-semibold tabular-nums leading-none transition-colors duration-150 motion-reduce:transition-none">
                {comment.dislikes}
              </span>
            </button>

            {/* Botão RESPONDER com feedback discreto */}
            <button
              type="button"
              onClick={onStartReply}
              className={cn(
                "inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 sm:px-2 py-1 text-xs font-medium select-none cursor-pointer touch-manipulation [-webkit-tap-highlight-color:transparent] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#a855f7] motion-reduce:transition-none motion-reduce:transform-none",
                isReplying
                  ? "bg-[#a855f7]/15 text-[#d8b4fe] border border-[#a855f7]/30 active:bg-[#a855f7]/25"
                  : "text-white/55 hover:text-white hover:bg-white/[0.06] border border-transparent active:bg-[#a855f7]/15 active:text-[#e9d5ff]",
              )}
            >
              <MessageCircle className="size-3.5 shrink-0" />
              <span>Responder</span>
            </button>
          </div>

          {/* =================================================== */}
          {/* FORMULÁRIO DE RESPOSTA INLINE                       */}
          {/* =================================================== */}

          {isReplying && (
            <div className="mt-2 rounded-xl border border-[#a855f7]/25 bg-[#120f1d] p-2.5 shadow-lg focus-within:border-[#a855f7]/50 focus-within:ring-1 focus-within:ring-[#a855f7]/20 transition-colors">
              <textarea
                value={replyText}
                onChange={(event) => onReplyChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    onSendReply();
                  }
                }}
                rows={2}
                maxLength={2000}
                placeholder={`Responder para @${authorName}...`}
                className="w-full resize-none rounded-lg border border-white/10 bg-[#0b0914] px-3 py-2 text-xs sm:text-sm text-fg outline-none placeholder:text-white/35 focus:border-[#a855f7]/45 transition-colors"
              />

              {replyCommentImagePreview && (
                <div className="relative mt-2.5 flex min-h-14 min-w-14 w-fit max-w-full items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-bg">
                  <MemoizedCommentMediaImg
                    src={replyCommentImagePreview}
                    alt="Prévia da imagem da resposta"
                    loading="eager"
                    className="max-h-48 max-w-full object-contain"
                  />
                  <button
                    type="button"
                    onClick={onRemoveReplyImage}
                    disabled={replySending || replyImageUploading}
                    aria-label="Remover imagem"
                    title="Remover imagem"
                    className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-sm transition-colors hover:bg-black disabled:opacity-50 cursor-pointer"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}

              {replySelectedGifUrl && (
                <div className="relative mt-2.5 flex min-h-14 min-w-14 w-fit max-w-full items-center justify-center overflow-hidden rounded-xl border border-white/10 bg-bg">
                  <MemoizedCommentMediaImg
                    src={replySelectedGifUrl}
                    alt="GIF selecionado"
                    loading="eager"
                    className="max-h-48 max-w-full object-contain"
                  />
                  <button
                    type="button"
                    onClick={onRemoveReplyGif}
                    disabled={replySending || replyImageUploading}
                    aria-label="Remover GIF"
                    title="Remover GIF"
                    className="absolute right-2 top-2 flex size-7 items-center justify-center rounded-full bg-black/75 text-white backdrop-blur-sm transition-colors hover:bg-black disabled:opacity-50 cursor-pointer"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}

              <div className="mt-2.5 pt-2.5 border-t border-white/[0.06] flex flex-col gap-2.5">
                <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                  <button
                    type="button"
                    onClick={onTriggerReplyImageSelect}
                    disabled={replySending || replyImageUploading}
                    aria-label="Adicionar imagem"
                    title="Adicionar imagem"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-[#16161b] px-2 text-[11px] font-medium text-white/80 transition-all hover:border-[#a855f7]/40 hover:bg-[#a855f7]/10 hover:text-white cursor-pointer disabled:opacity-50"
                  >
                    <ImageIcon className="size-3 text-[#c084fc]" />
                    <span>Imagem</span>
                  </button>

                  <button
                    type="button"
                    onClick={onOpenReplyGif}
                    disabled={replySending || replyImageUploading}
                    aria-label="Adicionar GIF"
                    title="Adicionar GIF"
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-[#16161b] px-1.5 text-[11px] font-medium text-white/80 transition-all hover:border-[#a855f7]/40 hover:bg-[#a855f7]/10 hover:text-white cursor-pointer disabled:opacity-50"
                  >
                    <span className="rounded bg-[#a855f7]/20 border border-[#a855f7]/35 px-1 py-0.5 text-[9px] font-black tracking-wider text-[#c084fc]">
                      GIF
                    </span>
                  </button>

                  <div className="h-3 w-px bg-white/10 mx-0.5" />

                  <label className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-white/60 hover:text-white select-none">
                    <input
                      type="checkbox"
                      checked={replyIsSpoiler}
                      onChange={(event) =>
                        onReplySpoilerChange(event.target.checked)
                      }
                      className="size-3 rounded border-white/20 bg-[#0c0c10] text-[#a855f7] accent-[#a855f7]"
                    />
                    <span>Spoiler</span>
                  </label>
                </div>

                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onCancelReply}
                    disabled={replySending || replyImageUploading}
                    className="h-8 px-3 text-xs font-medium rounded-lg border-white/10 bg-white/[0.04] text-white/70 hover:bg-white/[0.08] hover:text-white cursor-pointer disabled:opacity-40"
                  >
                    Cancelar
                  </Button>

                  <Button
                    type="button"
                    size="sm"
                    onClick={onSendReply}
                    disabled={
                      (!replyText.trim() &&
                        !replyCommentImagePreview &&
                        !replySelectedGifUrl) ||
                      replySending ||
                      replyImageUploading
                    }
                    className="group relative inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-purple-500/35 bg-gradient-to-b from-[#1b1532] to-[#130f24] px-3.5 text-xs font-semibold text-zinc-100 shadow-[0_2px_8px_rgba(0,0,0,0.5)] transition-all duration-200 hover:border-purple-400/70 hover:from-[#241c44] hover:to-[#1a1433] hover:text-white hover:shadow-[0_0_16px_rgba(168,85,247,0.3)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-purple-500/35 disabled:hover:from-[#1b1532] disabled:hover:to-[#130f24] disabled:hover:shadow-none select-none cursor-pointer"
                  >
                    {replyImageUploading || replySending ? (
                      <>
                        <Loader2 className="size-3.5 shrink-0 animate-spin text-purple-400" />
                        <span>Enviando...</span>
                      </>
                    ) : (
                      <>
                        <Send className="size-3.5 shrink-0 text-purple-400 transition-transform duration-200 group-hover:scale-110 group-hover:text-purple-300" />
                        <span>Responder</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>

              {replyError && (
                <p className="mt-2 text-xs text-red-400">
                  {replyError}
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

const MemoizedCommentMediaImg = memo(function MemoizedCommentMediaImg({
  src,
  alt,
  className,
  loading = "lazy",
}: {
  src: string;
  alt: string;
  className?: string;
  loading?: "eager" | "lazy";
}) {
  return (
    <img
      src={src}
      alt={alt}
      loading={loading}
      decoding="async"
      className={className}
    />
  );
});

const EpisodeGifPickerGrid = memo(function EpisodeGifPickerGrid({
  results,
  onSelect,
}: {
  results: Array<{
    id: string;
    url: string;
    preview: string;
    title: string;
  }>;
  onSelect: (url: string) => void;
}) {
  return (
    <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4 sm:gap-2 md:grid-cols-5">
      {results.map((gif) => (
        <button
          key={gif.id}
          type="button"
          onClick={() => onSelect(gif.url)}
          className="group relative aspect-square overflow-hidden rounded-[8px] border border-white/[0.06] bg-[#14161b] transition-[transform,border-color] duration-150 ease-[cubic-bezier(0.16,1,0.3,1)] hover:border-white/40 active:scale-[0.97] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/80 cursor-pointer"
          title={gif.title || "GIF"}
        >
          <img
            src={gif.preview}
            alt={gif.title || "GIF"}
            loading="eager"
            decoding="async"
            className="size-full object-cover"
          />
        </button>
      ))}
    </div>
  );
});

export default EpisodeCommentsSection;
