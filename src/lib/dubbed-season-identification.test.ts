import test from "node:test";
import assert from "node:assert";
import { enrichSeasonNavigationWithDubbed } from "./api";
import { getSql } from "./db";

test("Hikari — Identificação de Temporada Dublada ('— Dublado')", async (t) => {
  const sql = await getSql();

  // Limpa dados de teste anteriores
  await sql`DELETE FROM "catalog_anime" WHERE id IN ('anime-sub-1', 'anime-dub-1', 'anime-sub-2')`;

  // Insere anime Legendado pai (anime-sub-1)
  await sql`
    INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin")
    VALUES ('anime-sub-1', 'Anime Sub 1', 900001, false, 'JP')
  `;

  // Insere versão dublada vinculada via duplicate_of_id
  await sql`
    INSERT INTO "catalog_anime" ("id", "title", "anilistId", "duplicate_of_id", "hidden", "country_of_origin")
    VALUES ('anime-dub-1', 'Anime Dub 1', 900002, 'anime-sub-1', false, 'JP')
  `;

  // Insere anime sem versão dublada (anime-sub-2)
  await sql`
    INSERT INTO "catalog_anime" ("id", "title", "anilistId", "hidden", "country_of_origin")
    VALUES ('anime-sub-2', 'Anime Sub 2', 900003, false, 'JP')
  `;

  await t.test("1. Acerta '— Dublado' quando existe versão dublada correspondente", async () => {
    const nav = {
      items: [
        { id: "anime-sub-1", title: "Temporada 1" },
        { id: "anime-sub-2", title: "Temporada 2" },
      ],
    };

    const enriched = await enrichSeasonNavigationWithDubbed(nav);
    assert.ok(enriched);
    assert.equal(enriched.items[0].title, "Temporada 1 — Dublado");
    assert.equal(enriched.items[1].title, "Temporada 2"); // Sem dublado
  });

  await t.test("2. Não duplica a indicação caso 'Dublado' já esteja presente", async () => {
    const nav = {
      items: [
        { id: "anime-sub-1", title: "Temporada 1 — Dublado" },
      ],
    };

    const enriched = await enrichSeasonNavigationWithDubbed(nav);
    assert.ok(enriched);
    assert.equal(enriched.items[0].title, "Temporada 1 — Dublado");
  });

  await t.test("3. Retorna navegação inalterada quando não há IDs válidos ou dublados", async () => {
    const nav = {
      items: [
        { id: "anime-sub-2", title: "Temporada 1" },
      ],
    };

    const enriched = await enrichSeasonNavigationWithDubbed(nav);
    assert.ok(enriched);
    assert.equal(enriched.items[0].title, "Temporada 1");
  });

  // Limpeza final
  await sql`DELETE FROM "catalog_anime" WHERE id IN ('anime-sub-1', 'anime-dub-1', 'anime-sub-2')`;
});
