import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";

import {
  InitialSessionUserContext,
  InitialSignedOutContext,
  type AppUser,
} from "@/lib/auth/use-current-user";
import { WatchHeader } from "./WatchHeader";

async function renderWatchHeaderHarness(options?: {
  user?: AppUser | null;
  signedOut?: boolean;
}) {
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(
        InitialSignedOutContext.Provider,
        { value: options?.signedOut ?? false },
        React.createElement(
          InitialSessionUserContext.Provider,
          { value: options?.user ?? null },
          React.createElement(WatchHeader),
        ),
      ),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  });
  const watchRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/watch/$id/$ep",
    component: () => null,
  });
  const notificationsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/notifications",
    component: () => null,
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    watchRoute,
    notificationsRoute,
  ]);

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/watch/anime-1/ep-1"] }),
  });
  await router.load();
  return renderToString(React.createElement(RouterProvider, { router }));
}

describe("WatchHeader na página de episódios", () => {
  it("1. Renderiza cabeçalho transparente com degradê sutil sobreposto", async () => {
    const html = await renderWatchHeaderHarness({ signedOut: true });

    // Deve ser uma tag header com as classes do layout transparente
    assert.match(html, /<header[^>]*class="[^"]*group\/header sticky top-0 z-40[^"]*"/);
    // Deve possuir o degradê sutil idêntico à Home
    assert.match(
      html,
      /bg-gradient-to-b from-black\/80 via-black\/35 to-transparent/,
    );
    // Estado inicial transparente
    assert.match(html, /data-scrolled="false"/);
    assert.match(html, /data-hidden="false"/);
  });

  it("2. Logotipo Hikari com Elizabeth matematicamente centralizado", async () => {
    const html = await renderWatchHeaderHarness({ signedOut: true });

    // Centralização absoluta matemática via inset-y-0 left-1/2 -translate-x-1/2
    assert.match(
      html,
      /pointer-events-none absolute inset-y-0 left-1\/2 flex -translate-x-1\/2 items-center justify-center/,
    );
    // Asset oficial com Elizabeth
    assert.match(
      html,
      /\/assets\/hikari-logo-final-transparent\.png/,
    );
    assert.match(
      html,
      /\/assets\/hikari-logo-final-transparent\.webp/,
    );
    // Container do logo oficial animado
    assert.match(html, /hikari-animated-logo-container/);
  });

  it("3. Lado esquerdo vazio sem botão de menu", async () => {
    const html = await renderWatchHeaderHarness({ signedOut: true });

    // Não deve conter botão de menu no cabeçalho
    assert.doesNotMatch(html, /aria-label="Abrir menu de navegação"/);
    assert.doesNotMatch(html, /aria-label="Menu principal"/);
    assert.doesNotMatch(html, /<button[^>]*aria-label="Abrir menu"/);
    // Lado esquerdo é um elemento vazio para balanceamento horizontal
    assert.match(html, /<div class="[^"]*w-9 sm:w-10[^"]*" aria-hidden="true"><\/div>/);
  });

  it("4. Lado direito contém busca, notificações e perfil na mesma linha (visitante)", async () => {
    const html = await renderWatchHeaderHarness({ signedOut: true });

    // Busca (botão com lupa)
    assert.match(html, /aria-label="Buscar"/);
    assert.match(html, /title="Buscar \(Ctrl\+K\)"/);

    // Notificações (botão com sino)
    assert.match(html, /aria-label="Notificações"/);

    // Perfil/Conta quando visitante
    assert.match(html, /aria-label="Opções de conta"/);

    // Todos alinhados na mesma linha
    assert.match(
      html,
      /class="flex shrink-0 items-center gap-1 min-\[380px\]:gap-1\.5 sm:gap-2"/,
    );
  });

  it("4b. Lado direito renderiza ProfileDropdownMenu para usuário autenticado", async () => {
    const mockUser: AppUser = {
      id: "usr_123",
      displayName: "Elizabeth Fan",
      primaryEmail: "elizabeth@hikari.tv",
      profileImageUrl: "https://images.example/avatar.png",
      profileNick: "elizabeth",
      isDevFallback: false,
    };

    const html = await renderWatchHeaderHarness({ user: mockUser });

    // Busca e notificações continuam presentes
    assert.match(html, /aria-label="Buscar"/);
    assert.match(html, /aria-label="Notificações"/);

    // Perfil autenticado com avatar
    assert.match(html, /aria-label="Menu de perfil do usuário"/);
    assert.match(html, /https:\/\/images\.example\/avatar\.png/);
  });

  it("5. Estrutura do watch_.$id.$ep.tsx integra WatchHeader e sobreposição transparente", () => {
    const watchRouteSrc = fs.readFileSync(
      path.resolve("src/routes/watch_.$id.$ep.tsx"),
      "utf8",
    );

    // Import do WatchHeader
    assert.match(watchRouteSrc, /import \{ WatchHeader \} from "@\/components\/player\/WatchHeader"/);

    // Uso do WatchHeader
    assert.match(watchRouteSrc, /<WatchHeader \/>/);

    // Sobreposição de conteúdo via margem negativa exatamente correspondente ao header
    assert.match(
      watchRouteSrc,
      /<main[^>]*className="[^"]*-mt-16 sm:-mt-\[78px\] md:-mt-\[84px\] lg:-mt-\[90px\][^"]*"/,
    );

    // Header anterior rígido/opaco foi removido
    assert.doesNotMatch(
      watchRouteSrc,
      /<header class(?:Name)?="flex h-14 sm:h-16 items-center px-4 sm:px-6 border-b border-white\/\[0\.06\]/,
    );
  });

  it("6. Cabeçalho da página inicial (shell.tsx) permanece intacto e sem alterações", () => {
    const shellSrc = fs.readFileSync(
      path.resolve("src/components/shell.tsx"),
      "utf8",
    );

    // Verifica que cinema mode continua intacto
    assert.match(shellSrc, /const cinema = resolvedPathname\.startsWith\("\/watch"\)/);

    // Verifica que navegação desktop da Home continua intacta
    assert.match(shellSrc, /<ShellDesktopNav/);

    // Não adicionou menu na página de episódios
    assert.match(shellSrc, /if \(cinema\) \{\s*return renderNavigationShell\(<Outlet \/>\);\s*\}/);
  });
});
