import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { chromium, type Browser } from "playwright";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../..");

const VIRTUAL_HTML_PATH = "/__hero-test__.html";
const VIRTUAL_ENTRY_ID = "/__hero-test-entry__.tsx";

function createTestServer(): Promise<{ server: ViteDevServer; url: string }> {
  return new Promise((resolve, reject) => {
    void createServer({
      root: ROOT_DIR,
      configFile: false,
      logLevel: "silent",
      server: {
        port: 0,
        host: "127.0.0.1",
      },
      resolve: {
        alias: {
          "@": path.resolve(ROOT_DIR, "src"),
        },
      },
      plugins: [
        react(),
        {
          name: "hero-test-harness",
          configureServer(srv) {
            srv.middlewares.use(async (req, res, next) => {
              if (req.url === VIRTUAL_HTML_PATH) {
                const rawHtml = `<!doctype html>
<html>
  <head><meta charset="utf-8" /></head>
  <body>
    <div id="root"></div>
    <script type="module" src="${VIRTUAL_ENTRY_ID}"></script>
  </body>
</html>`;
                const html = await srv.transformIndexHtml(VIRTUAL_HTML_PATH, rawHtml);
                res.setHeader("Content-Type", "text/html; charset=utf-8");
                res.end(html);
                return;
              }
              next();
            });
          },
          resolveId(id) {
            if (id === VIRTUAL_ENTRY_ID) {
              return id;
            }
            return null;
          },
          load(id) {
            if (id === VIRTUAL_ENTRY_ID) {
              return `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { Hero } from "@/components/hero";

function makeAnime(id, title, updatedAt = 1) {
  return {
    id,
    titles: { romaji: title, english: title, native: title },
    cover: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/" + id + ".jpg",
    banner: "https://s4.anilist.co/file/anilistcdn/media/anime/banner/" + id + ".jpg",
    synopsis: "",
    score: 85,
    genres: ["Action"],
    format: "TV",
    status: "RELEASING",
    episodesCount: 12,
    season: "FALL",
    year: 2026,
    trailerId: null,
    source: "local",
    hasEpisode: true,
    catalogUpdatedAt: updatedAt,
  };
}

const preloadedImages = [];
const OriginalImage = window.Image;
window.Image = function MockImage() {
  const img = new OriginalImage();
  const desc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
  Object.defineProperty(img, "src", {
    set(v) {
      preloadedImages.push(v);
      if (desc && desc.set) desc.set.call(this, v);
    },
    get() {
      return desc && desc.get ? desc.get.call(this) : "";
    },
  });
  return img;
};
window.__heroTestPreloaded = preloadedImages;
window.__heroTestMakeAnime = makeAnime;

function Harness() {
  const [list, setList] = useState([
    makeAnime("anime-1", "Anime Um"),
    makeAnime("anime-2", "Anime Dois"),
    makeAnime("anime-3", "Anime Tres"),
    makeAnime("anime-4", "Anime Quatro"),
  ]);
  const [tick, setTick] = useState(0);

  window.__heroTestSetList = setList;
  window.__heroTestForceRerender = () => setTick((t) => t + 1);

  return React.createElement(
    "div",
    { "data-parent-tick": String(tick) },
    React.createElement(Hero, { anime: list[0], animes: list }),
  );
}

const rootRoute = createRootRoute({ component: Harness });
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
const animeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/anime/$id",
  component: () => null,
});
const routeTree = rootRoute.addChildren([indexRoute, watchRoute, animeRoute]);
const router = createRouter({
  routeTree,
  history: createMemoryHistory({ initialEntries: ["/"] }),
});

createRoot(document.getElementById("root")).render(
  React.createElement(RouterProvider, { router }),
);
`;
            }
            return null;
          },
        },
      ],
    })
      .then(async (srv) => {
        await srv.listen();
        const address = srv.httpServer?.address();
        if (!address || typeof address === "string") {
          reject(new Error("Porta do servidor Vite de teste indisponível"));
          return;
        }
        resolve({
          server: srv,
          url: `http://127.0.0.1:${address.port}${VIRTUAL_HTML_PATH}`,
        });
      })
      .catch(reject);
  });
}

