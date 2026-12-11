import { useSyncExternalStore } from "react";
import { syncNavigationScrollLock } from "./scroll-lock";

export type NavigationTransitionPhase =
  | "idle"
  | "exiting"
  | "covering"
  | "revealing";

export interface NavigationTransitionSnapshot {
  phase: NavigationTransitionPhase;
  active: boolean;
  navId: number;
}

export interface NavigationLocationLike {
  pathname: string;
  href?: string;
  searchStr?: string;
  hash?: string;
}

export interface NavigationEventLike {
  fromLocation?: NavigationLocationLike;
  toLocation: NavigationLocationLike;
  pathChanged: boolean;
  hrefChanged?: boolean;
  hashChanged?: boolean;
}

export interface RouterStatusStoreLike {
  get: () => string;
  subscribe?: (
    listener: () => void,
  ) => (() => void) | { unsubscribe?: () => void };
}

export interface RouterLikeForTransition {
  stores: {
    status: RouterStatusStoreLike;
  };
  subscribe: <TType extends "onBeforeNavigate" | "onResolved" | "onRendered">(
    eventType: TType,
    fn: (event: NavigationEventLike) => void,
  ) => () => void;
  startViewTransition: (fn: () => Promise<void>) => unknown;
}

export interface NavigationTransitionScheduler {
  now: () => number;
  setTimeout: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout: (id: ReturnType<typeof globalThis.setTimeout>) => void;
  requestAnimationFrame: (cb: () => void) => number;
  cancelAnimationFrame: (id: number) => void;
}

export interface NavigationTransitionOptions {
  exitFadeMs?: number;
  coverHoldMs?: number;
  revealFadeMs?: number;
  maxIdleRecoveryMs?: number;
  maxFailsafeMs?: number;
  prefersReducedMotion?: () => boolean;
  scheduler?: NavigationTransitionScheduler;
}

export const NAVIGATION_TRANSITION_TIMINGS = {
  exitFadeMs: 120,
  coverHoldMs: 55,
  revealFadeMs: 200,
  maxIdleRecoveryMs: 280,
  maxFailsafeMs: 4500,
} as const;

const defaultScheduler: NavigationTransitionScheduler = {
  now: () =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now(),
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  requestAnimationFrame: (cb) =>
    typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame(() => cb())
      : (globalThis.setTimeout(cb, 0) as unknown as number),
  cancelAnimationFrame: (id) => {
    if (
      typeof window !== "undefined" &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(id);
    } else {
      globalThis.clearTimeout(id as unknown as ReturnType<typeof globalThis.setTimeout>);
    }
  },
};

export function normalizeNavigationPathname(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname.replace(/\/+$/, "") || "/";
}

export function shouldTriggerNavigationTransition(
  event: Pick<NavigationEventLike, "fromLocation" | "toLocation" | "pathChanged">,
  prefersReducedMotion: () => boolean,
): boolean {
  if (prefersReducedMotion()) return false;
  if (!event.fromLocation || !event.toLocation) return false;

  const fromPath = normalizeNavigationPathname(event.fromLocation.pathname);
  const toPath = normalizeNavigationPathname(event.toLocation.pathname);
  return event.pathChanged && fromPath !== toPath;
}

export function detectPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const IDLE_SNAPSHOT: NavigationTransitionSnapshot = {
  phase: "idle",
  active: false,
  navId: 0,
};

