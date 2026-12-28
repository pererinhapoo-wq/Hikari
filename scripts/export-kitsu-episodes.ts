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
  KitsuEpisodeAttributes,
  KitsuResource,
} from "../src/lib/kitsu-import/types";

const DEFAULT_OUTPUT_DIR = "artifacts/kitsu-episodes-export";
const INITIAL_PATH = `/anime?sort=id&page[limit]=${KITSU_MAX_PAGE_LIMIT}&page[offset]=0&include=categories,genres,mappings`;
const FILES = ["seasons", "episodes", "kitsu-episodes"] as const;
type FileName = (typeof FILES)[number];

export interface KitsuEpisodesAnimePage {
  items: KitsuResource<KitsuAnimeAttributes>[];
  included: KitsuResource[];
  nextUrl: string | null;
  totalCount: number | null;
  incompleteResponse: boolean;
}

export interface KitsuEpisodesClient {
  fetchAnimePage(pathOrUrl?: string): Promise<KitsuEpisodesAnimePage>;
  fetchAnimeEpisodes(id: number): ReturnType<KitsuApiClient["fetchAnimeEpisodes"]>;
  getStats(): { pagesFetched: number; recoveredFailures: number; unrecoveredFailures: number };
}

export interface KitsuEpisodesExportOptions {
  client?: KitsuEpisodesClient;
  outputDir?: string;
  maxPages?: number;
  now?: () => Date;
}

export interface KitsuEpisodesExportManifest {
  version: 1;
  source: "https://kitsu.io/api/edge";
  generatedAt: string;
  animeRecords: number;
  animePagesFetched: number;
  episodePagesFetched: number;
  pagesFetched: number;
  expectedAnimeCount: number | null;
  duplicateRecords: Record<FileName, number>;
  records: Record<FileName, number>;
  files: Record<FileName, { file: string; sha256: string }>;
  missingEpisodeAirdates: number;
  missingEpisodeSynopses: number;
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

async function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  if (!stream.write(chunk)) await once(stream, "drain");
}

export async function exportKitsuEpisodes(
  options: KitsuEpisodesExportOptions = {},
): Promise<KitsuEpisodesExportManifest> {
  const client = options.client ?? new KitsuApiClient();
  const outputDir = resolve(options.outputDir ?? DEFAULT_OUTPUT_DIR);
  const maxPages = Math.max(1, Math.floor(options.maxPages ?? 10_000));
  const now = options.now ?? (() => new Date());
  const manifestPath = resolve(outputDir, "manifest.json");
  const manifestTemp = `${manifestPath}.tmp`;
  await mkdir(dirname(manifestPath), { recursive: true });

  const streams = new Map<FileName, ReturnType<typeof createWriteStream>>();
  const hashes = new Map<FileName, ReturnType<typeof createHash>>();
  const seen = new Map<FileName, Map<string, string>>();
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
    seen.set(file, new Map());
    counts[file] = 0;
    duplicates[file] = 0;
  }

  let nextUrl: string | undefined = `${DEFAULT_KITSU_BASE_URL}${INITIAL_PATH}`;
  const visited = new Set<string>();
  let animePagesFetched = 0;
  let episodePagesFetched = 0;
  let animeRecords = 0;
  let expectedAnimeCount: number | null = null;
  let warningCount = 0;
  let missingEpisodeAirdates = 0;
  let missingEpisodeSynopses = 0;
  let closed = false;

  const emit = async (file: FileName, key: string, record: object) => {
    if (!key || key.includes("undefined") || key.includes("null")) {
      throw new Error(`Chave inválida em ${file}.`);
    }
    const serialized = stableJson(record);
    const records = seen.get(file)!;
    const previous = records.get(key);
    if (previous !== undefined) {
      if (previous !== serialized) {
        throw new Error(`Registro duplicado conflitante em ${file}: ${key}.`);
      }
      duplicates[file] += 1;
      return;
    }
    records.set(key, serialized);
    const line = `${JSON.stringify(record)}\n`;
    await writeChunk(streams.get(file)!, line);
    hashes.get(file)!.update(line);
    counts[file] += 1;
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
        const result = await client.fetchAnimeEpisodes(kitsuId);
        episodePagesFetched += result.pagesFetched;
        if (
          result.incompleteResponse ||
          result.truncated ||
          result.maxPagesReachedWithoutEndConfirmation ||
          result.nextUrl
        ) {
          throw new Error(
            `Coleta incompleta de episódios para anime Kitsu ${kitsuId} (páginas=${result.pagesFetched}, truncada=${result.truncated}, respostaIncompleta=${result.incompleteResponse}).`,
          );
        }

        const bundle = mapKitsuAnimeBundle({
          anime,
          animeIncluded: page.included,
          episodesData: result.episodes,
        });
        warningCount += bundle.warnings.length;
        missingEpisodeAirdates += bundle.coverage.missingEpisodeAirdates;
        missingEpisodeSynopses += bundle.coverage.missingEpisodeSynopses;

        for (const season of bundle.seasons) {
          await emit("seasons", `${season.animeId}::${season.number}`, season);
        }
        for (const episode of bundle.episodes) {
          await emit("episodes", episode.id, episode);
        }
        for (const episode of result.episodes) {
          if (!episode || episode.type !== "episodes" || typeof episode.id !== "string") {
            throw new Error(`Recurso de episódio inválido para anime Kitsu ${kitsuId}.`);
          }
          await emit("kitsu-episodes", `${kitsuId}::${episode.id}`, {
            animeId: `kitsu-${kitsuId}`,
            kitsuEpisodeId: episode.id,
            resource: episode,
          });
        }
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
    const files = {} as KitsuEpisodesExportManifest["files"];
    for (const file of FILES) {
      files[file] = {
        file: `${file}.jsonl`,
        sha256: hashes.get(file)!.digest("hex"),
      };
    }
    const manifest: KitsuEpisodesExportManifest = {
      version: 1,
      source: "https://kitsu.io/api/edge",
      generatedAt: now().toISOString(),
      animeRecords,
      animePagesFetched,
      episodePagesFetched,
      pagesFetched: animePagesFetched + episodePagesFetched,
      expectedAnimeCount,
      duplicateRecords: duplicates,
      records: counts,
      files,
      missingEpisodeAirdates,
      missingEpisodeSynopses,
      recoveredFailures: stats.recoveredFailures,
      unrecoveredFailures: stats.unrecoveredFailures,
      warningCount,
      paginationComplete: true,
    };

    for (const file of FILES) await rename(tempPaths.get(file)!, finalPaths.get(file)!);
    await writeFile(manifestTemp, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await rename(manifestTemp, manifestPath);
    return manifest;
  } catch (error) {
    if (!closed) {
      const activeStreams = Array.from(streams.values());
      for (const stream of activeStreams) stream.destroy();
      await Promise.all(activeStreams.map((stream) => finished(stream).catch(() => undefined)));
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
  exportKitsuEpisodes({ outputDir, maxPages })
    .then((manifest) => {
      process.stdout.write(
        `Exportação Kitsu de temporadas e episódios concluída: ${manifest.animeRecords} animes, ${manifest.pagesFetched} páginas, ${Object.values(manifest.records).reduce((sum, count) => sum + count, 0)} registros únicos.\nManifesto: ${resolve(outputDir, "manifest.json")}\n`,
      );
    })
    .catch((error) => {
      process.stderr.write(`Exportação Kitsu de temporadas e episódios bloqueada: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
