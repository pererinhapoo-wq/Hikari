import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { dbSource, getSql, type Sql } from "@/lib/db";
import { getResponsiveCoverAttrs, optimizeImageUrl } from "@/lib/image-utils";
import {
  executeAddProfileFavorite,
  executeGetMyProfileFavorites,
  executeGetPublicProfileFavorites,
} from "@/lib/profile-favorites.functions";
import { uploadOfficialStudioProfileToImageKit } from "@/lib/studio-imagekit.server";
import {
  getStudioLogo,
  resolveStudioProfileImage,
} from "@/lib/studio-logos";
import {
  STUDIO_REGISTRY,
  buildStudioImageKitUrl,
  getStudioImageKitPath,
  getStudioRegistryStats,
  isDisallowedStudioImageUrl,
  isImageKitStudioUrl,
  isPermanentStudioImageUrl,
  resolveStudioEntry,
} from "@/lib/studio-registry";

function wrapPGliteAsSql(pg: PGlite): Sql {
  const wrapExec = (exec: Pick<PGlite, "query">): Sql => {
    const fn = (async <T = Record<string, unknown>>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> => {
      let query = strings[0];
      const params: unknown[] = [];
      for (let i = 0; i < values.length; i += 1) {
        params.push(values[i]);
        query += `$${params.length}${strings[i + 1]}`;
      }
      const res = await exec.query<T>(query, params);
      return res.rows;
    }) as unknown as Sql;
    fn.query = async <T = Record<string, unknown>>(
      text: string,
      params: unknown[] = [],
    ): Promise<T[]> => {
      const res = await exec.query<T>(text, params);
      return res.rows;
    };
    fn.transaction = <T>(cb: (tx: Sql) => Promise<T>) =>
      pg.transaction((tx) => cb(wrapExec(tx)));
    return fn;
  };
  return wrapExec(pg);
}

