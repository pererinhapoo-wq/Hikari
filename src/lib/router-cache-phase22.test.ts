import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) ?? null) : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

const mockStorage = new MemoryStorage();
const originalWindow = (globalThis as { window?: unknown }).window;
const originalNodeEnv = process.env.NODE_ENV;

let routerMod: typeof import("@tanstack/react-router");
let invalidationMod: typeof import("@/lib/router-invalidation");
type ClientInvalidatableRouter = import("@/lib/router-invalidation").ClientInvalidatableRouter;
let trackingCacheMod: typeof import("@/lib/tracking-client-cache");
let profileCacheMod: typeof import("@/lib/profile-client-cache");

function readSrc(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), "utf8");
}

describe("Fase 2.2 — Políticas de Cache, Preload e Invalidação do TanStack Router", () => {
  before(async () => {
    process.env.NODE_ENV = "test";
    (globalThis as { window?: unknown }).window = {
      localStorage: mockStorage,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    routerMod = await import("@tanstack/react-router");
    invalidationMod = await import("@/lib/router-invalidation");
    trackingCacheMod = await import("@/lib/tracking-client-cache");
    profileCacheMod = await import("@/lib/profile-client-cache");
  });

  after(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  beforeEach(() => {
    mockStorage.clear();
    trackingCacheMod.clearAllTrackingClientCaches();
    profileCacheMod.invalidateAllProfileCaches();
    invalidationMod.registerClientRouter(null);
  });

  it("1. Sem defaultStaleTime global, rotas privadas revalidam na reentrada enquanto semiestáticas reutilizam cache", async () => {
    const { createMemoryHistory, createRootRoute, createRoute, createRouter } =
      routerMod;
    let homeLoads = 0;
    let accountLoads = 0;
    let calendarLoads = 0;
    let animeLoads = 0;
    let animePersonalStateLoads = 0;

    const rootRoute = createRootRoute({});
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      staleTime: 1000 * 60 * 5,
      loader: async () => ({ count: ++homeLoads }),
    });
    const accountRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/account",
      staleTime: 0,
      loader: async () => ({ count: ++accountLoads }),
    });
    const calendarRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/calendar",
      staleTime: 1000 * 60,
      loader: async () => ({ count: ++calendarLoads }),
    });
    const animeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/anime/$id",
      staleTime: 1000 * 60 * 5,
      gcTime: 1000 * 60 * 15,
      loader: async ({ params, preload }) => {
        animeLoads += 1;
        if (preload) {
          return {
            id: params.id,
            userStateSkippedOnPreload: true,
            loadIndex: animeLoads,
          };
        }
        animePersonalStateLoads += 1;
        return {
          id: params.id,
          userStateSkippedOnPreload: false,
          loadIndex: animeLoads,
        };
      },
    });

    const routeTree = rootRoute.addChildren([
      homeRoute,
      accountRoute,
      calendarRoute,
      animeRoute,
    ]);
    const router = createRouter({
      isServer: false,
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/"] }),
      defaultPreload: "intent",
      defaultPreloadStaleTime: 30_000,
    });

    await router.load();
    assert.equal(homeLoads, 1);

    // 1a) Rota privada /account carrega na ida, e ao sair e voltar deve revalidar (staleTime: 0)
    await router.navigate({ to: "/account" });
    assert.equal(accountLoads, 1);
    await router.navigate({ to: "/" });
    assert.equal(homeLoads, 1); // Home reutilizada dentro de staleTime: 5 min

    await router.navigate({ to: "/account" });
    assert.equal(accountLoads, 2);

    // 1b) Rota semiestática /calendar reutiliza dentro de 60s
    await router.navigate({ to: "/calendar" });
    assert.equal(calendarLoads, 1);
    await router.navigate({ to: "/" });
    await router.navigate({ to: "/calendar" });
    assert.equal(calendarLoads, 1);

    // 1c) Preload por intent em /anime/$id executa loader público sem consultar estado pessoal
    await router.preloadRoute({ to: "/anime/$id", params: { id: "21" } });
    assert.equal(animeLoads, 1);
    assert.equal(animePersonalStateLoads, 0);

    // Navegar em seguida reaproveita o preload do catálogo (zero nova chamada de loader)
    await router.navigate({ to: "/anime/$id", params: { id: "21" } });
    assert.equal(animeLoads, 1);
    assert.equal(animePersonalStateLoads, 0);
  });

  it("2. invalidateRouterRoutes remove apenas rotas alvo do cache inativo sem disparar requests imediatos e revalida montada quando permitido", async () => {
    const { createMemoryHistory, createRootRoute, createRoute, createRouter } =
      routerMod;
    let accountLoads = 0;
    let calendarLoads = 0;
    let animeLoads = 0;
    let homeLoads = 0;

    const rootRoute = createRootRoute({});
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      staleTime: 1000 * 60 * 5,
      loader: async () => ({ count: ++homeLoads }),
    });
    const accountRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/account",
      staleTime: 0,
      loader: async () => ({ count: ++accountLoads }),
    });
    const calendarRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/calendar",
      staleTime: 1000 * 60,
      loader: async () => ({ count: ++calendarLoads }),
    });
    const animeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/anime/$id",
      staleTime: 1000 * 60 * 5,
      loader: async ({ params }) => ({ id: params.id, count: ++animeLoads }),
    });

    const routeTree = rootRoute.addChildren([
      homeRoute,
      accountRoute,
      calendarRoute,
      animeRoute,
    ]);
    const router = createRouter({
      isServer: false,
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/calendar"] }),
      defaultPreload: "intent",
      defaultPreloadStaleTime: 30_000,
    });

    invalidationMod.registerClientRouter(
      router as unknown as ClientInvalidatableRouter,
    );

    await router.load();
    await router.navigate({ to: "/anime/$id", params: { id: "99" } });
    await router.navigate({ to: "/account" });
    await router.navigate({ to: "/" });

    assert.equal(calendarLoads, 1);
    assert.equal(animeLoads, 1);
    assert.equal(accountLoads, 1);
    assert.equal(homeLoads, 1);

    // Estando em "/", invalidar /calendar remove do cache inativo sem recarregar /calendar nem /anime/$id nem /
    await invalidationMod.invalidateRouterRoutes(["/calendar"]);
    assert.equal(calendarLoads, 1);
    assert.equal(homeLoads, 1);
    assert.equal(animeLoads, 1);

    // Ao navegar para /calendar, o loader roda novamente apesar do staleTime de 60s
    await router.navigate({ to: "/calendar" });
    assert.equal(calendarLoads, 2);

    // /anime/99 permanece intacto no cache
    await router.navigate({ to: "/anime/$id", params: { id: "99" } });
    assert.equal(animeLoads, 1);

    // Com includeCommitted: false estando em /anime/99, /anime/$id não dispara refetch imediato
    await invalidationMod.invalidateRouterRoutes(["/anime/$id"], {
      includeCommitted: false,
    });
    assert.equal(animeLoads, 1);

    // Com includeCommitted: true (padrão) estando em /anime/99, apenas /anime/$id revalida
    await invalidationMod.invalidateRouterRoutes(["/anime/$id"]);
    assert.equal(animeLoads, 2);
    assert.equal(homeLoads, 1);
  });

  it("3. Troca de conta limpa cache do router, e-mail persistido, tracking-client-cache, favoriteEntities e profile-client-cache", async () => {
    const { createMemoryHistory, createRootRoute, createRoute, createRouter } =
      routerMod;
    let rootLoads = 0;
    let homeLoads = 0;
    let accountLoads = 0;

    const rootRoute = createRootRoute({
      loader: async () => ({ rootLoad: ++rootLoads }),
    });
    const homeRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/",
      staleTime: 1000 * 60 * 5,
      loader: async () => ({ homeLoad: ++homeLoads }),
    });
    const accountRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/account",
      loader: async () => ({ accountLoad: ++accountLoads }),
    });

    const router = createRouter({
      isServer: false,
      routeTree: rootRoute.addChildren([homeRoute, accountRoute]),
      history: createMemoryHistory({ initialEntries: ["/account"] }),
      defaultPreload: "intent",
      defaultPreloadStaleTime: 30_000,
    });
    invalidationMod.registerClientRouter(
      router as unknown as ClientInvalidatableRouter,
    );
    await router.load();

    // Usuário A popula caches pessoais e e-mail persistido
    mockStorage.setItem("hikari-account-email", "user-a@example.com");
    profileCacheMod.setKnownViewerId("user-a");
    trackingCacheMod.setActiveTrackingCacheUser("user-a");
    trackingCacheMod.seedFavoriteEntitiesCache("user-a", [
      { id: "fav-1", targetType: "character", targetId: "char-1", title: "Luffy" },
    ]);
    assert.equal(
      trackingCacheMod.getCachedFavoriteEntities("user-a")?.length,
      1,
    );

    // Deduplicação singleflight para montagem após preload
    let initialStateFetchCount = 0;
    const req1 = trackingCacheMod.fetchAnimeUserInitialStateSingleflight(
      "user-a",
      "anime-21",
      async () => {
        initialStateFetchCount += 1;
        return { userId: "user-a" };
      },
    );
    const req2 = trackingCacheMod.fetchAnimeUserInitialStateSingleflight(
      "user-a",
      "anime-21",
      async () => {
        initialStateFetchCount += 1;
        return { userId: "user-a" };
      },
    );
    await Promise.all([req1, req2]);
    assert.equal(initialStateFetchCount, 1);

    // Simula troca de conta para Usuário B
    profileCacheMod.setKnownViewerId("user-b");
    assert.equal(mockStorage.getItem("hikari-account-email"), null);

    trackingCacheMod.setActiveTrackingCacheUser("user-b");
    assert.equal(trackingCacheMod.getCachedFavoriteEntities("user-a"), null);
    assert.equal(trackingCacheMod.getCachedFavoriteEntities("user-b"), null);

    profileCacheMod.invalidateAllProfileCaches();
    await invalidationMod.invalidateAllPrivateAndAuthRouterState();

    // __root__ e /account atualmente montado foram revalidados; / nunca foi tocado
    assert.equal(rootLoads, 2);
    assert.equal(accountLoads, 2);
    assert.equal(homeLoads, 0);
  });

  it("4. Verifica contratos reais nos arquivos modificados da Fase 2.2 e preservação das Fases 1 e 2.1", () => {
    const routerSrc = readSrc("src/router.tsx");
    assert.equal(routerSrc.includes("defaultStaleTime: 30000"), false);
    assert.equal(routerSrc.includes("defaultGcTime:"), false);
    assert.ok(routerSrc.includes('defaultPreload: "intent"'));
    assert.ok(routerSrc.includes("defaultPreloadStaleTime: 30000"));
    assert.ok(routerSrc.includes("registerClientRouter(router)"));

    // Políticas preservadas
    const rootSrc = readSrc("src/routes/__root.tsx");
    const indexSrc = readSrc("src/routes/index.tsx");
    const episodesSrc = readSrc("src/routes/episodes.tsx");
    const animeSrc = readSrc("src/routes/anime.$id.tsx");
    assert.ok(rootSrc.includes("staleTime: Infinity"));
    assert.ok(rootSrc.includes("shouldReload: false"));
    assert.ok(indexSrc.includes("staleTime: 1000 * 60 * 5"));
    assert.ok(indexSrc.includes("gcTime: 1000 * 60 * 30"));
    assert.ok(episodesSrc.includes("staleTime: 1000 * 60 * 5"));
    assert.ok(episodesSrc.includes("gcTime: 1000 * 60 * 20"));
    assert.ok(animeSrc.includes("staleTime: 1000 * 60 * 5"));
    assert.ok(animeSrc.includes("gcTime: 1000 * 60 * 15"));
    assert.ok(animeSrc.includes("loader: async ({ params, preload })"));
    assert.ok(animeSrc.includes("userStateSkippedOnPreload: true"));
    assert.ok(animeSrc.includes("fetchAnimeUserInitialStateSingleflight"));

    // Semi-estáticas ajustadas
    assert.ok(readSrc("src/routes/calendar.tsx").includes("staleTime: 1000 * 60"));
    assert.ok(readSrc("src/routes/browse.$section.tsx").includes("staleTime: 1000 * 60 * 5"));
    assert.ok(readSrc("src/routes/search.tsx").includes("staleTime: 1000 * 30"));

    // Privadas/admin com staleTime: 0 e reconciliação corrigida
    const accountSrc = readSrc("src/routes/account.tsx");
    assert.ok(accountSrc.includes("staleTime: 0"));
    assert.ok(accountSrc.includes("appliedInitialBundleRef.current !== initialBundle"));
    assert.ok(accountSrc.includes("applyAccountBundle(initialBundle)"));

    const profileNickSrc = readSrc("src/routes/profile.$nick.tsx");
    assert.ok(profileNickSrc.includes("staleTime: 0"));
    assert.ok(profileNickSrc.includes("lastAppliedBundleRef.current !== loaderData.bundle"));

    const settingsAccSrc = readSrc("src/routes/settings-account.tsx");
    assert.ok(settingsAccSrc.includes("staleTime: 0"));
    assert.ok(settingsAccSrc.includes('invalidateRouterRoutes(["/settings-account", "/account"])'));

    const adminIdSrc = readSrc("src/routes/admin.$id.tsx");
    assert.ok(adminIdSrc.includes("staleTime: 0"));
    assert.equal(adminIdSrc.includes("void router.invalidate()"), false);
    assert.ok(adminIdSrc.includes("episodesConfirmedOnServer"));
    assert.ok(
      adminIdSrc.includes('["/admin/$id", "/anime/$id", "/watch_/$id/$ep", "/episodes", "/"]'),
    );

    const adminCalSrc = readSrc("src/routes/admin.calendar.tsx");
    assert.ok(adminCalSrc.includes('invalidateRouterRoutes(["/calendar"])'));

    // Preload desabilitado nos links privados/admin
    for (const rel of [
      "src/components/profile/ProfileDropdownMenu.tsx",
      "src/components/shell.tsx",
      "src/components/comments/EpisodeCommentsSection.tsx",
      "src/components/notifications/notification-item-card.tsx",
      "src/routes/settings-about.tsx",
      "src/routes/settings-appearance.tsx",
      "src/routes/settings-notifications.tsx",
      "src/routes/settings-player.tsx",
      "src/routes/settings-security.tsx",
      "src/routes/settings-account.tsx",
      "src/routes/settings-profile.tsx",
      "src/routes/settings-privacy.tsx",
    ]) {
      assert.ok(readSrc(rel).includes("preload={false}"), `${rel} deve ter preload={false}`);
    }
  });
});
