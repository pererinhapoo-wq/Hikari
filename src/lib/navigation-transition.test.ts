import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  createNavigationTransitionController,
  normalizeNavigationPathname,
  shouldTriggerNavigationTransition,
  type NavigationEventLike,
  type NavigationTransitionScheduler,
  type RouterLikeForTransition,
} from "./navigation-transition";
import {
  getNavigationScrollLockPhase,
  isNavigationScrollLocked,
} from "./scroll-lock";

function createFakeScheduler() {
  let nowMs = 0;
  let nextId = 1;
  const tasks = new Map<number, { runAt: number; cb: () => void }>();

  const scheduler: NavigationTransitionScheduler = {
    now: () => nowMs,
    setTimeout: (cb, ms) => {
      const id = nextId++;
      tasks.set(id, { runAt: nowMs + Math.max(0, ms), cb });
      return id as unknown as ReturnType<typeof globalThis.setTimeout>;
    },
    clearTimeout: (id) => {
      tasks.delete(id as unknown as number);
    },
    requestAnimationFrame: (cb) => {
      const id = nextId++;
      tasks.set(id, { runAt: nowMs + 16, cb });
      return id;
    },
    cancelAnimationFrame: (id) => {
      tasks.delete(id);
    },
  };

  const advanceBy = async (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestTime = Infinity;
      for (const [id, task] of tasks.entries()) {
        if (task.runAt <= target && task.runAt < earliestTime) {
          earliestTime = task.runAt;
          earliestId = id;
        }
      }
      if (earliestId === null) break;
      const task = tasks.get(earliestId)!;
      tasks.delete(earliestId);
      nowMs = task.runAt;
      task.cb();
      await Promise.resolve();
    }
    nowMs = target;
  };

  return { scheduler, advanceBy };
}

function createFakeRouter() {
  let status = "idle";
  const statusListeners = new Set<() => void>();
  const eventListeners = {
    onBeforeNavigate: new Set<(e: NavigationEventLike) => void>(),
    onResolved: new Set<(e: NavigationEventLike) => void>(),
    onRendered: new Set<(e: NavigationEventLike) => void>(),
  };

  const viewTransitionCalls: number[] = [];

  const router: RouterLikeForTransition & {
    setStatus: (next: string) => void;
    emitEvent: (
      type: "onBeforeNavigate" | "onResolved" | "onRendered",
      event: NavigationEventLike,
    ) => void;
    viewTransitionCalls: number[];
  } = {
    stores: {
      status: {
        get: () => status,
        subscribe: (listener) => {
          statusListeners.add(listener);
          return () => statusListeners.delete(listener);
        },
      },
    },
    subscribe: (type, fn) => {
      eventListeners[type].add(fn);
      return () => eventListeners[type].delete(fn);
    },
    startViewTransition: async (fn) => {
      viewTransitionCalls.push(Date.now());
      await fn();
    },
    setStatus: (next) => {
      if (status === next) return;
      status = next;
      for (const listener of statusListeners) listener();
    },
    emitEvent: (type, event) => {
      for (const listener of eventListeners[type]) listener(event);
    },
    viewTransitionCalls,
  };

  return router;
}

test("normalizeNavigationPathname and shouldTriggerNavigationTransition filter properly", () => {
  assert.equal(normalizeNavigationPathname("/"), "/");
  assert.equal(normalizeNavigationPathname("/account/"), "/account");
  assert.equal(normalizeNavigationPathname("/anime/123/"), "/anime/123");

  assert.equal(
    shouldTriggerNavigationTransition(
      {
        fromLocation: { pathname: "/" },
        toLocation: { pathname: "/watch/123/ep-1" },
        pathChanged: true,
      },
      () => false,
    ),
    true,
  );

  // Hash-only or search-only navigation does not flash black curtain
  assert.equal(
    shouldTriggerNavigationTransition(
      {
        fromLocation: { pathname: "/account" },
        toLocation: { pathname: "/account/" },
        pathChanged: false,
      },
      () => false,
    ),
    false,
  );

  // Initial load (no fromLocation) never covers screen
  assert.equal(
    shouldTriggerNavigationTransition(
      {
        fromLocation: undefined,
        toLocation: { pathname: "/" },
        pathChanged: true,
      },
      () => false,
    ),
    false,
  );

  // Reduced motion disables visual transitions cleanly
  assert.equal(
    shouldTriggerNavigationTransition(
      {
        fromLocation: { pathname: "/" },
        toLocation: { pathname: "/anime/123" },
        pathChanged: true,
      },
      () => true,
    ),
    false,
  );
});

