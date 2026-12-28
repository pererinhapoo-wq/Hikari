import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { once } from "node:events";
import { finished } from "node:stream/promises";
import {
  DEFAULT_KITSU_BASE_URL,
  KitsuApiClient,
  KITSU_MAX_PAGE_LIMIT,
} from "../src/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "../src/lib/kitsu-import/mapper";
import type {
  KitsuAnimeAttributes,
  KitsuResource,
} from "../src/lib/kitsu-import/types";

const DEFAULT_OUTPUT_DIR = "artifacts/kitsu-entities-export";
const INITIAL_PATH = `/anime?sort=id&page[limit]=${KITSU_MAX_PAGE_LIMIT}&page[offset]=0&include=categories,genres,mappings`;
const FILES = [
  "characters",
  "people",
  "studios",
  "companies",
  "anime-characters",
  "character-voice-actors",
  "anime-staff",
  "anime-studios",
  "anime-companies",
] as const;

type FileName = (typeof FILES)[number];
type ExportRecord = object;

export interface KitsuEntitiesPage {
  items: KitsuResource<KitsuAnimeAttributes>[];
  included: KitsuResource[];
  nextUrl: string | null;
  totalCount: number | null;
  incompleteResponse: boolean;
}

export interface KitsuEntitiesClient {
  fetchAnimePage(pathOrUrl?: string): Promise<KitsuEntitiesPage>;
  fetchAnimeCharacters(id: number): ReturnType<KitsuApiClient["fetchAnimeCharacters"]>;
  fetchAnimeStaff(id: number): ReturnType<KitsuApiClient["fetchAnimeStaff"]>;
  fetchAnimeProductions(id: number): ReturnType<KitsuApiClient["fetchAnimeProductions"]>;
  getStats(): { pagesFetched: number; recoveredFailures: number; unrecoveredFailures: number };
}

export interface KitsuEntitiesExportOptions {
  client?: KitsuEntitiesClient;
  outputDir?: string;
  maxPages?: number;
  now?: () => Date;
}