export function createNavigationTransitionController(
  options: NavigationTransitionOptions = {},
) {
  const exitFadeMs = options.exitFadeMs ?? NAVIGATION_TRANSITION_TIMINGS.exitFadeMs;
  const coverHoldMs = options.coverHoldMs ?? NAVIGATION_TRANSITION_TIMINGS.coverHoldMs;
  const revealFadeMs = options.revealFadeMs ?? NAVIGATION_TRANSITION_TIMINGS.revealFadeMs;
  const maxIdleRecoveryMs =
    options.maxIdleRecoveryMs ?? NAVIGATION_TRANSITION_TIMINGS.maxIdleRecoveryMs;
  const maxFailsafeMs =
    options.maxFailsafeMs ?? NAVIGATION_TRANSITION_TIMINGS.maxFailsafeMs;
  const prefersReducedMotion =
    options.prefersReducedMotion ?? detectPrefersReducedMotion;
  const scheduler = options.scheduler ?? defaultScheduler;

  let snapshot: NavigationTransitionSnapshot = IDLE_SNAPSHOT;
  const listeners = new Set<() => void>();

  let currentNavId = 0;
  let awaitingRenderForNavId = 0;
  let coverReadyAt = 0;
  let getAttachedRouterStatus: (() => string) | null = null;

  let coverTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let holdTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let revealTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let idleRecoveryTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let failsafeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  let postRenderRafId: number | null = null;

  const coverWaiters = new Set<() => void>();

  const syncNavigationDomState = (phase: NavigationTransitionPhase) => {
    if (typeof document !== "undefined") {
      const docEl = document.documentElement;
      if (phase === "idle") {
        delete docEl.dataset.hikariNavActive;
        delete docEl.dataset.hikariNavPhase;
      } else {
        docEl.dataset.hikariNavActive = "true";
        docEl.dataset.hikariNavPhase = phase;
      }
    }
    syncNavigationScrollLock(phase);
  };

  const emit = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  const setSnapshot = (next: NavigationTransitionSnapshot) => {
    if (
      snapshot.phase === next.phase &&
      snapshot.active === next.active &&
      snapshot.navId === next.navId
    ) {
      return;
    }
    const phaseChanged = snapshot.phase !== next.phase;
    snapshot = next;
    if (phaseChanged) {
      syncNavigationDomState(next.phase);
    }
    emit();
  };

  const resolveCoverWaiters = () => {
    if (coverWaiters.size === 0) return;
    const list = Array.from(coverWaiters);
    coverWaiters.clear();
    for (const resolve of list) {
      resolve();
    }
  };

  const clearTimer = (
    timer: ReturnType<typeof globalThis.setTimeout> | null,
  ): null => {
    if (timer !== null) {
      scheduler.clearTimeout(timer);
    }
    return null;
  };

  const clearAllTimers = () => {
    coverTimer = clearTimer(coverTimer);
    holdTimer = clearTimer(holdTimer);
    revealTimer = clearTimer(revealTimer);
    idleRecoveryTimer = clearTimer(idleRecoveryTimer);
    failsafeTimer = clearTimer(failsafeTimer);
    if (postRenderRafId !== null) {
      scheduler.cancelAnimationFrame(postRenderRafId);
      postRenderRafId = null;
    }
  };

  const finishToIdle = () => {
    clearAllTimers();
    awaitingRenderForNavId = 0;
    coverReadyAt = 0;
    resolveCoverWaiters();
    setSnapshot({
      phase: "idle",
      active: false,
      navId: currentNavId,
    });
  };

  const beginReveal = (expectedNavId: number) => {
    if (expectedNavId !== currentNavId) return;
    if (snapshot.phase === "idle") return;

    coverTimer = clearTimer(coverTimer);
    holdTimer = clearTimer(holdTimer);
    idleRecoveryTimer = clearTimer(idleRecoveryTimer);
    if (postRenderRafId !== null) {
      scheduler.cancelAnimationFrame(postRenderRafId);
      postRenderRafId = null;
    }
    resolveCoverWaiters();
    awaitingRenderForNavId = 0;

    setSnapshot({
      phase: "revealing",
      active: true,
      navId: currentNavId,
    });

    revealTimer = clearTimer(revealTimer);
    revealTimer = scheduler.setTimeout(() => {
      revealTimer = null;
      if (expectedNavId === currentNavId) {
        finishToIdle();
      }
    }, revealFadeMs);
  };

  const scheduleRevealAfterRender = (expectedNavId: number, delayMs = coverHoldMs) => {
    if (expectedNavId !== currentNavId) return;
    if (snapshot.phase === "idle" || snapshot.phase === "revealing") return;

    awaitingRenderForNavId = 0;
    idleRecoveryTimer = clearTimer(idleRecoveryTimer);
    holdTimer = clearTimer(holdTimer);
    if (postRenderRafId !== null) {
      scheduler.cancelAnimationFrame(postRenderRafId);
      postRenderRafId = null;
    }

    const startHoldTimer = () => {
      if (expectedNavId !== currentNavId) return;
      if (delayMs <= 0) {
        beginReveal(expectedNavId);
        return;
      }
      holdTimer = scheduler.setTimeout(() => {
        holdTimer = null;
        beginReveal(expectedNavId);
      }, delayMs);
    };

    if (snapshot.phase === "exiting") {
      setSnapshot({
        phase: "covering",
        active: true,
        navId: currentNavId,
      });
    }

    postRenderRafId = scheduler.requestAnimationFrame(() => {
      postRenderRafId = null;
      startHoldTimer();
    });
  };

  const enterCoveringPhase = (expectedNavId: number) => {
    if (expectedNavId !== currentNavId) return;
    const hadPendingWaiters = coverWaiters.size > 0;
    if (snapshot.phase === "exiting") {
      setSnapshot({
        phase: "covering",
        active: true,
        navId: currentNavId,
      });
    }
    resolveCoverWaiters();
    if (!hadPendingWaiters && getAttachedRouterStatus?.() === "idle") {
      handleRouterStatusChange("idle");
    }
  };

  const handleBeforeNavigate = (event: NavigationEventLike) => {
    if (!shouldTriggerNavigationTransition(event, prefersReducedMotion)) {
      return;
    }

    currentNavId += 1;
    const navId = currentNavId;
    awaitingRenderForNavId = navId;

    // If a previous transition is superseded mid-exit, release its pending gate so TanStack Router can cleanly discard it
    resolveCoverWaiters();

    revealTimer = clearTimer(revealTimer);
    holdTimer = clearTimer(holdTimer);
    idleRecoveryTimer = clearTimer(idleRecoveryTimer);
    failsafeTimer = clearTimer(failsafeTimer);
    if (postRenderRafId !== null) {
      scheduler.cancelAnimationFrame(postRenderRafId);
      postRenderRafId = null;
    }

    const now = scheduler.now();
    const alreadyCovered = snapshot.phase === "covering";

    if (alreadyCovered) {
      coverReadyAt = now;
      coverTimer = clearTimer(coverTimer);
      setSnapshot({
        phase: "covering",
        active: true,
        navId,
      });
    } else if (snapshot.phase === "exiting" && coverReadyAt > now) {
      setSnapshot({
        phase: "exiting",
        active: true,
        navId,
      });
      coverTimer = clearTimer(coverTimer);
      const remaining = Math.max(0, coverReadyAt - now);
      coverTimer = scheduler.setTimeout(() => {
        coverTimer = null;
        enterCoveringPhase(navId);
      }, remaining);
    } else {
      coverReadyAt = now + exitFadeMs;
      coverTimer = clearTimer(coverTimer);
      setSnapshot({
        phase: "exiting",
        active: true,
        navId,
      });
      coverTimer = scheduler.setTimeout(() => {
        coverTimer = null;
        enterCoveringPhase(navId);
      }, exitFadeMs);
    }

    failsafeTimer = scheduler.setTimeout(() => {
      failsafeTimer = null;
      if (snapshot.active) {
        beginReveal(currentNavId);
      }
    }, maxFailsafeMs);
  };

  const waitForCoverReady = (capturedNavId: number): Promise<void> => {
    if (
      prefersReducedMotion() ||
      capturedNavId !== currentNavId ||
      snapshot.phase === "covering" ||
      snapshot.phase === "idle" ||
      scheduler.now() >= coverReadyAt
    ) {
      if (capturedNavId === currentNavId && snapshot.phase === "exiting") {
        enterCoveringPhase(capturedNavId);
      }
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      coverWaiters.add(resolve);
    });
  };

  const handleResolvedOrRendered = (kind: "onResolved" | "onRendered") => {
    if (!snapshot.active || currentNavId === 0) return;
    if (kind === "onRendered") {
      scheduleRevealAfterRender(currentNavId, coverHoldMs);
      return;
    }
    // Fallback if onResolved fires without a matching onRendered (e.g. rendered === false)
    if (awaitingRenderForNavId === currentNavId && idleRecoveryTimer === null) {
      idleRecoveryTimer = scheduler.setTimeout(() => {
        idleRecoveryTimer = null;
        if (awaitingRenderForNavId === currentNavId && snapshot.active) {
          scheduleRevealAfterRender(currentNavId, coverHoldMs);
        }
      }, maxIdleRecoveryMs);
    }
  };

  const handleRouterStatusChange = (status: string) => {
    if (status !== "idle" || !snapshot.active) return;
    if (snapshot.phase === "revealing") return;
    if (holdTimer !== null || postRenderRafId !== null) return;

    const capturedNavId = currentNavId;
    if (idleRecoveryTimer === null) {
      idleRecoveryTimer = scheduler.setTimeout(() => {
        idleRecoveryTimer = null;
        if (
          capturedNavId === currentNavId &&
          snapshot.active &&
          snapshot.phase !== "revealing" &&
          holdTimer === null &&
          postRenderRafId === null
        ) {
          // Navigation was cancelled, aborted, or resolved cleanly without committing a new render
          beginReveal(capturedNavId);
        }
      }, Math.min(maxIdleRecoveryMs, 90));
    }
  };

  const attachRouter = (router: RouterLikeForTransition): (() => void) => {
    getAttachedRouterStatus = () => router.stores.status.get();
    const unsubBeforeNavigate = router.subscribe("onBeforeNavigate", (event) => {
      handleBeforeNavigate(event);
    });
    const unsubResolved = router.subscribe("onResolved", () => {
      handleResolvedOrRendered("onResolved");
    });
    const unsubRendered = router.subscribe("onRendered", () => {
      handleResolvedOrRendered("onRendered");
    });
    const rawStatusSub =
      typeof router.stores.status.subscribe === "function"
        ? router.stores.status.subscribe(() => {
            handleRouterStatusChange(router.stores.status.get());
          })
        : null;
    const unsubStatus = () => {
      if (typeof rawStatusSub === "function") {
        rawStatusSub();
      } else {
        rawStatusSub?.unsubscribe?.();
      }
    };

    const originalStartViewTransition = router.startViewTransition.bind(router);
    router.startViewTransition = (fn: () => Promise<void>) => {
      const capturedNavId = currentNavId;
      const shouldGateCommit =
        capturedNavId > 0 &&
        snapshot.active &&
        snapshot.phase === "exiting" &&
        !prefersReducedMotion();

      if (!shouldGateCommit) {
        return originalStartViewTransition(fn);
      }

      return (async () => {
        await waitForCoverReady(capturedNavId);
        return originalStartViewTransition(fn);
      })();
    };

    return () => {
      getAttachedRouterStatus = null;
      unsubBeforeNavigate();
      unsubResolved();
      unsubRendered();
      unsubStatus();
      router.startViewTransition = originalStartViewTransition;
      finishToIdle();
    };
  };

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    attachRouter,
    // Exposed for deterministic unit testing and safety control
    handleBeforeNavigate,
    handleResolved: () => handleResolvedOrRendered("onResolved"),
    handleRendered: () => handleResolvedOrRendered("onRendered"),
    handleRouterStatusChange,
    waitForCoverReady,
    reset: finishToIdle,
  };
}

export const navigationTransitionController =
  createNavigationTransitionController();

let attachedRouterRef: WeakSet<object> | null = null;
let detachActiveRouter: (() => void) | null = null;

export function attachNavigationTransition(router: RouterLikeForTransition): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  if (!attachedRouterRef) {
    attachedRouterRef = new WeakSet();
  }
  if (attachedRouterRef.has(router as unknown as object)) {
    return detachActiveRouter ?? (() => {});
  }
  detachActiveRouter?.();
  attachedRouterRef.add(router as unknown as object);
  detachActiveRouter = navigationTransitionController.attachRouter(router);
  return detachActiveRouter;
}

function subscribeClient(listener: () => void): () => void {
  return navigationTransitionController.subscribe(listener);
}

function getClientSnapshot(): NavigationTransitionSnapshot {
  return navigationTransitionController.getSnapshot();
}

function getServerSnapshot(): NavigationTransitionSnapshot {
  return IDLE_SNAPSHOT;
}

export function useNavigationTransitionState(): NavigationTransitionSnapshot {
  return useSyncExternalStore(
    subscribeClient,
    getClientSnapshot,
    getServerSnapshot,
  );
}