test("runs complete 4-stage transition and gates preloaded commits behind dark curtain", async () => {
  const { scheduler, advanceBy } = createFakeScheduler();
  const router = createFakeRouter();
  const controller = createNavigationTransitionController({
    exitFadeMs: 120,
    coverHoldMs: 55,
    revealFadeMs: 200,
    scheduler,
    prefersReducedMotion: () => false,
  });

  const detach = controller.attachRouter(router);
  const phases: string[] = [controller.getSnapshot().phase];
  controller.subscribe(() => {
    phases.push(controller.getSnapshot().phase);
  });

  const event: NavigationEventLike = {
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/watch/151807/ep-1" },
    pathChanged: true,
  };

  router.emitEvent("onBeforeNavigate", event);
  router.setStatus("pending");
  assert.equal(controller.getSnapshot().phase, "exiting");

  // Simulate preloaded/cached route finishing in 5ms: commit must wait until curtain finishes covering (120ms)
  let committed = false;
  await advanceBy(5);
  const commitPromise = Promise.resolve(
    router.startViewTransition(async () => {
      committed = true;
      router.setStatus("idle");
      router.emitEvent("onResolved", event);
      router.emitEvent("onRendered", event);
    }),
  );

  await advanceBy(50);
  assert.equal(committed, false, "commit should wait while outgoing page fades out");
  assert.equal(controller.getSnapshot().phase, "exiting");

  // Advance past 120ms exit fade: curtain covers screen, commit executes invisibly
  await advanceBy(70);
  await commitPromise;
  assert.equal(committed, true, "commit runs once dark curtain covers viewport");
  assert.equal(controller.getSnapshot().phase, "covering");

  // Advance rAF (16ms) + coverHoldMs (55ms): curtain starts revealing new page
  await advanceBy(75);
  assert.equal(controller.getSnapshot().phase, "revealing");

  // Advance revealFadeMs (200ms): settles cleanly to idle
  await advanceBy(205);
  assert.equal(controller.getSnapshot().phase, "idle");
  assert.deepEqual(phases, ["idle", "exiting", "covering", "revealing", "idle"]);

  detach();
});

test("slow loader skips extra commit wait once curtain is already covering", async () => {
  const { scheduler, advanceBy } = createFakeScheduler();
  const router = createFakeRouter();
  const controller = createNavigationTransitionController({
    exitFadeMs: 120,
    coverHoldMs: 50,
    revealFadeMs: 180,
    scheduler,
    prefersReducedMotion: () => false,
  });
  const detach = controller.attachRouter(router);

  const event: NavigationEventLike = {
    fromLocation: { pathname: "/anime/1" },
    toLocation: { pathname: "/watch/1/ep-1" },
    pathChanged: true,
  };

  router.emitEvent("onBeforeNavigate", event);
  router.setStatus("pending");

  // Loader takes 250ms (> 120ms): phase moves to covering at 120ms
  await advanceBy(250);
  assert.equal(controller.getSnapshot().phase, "covering");

  let committed = false;
  await router.startViewTransition(async () => {
    committed = true;
    router.setStatus("idle");
    router.emitEvent("onResolved", event);
    router.emitEvent("onRendered", event);
  });
  assert.equal(committed, true);

  await advanceBy(70);
  assert.equal(controller.getSnapshot().phase, "revealing");
  await advanceBy(180);
  assert.equal(controller.getSnapshot().phase, "idle");
  detach();
});

test("aborted or cancelled navigation recovers cleanly and never leaves stuck dark overlay", async () => {
  const { scheduler, advanceBy } = createFakeScheduler();
  const router = createFakeRouter();
  const controller = createNavigationTransitionController({
    exitFadeMs: 120,
    coverHoldMs: 50,
    revealFadeMs: 150,
    maxIdleRecoveryMs: 90,
    scheduler,
    prefersReducedMotion: () => false,
  });
  const detach = controller.attachRouter(router);

  router.emitEvent("onBeforeNavigate", {
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/account" },
    pathChanged: true,
  });
  router.setStatus("pending");
  assert.equal(controller.getSnapshot().phase, "exiting");

  // Navigation cancelled (status goes back to idle without onRendered)
  await advanceBy(30);
  router.setStatus("idle");

  await advanceBy(100);
  assert.equal(controller.getSnapshot().phase, "revealing");

  await advanceBy(160);
  assert.equal(controller.getSnapshot().phase, "idle");

  // Also test pre-pending abort (status stayed idle)
  router.emitEvent("onBeforeNavigate", {
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/admin" },
    pathChanged: true,
  });
  assert.equal(controller.getSnapshot().phase, "exiting");
  await advanceBy(300);
  assert.notEqual(controller.getSnapshot().phase, "covering");
  await advanceBy(200);
  assert.equal(controller.getSnapshot().phase, "idle");

  detach();
});

