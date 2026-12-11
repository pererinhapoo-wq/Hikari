import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToString } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";

import {
  AUTH_COLLAGE_TILES,
  warmAuthCollageImages,
} from "../../lib/auth/auth-collage";
import { AuthCollageBackground } from "./AuthCollageBackground";
import { LoginMenu, type AuthMenuMode } from "../LoginMenu";

async function renderLoginMenuWithRouter(props: {
  isOpen?: boolean;
  isModal?: boolean;
  initialMode?: AuthMenuMode;
  onClose?: () => void;
}): Promise<string> {
  const rootRoute = createRootRoute({
    component: () =>
      React.createElement(LoginMenu, {
        isOpen: props.isOpen ?? true,
        isModal: props.isModal ?? true,
        initialMode: props.initialMode ?? "login",
        onClose: props.onClose ?? (() => {}),
      }),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => null,
  });
  const termsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/termos",
    component: () => null,
  });
  const privacyRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/privacidade",
    component: () => null,
  });
  const routeTree = rootRoute.addChildren([
    indexRoute,
    termsRoute,
    privacyRoute,
  ]);

  const router = createRouter({
    routeTree,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToString(React.createElement(RouterProvider, { router }));
}

describe("Fundo com colagem de animes no modal de login e cadastro", () => {
  it("possui conjunto fixo entre 12 e 20 capas reais do catálogo cobrindo exatamente toda a grade 4x7 (28 células)", () => {
    assert.ok(
      AUTH_COLLAGE_TILES.length >= 12 && AUTH_COLLAGE_TILES.length <= 20,
      `Esperado 12..20 capas, encontrado ${AUTH_COLLAGE_TILES.length}`,
    );

    const uniqueIds = new Set(AUTH_COLLAGE_TILES.map((t) => t.id));
    const uniqueUrls = new Set(AUTH_COLLAGE_TILES.map((t) => t.coverUrl));
    assert.equal(uniqueIds.size, AUTH_COLLAGE_TILES.length);
    assert.equal(uniqueUrls.size, AUTH_COLLAGE_TILES.length);

    let totalCells = 0;
    let hasLargeTile = false;
    let hasTallTile = false;
    let hasCompactTile = false;

    for (const tile of AUTH_COLLAGE_TILES) {
      assert.ok(
        tile.coverUrl.startsWith(
          "https://s4.anilist.co/file/anilistcdn/media/anime/cover/",
        ),
        `URL inválida/não catalogada: ${tile.coverUrl}`,
      );
      const colMatch = tile.gridClass.match(/col-span-(\d+)/);
      const rowMatch = tile.gridClass.match(/row-span-(\d+)/);
      const cols = colMatch ? Number(colMatch[1]) : 1;
      const rows = rowMatch ? Number(rowMatch[1]) : 1;
      totalCells += cols * rows;
      if (cols === 2 && rows === 2) hasLargeTile = true;
      if (cols === 1 && rows === 2) hasTallTile = true;
      if (cols === 1 && rows === 1) hasCompactTile = true;
    }

    assert.equal(totalCells, 28, "A grade 4x7 deve preencher todas as 28 células");
    assert.ok(hasLargeTile && hasTallTile && hasCompactTile);
  });

  it("renderiza a mesma colagem fixa no modal de Login (1) e preserva Google, e-mail, senha e fechar", async () => {
    const html = await renderLoginMenuWithRouter({
      isOpen: true,
      isModal: true,
      initialMode: "login",
    });

    assert.ok(html.includes('data-auth-collage-bg="true"'));
    for (const tile of AUTH_COLLAGE_TILES) {
      assert.ok(
        html.includes(`data-collage-tile="${tile.id}"`),
        `Tile ausente no modo login: ${tile.id}`,
      );
      assert.ok(html.includes(tile.coverUrl));
    }
    assert.ok(html.includes("Bem-vindo de volta"));
    assert.ok(html.includes("Continuar com Google"));
    assert.ok(html.includes("Entrar na conta"));
    assert.ok(html.includes("Fechar janela de autenticação"));
    assert.ok(html.includes("object-cover"));
  });

  it("renderiza a mesma colagem fixa no modal de Cadastro (2) e preserva todos os campos obrigatórios", async () => {
    const html = await renderLoginMenuWithRouter({
      isOpen: true,
      isModal: true,
      initialMode: "register",
    });

    assert.ok(html.includes('data-auth-collage-bg="true"'));
    for (const tile of AUTH_COLLAGE_TILES) {
      assert.ok(
        html.includes(`data-collage-tile="${tile.id}"`),
        `Tile ausente no modo cadastro: ${tile.id}`,
      );
    }
    assert.ok(html.includes("Criar conta no Hikari"));
    assert.ok(html.includes("Nome de exibição"));
    assert.ok(html.includes("Confirmar senha"));
    assert.ok(html.includes("Criar conta Hikari"));
    assert.ok(html.includes("Continuar com Google"));
  });

  it("renderiza dimensões explícitas anti-CLS, referrerPolicy e fallback visual sem quebrar quando fechado", async () => {
    const collageHtml = renderToString(
      React.createElement(AuthCollageBackground),
    );
    assert.ok(collageHtml.includes('width="230"'));
    assert.ok(collageHtml.includes('height="326"'));
    assert.ok(collageHtml.includes('referrerPolicy="no-referrer"') || collageHtml.includes('referrerpolicy="no-referrer"'));
    assert.ok(collageHtml.includes("bg-[#090711]/66"));

    const closedHtml = await renderLoginMenuWithRouter({
      isOpen: false,
      isModal: true,
      initialMode: "login",
    });
    assert.equal(closedHtml, "");
  });

  it("warmAuthCollageImages deduplica carregamentos no cache sem duplicar requisições", () => {
    const requestedUrls: string[] = [];
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevImage = (globalThis as { Image?: unknown }).Image;

    class MockImage {
      decoding = "";
      referrerPolicy = "";
      onload: (() => void) | null = null;
      set src(val: string) {
        requestedUrls.push(val);
        this.onload?.();
      }
    }

    (globalThis as { window: unknown }).window = {};
    (globalThis as { Image: unknown }).Image = MockImage;

    try {
      warmAuthCollageImages();
      warmAuthCollageImages();
      warmAuthCollageImages();
      assert.equal(requestedUrls.length, AUTH_COLLAGE_TILES.length);
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { Image?: unknown }).Image = prevImage;
    }
  });

  it("preserva integralmente o fluxo do Better Auth e não cria consultas ao Neon/Redis na colagem", () => {
    const loginMenuSource = fs.readFileSync(
      path.join(process.cwd(), "src/components/LoginMenu.tsx"),
      "utf8",
    );
    const collageSource = fs.readFileSync(
      path.join(process.cwd(), "src/components/auth/AuthCollageBackground.tsx"),
      "utf8",
    );

    assert.ok(loginMenuSource.includes('signIn("google"'));
    assert.ok(loginMenuSource.includes("authClient.signIn.email"));
    assert.ok(loginMenuSource.includes("authClient.signUp.email"));
    assert.ok(loginMenuSource.includes("authClient.requestPasswordReset"));
    assert.ok(loginMenuSource.includes("confirmPassword"));

    assert.equal(collageSource.includes("getSql"), false);
    assert.equal(collageSource.includes("redis"), false);
    assert.equal(collageSource.includes("fetch("), false);
  });
});
