import { chromium } from "playwright";

async function run() {
  console.log("=== INICIANDO TESTE: OCULTAÇÃO DE BOTÕES PARA VISITANTES E EXIBIÇÃO PARA AUTENTICADOS ===");

  let browser;
  try {
    browser = await chromium.launch({
      executablePath:
        "/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell",
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  } catch {
    browser = await chromium.launch({
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
    });
  }

  try {
    // -------------------------------------------------------------
    // CENÁRIO 1: VISITANTE ANÔNIMO (SEM AUTENTICAÇÃO)
    // -------------------------------------------------------------
    console.log("\n[Cenário 1] Testando visitante sem autenticação...");
    const visitorContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const visitorPage = await visitorContext.newPage();

    const consoleErrors = [];
    visitorPage.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    // Garante que sessionStorage e localStorage estão limpos de qualquer sessão
    await visitorPage.goto("http://localhost:3000/", { waitUntil: "domcontentloaded" });
    await visitorPage.evaluate(() => {
      window.sessionStorage.clear();
      window.localStorage.removeItem("hikari_anime_user_cache_v1");
      window.localStorage.removeItem("hikari-user-state-v1");
    });

    // Navega para a página de detalhes de anime
    await visitorPage.goto("http://localhost:3000/anime/1", { waitUntil: "domcontentloaded" });

    // Verifica que o título do anime carregou
    const animeTitle = await visitorPage.locator("h1").first().textContent();
    console.log(`Título do anime carregado: "${animeTitle?.trim()}"`);

    // Verifica se os botões Minha Coleção e Favoritar NÃO estão visíveis
    const collectionBtnVisitor = visitorPage.locator('#hikari-collection-btn-text');
    const favoriteBtnVisitor = visitorPage.locator('#hikari-favorite-btn-text');

    const collectionCount = await collectionBtnVisitor.count();
    const favoriteCount = await favoriteBtnVisitor.count();

    console.log(`Botões encontrados para visitante:`);
    console.log(`- Minha Coleção: ${collectionCount}`);
    console.log(`- Favoritar: ${favoriteCount}`);

    if (collectionCount > 0 || favoriteCount > 0) {
      throw new Error(
        `FALHA: Botões não deveriam aparecer para visitantes! Encontrados: Coleção=${collectionCount}, Favoritar=${favoriteCount}`,
      );
    }
    console.log("✔ SUCESSO: Visitante não visualiza Minha Coleção nem Favoritar!");

    // Verifica botão Assistir (Play) para garantir que outras funcionalidades continuam íntegras
    const watchBtn = visitorPage.locator('a[href*="/watch/"]');
    const watchCount = await watchBtn.count();
    console.log(`- Botão Assistir presente: ${watchCount > 0}`);

    // Testa com localStorage sujo para garantir que não considera dados do navegador como autenticação
    console.log("\n[Cenário 1b] Testando visitante com resquício de dados em localStorage...");
    await visitorPage.evaluate(() => {
      window.localStorage.setItem(
        "hikari-user-state-v1",
        JSON.stringify({
          state: {
            currentUserId: "stale-fake-user-id",
          },
        }),
      );
      window.localStorage.setItem(
        "hikari_anime_user_cache_v1",
        JSON.stringify({
          ownerUserId: "stale-fake-user-id",
          entries: {
            "1": {
              trackingStatus: "watching",
              isFavorite: true,
            },
          },
        }),
      );
    });

    await visitorPage.reload({ waitUntil: "domcontentloaded" });
    const collectionCountStale = await collectionBtnVisitor.count();
    const favoriteCountStale = await favoriteBtnVisitor.count();

    if (collectionCountStale > 0 || favoriteCountStale > 0) {
      throw new Error(
        `FALHA: Visitante com localStorage residual exibiu botões indevidamente!`,
      );
    }
    console.log("✔ SUCESSO: Dados residuais em localStorage não enganam a verificação de sessão!");

    await visitorContext.close();

    // -------------------------------------------------------------
    // CENÁRIO 2: USUÁRIO AUTENTICADO
    // -------------------------------------------------------------
    console.log("\n[Cenário 2] Testando usuário autenticado...");
    const authContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const authPage = await authContext.newPage();

    await authPage.goto("http://localhost:3000/", { waitUntil: "domcontentloaded" });

    // Define usuário de teste autenticado
    await authPage.evaluate(() => {
      window.sessionStorage.setItem("hikari_preview_admin_email", "admin@hikari.tv");
      window.sessionStorage.removeItem("hikari_signed_out");
    });

    await authPage.goto("http://localhost:3000/anime/1", { waitUntil: "domcontentloaded" });

    const collectionBtnAuth = authPage.locator('#hikari-collection-btn-text');
    const favoriteBtnAuth = authPage.locator('#hikari-favorite-btn-text');

    await collectionBtnAuth.first().waitFor({ state: "visible", timeout: 8000 });
    await favoriteBtnAuth.first().waitFor({ state: "visible", timeout: 8000 });

    const authCollectionVisible = await collectionBtnAuth.first().isVisible();
    const authFavoriteVisible = await favoriteBtnAuth.first().isVisible();

    console.log(`Botões para usuário autenticado:`);
    console.log(`- Minha Coleção visível: ${authCollectionVisible}`);
    console.log(`- Favoritar visível: ${authFavoriteVisible}`);

    if (!authCollectionVisible || !authFavoriteVisible) {
      throw new Error("FALHA: Botões não ficaram visíveis para o usuário autenticado!");
    }
    console.log("✔ SUCESSO: Usuário autenticado visualiza ambos os botões normalmente!");

    // Clica no botão Minha Coleção para abrir o modal
    await collectionBtnAuth.first().click();
    const modalTitle = authPage.locator('text="Editar Status na Coleção"').or(
      authPage.locator('[role="dialog"]'),
    );
    await modalTitle.first().waitFor({ state: "visible", timeout: 5000 });
    console.log("✔ SUCESSO: Modal da Minha Coleção abriu normalmente ao clicar!");

    // Fecha o modal
    const closeBtn = authPage.locator('button:has-text("Cancelar"), button[aria-label="Fechar"], button:has-text("Salvar")');
    if ((await closeBtn.count()) > 0) {
      await closeBtn.first().click();
    }

    await authContext.close();

    console.log("\n=== TODOS OS TESTES PASSARAM COM SUCESSO! ===");
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error("ERRO NO TESTE:", err);
  process.exit(1);
});
