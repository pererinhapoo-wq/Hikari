import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createClient, type Client } from "@libsql/client/node";
import { ensureTursoCatalogSchema } from "@/lib/turso-schema.server";
import { TURSO_CATALOG_PRIMARY_ENTITY_TABLES } from "@/lib/turso-catalog-config";
import { KitsuApiClient } from "@/lib/kitsu-import/kitsu-client.server";
import { execFileSync } from "node:child_process";
import {
  EXCLUSIVE_HIKARI_FIELDS,
  KITSU_OWNED_CATALOG_FIELDS,
  KITSU_STAGE_1_CHECKPOINT_VERSION,
  KITSU_STAGE_1_ID,
  KITSU_STAGE_1_TARGET_DB,
  PROTECTED_MANUAL_FIELDS,
  buildCatalogUpsertStatements,
  createCatalogPrimaryBackupAndExport,
  inspectMergeAgainstExistingRow,
  loadStage1CheckpointFile,
  runKitsuCatalogPrimaryImport,
  runStage1CliForTest,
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

    // Registro Hikari pré-existente que coincide com kitsu-1:
    // - campos Kitsu desatualizados (title, synopsis, genres) devem ser ATUALIZADOS pelo Kitsu
    // - trailerId preenchido no banco mas ausente no Kitsu deve ser PRESERVADO
    // - campos exclusivos Hikari / manuais (hidden, trending, country_of_origin) devem ser PRESERVADOS
    await db.execute({
      sql: `INSERT INTO "catalog_anime" (
        "id", "title", "kitsuId", "synopsis", "genres", "trailerId", "hidden", "trending", "country_of_origin"
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "kitsu-1",
        "Cowboy Bebop (Antigo)",
        1,
        "Sinopse antiga",
        JSON.stringify(["Gênero Antigo"]),
        "trailer-existente-hikari",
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

    // Confere política Kitsu-first: campos de propriedade do Kitsu foram ATUALIZADOS com dados atuais do Kitsu
    const bebop = (
      await db.execute({ sql: `SELECT * FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-1"] })
    ).rows[0] as Record<string, unknown>;
    assert.equal(bebop.title, "Cowboy Bebop");
    assert.equal(bebop.synopsis, "Sinopse Kitsu de Cowboy Bebop");
    assert.equal(bebop.genres, JSON.stringify(["Action", "Sci-Fi"]));
    assert.equal(Number(bebop.malId), 1);
    assert.equal(Number(bebop.anilistId), 1);
    assert.equal(bebop.titleEnglish, "Cowboy Bebop EN");
    // Campo Kitsu ausente no payload atual (trailerId = null) foi PRESERVADO
    assert.equal(bebop.trailerId, "trailer-existente-hikari");
    // Campos exclusivos Hikari e manuais protegidos foram PRESERVADOS integralmente
    assert.equal(Number(bebop.hidden), 1);
    assert.equal(Number(bebop.trending), 99);
    assert.equal(bebop.country_of_origin, "JP");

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

test("validateStage1Checkpoint rejeita checkpoints antigos, DRY_RUN e adulterados, mas aceita EXECUTE parcial válido", () => {
  // Checkpoint legado (formato antigo sem stage/targetDb/version)
  const legacy = validateStage1Checkpoint(
    { completedAnimeIds: ["kitsu-1"], nextPageUrl: null },
    { forExecute: false },
  );
  assert.equal(legacy.valid, false);
  assert.match(legacy.errors.join(" "), /stage esperado/);

  // Checkpoint DRY_RUN (completo ou parcial) nunca pode ser usado em --execute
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
    partial: true,
    completed: false,
  };
  const dryForExec = validateStage1Checkpoint(dryCp, { forExecute: true });
  assert.equal(dryForExec.valid, false);
  assert.match(dryForExec.errors.join(" "), /DRY_RUN/);

  // Tentativa de converter/adulterar checkpoint DRY_RUN para mode=EXECUTE com dryRunSimulatedAnimeIds
  const convertedDryToExec = validateStage1Checkpoint(
    { ...dryCp, mode: "EXECUTE" },
    { forExecute: true },
  );
  assert.equal(convertedDryToExec.valid, false);
  assert.match(convertedDryToExec.errors.join(" "), /dryRunSimulatedAnimeIds/);

  // Checkpoint adulterado: completed=true com pendência/nextPageUrl/partial=true
  const tamperedCompleted = validateStage1Checkpoint(
    {
      ...dryCp,
      mode: "EXECUTE",
      dryRunSimulatedAnimeIds: [],
      persistedAnimeIds: ["kitsu-1"],
      nextPageUrl: "https://kitsu.io/api/edge/anime?page[offset]=20",
      partial: true,
      completed: true,
    },
    { forExecute: true },
  );
  assert.equal(tamperedCompleted.valid, false);
  assert.match(tamperedCompleted.errors.join(" "), /inconsistente/);

  // Checkpoint adulterado: URLs inválidas, prefixos parecidos ou sub-endpoints indevidos
  for (const badUrl of [
    "https://evil.example/anime",
    "http://kitsu.io/api/edge/anime?page[offset]=20",
    "https://user:pass@kitsu.io/api/edge/anime?page[offset]=20",
    "https://kitsu.io/api/edge/anime-evil?page[offset]=20",
    "https://kitsu.io/api/edge/anime/1/characters",
    "https://kitsu.io/api/edge/anime/1/episodes",
    "https://kitsu.io/api/edge/characters?page[offset]=20",
    "https://kitsu.io/api/edge/anime/..%2Fcharacters",
    "/anime-evil?page[offset]=20",
    "/anime_extra?page[offset]=20",
    "/anime/1/characters",
    "/anime/1/episodes",
    "//evil.example/anime",
    "/anime?page[offset]=20#frag",
  ]) {
    const tamperedUrl = validateStage1Checkpoint(
      {
        ...dryCp,
        mode: "EXECUTE",
        dryRunSimulatedAnimeIds: [],
        persistedAnimeIds: ["kitsu-1"],
        nextPageUrl: badUrl,
      },
      { forExecute: true },
    );
    assert.equal(tamperedUrl.valid, false, `URL deveria ser rejeitada: ${badUrl}`);
    assert.match(tamperedUrl.errors.join(" "), /nextPageUrl/);
  }

  // URLs legítimas de paginação /anime do Kitsu continuam aceitas
  for (const validUrl of [
    "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings",
    "https://kitsu.io/api/edge/anime?page%5Blimit%5D=20&page%5Boffset%5D=40",
    "/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings",
  ]) {
    const okUrl = validateStage1Checkpoint(
      {
        ...dryCp,
        mode: "EXECUTE",
        dryRunSimulatedAnimeIds: [],
        persistedAnimeIds: ["kitsu-1"],
        nextPageUrl: validUrl,
      },
      { forExecute: true },
    );
    assert.equal(okUrl.valid, true, `URL legítima rejeitada (${validUrl}): ${okUrl.errors.join("; ")}`);
  }

  // Checkpoint EXECUTE parcial válido DEVE ser aceito para retomada em --execute
  const partialExecCp: KitsuStage1Checkpoint = {
    ...dryCp,
    mode: "EXECUTE",
    partial: true,
    nextPageUrl: "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20",
    dryRunSimulatedAnimeIds: [],
    persistedAnimeIds: ["kitsu-1"],
    failedAnimes: [{ kitsuId: 2, canonicalId: "kitsu-2", error: "transient_error" }],
    pendingAnimes: [{ kitsuId: 3, canonicalId: "kitsu-3", reason: "pending_retry" }],
  };
  const partialForExec = validateStage1Checkpoint(partialExecCp, { forExecute: true });
  assert.equal(partialForExec.valid, true, partialForExec.errors.join("; "));
  assert.equal(partialForExec.checkpoint?.partial, true);
  assert.equal(partialForExec.checkpoint?.mode, "EXECUTE");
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

    // Na retomada, força cenário extra:
    // - kitsu-2 aparece erroneamente em persistedAnimeIds (mas não existe no banco!)
    // - deve ser detectado como não confirmado no banco, reprocessado e nunca pulado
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

test("política Kitsu-first classifica inserted, updated e unchanged fielmente ao SQL e preserva campos exclusivos/manuais", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-merge-policy-"));
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "merge-policy-batch",
    });
    assert.equal(backup.ok, true);

    const a1 = makeKitsuAnimeResource({
      id: "10",
      canonicalTitle: "Título Atualizado Kitsu",
      en: "Updated English",
      genres: ["Fantasy", "Drama"],
      malId: 1010,
      anilistId: 2020,
      nsfw: false,
    });

    // 1. Primeira execução: INSERT
    const r1 = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: createFakeKitsuClient([
        { items: [a1.item], included: a1.included, nextUrl: null, totalCount: 1 },
      ]),
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });
    assert.equal(r1.inserted, 1);
    assert.equal(r1.updated, 0);
    assert.equal(r1.unchanged, 0);
    assert.deepEqual(r1.preservedHikariMetadata.exclusiveFieldsProtected, [...EXCLUSIVE_HIKARI_FIELDS]);
    assert.deepEqual(r1.preservedHikariMetadata.manualFieldsProtected, [...PROTECTED_MANUAL_FIELDS]);
    assert.deepEqual(r1.preservedHikariMetadata.kitsuOwnedFields, [...KITSU_OWNED_CATALOG_FIELDS]);

    // Grava metadados exclusivos e flag manual hidden=1 + guarda updatedAt/createdAt
    await db.execute({
      sql: `UPDATE "catalog_anime"
            SET "hidden" = 1, "trending" = 7, "country_of_origin" = 'JP',
                "archived_at" = '2026-01-01T00:00:00.000Z',
                "episode_history" = '[{"ep":1}]',
                "duplicate_of_id" = 'orig-1',
                "trailerId" = 'manual-trailer',
                "createdAt" = '2025-01-01T00:00:00.000Z',
                "updatedAt" = '2025-06-01T00:00:00.000Z'
            WHERE "id" = ?`,
      args: ["kitsu-10"],
    });

    // 2. Segunda execução com mesmo payload Kitsu (mas nsfw=false no Kitsu e hidden=1 no banco, trailerId ausente no Kitsu):
    //    nenhum campo Kitsu mudou => classificado como UNCHANGED e updatedAt NÃO muda no SQL!
    const r2 = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: createFakeKitsuClient([
        { items: [a1.item], included: a1.included, nextUrl: null, totalCount: 1 },
      ]),
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });
    assert.equal(r2.inserted, 0);
    assert.equal(r2.updated, 0);
    assert.equal(r2.unchanged, 1);

    const rowAfterUnchanged = (
      await db.execute({ sql: `SELECT * FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-10"] })
    ).rows[0] as Record<string, unknown>;
    assert.equal(rowAfterUnchanged.updatedAt, "2025-06-01T00:00:00.000Z");
    assert.equal(rowAfterUnchanged.createdAt, "2025-01-01T00:00:00.000Z");
    assert.equal(Number(rowAfterUnchanged.hidden), 1);
    assert.equal(Number(rowAfterUnchanged.trending), 7);
    assert.equal(rowAfterUnchanged.country_of_origin, "JP");
    assert.equal(rowAfterUnchanged.archived_at, "2026-01-01T00:00:00.000Z");
    assert.equal(rowAfterUnchanged.episode_history, '[{"ep":1}]');
    assert.equal(rowAfterUnchanged.duplicate_of_id, "orig-1");
    assert.equal(rowAfterUnchanged.trailerId, "manual-trailer");

    // 3. Terceira execução: Kitsu altera título, sinopse e gêneros => UPDATED no relatório E no SQL;
    //    campos exclusivos/manuais e trailerId ausente continuam preservados!
    const a1Updated = makeKitsuAnimeResource({
      id: "10",
      canonicalTitle: "Título Novo V2",
      en: "Updated English V2",
      genres: ["Sci-Fi"],
      malId: 1010,
      anilistId: 2020,
      nsfw: false,
    });
    const r3 = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: createFakeKitsuClient([
        { items: [a1Updated.item], included: a1Updated.included, nextUrl: null, totalCount: 1 },
      ]),
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });
    assert.equal(r3.inserted, 0);
    assert.equal(r3.updated, 1);
    assert.equal(r3.unchanged, 0);

    const rowAfterUpdate = (
      await db.execute({ sql: `SELECT * FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-10"] })
    ).rows[0] as Record<string, unknown>;
    assert.equal(rowAfterUpdate.title, "Título Novo V2");
    assert.equal(rowAfterUpdate.titleEnglish, "Updated English V2");
    assert.equal(rowAfterUpdate.synopsis, "Sinopse Kitsu de Título Novo V2");
    assert.equal(rowAfterUpdate.genres, JSON.stringify(["Sci-Fi"]));
    assert.notEqual(rowAfterUpdate.updatedAt, "2025-06-01T00:00:00.000Z");
    assert.equal(rowAfterUpdate.createdAt, "2025-01-01T00:00:00.000Z");
    assert.equal(Number(rowAfterUpdate.hidden), 1);
    assert.equal(Number(rowAfterUpdate.trending), 7);
    assert.equal(rowAfterUpdate.country_of_origin, "JP");
    assert.equal(rowAfterUpdate.archived_at, "2026-01-01T00:00:00.000Z");
    assert.equal(rowAfterUpdate.episode_history, '[{"ep":1}]');
    assert.equal(rowAfterUpdate.duplicate_of_id, "orig-1");
    assert.equal(rowAfterUpdate.trailerId, "manual-trailer");

    // 4. Verifica diretamente inspectMergeAgainstExistingRow e que SQL de ID alias preserva is_dubbed
    const mergeEmptyIncoming = inspectMergeAgainstExistingRow(rowAfterUpdate, {
      id: "kitsu-10",
      title: "",
      anilistId: null,
      malId: null,
      kitsuId: 10,
      titleRomaji: null,
      titleEnglish: null,
      titleNative: null,
      cover: null,
      banner: null,
      synopsis: null,
      format: null,
      status: null,
      episodesCount: null,
      year: null,
      season: null,
      genres: [],
      trailerId: null,
      title_norm: "",
      search_blob: "",
      hidden: 0,
      score: null,
      popularity: null,
      trending: null,
      country_of_origin: null,
    });
    assert.equal(mergeEmptyIncoming.willUpdate, false);
    assert.ok(mergeEmptyIncoming.preservedFields.includes("title"));
    assert.ok(mergeEmptyIncoming.preservedFields.includes("genres"));
    assert.ok(mergeEmptyIncoming.preservedFields.includes("hidden"));
    assert.ok(mergeEmptyIncoming.preservedFields.includes("country_of_origin"));

    const stmts = buildCatalogUpsertStatements(
      {
        kitsuId: 10,
        anime: {
          id: "kitsu-10",
          title: "X",
          anilistId: 2020,
          malId: 1010,
          kitsuId: 10,
          titleRomaji: null,
          titleEnglish: null,
          titleNative: null,
          cover: null,
          banner: null,
          synopsis: null,
          format: "TV",
          status: "FINISHED",
          episodesCount: 12,
          year: 2020,
          season: "WINTER",
          genres: ["Action"],
          trailerId: null,
          title_norm: "x",
          search_blob: "x",
          hidden: 0,
          score: 80,
          popularity: 1000,
          trending: null,
          country_of_origin: null,
        },
        aliases: [],
        idAliases: [
          {
            old_id: "10",
            current_id: "kitsu-10",
            anilist_id: 2020,
            mal_id: 1010,
            kitsu_id: 10,
            title_norm: "x",
            format: "TV",
            year: 2020,
            is_dubbed: 0,
          },
        ],
      } as unknown as ReturnType<typeof import("@/lib/kitsu-import/mapper").mapKitsuAnimeBundle>,
      "2026-12-26T00:00:00.000Z",
    );
    const idAliasUpdateSql = String((stmts[1] as { sql: string }).sql);
    const doUpdatePart = idAliasUpdateSql.split("DO UPDATE SET")[1] ?? "";
    assert.equal(doUpdatePart.includes('"is_dubbed"'), false);
    assert.equal(doUpdatePart.includes('"created_at"'), false);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("retomada de EXECUTE parcial com gravações confirmadas reprocessa falhas e pendências sem duplicar e não aceita DRY_RUN", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-exec-partial-"));
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "exec-partial-batch",
    });
    assert.equal(backup.ok, true);

    const a1 = makeKitsuAnimeResource({ id: "201", canonicalTitle: "Confirmado 1", malId: 2001 });
    const a2 = makeKitsuAnimeResource({ id: "202", canonicalTitle: "Falha 2", malId: 2002 });
    const a3 = makeKitsuAnimeResource({ id: "203", canonicalTitle: "Pendente 3", malId: 2003 });
    const a4 = makeKitsuAnimeResource({ id: "204", canonicalTitle: "Página 2", malId: 2004 });
    const page2Url = "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings";

    // Grava apenas kitsu-201 com falha de kitsu-202 na página 1 e interrupção antes da página 2
    let fail202 = true;
    const flakyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: unknown[]) => {
            const tx = await (target.transaction as unknown as (...a: unknown[]) => Promise<Record<string, unknown>>)(...args);
            return new Proxy(tx, {
              get(txTarget, txProp, txReceiver) {
                if (txProp === "execute") {
                  return async (stmt: { sql: string; args?: unknown[] } | string) => {
                    if (fail202 && typeof stmt === "object" && Array.isArray(stmt.args) && stmt.args[0] === "kitsu-202") {
                      fail202 = false;
                      throw new Error("erro de rede na transação kitsu-202");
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

    const firstSnapshots: KitsuStage1Checkpoint[] = [];
    const firstReport = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: flakyDb,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 1 }),
        fetchAnimePage: async (url?: string) => {
          if (!url) {
            return {
              items: [a1.item, a2.item] as never,
              included: [...a1.included, ...a2.included] as never,
              nextUrl: page2Url,
              totalCount: 4,
              incompleteResponse: false,
            };
          }
          throw new Error("interrupção simulada na página 2");
        },
        fetchAnimeById: async () => ({ item: null, included: [] }),
      } as unknown as KitsuApiClient,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      onCheckpoint: (cp) => {
        firstSnapshots.push(structuredClone(cp));
      },
    });

    assert.equal(firstReport.completed, false);
    assert.equal(firstReport.ok, false);
    const interruptedCp = firstSnapshots.at(-1);
    assert.ok(interruptedCp);
    assert.equal(interruptedCp.mode, "EXECUTE");
    assert.equal(interruptedCp.partial, true);
    assert.equal(interruptedCp.completed, false);
    assert.deepEqual(interruptedCp.persistedAnimeIds, ["kitsu-201"]);
    assert.equal(interruptedCp.failedAnimes.length, 1);
    assert.equal(interruptedCp.failedAnimes[0]?.kitsuId, 202);
    assert.equal(interruptedCp.nextPageUrl, page2Url);

    // Acrescenta também uma pendência (kitsu-203) que não está em failedAnimes para garantir retry de ambos
    const partialCpWithPending: KitsuStage1Checkpoint = {
      ...interruptedCp,
      pendingAnimes: [
        ...interruptedCp.pendingAnimes,
        { kitsuId: 203, canonicalId: "kitsu-203", reason: "manual_retry_pending" },
      ],
    };

    const validated = validateStage1Checkpoint(partialCpWithPending, { forExecute: true });
    assert.equal(validated.valid, true, validated.errors.join("; "));

    const retriedIds: number[] = [];
    const resumeSnapshots: KitsuStage1Checkpoint[] = [];
    const resumeReport = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 3, recoveredFailures: 0, unrecoveredFailures: 0 }),
        fetchAnimeById: async (id: number) => {
          retriedIds.push(id);
          if (id === 202) return { item: a2.item as never, included: a2.included as never };
          if (id === 203) return { item: a3.item as never, included: a3.included as never };
          return { item: null, included: [] };
        },
        fetchAnimePage: async (url?: string) => {
          assert.equal(url, page2Url);
          return {
            items: [a1.item, a4.item] as never,
            included: [...a1.included, ...a4.included] as never,
            nextUrl: null,
            totalCount: 4,
            incompleteResponse: false,
          };
        },
      } as unknown as KitsuApiClient,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      initialCheckpoint: validated.checkpoint,
      onCheckpoint: (cp) => {
        resumeSnapshots.push(structuredClone(cp));
      },
    });

    assert.deepEqual(retriedIds.sort(), [202, 203]);
    assert.equal(resumeReport.animesSkippedFromCheckpoint, 1); // kitsu-201 confirmado na 1ª execução
    assert.equal(resumeReport.completed, true);
    assert.equal(resumeReport.ok, true, resumeReport.blockingIssues.join("; "));
    assert.equal(resumeReport.actualDbCounts?.catalog_anime, 4);

    const finalCp = resumeSnapshots.at(-1);
    assert.ok(finalCp);
    assert.equal(finalCp.partial, false);
    assert.equal(finalCp.completed, true);
    assert.deepEqual(finalCp.failedAnimes, []);
    assert.deepEqual(finalCp.pendingAnimes, []);
    assert.deepEqual([...finalCp.persistedAnimeIds].sort(), [
      "kitsu-201",
      "kitsu-202",
      "kitsu-203",
      "kitsu-204",
    ]);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("campo hidden=0 e hidden=1 são sempre contabilizados como protegidos e nunca sobrescritos no SQL", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-hidden-"));
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "hidden-batch",
    });

    // Registro com hidden=0 explícito; Kitsu envia nsfw=true
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "hidden") VALUES (?, ?, ?, ?)`,
      args: ["kitsu-301", "Visível Manual", 301, 0],
    });
    // Registro com hidden=1 explícito; Kitsu envia nsfw=false
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "kitsuId", "hidden") VALUES (?, ?, ?, ?)`,
      args: ["kitsu-302", "Oculto Manual", 302, 1],
    });

    const a0 = makeKitsuAnimeResource({ id: "301", canonicalTitle: "Visível Atualizado", nsfw: true });
    const a1 = makeKitsuAnimeResource({ id: "302", canonicalTitle: "Oculto Atualizado", nsfw: false });

    const merge0 = inspectMergeAgainstExistingRow({ id: "kitsu-301", title: "Visível Manual", hidden: 0 }, {
      id: "kitsu-301", title: "Visível Atualizado", anilistId: null, malId: null, kitsuId: 301,
      titleRomaji: null, titleEnglish: null, titleNative: null, cover: null, banner: null,
      synopsis: null, format: null, status: null, episodesCount: null, year: null, season: null,
      genres: [], trailerId: null, title_norm: "", search_blob: "", hidden: 1, score: null,
      popularity: null, trending: null, country_of_origin: null,
    });
    const merge1 = inspectMergeAgainstExistingRow({ id: "kitsu-302", title: "Oculto Manual", hidden: 1 }, {
      id: "kitsu-302", title: "Oculto Atualizado", anilistId: null, malId: null, kitsuId: 302,
      titleRomaji: null, titleEnglish: null, titleNative: null, cover: null, banner: null,
      synopsis: null, format: null, status: null, episodesCount: null, year: null, season: null,
      genres: [], trailerId: null, title_norm: "", search_blob: "", hidden: 0, score: null,
      popularity: null, trending: null, country_of_origin: null,
    });
    assert.ok(merge0.preservedFields.includes("hidden"));
    assert.ok(merge1.preservedFields.includes("hidden"));

    const report = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      kitsuClient: createFakeKitsuClient([
        { items: [a0.item, a1.item], included: [...a0.included, ...a1.included], nextUrl: null, totalCount: 2 },
      ]),
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
    });

    assert.equal(report.ok, true, report.blockingIssues.join("; "));
    assert.equal(report.preservedHikariMetadata.animesWithPreservedFields, 2);
    assert.equal(report.preservedHikariMetadata.preservedFieldCounts.hidden, 2);

    const row0 = (await db.execute({ sql: `SELECT "title", "hidden" FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-301"] })).rows[0] as Record<string, unknown>;
    const row1 = (await db.execute({ sql: `SELECT "title", "hidden" FROM "catalog_anime" WHERE "id" = ?`, args: ["kitsu-302"] })).rows[0] as Record<string, unknown>;
    assert.equal(row0.title, "Visível Atualizado");
    assert.equal(Number(row0.hidden), 0); // preservado mesmo com nsfw=true no Kitsu
    assert.equal(row1.title, "Oculto Atualizado");
    assert.equal(Number(row1.hidden), 1); // preservado mesmo com nsfw=false no Kitsu
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("retomada via arquivo JSON (--resume) valida persistedAnimeIds no banco, reprocessa IDs adulterados/inexistentes e rejeita DRY_RUN", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-json-resume-"));
  const checkpointFile = join(tempDir, ".kitsu-stage1-catalog-checkpoint.json");
  const dryCheckpointFile = join(tempDir, "dry-run-checkpoint.json");
  const db = await createHikariCatalogTestDb();
  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "json-resume-batch",
    });
    assert.equal(backup.ok, true);

    const a1 = makeKitsuAnimeResource({ id: "401", canonicalTitle: "Confirmado Disco", malId: 4001 });
    const a2 = makeKitsuAnimeResource({ id: "402", canonicalTitle: "Pendente Disco", malId: 4002 });
    const a3 = makeKitsuAnimeResource({ id: "403", canonicalTitle: "Adulterado Inexistente", malId: 4003 });
    const a4 = makeKitsuAnimeResource({ id: "404", canonicalTitle: "Mismatch KitsuId", malId: 4004 });
    const page2Url =
      "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings";

    // 1. Execução 1 (EXECUTE): grava kitsu-401 com commit confirmado e interrompe antes da página 2, salvando JSON em disco
    const run1 = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      checkpointPath: checkpointFile,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 1 }),
        fetchAnimePage: async (url?: string) => {
          if (!url) {
            return {
              items: [a1.item] as never,
              included: a1.included as never,
              nextUrl: page2Url,
              totalCount: 2,
              incompleteResponse: false,
            };
          }
          throw new Error("interrupção simulada antes da página 2");
        },
        fetchAnimeById: async () => ({ item: null, included: [] }),
      } as unknown as KitsuApiClient,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      onCheckpoint: (cp) => {
        writeFileSync(checkpointFile, JSON.stringify(cp, null, 2), "utf8");
      },
    });
    assert.equal(run1.completed, false);
    assert.equal(run1.persistedAnimeIdsCount, 1);

    // 2. Execução 2: carrega JSON do disco via loadStage1CheckpointFile (mesma função usada por --resume),
    //    valida kitsu-401 no banco (sem duplicar) e processa kitsu-402 na página 2
    const loadedCp = loadStage1CheckpointFile(checkpointFile, { forExecute: true });
    assert.equal(loadedCp.mode, "EXECUTE");
    assert.equal(loadedCp.partial, true);
    assert.deepEqual(loadedCp.persistedAnimeIds, ["kitsu-401"]);

    const run2 = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      checkpointPath: checkpointFile,
      initialCheckpoint: loadedCp,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 1, recoveredFailures: 0, unrecoveredFailures: 0 }),
        fetchAnimePage: async (url?: string) => {
          assert.equal(url, page2Url);
          return {
            items: [a1.item, a2.item] as never,
            included: [...a1.included, ...a2.included] as never,
            nextUrl: null,
            totalCount: 2,
            incompleteResponse: false,
          };
        },
        fetchAnimeById: async () => ({ item: null, included: [] }),
      } as unknown as KitsuApiClient,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      onCheckpoint: (cp) => {
        writeFileSync(checkpointFile, JSON.stringify(cp, null, 2), "utf8");
      },
    });
    assert.equal(run2.animesSkippedFromCheckpoint, 1); // kitsu-401 validado no banco
    assert.equal(run2.completed, true);
    assert.equal(run2.ok, true, run2.blockingIssues.join("; "));
    assert.equal(run2.actualDbCounts?.catalog_anime, 2);

    // 3. Adulteração do JSON em disco:
    //    - kitsu-403 NÃO existe no banco, mas está declarado em persistedAnimeIds
    //    - kitsu-404 existe com kitsuId divergente (9999) no banco, mas está declarado em persistedAnimeIds
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "kitsuId") VALUES (?, ?, ?)`,
      args: ["kitsu-404", "Registro Divergente", 9999],
    });
    const tamperedOnDisk: KitsuStage1Checkpoint = {
      ...loadedCp,
      persistedAnimeIds: ["kitsu-401", "kitsu-403", "kitsu-404"],
      nextPageUrl: null,
      failedAnimes: [],
      pendingAnimes: [],
      conflicts: [],
      partial: true,
      completed: false,
    };
    writeFileSync(checkpointFile, JSON.stringify(tamperedOnDisk, null, 2), "utf8");

    const loadedTampered = loadStage1CheckpointFile(checkpointFile, { forExecute: true });
    const retriedOnTampered: number[] = [];
    const runTampered = await runKitsuCatalogPrimaryImport({
      dryRun: false,
      confirm: true,
      catalogClient: db,
      checkpointPath: checkpointFile,
      initialCheckpoint: loadedTampered,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 3, recoveredFailures: 0, unrecoveredFailures: 0 }),
        fetchAnimeById: async (id: number) => {
          retriedOnTampered.push(id);
          if (id === 403) return { item: a3.item as never, included: a3.included as never };
          if (id === 404) return { item: a4.item as never, included: a4.included as never };
          return { item: null, included: [] };
        },
        fetchAnimePage: async () => ({
          items: [a1.item, a3.item] as never,
          included: [...a1.included, ...a3.included] as never,
          nextUrl: null,
          totalCount: 2,
          incompleteResponse: false,
        }),
      } as unknown as KitsuApiClient,
      backupManifest: backup.manifest,
      backupFilesVerified: true,
      backupManifestPath: backup.manifestPath,
      onCheckpoint: (cp) => {
        writeFileSync(checkpointFile, JSON.stringify(cp, null, 2), "utf8");
      },
    });

    // Nem kitsu-403 nem kitsu-404 sofrem skip na retomada; ambos são reprocessados!
    assert.deepEqual(retriedOnTampered.sort(), [403, 404]);
    assert.equal(runTampered.inserted, 1); // kitsu-403 inserido após retry
    assert.equal(runTampered.animesSkippedFromCheckpoint, 2); // kitsu-401 (validado no banco) + kitsu-403 (já gravado no retry antes da página)
    assert.ok(runTampered.anomalies.some((m) => m.includes("kitsu-403") && m.includes("checkpoint_id_missing_in_catalog")));
    assert.ok(runTampered.anomalies.some((m) => m.includes("kitsu-404") && m.includes("checkpoint_kitsu_id_mismatch:9999")));
    // kitsu-403 foi efetivamente gravado após reprocessamento
    const row403 = await db.execute({
      sql: `SELECT "id", "kitsuId" FROM "catalog_anime" WHERE "id" = ?`,
      args: ["kitsu-403"],
    });
    assert.equal(row403.rows.length, 1);
    assert.equal(Number((row403.rows[0] as Record<string, unknown>).kitsuId), 403);
    // kitsu-404 permanece como conflito e impede completed=true
    assert.equal(runTampered.completed, false);
    assert.equal(runTampered.ok, false);
    assert.ok(runTampered.conflicts.some((c) => c.canonicalId === "kitsu-404" && c.reason === "id_kitsu_mismatch"));

    // 4. Checkpoint DRY_RUN em disco continua rejeitado em EXECUTE (helper E CLI --resume)
    const dryCpOnDisk: KitsuStage1Checkpoint = {
      stage: KITSU_STAGE_1_ID,
      targetDb: KITSU_STAGE_1_TARGET_DB,
      version: KITSU_STAGE_1_CHECKPOINT_VERSION,
      mode: "DRY_RUN",
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      nextPageUrl: null,
      pagesCompleted: 1,
      persistedAnimeIds: [],
      dryRunSimulatedAnimeIds: ["kitsu-401"],
      failedAnimes: [],
      pendingAnimes: [],
      conflicts: [],
      listPaginationIncomplete: false,
      partial: false,
      completed: false,
    };
    writeFileSync(dryCheckpointFile, JSON.stringify(dryCpOnDisk, null, 2), "utf8");
    assert.throws(
      () => loadStage1CheckpointFile(dryCheckpointFile, { forExecute: true }),
      /DRY_RUN/,
    );

    // Exercita também a CLI real com --execute --confirm --resume --checkpoint=<dryRun> (falha antes de qualquer conexão)
    const tmpTsconfig = join(tempDir, "tsconfig.json");
    writeFileSync(
      tmpTsconfig,
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          esModuleInterop: true,
          baseUrl: process.cwd(),
          paths: { "@/*": ["src/*"] },
        },
      }),
      "utf8",
    );
    assert.throws(
      () =>
        execFileSync(
          "npx",
          [
            "tsx",
            "--tsconfig",
            tmpTsconfig,
            "scripts/import-kitsu-catalog-primary.ts",
            "--execute",
            "--confirm",
            "--resume",
            `--checkpoint=${dryCheckpointFile}`,
            `--backup-manifest=${backup.manifestPath}`,
          ],
          {
            env: {
              ...process.env,
              TURSO_CATALOG_PRIMARY_DATABASE_URL: "https://invalid.example.local",
              TURSO_CATALOG_PRIMARY_AUTH_TOKEN: "dummy-never-used",
            },
            stdio: "pipe",
          },
        ),
      (err: unknown) => {
        const stderr = String((err as { stderr?: Buffer | string }).stderr ?? "");
        return /Importação Stage 1 legada bloqueada/.test(stderr);
      },
    );
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("CLI real da Etapa 1: EXECUTE + --resume ponta a ponta em SQLite isolado, sem credenciais ou rede", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-stage1-cli-resume-"));
  const checkpointFile = join(tempDir, "stage1-checkpoint.json");
  const verificationCheckpointFile = join(tempDir, "verification-failure-checkpoint.json");
  const malformedCheckpointFile = join(tempDir, "malformed-checkpoint.json");
  const db = await createHikariCatalogTestDb();
  const previousExitCode = process.exitCode;

  try {
    const backup = await createCatalogPrimaryBackupAndExport(db, {
      outputDir: tempDir,
      batchId: "cli-resume-sqlite-batch",
    });
    assert.equal(backup.ok, true, backup.errors.join("; "));

    const a1 = makeKitsuAnimeResource({
      id: "601",
      canonicalTitle: "CLI Confirmado",
      abbreviated: ["CLI RESUME ALIAS"],
      malId: 6001,
      anilistId: 6001,
      genres: ["Action"],
    });
    const a2 = makeKitsuAnimeResource({
      id: "602",
      canonicalTitle: "CLI Reprocessado",
      abbreviated: ["CLI RETRY ALIAS"],
      malId: 6002,
    });
    const a3 = makeKitsuAnimeResource({
      id: "603",
      canonicalTitle: "CLI Página Seguinte",
      malId: 6003,
    });
    const page2Url =
      "https://kitsu.io/api/edge/anime?sort=id&page[limit]=20&page[offset]=20&include=categories,genres,mappings";

    // Falha apenas na gravação de kitsu-602; kitsu-601 deve ficar confirmado no SQLite.
    let fail602 = true;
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
                      fail602 &&
                      typeof stmt === "object" &&
                      Array.isArray(stmt.args) &&
                      stmt.args[0] === "kitsu-602"
                    ) {
                      fail602 = false;
                      throw new Error("falha simulada na gravação local de kitsu-602");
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

    const cliArgs = [
      "--execute",
      "--confirm",
      "--min-delay-ms=0",
      "--max-retries=0",
      "--base-backoff-ms=1",
      "--timeout-ms=1000",
      "--checkpoint=" + checkpointFile,
      "--backup-manifest=" + backup.manifestPath,
    ];

    // Primeira chamada atravessa o parser/handler CLI comum e salva checkpoint após cada confirmação.
    process.exitCode = 0;
    const firstReport = await runStage1CliForTest(cliArgs, {
      catalogClient: flakyDb,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 1, recoveredFailures: 1, unrecoveredFailures: 1 }),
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
          throw new Error("interrupção simulada antes da página seguinte");
        },
        fetchAnimeById: async () => ({ item: null, included: [] }),
      } as unknown as KitsuApiClient,
      onLog: () => {},
    });

    assert.equal(firstReport.completed, false);
    assert.equal(firstReport.ok, false);
    assert.equal(firstReport.mutationsExecuted > 0, true);
    assert.equal(firstReport.persistedAnimeIdsCount, 1);

    const interruptedCheckpoint = JSON.parse(readFileSync(checkpointFile, "utf8")) as KitsuStage1Checkpoint;
    assert.equal(interruptedCheckpoint.mode, "EXECUTE");
    assert.equal(interruptedCheckpoint.partial, true);
    assert.equal(interruptedCheckpoint.completed, false);
    assert.deepEqual(interruptedCheckpoint.persistedAnimeIds, ["kitsu-601"]);
    assert.equal(interruptedCheckpoint.failedAnimes.some((entry) => entry.kitsuId === 602), true);
    assert.equal(interruptedCheckpoint.nextPageUrl, page2Url);
    writeFileSync(verificationCheckpointFile, JSON.stringify(interruptedCheckpoint, null, 2), "utf8");

    // Segunda chamada usa --resume real: o JSON é carregado pelo handler CLI; só kitsu-601
    // é confirmado no banco e pulado. kitsu-602 é reprocessado e kitsu-603 entra na página seguinte.
    const retriedIds: number[] = [];
    const resumeArgs = [...cliArgs, "--resume"];
    process.exitCode = 0;
    const resumeReport = await runStage1CliForTest(resumeArgs, {
      catalogClient: db,
      kitsuClient: {
        getStats: () => ({ pagesFetched: 2, recoveredFailures: 0, unrecoveredFailures: 0 }),
        fetchAnimeById: async (id: number) => {
          retriedIds.push(id);
          if (id === 602) return { item: a2.item as never, included: a2.included as never };
          return { item: null, included: [] };
        },
        fetchAnimePage: async (url?: string) => {
          assert.equal(url, page2Url);
          return {
            items: [a1.item, a3.item] as never,
            included: [...a1.included, ...a3.included] as never,
            nextUrl: null,
            totalCount: 3,
            incompleteResponse: false,
          };
        },
      } as unknown as KitsuApiClient,
      onLog: () => {},
    });

    assert.deepEqual(retriedIds, [602]);
    assert.equal(resumeReport.retriedFromCheckpoint, 1);
    assert.equal(resumeReport.animesSkippedFromCheckpoint, 1);
    assert.equal(resumeReport.completed, true);
    assert.equal(resumeReport.ok, true, resumeReport.blockingIssues.join("; "));
    assert.equal(resumeReport.actualDbCounts?.catalog_anime, 3);
    assert.equal(resumeReport.fts5IntegrityAfter?.ok, true);

    const finalRows = await db.execute("SELECT \"id\", \"kitsuId\" FROM \"catalog_anime\" ORDER BY \"id\"");
    assert.deepEqual(
      finalRows.rows.map((row) => String((row as Record<string, unknown>).id)),
      ["kitsu-601", "kitsu-602", "kitsu-603"],
    );
    assert.equal(finalRows.rows.length, 3, "retomada não pode duplicar registros");

    const aliasCount = await db.execute("SELECT COUNT(*) AS \"count\" FROM \"anime_alias\"");
    const idAliasCount = await db.execute("SELECT COUNT(*) AS \"count\" FROM \"catalog_anime_id_alias\"");
    assert.equal(Number((aliasCount.rows[0] as Record<string, unknown>).count) > 0, true);
    assert.equal(Number((idAliasCount.rows[0] as Record<string, unknown>).count) > 0, true);

    const finalCheckpoint = JSON.parse(readFileSync(checkpointFile, "utf8")) as KitsuStage1Checkpoint;
    assert.equal(finalCheckpoint.completed, true);
    assert.equal(finalCheckpoint.partial, false);
    assert.deepEqual([...finalCheckpoint.persistedAnimeIds].sort(), [
      "kitsu-601",
      "kitsu-602",
      "kitsu-603",
    ]);

    // Uma falha de SELECT durante a confirmação dos IDs persistidos falha fechada.
    let verificationApiCalls = 0;
    const unreadableVerificationDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "execute") {
          return async (stmt: { sql: string; args?: unknown[] } | string) => {
            const sql = typeof stmt === "string" ? stmt : stmt.sql;
            if (sql.includes('SELECT "id", "kitsuId" FROM "catalog_anime"')) {
              throw new Error("falha isolada na leitura de verificação");
            }
            return (target.execute as (...a: unknown[]) => Promise<unknown>).call(target, stmt);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Client;

    await assert.rejects(
      () =>
        runStage1CliForTest(
          [
            "--execute",
            "--confirm",
            "--resume",
            "--min-delay-ms=0",
            "--checkpoint=" + verificationCheckpointFile,
            "--backup-manifest=" + backup.manifestPath,
          ],
          {
            catalogClient: unreadableVerificationDb,
            kitsuClient: {
              getStats: () => ({ pagesFetched: 0, recoveredFailures: 0, unrecoveredFailures: 0 }),
              fetchAnimePage: async () => {
                verificationApiCalls += 1;
                return { items: [], included: [], nextUrl: null, totalCount: 0, incompleteResponse: false };
              },
              fetchAnimeById: async () => {
                verificationApiCalls += 1;
                return { item: null, included: [] };
              },
            } as unknown as KitsuApiClient,
            onLog: () => {},
          },
        ),
      /falha isolada na leitura de verificação/,
    );
    assert.equal(verificationApiCalls, 0);

    // Checkpoint estruturalmente adulterado é recusado antes de iniciar o trabalho.
    const malformed = { ...interruptedCheckpoint, targetDb: "hikari-episodes" };
    writeFileSync(malformedCheckpointFile, JSON.stringify(malformed, null, 2), "utf8");
    await assert.rejects(
      () =>
        runStage1CliForTest(
          [
            "--execute",
            "--confirm",
            "--resume",
            "--checkpoint=" + malformedCheckpointFile,
            "--backup-manifest=" + backup.manifestPath,
          ],
          {
            catalogClient: db,
            kitsuClient: {
              getStats: () => ({ pagesFetched: 0, recoveredFailures: 0, unrecoveredFailures: 0 }),
              fetchAnimePage: async () => ({ items: [], included: [], nextUrl: null, totalCount: 0, incompleteResponse: false }),
              fetchAnimeById: async () => ({ item: null, included: [] }),
            } as unknown as KitsuApiClient,
            onLog: () => {},
          },
        ),
      /Checkpoint inválido/,
    );

    // Sem manifesto verificável, a CLI deve bloquear antes de qualquer operação no SQLite.
    await assert.rejects(
      () =>
        runStage1CliForTest(
          ["--execute", "--confirm", "--checkpoint=" + checkpointFile],
          {
            catalogClient: db,
            kitsuClient: {
              getStats: () => ({ pagesFetched: 0, recoveredFailures: 0, unrecoveredFailures: 0 }),
              fetchAnimePage: async () => ({ items: [], included: [], nextUrl: null, totalCount: 0, incompleteResponse: false }),
              fetchAnimeById: async () => ({ item: null, included: [] }),
            } as unknown as KitsuApiClient,
            onLog: () => {},
          },
        ),
      /--backup-manifest/,
    );
  } finally {
    process.exitCode = previousExitCode;
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});