export interface KitsuEntitiesExportManifest {
  version: 1;
  source: "https://kitsu.io/api/edge";
  generatedAt: string;
  animeRecords: number;
  animePagesFetched: number;
  relationPagesFetched: number;
  pagesFetched: number;
  expectedAnimeCount: number | null;
  duplicateRecords: Record<FileName, number>;
  records: Record<FileName, number>;
  files: Record<FileName, { file: string; sha256: string }>;
  recoveredFailures: number;
  unrecoveredFailures: number;
  warningCount: number;
  paginationComplete: true;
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

function recordKey(file: FileName, record: ExportRecord): string {
  switch (file) {
    case "characters":
    case "people":
    case "studios":
    case "companies":
      return String(record.id ?? "");
    case "anime-characters":
      return `${record.animeId}::${record.characterId}`;
    case "character-voice-actors":
      return `${record.animeId}::${record.characterId}::${record.personId}::${record.language}`;
    case "anime-staff":
      return `${record.animeId}::${record.personId}::${record.role}`;
    case "anime-studios":
      return `${record.animeId}::${record.studioId}`;
    case "anime-companies":
      return `${record.animeId}::${record.companyId}::${record.role}`;
  }
}

export async function exportKitsuEntities(
  options: KitsuEntitiesExportOptions = {},
): Promise<KitsuEntitiesExportManifest> {
  const client = options.client ?? new KitsuApiClient();
  const outputDir = resolve(options.outputDir ?? DEFAULT_OUTPUT_DIR);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 10_000));
  const now = options.now ?? (() => new Date());
  const manifestPath = resolve(outputDir, "manifest.json");
  const manifestTemp = `${manifestPath}.tmp`;
  await mkdir(dirname(manifestPath), { recursive: true });

  const streams = new Map<FileName, ReturnType<typeof createWriteStream>>();
  const hashes = new Map<FileName, ReturnType<typeof createHash>>();
  const seen = new Map<FileName, Set<string>>();
  const counts = {} as Record<FileName, number>;
  const duplicates = {} as Record<FileName, number>;
  const tempPaths = new Map<FileName, string>();
  const finalPaths = new Map<FileName, string>();
  for (const file of FILES) {
    const finalPath = resolve(outputDir, `${file}.jsonl`);
    const tempPath = `${finalPath}.tmp`;
    finalPaths.set(file, finalPath);
    tempPaths.set(file, tempPath);
    streams.set(file, createWriteStream(tempPath, { encoding: "utf8", flags: "w" }));
    hashes.set(file, createHash("sha256"));
    seen.set(file, new Set());
    counts[file] = 0;
    duplicates[file] = 0;
  }

  let nextUrl: string | undefined = `${DEFAULT_KITSU_BASE_URL}${INITIAL_PATH}`;
  const visited = new Set<string>();
  let animePagesFetched = 0;
  let relationPagesFetched = 0;
  let animeRecords = 0;
  let expectedAnimeCount: number | null = null;
  let warningCount = 0;
  let closed = false;

  const emit = async (file: FileName, records: object[]) => {
    for (const record of records) {
      const key = recordKey(file, record);
      if (!key || key === "undefined") {
        throw new Error(`Chave inválida em ${file}.`);
      }
      const keys = seen.get(file)!;
      if (keys.has(key)) {
        duplicates[file] += 1;
        continue;
      }
      keys.add(key);
      const line = `${JSON.stringify(record)}\n`;
      await writeChunk(streams.get(file)!, line);
      hashes.get(file)!.update(line);
      counts[file] += 1;
    }
  };

  try {
    while (nextUrl) {
      if (animePagesFetched >= maxPages) {
        throw new Error(`Limite de páginas da listagem atingido (${maxPages}); exportação incompleta.`);
      }
      if (visited.has(nextUrl)) throw new Error(`Ciclo detectado na paginação Kitsu: ${nextUrl}`);
      visited.add(nextUrl);

      const page = await client.fetchAnimePage(nextUrl);
      animePagesFetched += 1;
      if (page.incompleteResponse) {
        throw new Error(`Resposta incompleta na página de animes ${animePagesFetched}.`);
      }
      if (page.totalCount !== null) {
        if (expectedAnimeCount !== null && expectedAnimeCount !== page.totalCount) {
          throw new Error(`meta.count mudou durante a coleta (${expectedAnimeCount} → ${page.totalCount}).`);
        }
        expectedAnimeCount = page.totalCount;
      }

      for (const anime of page.items) {
        if (!anime || anime.type !== "anime" || typeof anime.id !== "string") {
          throw new Error(`Registro de anime inválido na página ${animePagesFetched}.`);
        }
        const kitsuId = positiveKitsuId(anime.id);
        const [characters, staff, productions] = await Promise.all([
          client.fetchAnimeCharacters(kitsuId),
          client.fetchAnimeStaff(kitsuId),
          client.fetchAnimeProductions(kitsuId),
        ]);
        relationPagesFetched += characters.pagesFetched + staff.pagesFetched + productions.pagesFetched;

        for (const [label, result] of [
          ["characters", characters],
          ["staff", staff],
          ["productions", productions],
        ] as const) {
          if (result.incompleteResponse || result.truncated || result.maxPagesReachedWithoutEndConfirmation || result.nextUrl) {
            throw new Error(
              `Coleta incompleta de ${label} para anime Kitsu ${kitsuId} (páginas=${result.pagesFetched}, truncada=${result.truncated}, respostaIncompleta=${result.incompleteResponse}).`,
            );
          }
        }

        const bundle = mapKitsuAnimeBundle({
          anime,
          animeIncluded: page.included,
          charactersData: characters.data,
          charactersIncluded: characters.included,
          staffData: staff.data,
          staffIncluded: staff.included,
          productionsData: productions.data,
          productionsIncluded: productions.included,
        });
        warningCount += bundle.warnings.length;
        await emit("characters", bundle.characters);
        await emit("people", bundle.people);
        await emit("studios", bundle.studios);
        await emit("companies", bundle.companies);
        await emit("anime-characters", bundle.animeCharacters);
        await emit("character-voice-actors", bundle.voiceActors);
        await emit("anime-staff", bundle.staff);
        await emit("anime-studios", bundle.animeStudios);
        await emit("anime-companies", bundle.animeCompanies);
        animeRecords += 1;
      }

      nextUrl = page.nextUrl ?? undefined;
    }

    if (expectedAnimeCount !== null && animeRecords !== expectedAnimeCount) {
      throw new Error(`Coleta incompleta: Kitsu informou ${expectedAnimeCount} animes, mas foram processados ${animeRecords}.`);
    }
    if (animeRecords === 0) throw new Error("Kitsu não retornou animes; exportação bloqueada.");

    for (const file of FILES) {
      const stream = streams.get(file)!;
      stream.end();
      await once(stream, "close");
    }
    closed = true;

    const stats = client.getStats();
    const files = {} as KitsuEntitiesExportManifest["files"];
    for (const file of FILES) {
      files[file] = {
        file: `${file}.jsonl`,
        sha256: hashes.get(file)!.digest("hex"),
      };
    }
    const manifest: KitsuEntitiesExportManifest = {
      version: 1,
      source: "https://kitsu.io/api/edge",
      generatedAt: now().toISOString(),
      animeRecords,
      animePagesFetched,
      relationPagesFetched,
      pagesFetched: animePagesFetched + relationPagesFetched,
      expectedAnimeCount,
      duplicateRecords: duplicates,
      records: counts,
      files,
      recoveredFailures: stats.recoveredFailures,
      unrecoveredFailures: stats.unrecoveredFailures,
      warningCount,
      paginationComplete: true,
    };

    for (const file of FILES) await rename(tempPaths.get(file)!, finalPaths.get(file)!);
    const manifestTemp = `${manifestPath}.tmp`;
    await writeFile(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(manifestTemp, manifestPath);
    return manifest;
  } catch (error) {
    if (!closed) {
      const activeStreams = Array.from(streams.values());
      for (const stream of activeStreams) stream.destroy();
      // Aguarda o encerramento real dos descritores antes de remover os .tmp.
      await Promise.all(
        activeStreams.map((stream) => finished(stream).catch(() => undefined)),
      );
    }
    for (const tempPath of tempPaths.values()) {
      await rm(tempPath, { force: true }).catch(() => undefined);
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
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
    throw new Error("--max-pages deve ser um inteiro entre 1 e 10000.");
  }
  exportKitsuEntities({ outputDir, maxPages })
    .then((manifest) => {
      process.stdout.write(
        `Exportação de entidades Kitsu concluída: ${manifest.animeRecords} animes processados, ${manifest.pagesFetched} páginas, ${Object.values(manifest.records).reduce((sum, count) => sum + count, 0)} registros únicos.\nManifesto: ${resolve(outputDir, "manifest.json")}\n`,
      );
    })
    .catch((error) => {
      process.stderr.write(
        `Exportação de entidades Kitsu bloqueada: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