describe("Sistema de Imagens Oficiais de Perfil dos Estúdios (Hikari Principal)", () => {
  const runTag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const userId = `user-studio-${runTag}`;
  const nick = `studio_tester_${runTag}`;
  let profilePg: PGlite | null = null;
  let profileSql: Sql;

  before(async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();

    await sql.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
       VALUES ($1, 'Studio Tester', $2, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("id") DO NOTHING;`,
      [userId, `${userId}@hikaritv.test`],
    );

    profilePg = new PGlite();
    await profilePg.exec(
      fs.readFileSync(
        path.join(process.cwd(), "migrations", "profile", "0001_profile_base.sql"),
        "utf8",
      ),
    );
    profileSql = wrapPGliteAsSql(profilePg);

    const profileSeedQuery = `INSERT INTO "profile" (
         "userId", "nick", "displayName", "accountType", "allowFollowers",
         "privacyLists", "privacyFavorites", "privacyHistory", "privacyComments", "privacyFollowers"
       )
       VALUES ($1, $2, 'Studio Tester', 'public', true, 'public', 'public', 'public', 'public', 'public')
       ON CONFLICT ("userId") DO NOTHING;`;
    await sql.query(profileSeedQuery, [userId, nick]);
    await profileSql.query(profileSeedQuery, [userId, nick]);
  });

  after(async () => {
    if (dbSource === "pglite") {
      const sql = await getSql();
      await sql.query(`DELETE FROM "user_favorite" WHERE "userId" = $1;`, [userId]);
      await sql.query(
        `DELETE FROM "catalog_studio" WHERE LOWER("name") IN ('studio pierrot', 'pierrot', 'ufotable') OR "id" LIKE $1;`,
        [`%${runTag}%`],
      );
      await sql.query(`DELETE FROM "profile" WHERE "userId" = $1;`, [userId]);
      await sql.query(`DELETE FROM "user" WHERE "id" = $1;`, [userId]);
    }
    if (profilePg) {
      await profilePg.close();
      profilePg = null;
    }
  });

  it("1. Registro central mapeia os 49 estúdios com IDs AniList únicos e mantém transparência de autorização", () => {
    assert.equal(STUDIO_REGISTRY.length, 49);

    const ids = new Set<number>();
    for (const entry of STUDIO_REGISTRY) {
      assert.ok(Number.isInteger(entry.anilistId) && entry.anilistId > 0);
      assert.equal(ids.has(entry.anilistId), false, `ID duplicado: ${entry.anilistId}`);
      ids.add(entry.anilistId);
      assert.equal(entry.imageKitPath, `hikari/studios/${entry.anilistId}.webp`);
      assert.equal(entry.hasOfficialAsset, false);
      assert.equal(entry.source.authorizationStatus, "pending_authorization");
    }

    const stats = getStudioRegistryStats();
    assert.equal(stats.totalStudios, 49);
    assert.equal(stats.authorizedAssetsCount, 0);
    assert.equal(stats.pendingAuthorizationCount, 49);
  });

  it("2. Identificação por ID canônico, prefixo anilist- e aliases funciona sem falsos positivos por substring", () => {
    assert.equal(resolveStudioEntry(569)?.canonicalName, "MAPPA");
    assert.equal(resolveStudioEntry("569")?.canonicalName, "MAPPA");
    assert.equal(resolveStudioEntry("anilist-1")?.canonicalName, "Studio Pierrot");
    assert.equal(resolveStudioEntry("Pierrot")?.canonicalName, "Studio Pierrot");
    assert.equal(resolveStudioEntry("KyoAni")?.canonicalName, "Kyoto Animation");
    assert.equal(resolveStudioEntry("P.A. Works")?.canonicalName, "P.A.WORKS");
    assert.equal(resolveStudioEntry("CoMix Wave")?.canonicalName, "CoMix Wave Films");
    assert.equal(resolveStudioEntry("Bibury")?.canonicalName, "Bibury Animation Studios");
    assert.equal(resolveStudioEntry("LIDEN FILMS")?.canonicalName, "LIDENFILMS");
    assert.equal(resolveStudioEntry("MAPPA Co., Ltd.")?.canonicalName, "MAPPA");

    // Não pode dar falso positivo em nomes sintéticos/customizados de teste
    assert.equal(resolveStudioEntry(`MAPPA B4 ${runTag}`), null);
    assert.equal(resolveStudioEntry(`Madhouse custom ${runTag}`), null);
    assert.ok(getStudioLogo(`MAPPA B4 ${runTag}`).startsWith("data:image/svg+xml"));
  });

  it("3. Resolvedor único produz exatamente a mesma imagem oficial entre Detalhes, Favoritos e Expansão (com fallback local)", () => {
    const endpoint = "https://ik.imagekit.io/hikari";
    const override = {
      569: {
        hasOfficialAsset: true,
        authorizationStatus: "authorized" as const,
        cacheVersion: "2026-01",
      },
    };

    const fromDetails = resolveStudioProfileImage({
      name: "MAPPA",
      imageKitEndpoint: endpoint,
      registryOverride: override,
      size: 256,
    });
    const fromFavorites = resolveStudioProfileImage({
      id: "569",
      name: "MAPPA Co., Ltd.",
      imageKitEndpoint: endpoint,
      registryOverride: override,
      size: 256,
    });
    const fromExpansion = resolveStudioProfileImage({
      id: "anilist-569",
      name: "MAPPA",
      imageKitEndpoint: endpoint,
      registryOverride: override,
      size: 256,
    });

    assert.equal(fromDetails.src, fromFavorites.src);
    assert.equal(fromDetails.src, fromExpansion.src);
    assert.equal(
      fromDetails.src,
      "https://ik.imagekit.io/hikari/hikari/studios/569.webp?tr=w-256%2Ch-256%2Cc-at_max&v=2026-01",
    );
    assert.equal(fromDetails.isOfficialHosted, true);
    assert.equal(fromDetails.sourceKind, "imagekit");
    assert.ok(fromDetails.fallbackSrc.startsWith("data:image/svg+xml"));

    // Estúdio cadastrado apenas com fallback vetorial local
    const pendingStudio = resolveStudioProfileImage({
      name: "ufotable",
    });
    assert.equal(pendingStudio.anilistId, 43);
    assert.equal(pendingStudio.isOfficialHosted, false);
    assert.equal(pendingStudio.sourceKind, "local_vector");
    assert.ok(pendingStudio.src.startsWith("data:image/svg+xml"));

    // Estúdio desconhecido recebe SVG dinâmico determinístico
    const unknownStudio = resolveStudioProfileImage({
      name: `Estudio Desconhecido ${runTag}`,
    });
    assert.equal(unknownStudio.anilistId, null);
    assert.equal(unknownStudio.isOfficialHosted, false);
    assert.equal(unknownStudio.sourceKind, "dynamic_svg");
    assert.ok(unknownStudio.src.startsWith("data:image/svg+xml"));
  });

  it("4. Versionamento de cache no ImageKit e proteção contra recorte Cloudinary 2:3", () => {
    const ikUrl = buildStudioImageKitUrl(43, "https://ik.imagekit.io/hikari/", {
      size: 300,
      version: "v2",
    });
    assert.equal(
      ikUrl,
      "https://ik.imagekit.io/hikari/hikari/studios/43.webp?tr=w-300%2Ch-300%2Cc-at_max&v=v2",
    );
    assert.equal(getStudioImageKitPath(43), "hikari/studios/43.webp");
    assert.equal(isImageKitStudioUrl(ikUrl), true);

    // URL do ImageKit não deve ser reempacotada pelo fetch do Cloudinary
    assert.equal(optimizeImageUrl(ikUrl, 256, 256), ikUrl);
    const attrs = getResponsiveCoverAttrs(ikUrl, "card-md");
    assert.equal(attrs.src, ikUrl);
  });

  it("5. Rejeita Data URIs, Blob URIs, capas/CDNs da AniList e placeholders como imagem oficial permanente", () => {
    assert.equal(isDisallowedStudioImageUrl("data:image/svg+xml;utf8,<svg/>"), true);
    assert.equal(isDisallowedStudioImageUrl("blob:https://hikari.tv/123"), true);
    assert.equal(
      isDisallowedStudioImageUrl("https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx1.jpg"),
      true,
    );
    assert.equal(isDisallowedStudioImageUrl("/assets/placeholder-cover.webp"), true);

    assert.equal(
      isPermanentStudioImageUrl("https://ik.imagekit.io/hikari/hikari/studios/569.webp"),
      true,
    );
    assert.equal(isPermanentStudioImageUrl("data:image/svg+xml;utf8,<svg/>"), false);

    // Se dbLogoUrl for uma Data URI ou imagem da AniList, o resolvedor ignora e usa o fallback local limpo
    const resolved = resolveStudioProfileImage({
      name: "MAPPA",
      dbLogoUrl: "https://s4.anilist.co/file/anilistcdn/media/anime/cover/large/bx1.jpg",
    });
    assert.equal(resolved.isOfficialHosted, false);
    assert.equal(resolved.sourceKind, "local_vector");
    assert.ok(resolved.src.startsWith("data:image/svg+xml"));
  });

  it("6. Banco de dados não persiste Data URIs, protege imagens oficiais contra sobrescrita e converge aliases nos favoritos", async () => {
    if (dbSource !== "pglite") return;
    const sql = await getSql();

    // 6a. Inserir favorito com Data URI não grava data: em catalog_studio.logoUrl
    await executeAddProfileFavorite(userId, {
      targetType: "studio",
      targetId: "ufotable",
      studioSnapshot: {
        name: "ufotable",
        logoUrl: getStudioLogo("ufotable"),
        description: "Estúdio de animação",
      },
    });

    const ufotableRows = await sql<{ id: string; name: string; logoUrl: string | null }>`
      SELECT "id", "name", "logoUrl" FROM "catalog_studio" WHERE LOWER("name") = 'ufotable' LIMIT 1
    `;
    assert.equal(ufotableRows.length, 1);
    assert.equal(ufotableRows[0].logoUrl, null);

    // 6b. Imagem permanente do ImageKit cadastrada no banco sobrevive a tentativas de sobrescrita por SVG/Data URI e converge por alias
    const officialPierrotUrl = "https://ik.imagekit.io/hikari/hikari/studios/1.webp?v=1";
    await sql.query(
      `INSERT INTO "catalog_studio" ("id", "name", "logoUrl", "description", "createdAt", "updatedAt")
       VALUES ($1, 'Studio Pierrot', $2, 'Estúdio oficial', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       ON CONFLICT ("name") DO UPDATE SET "logoUrl" = EXCLUDED."logoUrl";`,
      [`studio-pierrot-${runTag}`, officialPierrotUrl],
    );

    await executeAddProfileFavorite(userId, {
      targetType: "studio",
      targetId: "Pierrot",
      studioSnapshot: {
        name: "Pierrot",
        logoUrl: getStudioLogo("Pierrot"),
        description: "Tentativa com Data URI",
      },
    });

    const pierrotRows = await sql<{ id: string; name: string; logoUrl: string | null }>`
      SELECT "id", "name", "logoUrl" FROM "catalog_studio" WHERE LOWER("name") IN ('studio pierrot', 'pierrot')
    `;
    assert.equal(pierrotRows.length, 1);
    assert.equal(pierrotRows[0].name, "Studio Pierrot");
    assert.equal(pierrotRows[0].logoUrl, officialPierrotUrl);

    const myFavs = await executeGetMyProfileFavorites(sql, userId);
    const pubFavs = await executeGetPublicProfileFavorites(sql, userId, null, {
      profileSql,
    });

    const myPierrot = myFavs.grouped.studio.find((s) => s.title === "Studio Pierrot");
    const pubPierrot = pubFavs.grouped.studio.find((s) => s.title === "Studio Pierrot");
    const myUfotable = myFavs.grouped.studio.find((s) => s.title === "ufotable");

    assert.equal(myPierrot?.image, officialPierrotUrl);
    assert.equal(pubPierrot?.image, officialPierrotUrl);
    assert.ok(myUfotable?.image?.startsWith("data:image/svg+xml"));
  });

  it("7. Upload para o ImageKit exige autorização verificada no registro e origem documentada", async () => {
    await assert.rejects(
      () =>
        uploadOfficialStudioProfileToImageKit({
          studioIdentifier: 569,
          webpBuffer: Buffer.from("RIFFWEBPTEST"),
          imageOrigin: "https://www.mappa.co.jp/",
        }),
      /autorização de reutilização ainda não comprovada/i,
    );

    await assert.rejects(
      () =>
        uploadOfficialStudioProfileToImageKit({
          studioIdentifier: 99999999,
          webpBuffer: Buffer.from("RIFFWEBPTEST"),
          imageOrigin: "https://example.com/",
        }),
      /não encontrado no registro canônico/i,
    );
  });

  it("8. Componentes executados no navegador não importam módulos .server e usam o mesmo resolvedor único", () => {
    const clientFiles = [
      "src/lib/studio-registry.ts",
      "src/lib/studio-logos.ts",
      "src/routes/anime.$id.tsx",
      "src/components/profile/ProfileOverviewFavorites.tsx",
      "src/components/profile/ProfileFavoritesSpace.tsx",
      "src/components/anime/EntityWorksExpansion.tsx",
    ];

    for (const relPath of clientFiles) {
      const content = fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
      assert.equal(
        /from\s+["'][^"']*\.server["']/.test(content),
        false,
        `${relPath} não pode importar módulos .server`,
      );
      if (relPath !== "src/lib/studio-registry.ts") {
        assert.equal(
          content.includes("resolveStudioProfileImage"),
          true,
          `${relPath} deve utilizar resolveStudioProfileImage`,
        );
      }
    }
  });
});