describe("Hero — testes de integração de rotação, crossfade, swipe e preload", () => {
  let viteServer: ViteDevServer;
  let testUrl = "";
  let browser: Browser;

  before(async () => {
    const started = await createTestServer();
    viteServer = started.server;
    testUrl = started.url;
    const defaultExecutable = chromium.executablePath();
    const fallbackPaths = [
      "/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell",
      "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
    ];
    const executablePath = fs.existsSync(defaultExecutable)
      ? undefined
      : fallbackPaths.find((p) => fs.existsSync(p));

    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
  });

  after(async () => {
    await browser?.close();
    await viteServer?.close();
  });

  async function openHarness() {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(`pageerror: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(`console.error: ${msg.text()}`);
    });
    await page.clock.install({ time: 1000 });
    await page.clock.pauseAt(1000);
    await page.route("https://s4.anilist.co/**", (route) =>
      route.fulfill({ status: 200, contentType: "image/png", body: "" }),
    );
    await page.goto(testUrl, { waitUntil: "domcontentloaded" });
    try {
      await page.waitForSelector('section[aria-label="Destaque principal"] h1', {
        timeout: 10000,
      });
    } catch (err) {
      const html = await page.evaluate(() => document.body.innerHTML);
      throw new Error(
        `Harness não renderizou (${errors.join(" | ")}), body=${html.slice(0, 400)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    await page.clock.runFor(10);
    return { context, page };
  }

  async function readVisibleTitles(page: import("playwright").Page): Promise<string[]> {
    return page.evaluate(() =>
      Array.from(
        document.querySelectorAll('section[aria-label="Destaque principal"] h1'),
      ).map((el) => (el.textContent || "").trim()),
    );
  }

  it("preserva o anime visível ao reordenar a lista, não reinicia o timer por nova referência com mesmos IDs e usa a nova ordem na próxima rotação (8s + 1800ms)", async () => {
    const { context, page } = await openHarness();
    try {
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um"]);

      // Avança 5000ms e força nova referência de array com os mesmos IDs e mesma ordem + re-render do pai
      await page.clock.runFor(5000);
      await page.evaluate(() => {
        const mk = (window as any).__heroTestMakeAnime;
        (window as any).__heroTestSetList([
          mk("anime-1", "Anime Um", 10),
          mk("anime-2", "Anime Dois", 10),
          mk("anime-3", "Anime Tres", 10),
          mk("anime-4", "Anime Quatro", 10),
        ]);
        (window as any).__heroTestForceRerender();
      });

      // Com 5000 + 2900 = 7900ms, ainda não deve ter iniciado o crossfade (timer não reiniciou)
      await page.clock.runFor(2900);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um"]);

      // Ao completar 8000ms totais (mais 200ms), o crossfade inicia exibindo Anime Um -> Anime Dois
      await page.clock.runFor(200);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um", "Anime Dois"]);

      // Após 1800ms de crossfade, apenas Anime Dois fica ativo
      await page.clock.runFor(1800);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);

      // Marca o nó DOM do título para comprovar que não há remontagem nem troca ao reordenar a lista
      await page.evaluate(() => {
        const h1 = document.querySelector('section[aria-label="Destaque principal"] h1');
        if (h1) h1.setAttribute("data-marker", "kept");
      });

      // Avança 4000ms e muda a ordem: Anime Dois passa do índice 1 para o índice 3, com novo item logo após ele
      await page.clock.runFor(4000);
      await page.evaluate(() => {
        const mk = (window as any).__heroTestMakeAnime;
        (window as any).__heroTestSetList([
          mk("anime-5", "Anime Cinco"),
          mk("anime-1", "Anime Um"),
          mk("anime-3", "Anime Tres"),
          mk("anime-2", "Anime Dois"),
          mk("anime-6", "Anime Seis"),
        ]);
      });

      // Anime Dois continua visível e com a mesma instância DOM (zero flash ou salto para índice 0)
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);
      const markerPreserved = await page.evaluate(
        () =>
          document
            .querySelector('section[aria-label="Destaque principal"] h1')
            ?.getAttribute("data-marker") === "kept",
      );
      assert.equal(markerPreserved, true);

      // Como o timer não reiniciou na reordenação, restam 4000ms para a próxima troca, usando a NOVA ordem (Anime Dois -> Anime Seis)
      await page.clock.runFor(3900);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);
      await page.clock.runFor(200);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois", "Anime Seis"]);

      await page.clock.runFor(1800);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Seis"]);
    } finally {
      await context.close();
    }
  });

  it("seleciona fallback válido quando o anime atualmente visível é removido", async () => {
    const { context, page } = await openHarness();
    try {
      // Vai até Anime Dois (índice 1)
      await page.clock.runFor(8100);
      await page.clock.runFor(1800);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);

      // Remove Anime Dois da lista
      await page.evaluate(() => {
        const mk = (window as any).__heroTestMakeAnime;
        (window as any).__heroTestSetList([
          mk("anime-1", "Anime Um"),
          mk("anime-3", "Anime Tres"),
          mk("anime-4", "Anime Quatro"),
        ]);
      });

      const titles = await readVisibleTitles(page);
      assert.equal(titles.length, 1);
      assert.equal(titles[0], "Anime Tres");
    } finally {
      await context.close();
    }
  });

  it("mantém transição segura e índices válidos quando a lista é atualizada durante o crossfade", async () => {
    const { context, page } = await openHarness();
    try {
      // Inicia crossfade Anime Um (0) -> Anime Dois (1)
      await page.clock.runFor(8100);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um", "Anime Dois"]);

      // No meio do crossfade (900ms), reordena mantendo ambos em novas posições
      await page.clock.runFor(900);
      await page.evaluate(() => {
        const mk = (window as any).__heroTestMakeAnime;
        (window as any).__heroTestSetList([
          mk("anime-7", "Anime Sete"),
          mk("anime-2", "Anime Dois"),
          mk("anime-8", "Anime Oito"),
          mk("anime-1", "Anime Um"),
        ]);
      });
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um", "Anime Dois"]);

      // Conclui os 900ms restantes dos 1800ms sem reiniciar o crossfade
      await page.clock.runFor(1000);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);

      // Próxima rotação usa a nova ordem (Anime Dois está em 1 -> próximo é Anime Oito em 2)
      await page.clock.runFor(8100);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois", "Anime Oito"]);

      // Agora remove o slide de destino (Anime Oito) no meio do crossfade
      await page.clock.runFor(500);
      await page.evaluate(() => {
        const mk = (window as any).__heroTestMakeAnime;
        (window as any).__heroTestSetList([
          mk("anime-7", "Anime Sete"),
          mk("anime-2", "Anime Dois"),
          mk("anime-1", "Anime Um"),
        ]);
      });
      // Finaliza com segurança no slide de origem válido sem índice quebrado
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);
    } finally {
      await context.close();
    }
  });

  it("mantém preload de imagens e navegação por swipe horizontal funcionando", async () => {
    const { context, page } = await openHarness();
    try {
      // Dispara preload inicial (250ms após mount)
      await page.clock.runFor(400);
      const preloadedAfterMount = await page.evaluate(
        () => (window as any).__heroTestPreloaded.slice(),
      );
      assert.ok(
        preloadedAfterMount.some((u: string) => u.includes("anime-2")),
        "Deve pré-carregar a imagem do próximo slide (anime-2)",
      );

      // Executa gesto horizontal (swipe para a esquerda -> próximo slide)
      await page.evaluate(() => {
        const section = document.querySelector(
          'section[aria-label="Destaque principal"]',
        ) as HTMLElement;
        section.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 1,
            clientX: 400,
            clientY: 200,
          }),
        );
        section.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerId: 1,
            clientX: 250,
            clientY: 202,
          }),
        );
        section.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerId: 1,
            clientX: 250,
            clientY: 202,
          }),
        );
      });

      assert.deepEqual(await readVisibleTitles(page), ["Anime Um", "Anime Dois"]);
      await page.clock.runFor(1900);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois"]);

      // Swipe para a direita -> volta ao slide anterior (Anime Um)
      await page.evaluate(() => {
        const section = document.querySelector(
          'section[aria-label="Destaque principal"]',
        ) as HTMLElement;
        section.dispatchEvent(
          new PointerEvent("pointerdown", {
            bubbles: true,
            button: 0,
            pointerId: 2,
            clientX: 200,
            clientY: 200,
          }),
        );
        section.dispatchEvent(
          new PointerEvent("pointermove", {
            bubbles: true,
            pointerId: 2,
            clientX: 360,
            clientY: 202,
          }),
        );
        section.dispatchEvent(
          new PointerEvent("pointerup", {
            bubbles: true,
            pointerId: 2,
            clientX: 360,
            clientY: 202,
          }),
        );
      });

      assert.deepEqual(await readVisibleTitles(page), ["Anime Dois", "Anime Um"]);
      await page.clock.runFor(1900);
      assert.deepEqual(await readVisibleTitles(page), ["Anime Um"]);
    } finally {
      await context.close();
    }
  });
});
