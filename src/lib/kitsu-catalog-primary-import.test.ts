import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { TURSO_CATALOG_PRIMARY_ENTITY_TABLES } from "@/lib/turso-catalog-config";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import {
  KITSU_STAGE_1_CHECKPOINT_VERSION,
  KITSU_STAGE_1_ID,
  KITSU_STAGE_1_TARGET_DB,
  createCatalogPrimaryBackupAndExport,
  runKitsuCatalogPrimaryImport,
  runStage1Preflight,
  validateStage1Checkpoint,
  verifySingleDbBackupManifest,
  type KitsuStage1Checkpoint,
} from "../../scripts/import-kitsu-catalog-primary";

async function createHikariCatalogTestDb(): Promise<Client> {
  const db = createClient({ url: ":memory:" });
  await ensureTursoCatalogSchema({
    clientOverride: db,
    catalogPrimary: true,
  });
  return db;
}

function createFakeKitsuClient(pages: Array<{
  items: unknown[];
  included: unknown[];
  nextUrl: string | null;
  totalCount?: number;
}>): KitsuApiClient {
  let idx = 0;
  return {
    getStats: () => ({ pagesFetched: idx, recoveredFailures: 0, unrecoveredFailures: 0 }),
    fetchAnimePage: async () => {
      const page = pages[idx++] ?? { items: [], included: [], nextUrl: null, totalCount: 0 };
      return {
        items: page.items as never,
        included: page.included as never,
        nextUrl: page.nextUrl,
        totalCount: page.totalCount ?? null,
        incompleteResponse: false,
      };
    },
    fetchAnimeById: async () => ({ item: null, included: [] }),
  } as unknown as KitsuApiClient;
}

function makeKitsuAnimeResource(opts: {
  id: string;
  canonicalTitle: string;
  en?: string;
  ja?: string;
  abbreviated?: string[];
  malId?: number;
  anilistId?: number;
  genres?: string[];
  startDate?: string;
  nsfw?: boolean;
}) {
  const included: unknown[] = [];
  const mappingRefs: Array<{ type: string; id: string }> = [];
  const genreRefs: Array<{ type: string; id: string }> = [];

  if (opts.malId) {
    const mid = `m-mal-${opts.id}`;
    mappingRefs.push({ type: "mappings", id: mid });
    included.push({
      id: mid,
      type: "mappings",
      attributes: { externalSite: "myanimelist/anime", externalId: String(opts.malId) },
    });
  }
  if (opts.anilistId) {
    const aid = `m-al-${opts.id}`;
    mappingRefs.push({ type: "mappings", id: aid });
    included.push({
      id: aid,
      type: "mappings",
      attributes: { externalSite: "anilist/anime", externalId: String(opts.anilistId) },
    });
  }
  for (const [i, label] of (opts.genres ?? []).entries()) {
    const gid = `g-${opts.id}-${i}`;
    genreRefs.push({ type: "genres", id: gid });
    included.push({
      id: gid,
      type: "genres",
      attributes: { name: label },
    });
  }

  return {
    item: {
      id: opts.id,
      type: "anime",
      attributes: {
        canonicalTitle: opts.canonicalTitle,
        titles: {
          en_jp: opts.canonicalTitle,
          en: opts.en ?? null,
          ja_jp: opts.ja ?? null,
        },
        abbreviatedTitles: opts.abbreviated ?? [],
        synopsis: `Sinopse Kitsu de ${opts.canonicalTitle}`,
        subtype: "TV",
        status: "finished",
        episodeCount: 26,
        startDate: opts.startDate ?? "1998-04-03",
        averageRating: "82.5",
        userCount: 150000,
        nsfw: opts.nsfw ?? false,
        posterImage: { large: `https://media.kitsu.app/posters/${opts.id}.jpg` },
      },
      relationships: {
        mappings: { data: mappingRefs },
        genres: { data: genreRefs },
      },
    },
    included,
  };
}