test("backup Stage 1 recupera falha transitória de rede e exporta snapshot em blocos", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "hikari-catalog-backup-retry-test-"));
  const db = await createHikariCatalogTestDb();
  let injectedFailure = false;
  let snapshotAttempts = 0;
  try {
    await db.execute({
      sql: `INSERT INTO "catalog_anime" ("id", "title", "kitsuId") VALUES (?, ?, ?)`,
      args: ["retry-test-anime", "Anime de teste", 987654],
    });

    const flakyClient = new Proxy(db, {
      get(target, property) {
        if (property === "execute") {
          return async (statement: Parameters<Client["execute"]>[0]) => {
            const sql = typeof statement === "string" ? statement : statement.sql;
            if (sql.includes('ORDER BY rowid')) {
              snapshotAttempts += 1;
              if (!injectedFailure) {
                injectedFailure = true;
                throw new TypeError("fetch failed");
              }
            }
            return target.execute(statement);
          };
        }
        // Reconnect on a libsql :memory: test database would create a fresh,
        // empty database; production clients reconnect to the same remote DB.
        if (property === "reconnect") {
          return async () => {};
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Client;

    const backup = await createCatalogPrimaryBackupAndExport(flakyClient, {
      outputDir: tempDir,
      batchId: "retry-test-batch",
    });

    assert.equal(backup.ok, true, backup.errors.join("; "));
    assert.equal(injectedFailure, true);
    assert.equal(snapshotAttempts, 2);
    assert.equal(backup.manifest.exclusiveSummary.totalCatalogAnimeRows, 1);
  } finally {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
});
