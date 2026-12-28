import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { once } from "node:events";
import { DEFAULT_KITSU_BASE_URL, KitsuApiClient, KITSU_MAX_PAGE_LIMIT } from "../src/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "../src/lib/kitsu-import/mapper";
import type { KitsuAnimeAttributes, KitsuResource } from "../src/lib/kitsu-import/types";

export interface KitsuAnimePage {
  items: KitsuResource<KitsuAnimeAttributes>[];
  included: KitsuResource[];
  nextUrl: string | null;
  totalCount: number | null;
  incompleteResponse: boolean;
}

export interface KitsuExportClient {
  fetchAnimePage(pathOrUrl?: string): Promise<KitsuAnimePage>;
  getStats(): { pagesFetched: number; recoveredFailures: number; unrecoveredFailures: number };
}

export interface KitsuCatalogExportOptions {
  client?: KitsuExportClient;
  outputDir?: string;
  maxPages?: number;
  now?: () => Date;
}

export interface KitsuCatalogExportManifest {
  version: 1;
  source: "https://kitsu.io/api/edge";
  generatedAt: string;
  pagesFetched: number;
  animeRecords: number;
  uniqueKitsuIds: number;
  duplicateRecords: number;
  failedRequests: number;
  recoveredFailures: number;
  unrecoveredFailures: number;
  expectedAnimeCount: number | null;
  paginationComplete: true;
  dataFile: string;
  sha256: string;
}

const DEFAULT_OUTPUT_DIR = "artifacts/kitsu-catalog-export";
const INITIAL_PATH = `/anime?sort=id&page[limit]=${KITSU_MAX_PAGE_LIMIT}&page[offset]=0&include=categories,genres,mappings`;

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function positiveKitsuId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`ID Kitsu inválido: ${JSON.stringify(raw)}`);
  }
  return id;
}

async function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  if (!stream.write(chunk)) await once(stream, "drain");
}

export async function exportKitsuCatalog(options: KitsuCatalogExportOptions = {}): Promise<KitsuCatalogExportManifest> {
  const client = options.client ?? new KitsuApiClient();
  const outputDir = resolve(options.outputDir ?? DEFAULT_OUTPUT_DIR);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 10_000));
  const now = options.now ?? (() => new Date());
  const dataFile = "catalog-anime.jsonl";
  const manifestFile = "manifest.json";
  const dataPath = resolve(outputDir, dataFile);
  const manifestPath = resolve(outputDir, manifestFile);
  const dataTemp = `${dataPath}.tmp`;
  const manifestTemp = `${manifestPath}.tmp`;
  await mkdir(dirname(dataPath), { recursive: true });

  const stream = createWriteStream(dataTemp, { encoding: "utf8", flags: "w" });
  const hash = createHash("sha256");
  const seen = new Map<number, string>();
  const visited = new Set<string>();
  let nextUrl: string | undefined = `${DEFAULT_KITSU_BASE_URL}${INITIAL_PATH}`;
  let expectedAnimeCount: number | null = null;
  let pagesFetched = 0;
  let fetchedRecords = 0;
  let duplicateRecords = 0;
  let failedRequests = 0;
  let closed = false;

  try {
    while (nextUrl) {
      if (pagesFetched >= maxPages) throw new Error(`Limite de páginas atingido (${maxPages}); exportação incompleta.`);
      if (visited.has(nextUrl)) throw new Error(`Ciclo detectado na paginação Kitsu: ${nextUrl}`);
      visited.add(nextUrl);

      const page = await client.fetchAnimePage(nextUrl);
      pagesFetched += 1;
      if (page.incompleteResponse) throw new Error(`Resposta incompleta na página ${pagesFetched}.`);
      if (page.totalCount !== null) {
        if (expectedAnimeCount !== null && expectedAnimeCount !== page.totalCount) {
          throw new Error(`meta.count mudou durante a coleta (${expectedAnimeCount} → ${page.totalCount}).`);
        }
        expectedAnimeCount = page.totalCount;
      }

      for (const anime of page.items) {
        fetchedRecords += 1;
        if (!anime || anime.type !== "anime" || typeof anime.id !== "string") {
          throw new Error(`Registro de anime inválido na página ${pagesFetched}.`);
        }
        const kitsuId = positiveKitsuId(anime.id);
        const bundle = mapKitsuAnimeBundle({ anime, animeIncluded: page.included });
        const record = {
          anime: bundle.anime,
          aliases: bundle.aliases,
          idAliases: bundle.idAliases,
          coverage: bundle.coverage,
          warnings: bundle.warnings,
        };
        const serializedRecord = stableJson(record);
        const previous = seen.get(kitsuId);
        if (previous !== undefined) {
          if (previous !== serializedRecord) {
            throw new Error(`Registro duplicado conflitante para Kitsu ID ${kitsuId}.`);
          }
          duplicateRecords += 1;
          continue;
        }
        seen.set(kitsuId, serializedRecord);
        const line = `${JSON.stringify(record)}\n`;
        await writeChunk(stream, line);
        hash.update(line);
      }
      nextUrl = page.nextUrl ?? undefined;
    }

    if (expectedAnimeCount !== null && seen.size !== expectedAnimeCount) {
      throw new Error(`Coleta incompleta: Kitsu informou ${expectedAnimeCount} animes, mas foram coletados ${seen.size} IDs únicos (${fetchedRecords} registros recebidos).`);
    }
    if (seen.size === 0) throw new Error("Kitsu não retornou nenhum anime; exportação bloqueada.");

    stream.end();
    await once(stream, "close");
    closed = true;

    const stats = client.getStats();
    failedRequests = stats.unrecoveredFailures;
    const manifest: KitsuCatalogExportManifest = {
      version: 1,
      source: "https://kitsu.io/api/edge",
      generatedAt: now().toISOString(),
      pagesFetched,
      animeRecords: seen.size,
      uniqueKitsuIds: seen.size,
      duplicateRecords,
      failedRequests,
      recoveredFailures: stats.recoveredFailures,
      unrecoveredFailures: stats.unrecoveredFailures,
      expectedAnimeCount,
      paginationComplete: true,
      dataFile,
      sha256: hash.digest("hex"),
    };

    await writeFile(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(dataTemp, dataPath);
    await rename(manifestTemp, manifestPath);
    return manifest;
  } catch (error) {
    if (!closed) {
      stream.destroy();
      await rm(dataTemp, { force: true }).catch(() => undefined);
    }
    await rm(manifestTemp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const outputDir = readArg("output-dir") ?? DEFAULT_OUTPUT_DIR;
  const maxPages = Number(readArg("max-pages") ?? process.env.KITSU_EXPORT_MAX_PAGES ?? 10_000);
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error("--max-pages deve ser um inteiro positivo.");
  }
  exportKitsuCatalog({ outputDir, maxPages })
    .then((manifest) => {
      process.stdout.write(`Exportação Kitsu concluída: ${manifest.animeRecords} animes, ${manifest.pagesFetched} páginas.\nManifesto: ${resolve(outputDir, "manifest.json")}\nSHA-256: ${manifest.sha256}\n`);
    })
    .catch((error) => {
      process.stderr.write(`Exportação Kitsu bloqueada: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