test("import-kitsu-catalog-primary faz backup verificável, preserva dados exclusivos do Hikari, detecta conflitos e atualiza FTS5", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-catalog-import-test-"));
  const db = await createHikariCatalogTestDb();
  try {
    // Adiciona tabela antiga vazia para provar que nada é apagado (sem DROP TABLE)
    for (const legacyTable of TURSO_CATALOG_PRIMARY_ENTITY_TABLES) {
      await db.execute(`CREATE TABLE "${legacyTable}" ("id" TEXT PRIMARY KEY)`);
    }

    // Registro Hikari pré-existente que coincide com kitsu-1 e tem metadados exclusivos
    await db.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "kitsuId", "synopsis", "genres", "hidden", "trending", "country_of_origin"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "kitsu-1",
        "Cowboy Bebop (Hikari)",
        1,
        "Sinopse manual Hikari",
        JSON.stringify(["Clássico Hikari"]),
        1,
        99,
        "JP",
      ],
    });
    // Registro exclusivo do Hikari que NÃO existe no lote Kitsu (deve ser preservado intacto)
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "country_of_origin") VALUES (?, ?, ?)`,
      args: ["hikari-exclusive-999", "Anime Exclusivo Hikari", "BR"],
    });
    // Registro legado causando conflito de malId=999 com kitsu-20
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "malId") VALUES (?, ?, ?)`,
      args: ["legacy-mal-conflict", "Conflito MAL", 999],
    });

    // 1. Gera backup verificável + exportação exclusiva
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "test-batch",
    });
    assert.equal(backup.ok, true, backup.errors.join("; "));
    assert.equal(backup.manifest.exclusiveSummary.totalCatalogAnimeRows, 3);
    assert.equal(backup.manifest.exclusiveSummary.rowsWithCountryOfOrigin, 2);
    assert.equal(backup.manifest.exclusiveSummary.rowsWithTrending, 1);
    assert.equal(backup.manifest.exclusiveSummary.rowsWithHiddenFlag, 1);

    const check = await verifySingleDbBackupManifest(backup.manifestPath);
    assert.equal(check.valid, true, check.errors.join("; "));

    // 2. DRY-RUN: zero mutações, detecta conflito de malId=999 e preserva exclusivo Hikari
    const a1 = makeKitsuAnimeResource({
      id: "1",
      canonicalTitle: "Cowboy Bebop",
      en: "Cowboy Bebop EN",
      ja: "カウボーイビバップ",
      abbreviated: ["CB"],
      malId: 1,
      anilistId: 1,
      genres: ["Action", "Sci-Fi"],
    });
    const a2 = makeKitsuAnimeResource({
      id: "2",
      canonicalTitle: "Trigun",
      en: "Trigun EN",
      malId: 6,
      anilistId: 6,
      genres: ["Action", "Adventure"],
    });
    const aConflict = makeKitsuAnimeResource({
      id: "20",
      canonicalTitle: "Naruto Conflito",
      malId: 999,
      anilistId: 20,
    });
    const aDupMal = makeKitsuAnimeResource({
      id: "21",
      canonicalTitle: "Trigun Duplicado",
      malId: 6,
    });

    const dryKitsu = createFakeKitsuClient([
      {
        items: [a1.item, a2.item, aConflict.item, aDupMal.item],
        included: [...a1.included, ...a2.included, ...aConflict.included, ...aDupMal.included],
        nextUrl: null,
        totalCount: 4,
      },
    ]);

    const dryReport = await runKitsuCatalogPrimaryImport({
      dryRun: true,
      catalogClient: db,
      kitsuClient: dryKitsu,
    });
    assert.equal(dryReport.mode, "DRY_RUN");
    assert.equal(dryReport.mutationsExecuted, 0);
    assert.equal(dryReport.animesReceivedFromKitsu, 4);
    assert.equal(dryReport.inserted, 1); // kitsu-2
    assert.equal(dryReport.updated, 1); // kitsu-1 (recebe malId/anilistId/cover/titleRomaji/etc.)
    assert.equal(dryReport.exclusiveHikariRecordsPreserved, 2); // hikari-exclusive-999 + legacy-mal-conflict
    assert.equal(dryReport.conflicts.length, 2);
    assert.equal(dryReport.conflicts[0]?.reason, "mal_id_conflict");
    assert.equal(dryReport.conflicts[1]?.reason, "intra_kitsu_mal_id_duplicate");
    assert.equal(dryReport.actualDbCounts?.catalog_anime, 3); // zero escrita

    // 3. EXECUTE bloqueia sem confirmação ou sem backup verificado
    await assert.rejects(
      () => runKitsuCatalogPrimaryImport({ dryRun: false, confirm: false, catalogClient: db }),
      /--execute --confirm/,
    );
    await assert.rejects(
      () =>
        runKitsuCatalogPrimaryImport({
          dryRun: false,
          confirm: true,
          catalogClient: db,
          backupManifest: null,
          backupFilesVerified: false,
        }),
      /backup verificável/,
    );

    // 4. EXECUTE real em lote limpo (sem conflitos) + validação de preservação + FTS5
    const cleanKitsu = createFakeKitsuClient([
      {
        items: [a1.item, a2.item],
        included: [...a1.included, ...a2.included],
        nextUrl: null,
        totalCount: 2,
      },
    ]);

    const execReport = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: cleanKitsu,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });

    assert.equal(execReport.mode, "EXECUTE");
    assert.equal(execReport.ok, true, execReport.blockingIssues.join("; "));
    assert.equal(execReport.completed, true);
    assert.equal(execReport.inserted, 1);
    assert.equal(execReport.updated, 1);
    assert.equal(execReport.exclusiveHikariRecordsPreserved, 2);
    assert.equal(execReport.actualDbCounts?.catalog_anime, 4);
    assert.equal(execReport.fts5IntegrityAfter?.ok, true);
    assert.equal(execReport.readinessAfter?.ready, true);

    // Confere preservação exata dos dados exclusivos de kitsu-1
    const bebop = (
      await db.execute({ sql: `SELECT * FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-1"] })
    ).rows[0] as Record<string, unknown>;
    assert.equal(bebop.title, "Cowboy Bebop (Hikari)");
    assert.equal(bebop.synopsis, "Sinopse manual Hikari");
    assert.equal(bebop.genres, JSON.stringify(["Clássico Hikari"]));
    assert.equal(Number(bebop.hidden), 1);
    assert.equal(Number(bebop.trending), 99);
    assert.equal(bebop.country_of_origin, "JP");
    // Campos ausentes no Hikari foram enriquecidos pelo Kitsu
    assert.equal(Number(bebop.malId), 1);
    assert.equal(Number(bebop.anilistId), 1);
    assert.equal(bebop.titleEnglish, "Cowboy Bebop EN");

    // Confere que o exclusivo Hikari sobreviveu intacto
    const excl = (
      await db.execute({
        sql: `SELECT * FROM "catalog_anime" WHERE "id" = ?`,
        args: ["hikari-exclusive-999"],
      })
    ).rows[0] as Record<string, unknown>;
    assert.equal(excl.title, "Anime Exclusivo Hikari");
    assert.equal(excl.country_of_origin, "BR");

    // Confere busca FTS5 para novo registro kitsu-2
    const ftsHit = await db.execute({
      sql: `SELECT "anime_id" FROM "catalog_anime_fts" WHERE "catalog_anime_fts" MATCH ?`,
      args: [`"Trigun"`],
    });
    assert.equal(ftsHit.rows.length, 1);

    // Confere zero escrita nas 9 tabelas de entidades antigas e nenhuma removida
    for (const legacyTable of TURSO_CATALOG_PRIMARY_ENTITY_TABLES) {
      assert.equal(execReport.actualDbCounts?.legacyTablesPresent[legacyTable], 0);
    }

    // 5. Adulteração do dump invalida verifySingleDbBackupManifest
    writeFileSync(backup.dumpPath, `${readFileSync(backup.dumpPath, "utf8")}\n-- tampered`, "utf8");
    const tamperedCheck = await verifySingleDbBackupManifest(backup.manifestPath);
    assert.equal(tamperedCheck.valid, false);
    assert.match(tamperedCheck.errors.join(" "), /SHA-256 divergente/);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Etapa 1 consulta apenas endpoints de catálogo, nunca acessa outros 3 bancos e separa DRY_RUN de persistidos", async () => {
  const forbiddenCalls: string[] = [];
  const requestedPaths: string[] = [];
  const a1 = makeKitsuAnimeResource({ id: "101", canonicalTitle: "Mushishi", malId: 457, anilistId: 457 });

  const kitsu = {
    getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 0 }),
    fetchAnimePage: async (url?: string) => {
      requestedPaths.push(url ?? "DEFAULT_LIST");
      return {
        items: [a1.item] as never,
        included: a1.included as never,
        nextUrl: null,
        totalCount: 1,
        incompleteResponse: false,
      };
    },
    fetchAnimeById: async () => ({ item: null, included: [] }),
    fetchAnimeCharacters: async () => {
      forbiddenCalls.push("characters");
      throw new Error("forbidden");
    },
    fetchAnimeStaff: async () => {
      forbiddenCalls.push("staff");
      throw new Error("forbidden");
    },
    fetchAnimeProductions: async () => {
      forbiddenCalls.push("productions");
      throw new Error("forbidden");
    },
    fetchAnimeEpisodes: async () => {
      forbiddenCalls.push("episodes");
      throw new Error("forbidden");
    },
  } as unknown as KitsuApiClient;

  const db = await createHikariCatalogTestDb();
  const snapshots: KitsuStage1Checkpoint[] = [];
  try {
    const report = await runKitsuCatalogPrimaryImport({
      dryRun: true,
      catalogClient: db,
      kitsuClient: kitsu,
      onCheckpoint: (cp) => {
        snapshots.push(structuredClone(cp));
      },
    });

    assert.equal(forbiddenCalls.length, 0);
    assert.equal(requestedPaths.length, 1);
    assert.equal(report.mode, "DRY_RUN");
    assert.equal(report.stage, KITSU_STAGE_1_ID);
    assert.equal(report.checkpointVersion, KITSU_STAGE_1_CHECKPOINT_VERSION);
    assert.equal(report.targetDb, KITSU_STAGE_1_TARGET_DB);
    assert.equal(report.mutationsExecuted, 0);
    assert.equal(report.persistedAnimeIdsCount, 0);
    assert.equal(report.actualDbCounts?.catalog_anime, 0);

    const lastCp = snapshots.at(-1);
    assert.ok(lastCp);
    assert.equal(lastCp.stage, KITSU_STAGE_1_ID);
    assert.equal(lastCp.targetDb, KITSU_STAGE_1_TARGET_DB);
    assert.equal(lastCp.version, KITSU_STAGE_1_CHECKPOINT_VERSION);
    assert.equal(lastCp.mode, "DRY_RUN");
    assert.deepEqual(lastCp.persistedAnimeIds, []);
    assert.deepEqual(lastCp.dryRunSimulatedAnimeIds, ["kitsu-101"]);

    // Verificação estática: o script da Etapa 1 não importa configs nem writers dos outros 3 bancos
    const scriptSource = readFileSync(
      join(process.cwd(), "scripts/import-kitsu-catalog-primary.ts"),
      "utf8",
    );
    for (const forbidden of [
      "readTursoEntitiesConfig",
      "readTursoEpisodesConfig",
      "readTursoPublicReadConfig",
      "turso-entities",
      "turso-public-read.server",
      "reconcilePublicReadProjections",
      "validateFourDbConsistency",
    ]) {
      assert.equal(scriptSource.includes(forbidden), false, `Referência proibida encontrada: ${forbidden}`);
    }
  } finally {
    db.close();
  }
});

test("validateStage1Checkpoint rejeita checkpoints antigos, DRY_RUN e parciais em EXECUTE", () => {
  // Checkpoint legado (formato antigo sem stage/targetDb/version)
  const legacy = validateStage1Checkpoint(
    { completedAnimeIds: ["kitsu-1"], nextPageUrl: null },
    { forExecute: false },
  );
  assert.equal(legacy.valid, false);
  assert.match(legacy.errors.join(" "), /stage esperado/);

  // Checkpoint DRY_RUN não pode ser usado em --execute
  const dryCp: KitsuStage1Checkpoint = {
    stage: KITSU_STAGE_1_ID,
    targetDb: KITSU_STAGE_1_TARGET_DB,
    version: KITSU_STAGE_1_CHECKPOINT_VERSION,
    mode: "DRY_RUN",
    startedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    nextPageUrl: null,
    pagesCompleted: 1,
    persistedAnimeIds: [],
    dryRunSimulatedAnimeIds: ["kitsu-1"],
    failedAnimes: [],
    pendingAnimes: [],
    conflicts: [],
    listPaginationIncomplete: false,
    partial: false,
    completed: false,
  };
  const dryForExec = validateStage1Checkpoint(dryCp, { forExecute: true });
  assert.equal(dryForExec.valid, false);
  assert.match(dryForExec.errors.join(" "), /DRY_RUN/);

  // Checkpoint parcial não pode ser usado em --execute
  const partialExecCp: KitsuStage1Checkpoint = {
    ...dryCp,
    mode: "EXECUTE",
    partial: true,
    dryRunSimulatedAnimeIds: [],
    persistedAnimeIds: ["kitsu-1"],
  };
  const partialForExec = validateStage1Checkpoint(partialExecCp, { forExecute: true });
  assert.equal(partialForExec.valid, false);
  assert.match(partialForExec.errors.join(" "), /parcial/);
});

test("Etapa 1 persiste checkpoint após escrita confirmada, não pula falhos e retoma sem duplicar", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-resume-"));
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "resume-batch",
    });
    assert.equal(backup.ok, true);

    const a1 = makeKitsuAnimeResource({ id: "1", canonicalTitle: "Anime Um", malId: 101 });
    const a2 = makeKitsuAnimeResource({ id: "2", canonicalTitle: "Anime Dois", malId: 102 });
    const a3 = makeKitsuAnimeResource({ id: "3", canonicalTitle: "Anime Três", malId: 103 });

    // 1. Execução inicial: kitsu-1 grava OK, kitsu-2 falha durante batch write, e página 2 lança erro HTTP 429 esgotado
    let failKitsu2Once = true;
    const flakyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: unknown[]) => {
            const tx = await (target.transaction as unknown as (...a: unknown[]) => Promise<Record<string, unknown>>)(...args);
            return new Proxy(tx, {
              get(txTarget, txProp, txReceiver) {
                if (txProp === "execute") {
                  return async (stmt: { sql: string; args?: unknown[] } | string) => {
                    if (
                      failKitsu2Once &&
                      typeof stmt === "object" &&
                      Array.isArray(stmt.args) &&
                      stmt.args[0] === "kitsu-2"
                    ) {
                      failKitsu2Once = false;
                      throw new Error("falha transitória simulada ao gravar kitsu-2");
                    }
                    return (txTarget.execute as (...a: unknown[]) => Promise<unknown>)(stmt);
                  };
                }
                const value = Reflect.get(txTarget, txProp, txReceiver);
                return typeof value === "function" ? value.bind(txTarget) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Client;

    const page2Url = "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings";
    const firstRunSnapshots: KitsuStage1Checkpoint[] = [];
    const kitsuFirstRun = {
      getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 1 }),
      fetchAnimePage: async (url?: string) => {
        if (!url) {
          return {
            items: [a1.item, a2.item] as never,
            included: [...a1.included, ...a2.included] as never,
            nextUrl: page2Url,
            totalCount: 3,
            incompleteResponse: false,
          };
        }
        throw new Error("Kitsu HTTP 429 em /anime");
      },
      fetchAnimeById: async () => ({ item: null, included: [] }),
    } as unknown as KitsuApiClient;

    const firstReport = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: flakyDb,
      kitsuClient: kitsuFirstRun,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      onCheckpoint: (cp) => {
        firstRunSnapshots.push(structuredClone(cp));
      },
    });

    assert.equal(firstReport.completed, false);
    assert.equal(firstReport.ok, false);
    assert.equal(firstReport.persistedAnimeIdsCount, 1);
    assert.equal(firstReport.failedAnimes.length, 1);
    assert.equal(firstReport.failedAnimes[0]?.kitsuId, 2);

    const savedCp = firstRunSnapshots.at(-1);
    assert.ok(savedCp);
    assert.equal(savedCp.completed, false);
    assert.equal(savedCp.nextPageUrl, page2Url);
    assert.deepEqual(savedCp.persistedAnimeIds, ["kitsu-1"]);
    assert.equal(savedCp.failedAnimes.length, 1);
    assert.equal(savedCp.failedAnimes[0]?.kitsuId, 2);

    // Força cenário extra: mesmo se kitsu-2 aparecer erroneamente em persistedAnimeIds, não pode ser pulado
    const checkpointWithConflict: KitsuStage1Checkpoint = {
      ...savedCp,
      persistedAnimeIds: ["kitsu-1", "kitsu-2"],
    };

    // 2. Retomada: reprocessa kitsu-2 via fetchAnimeById, busca page2Url (kitsu-1 duplicado + kitsu-3 novo), sem duplicar
    const retriedIds: number[] = [];
    const resumedPages: string[] = [];
    const resumeSnapshots: KitsuStage1Checkpoint[] = [];
    const kitsuResume = {
      getStats: () => ({ pagesFetched: 2, recoveredFailures: 0, unrecoveredFailures: 0 }),
      fetchAnimeById: async (id: number) => {
        retriedIds.push(id);
        return { item: a2.item as never, included: a2.included as never };
      },
      fetchAnimePage: async (url?: string) => {
        resumedPages.push(url ?? "INITIAL");
        assert.equal(url, page2Url);
        return {
          items: [a1.item, a3.item] as never,
          included: [...a1.included, ...a3.included] as never,
          nextUrl: null,
          totalCount: 3,
          incompleteResponse: false,
        };
      },
    } as unknown as KitsuApiClient;

    const resumeReport = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: kitsuResume,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      initialCheckpoint: checkpointWithConflict,
      onCheckpoint: (cp) => {
        resumeSnapshots.push(structuredClone(cp));
      },
    });

    assert.deepEqual(retriedIds, [2]);
    assert.deepEqual(resumedPages, [page2Url]);
    assert.equal(resumeReport.retriedFromCheckpoint, 1);
    assert.equal(resumeReport.animesSkippedFromCheckpoint, 1); // kitsu-1 já gravado
    assert.equal(resumeReport.failedAnimes.length, 0);
    assert.equal(resumeReport.pendingAnimes.length, 0);
    assert.equal(resumeReport.completed, true);
    assert.equal(resumeReport.ok, true, resumeReport.blockingIssues.join("; "));
    assert.equal(resumeReport.actualDbCounts?.catalog_anime, 3);
    assert.equal(resumeReport.fts5IntegrityAfter?.ok, true);

    const finalCp = resumeSnapshots.at(-1);
    assert.ok(finalCp);
    assert.equal(finalCp.completed, true);
    assert.equal(finalCp.nextPageUrl, null);
    assert.deepEqual(finalCp.failedAnimes, []);
    assert.deepEqual([...finalCp.persistedAnimeIds].sort(), ["kitsu-1", "kitsu-2", "kitsu-3"]);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("Etapa 1 nunca marca resposta incompleta da API Kitsu como concluída", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-incomplete-"));
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "incomplete-batch",
    });
    const a1 = makeKitsuAnimeResource({ id: "50", canonicalTitle: "Incompleto", malId: 500 });
    const kitsu = {
      getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 0 }),
      fetchAnimePage: async () => ({
        items: [a1.item] as never,
        included: a1.included as never,
        nextUrl: null,
        totalCount: 500,
        incompleteResponse: true,
      }),
      fetchAnimeById: async () => ({ item: null, included: [] }),
    } as unknown as KitsuApiClient;

    const report = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: kitsu,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });

    assert.equal(report.completed, false);
    assert.equal(report.ok, false);
    assert.ok(report.blockingIssues.includes("list_pagination_incomplete"));
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runStage1Preflight é leve (1 requisição page[limit]=1), sem coleta completa e sem fallback de credenciais", async () => {
  const urls: string[] = [];
  const kitsu = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 1,
    baseBackoffMs: 1,
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(
        JSON.stringify({
          data: [],
          included: [],
          meta: { count: 22659 },
          links: { next: null },
        }),
        { status: 200, headers: { "content-type": "application/vnd.api+json" } },
      );
    },
  });

  // Passa apenas a variável legada para garantir zero fallback
  const report = await runStage1Preflight({
    kitsuClient: kitsu,
    envOverride: {
      TURSO_CATALOG_DATABASE_URL: "libsql://legacy-should-not-be-used.turso.io",
      TURSO_CATALOG_AUTH_TOKEN: "legacy-token",
    },
  });

  assert.equal(urls.length, 1);
  assert.match(urls[0] ?? "", /page\[limit\]=1/);
  assert.equal(report.fullCatalogCollected, false);
  assert.equal(report.mutationsExecuted, 0);
  assert.equal(report.credentialsConfigured, false);
  assert.equal(report.kitsuReachable, true);
  assert.equal(report.kitsuMetaCount, 22659);
  assert.equal(report.ok, false);
  assert.ok(report.blockingIssues.some((i) => i.startsWith("credentials_missing:")));
});

test("Etapa 1 controla concorrência (1) e se recupera de HTTP 429 via KitsuApiClient", async () => {
  const a1 = makeKitsuAnimeResource({ id: "77", canonicalTitle: "Rate Limit Test", malId: 777 });
  let attempts = 0;
  const kitsu = new KitsuApiClient({
    minDelayMs: 0,
    maxRetries: 2,
    baseBackoffMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "0" },
        });
      }
      return new Response(
        JSON.stringify({
          data: [a1.item],
          included: a1.included,
          meta: { count: 1 },
          links: { next: null },
        }),
        { status: 200, headers: { "content-type": "application/vnd.api+json" } },
      );
    },
  });

  const db = await createHikariCatalogTestDb();
  try {
    const report = await runKitsuCatalogPrimaryImport({
      dryRun: true,
      catalogClient: db,
      kitsuClient: kitsu,
    });
    assert.equal(attempts, 2);
    assert.equal(report.rateLimit.concurrency, 1);
    assert.equal(report.rateLimit.recoveredFailures, 1);
    assert.equal(report.rateLimit.unrecoveredFailures, 0);
    assert.equal(report.completed, true);
    assert.equal(report.ok, true);
  } finally {
    db.close();
  }
});
