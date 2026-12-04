import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

import {
  buildOwnerRedirectSearch,
  buildProfileSearchWithTab,
  resolveAccountProfileSpace,
  resolvePublicProfileSpace,
  spaceToProfileTabParam,
  validateProfileTabParam,
} from "./profile-search";

function createTestProfileRouter(initialUrl = "/account") {
  const rootRoute = createRootRoute();

  const accountRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/account",
    validateSearch: (raw: Record<string, unknown>) => ({
      tab: validateProfileTabParam(raw.tab),
      status: typeof raw.status === "string" ? raw.status : undefined,
    }),
  });

  const publicProfileRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/profile/$nick",
    validateSearch: (raw: Record<string, unknown>) => ({
      tab: validateProfileTabParam(raw.tab),
      status: typeof raw.status === "string" ? raw.status : undefined,
    }),
  });

  const animeRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/anime/$id",
  });

  const watchRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/watch/$id/$ep",
    validateSearch: (raw: Record<string, unknown>) => ({
      comment: typeof raw.comment === "string" ? raw.comment : undefined,
    }),
  });

  const routeTree = rootRoute.addChildren([
    accountRoute,
    publicProfileRoute,
    animeRoute,
    watchRoute,
  ]);

  const history = createMemoryHistory({
    initialEntries: [initialUrl],
  });

  const router = createRouter({
    routeTree,
    history,
  });

  async function navigateAndLoad(opts: {
    to: string;
    params?: Record<string, string>;
    search?:
      | Record<string, unknown>
      | ((prev: Record<string, unknown>) => Record<string, unknown>);
  }) {
    const built = router.buildLocation(
      opts as Parameters<typeof router.buildLocation>[0],
    );
    history.push(built.href);
    await router.load();
  }

  async function backAndLoad() {
    history.back();
    await router.load();
  }

  return { router, history, navigateAndLoad, backAndLoad };
}

test("validateProfileTabParam aceita as categorias válidas e normaliza padrão/legado", () => {
  assert.equal(validateProfileTabParam(undefined), undefined);
  assert.equal(validateProfileTabParam(""), undefined);
  assert.equal(validateProfileTabParam("overview"), undefined);
  assert.equal(validateProfileTabParam("favorites"), undefined);
  assert.equal(validateProfileTabParam("invalid"), undefined);
  assert.equal(validateProfileTabParam(123), undefined);

  assert.equal(validateProfileTabParam("animes"), "animes");
  assert.equal(validateProfileTabParam("comments"), "comments");
  assert.equal(validateProfileTabParam("about"), "about");
  assert.equal(validateProfileTabParam("activity"), "activity");
});

test("resolveAccountProfileSpace e resolvePublicProfileSpace resolvem todas as 5 categorias e permissões", () => {
  assert.equal(resolveAccountProfileSpace(undefined), "overview");
  assert.equal(resolveAccountProfileSpace("animes"), "animes");
  assert.equal(resolveAccountProfileSpace("comments"), "comments");
  assert.equal(resolveAccountProfileSpace("about"), "about");
  assert.equal(resolveAccountProfileSpace("activity"), "activity");

  // Enquanto perfil público ainda carrega, preserva abas válidas sem flicker
  assert.equal(resolvePublicProfileSpace("comments", null), "comments");
  assert.equal(resolvePublicProfileSpace("about", null), "about");
  assert.equal(resolvePublicProfileSpace("activity", null), "activity");
  assert.equal(resolvePublicProfileSpace("animes", null), "overview");

  // Com permissões carregadas
  assert.equal(
    resolvePublicProfileSpace("comments", {
      canViewComments: true,
      canViewHistory: true,
    }),
    "comments",
  );
  assert.equal(
    resolvePublicProfileSpace("comments", {
      canViewComments: false,
      canViewHistory: true,
    }),
    "overview",
  );
  assert.equal(
    resolvePublicProfileSpace("activity", {
      canViewComments: true,
      canViewHistory: false,
    }),
    "overview",
  );
  assert.equal(
    resolvePublicProfileSpace("about", {
      canViewComments: false,
      canViewHistory: false,
    }),
    "about",
  );
});

test("buildProfileSearchWithTab preserva outros params e limpa tab ao voltar para Visão Geral", () => {
  const prev = { status: "watching", studio: "ufotable", tab: "comments" as const };
  assert.deepEqual(buildProfileSearchWithTab(prev, "animes"), {
    status: "watching",
    studio: "ufotable",
    tab: "animes",
  });

  const backToOverview = buildProfileSearchWithTab(prev, "overview");
  assert.deepEqual(backToOverview, {
    status: "watching",
    studio: "ufotable",
  });
  assert.equal("tab" in backToOverview, false);
  assert.equal(spaceToProfileTabParam("overview"), undefined);
});

test("buildOwnerRedirectSearch preserva tab e status ao redirecionar /profile/$nick -> /account", () => {
  assert.deepEqual(
    buildOwnerRedirectSearch({ tab: "comments", status: "completed", foo: 123 }),
    { tab: "comments", status: "completed" },
  );
  assert.deepEqual(
    buildOwnerRedirectSearch({ tab: "animes" }),
    { tab: "animes" },
  );
  assert.deepEqual(
    buildOwnerRedirectSearch({}, "watching"),
    { status: "watching" },
  );
});