test("failsafe timeout guarantees recovery even if router events stall completely", async () => {
  const { scheduler, advanceBy } = createFakeScheduler();
  const controller = createNavigationTransitionController({
    exitFadeMs: 100,
    revealFadeMs: 100,
    maxFailsafeMs: 1000,
    scheduler,
    prefersReducedMotion: () => false,
  });

  controller.handleBeforeNavigate({
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/episodes" },
    pathChanged: true,
  });
  assert.equal(controller.getSnapshot().phase, "exiting");

  await advanceBy(100);
  assert.equal(controller.getSnapshot().phase, "covering");

  await advanceBy(910);
  assert.equal(controller.getSnapshot().phase, "revealing");

  await advanceBy(110);
  assert.equal(controller.getSnapshot().phase, "idle");
});

test("synchronizes navigation scroll lock phase cleanly across rapid transitions", async () => {
  const { scheduler, advanceBy } = createFakeScheduler();
  const controller = createNavigationTransitionController({
    exitFadeMs: 120,
    coverHoldMs: 55,
    revealFadeMs: 200,
    scheduler,
    prefersReducedMotion: () => false,
  });

  assert.equal(getNavigationScrollLockPhase(), "idle");
  assert.equal(isNavigationScrollLocked(), false);

  controller.handleBeforeNavigate({
    fromLocation: { pathname: "/" },
    toLocation: { pathname: "/calendar" },
    pathChanged: true,
  });
  assert.equal(getNavigationScrollLockPhase(), "exiting");
  assert.equal(isNavigationScrollLocked(), true);

  // Rapid consecutive click before exiting finishes
  await advanceBy(40);
  controller.handleBeforeNavigate({
    fromLocation: { pathname: "/calendar" },
    toLocation: { pathname: "/browse/season" },
    pathChanged: true,
  });
  assert.equal(getNavigationScrollLockPhase(), "exiting");
  assert.equal(isNavigationScrollLocked(), true);

  await advanceBy(80);
  assert.equal(getNavigationScrollLockPhase(), "covering");
  assert.equal(isNavigationScrollLocked(), true);

  controller.handleRendered();
  await advanceBy(75);
  assert.equal(getNavigationScrollLockPhase(), "revealing");
  assert.equal(isNavigationScrollLocked(), true);

  await advanceBy(205);
  assert.equal(getNavigationScrollLockPhase(), "idle");
  assert.equal(isNavigationScrollLocked(), false);
});

test("structural regression guards for Assistir layout stability and global transition wiring", () => {
  const styles = fs.readFileSync(path.resolve("src/styles.css"), "utf8");
  const shell = fs.readFileSync(path.resolve("src/components/shell.tsx"), "utf8");
  const overlay = fs.readFileSync(
    path.resolve("src/components/GlobalNavigationTransition.tsx"),
    "utf8",
  );
  const hero = fs.readFileSync(path.resolve("src/components/hero.tsx"), "utf8");
  const episodeCard = fs.readFileSync(
    path.resolve("src/components/episode-card.tsx"),
    "utf8",
  );
  const animeDetail = fs.readFileSync(
    path.resolve("src/routes/anime.$id.tsx"),
    "utf8",
  );
  const routerFile = fs.readFileSync(path.resolve("src/router.tsx"), "utf8");

  assert.match(styles, /overflow-x:\s*clip;/);
  assert.match(styles, /\.hikari-nav-curtain/);
  assert.match(styles, /\.hikari-nav-top-loader-bar/);
  assert.match(styles, /@keyframes hikariNavTopLoaderSlide/);
  assert.match(styles, /html\[data-hikari-nav-active="true"\]\s+header\[data-r6="1"\]/);
  assert.match(styles, /prefers-reduced-motion:\s*reduce/);

  assert.match(routerFile, /attachNavigationTransition\(router\)/);

  assert.match(overlay, /hikari-nav-top-loader/);
  assert.match(overlay, /hikari-nav-top-loader-bar/);
  assert.match(overlay, /isActive\s*\?\s*"pointer-events-auto"\s*:\s*"pointer-events-none"/);
  assert.doesNotMatch(overlay, /<svg|<span|<p>/);

  assert.match(shell, /const cinema = resolvedPathname\.startsWith\("\/watch"\)/);
  assert.match(
    shell,
    /const isBannerPage =\s*resolvedPathname === "\/" \|\| resolvedPathname\.startsWith\("\/anime\/"\)/,
  );
  assert.match(shell, /GlobalNavigationTransitionOverlay/);
  assert.match(shell, /inert=\{isTransitionActive\}/);
  assert.match(shell, /getNavigationScrollLockPhase\(\)/);

  assert.match(hero, /to="\/watch\/\$id\/\$ep"[\s\S]*?resetScroll=\{true\}/);
  assert.match(
    episodeCard,
    /to="\/watch\/\$id\/\$ep"[\s\S]*?resetScroll=\{true\}/,
  );
  assert.match(
    animeDetail,
    /to="\/watch\/\$id\/\$ep"[\s\S]*?resetScroll=\{true\}/,
  );
});