test("Fluxo TanStack Router: Comentários -> abrir comentário -> voltar fisicamente -> Comentários", async () => {
  const { router, navigateAndLoad, backAndLoad } = createTestProfileRouter("/account");
  await router.load();

  assert.equal(router.state.location.pathname, "/account");
  assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), "overview");

  // Seleciona categoria Comentários
  await navigateAndLoad({
    to: "/account",
    search: (prev) => buildProfileSearchWithTab(prev, "comments"),
  });
  assert.equal(router.state.location.search.tab, "comments");
  assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), "comments");

  // Abre um comentário no episódio
  await navigateAndLoad({
    to: "/watch/$id/$ep",
    params: { id: "anime-1", ep: "5" },
    search: { comment: "comment-99" },
  });
  assert.equal(router.state.location.pathname, "/watch/anime-1/5");

  // Voltar físico do Android / navegador
  await backAndLoad();

  assert.equal(router.state.location.pathname, "/account");
  assert.equal(router.state.location.search.tab, "comments");
  assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), "comments");

  // Voltar novamente retorna para a categoria anterior (Visão Geral), sem replace indevido
  await backAndLoad();

  assert.equal(router.state.location.pathname, "/account");
  assert.equal(router.state.location.search.tab, undefined);
  assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), "overview");
});

test("Fluxo TanStack Router: Animes, Atividades e Sobre preservam categoria após abrir conteúdo e voltar", async () => {
  const categories = ["animes", "activity", "about"] as const;

  for (const category of categories) {
    const { router, navigateAndLoad, backAndLoad } = createTestProfileRouter("/account");
    await router.load();

    await navigateAndLoad({
      to: "/account",
      search: (prev) => buildProfileSearchWithTab(prev, category),
    });
    assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), category);

    await navigateAndLoad({
      to: "/anime/$id",
      params: { id: "anime-42" },
    });
    assert.equal(router.state.location.pathname, "/anime/anime-42");

    await backAndLoad();

    assert.equal(router.state.location.pathname, "/account");
    assert.equal(router.state.location.search.tab, category);
    assert.equal(resolveAccountProfileSpace(router.state.location.search.tab), category);
  }
});

test("Fluxo TanStack Router em perfil público (/profile/$nick) e isolamento entre perfis", async () => {
  const { router, navigateAndLoad, backAndLoad } = createTestProfileRouter("/profile/amigo1");
  await router.load();

  // Seleciona Atividades no perfil de amigo1
  await navigateAndLoad({
    to: "/profile/$nick",
    params: { nick: "amigo1" },
    search: (prev) => buildProfileSearchWithTab(prev, "activity"),
  });
  assert.equal(
    resolvePublicProfileSpace(router.state.location.search.tab, {
      canViewComments: true,
      canViewHistory: true,
    }),
    "activity",
  );

  // Abre anime a partir da atividade
  await navigateAndLoad({
    to: "/anime/$id",
    params: { id: "anime-77" },
  });
  assert.equal(router.state.location.pathname, "/anime/anime-77");

  // Voltar físico retorna para /profile/amigo1 em Atividades
  await backAndLoad();

  assert.equal(router.state.location.pathname, "/profile/amigo1");
  assert.equal(router.state.location.search.tab, "activity");

  // Navegar para outro perfil começa limpo em Visão Geral (sem vazar categoria de amigo1)
  await navigateAndLoad({
    to: "/profile/$nick",
    params: { nick: "amigo2" },
  });
  assert.equal(router.state.location.pathname, "/profile/amigo2");
  assert.equal(router.state.location.search.tab, undefined);
  assert.equal(
    resolvePublicProfileSpace(router.state.location.search.tab, {
      canViewComments: true,
      canViewHistory: true,
    }),
    "overview",
  );
});

test("Garantias estruturais: loaderDeps vazio, sem botão voltar extra e sem interceptação de hardware back", () => {
  const root = process.cwd();
  const accountSrc = readFileSync(join(root, "src/routes/account.tsx"), "utf8");
  const publicSrc = readFileSync(join(root, "src/routes/profile.$nick.tsx"), "utf8");
  const navRailSrc = readFileSync(
    join(root, "src/components/profile/ProfileNavRail.tsx"),
    "utf8",
  );

  // Não reexecuta loader / queries Neon ao alternar ?tab=
  assert.match(accountSrc, /loaderDeps:\s*\(\)\s*=>\s*\(\{\}\)/);
  assert.match(publicSrc, /loaderDeps:\s*\(\)\s*=>\s*\(\{\}\)/);

  // Não usa window.history nem popstate manual para gerenciar abas
  assert.doesNotMatch(accountSrc, /window\.history|popstate/);
  assert.doesNotMatch(publicSrc, /window\.history|popstate/);
  assert.doesNotMatch(navRailSrc, /window\.history|popstate/);

  // Não adiciona botão de voltar ou seta no ProfileNavRail
  assert.doesNotMatch(navRailSrc, /ArrowLeft|Voltar/i);
  assert.doesNotMatch(accountSrc, /ArrowLeft/);

  // Redirecionamento de owner no perfil público preserva ?tab= via buildOwnerRedirectSearch
  assert.match(publicSrc, /buildOwnerRedirectSearch/);

  // Guard para não duplicar entradas no histórico ao clicar na aba já ativa
  assert.match(accountSrc, /if\s*\(nextSpace\s*===\s*activeSpace\)\s*return;/);
  assert.match(publicSrc, /if\s*\(nextSpace\s*===\s*activeSpace\)\s*return;/);
});
