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
  EpisodeRecord,
  EpisodeSeasonRecord,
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
  animeIds?: string[];
}

export interface KitsuEpisodesExportManifest {
  version: 2;
  source: "https://kitsu.io/api/edge";
  generatedAt: string;
  animeRecords: number;
  animePagesFetched: number;
  animeListRetries: number;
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
  paginationComplete: boolean;
  exportComplete: boolean;
  processedAnimeIds: string[];
  failedAnime: Array<{ animeId: string; animeTitle: string | null; error: string }>;
}


interface SeasonAwareEpisodeMapping {
  seasons: EpisodeSeasonRecord[];
  episodes: EpisodeRecord[];
  missingAirdates: number;
  missingSynopses: number;
  warnings: number;
}

function mapEpisodesBySeason(
  kitsuId: number,
  animeId: string,
  resources: KitsuResource<KitsuEpisodeAttributes>[],
): SeasonAwareEpisodeMapping {
  interface Candidate {
    resource: KitsuResource<KitsuEpisodeAttributes>;
    seasonNumber: number;
    number: number;
    relativeNumber: number | null;
    title: string | null;
    synopsis: string | null;
    airdate: string | null;
    duration: string | null;
  }

  const candidates: Candidate[] = [];
  const uniqueResources: KitsuResource<KitsuEpisodeAttributes>[] = [];
  const resourcesById = new Map<string, string>();
  const seasonNumbers = new Set<number>();
  let missingAirdates = 0;
  let missingSynopses = 0;
  let warnings = 0;

  // Deduplicate identical Kitsu resources before normalized episode-number
  // collision checks. Reusing an ID with different content remains an error.
  for (const resource of resources) {
    if (!resource || resource.type !== "episodes" || typeof resource.id !== "string" || !resource.id.trim()) {
      throw new Error(`Recurso de episódio inválido para anime Kitsu ${kitsuId}.`);
    }
    const serialized = stableJson(resource);
    const previous = resourcesById.get(resource.id);
    if (previous !== undefined) {
      if (previous !== serialized) {
        throw new Error(`Registro duplicado conflitante em kitsu-episodes: ${kitsuId}::${resource.id}.`);
      }
      continue;
    }
    resourcesById.set(resource.id, serialized);
    uniqueResources.push(resource);
  }

  for (const resource of uniqueResources) {
    if (!resource || resource.type !== "episodes" || typeof resource.id !== "string" || !resource.id.trim()) {
      throw new Error(`Recurso de episódio inválido para anime Kitsu ${kitsuId}.`);
    }
    const attrs = resource.attributes ?? {};
    // Keep Kitsu's primary episode number. relativeNumber is used only below
    // when it is needed to resolve an actual duplicate primary-number slot.
    const number = Number(attrs.number ?? attrs.relativeNumber);
    if (!Number.isSafeInteger(number) || number <= 0) {
      warnings += 1;
      continue;
    }

    const rawSeason = attrs.seasonNumber;
    // The Hikari catalog currently represents seasonNumber 0 as season 1.
    // Keep the raw resource unchanged in kitsu-episodes.jsonl for traceability.
    const seasonNumber = rawSeason === null || rawSeason === undefined || rawSeason === 0
      ? 1
      : Number(rawSeason);
    if (!Number.isSafeInteger(seasonNumber) || seasonNumber <= 0) {
      // Keep the original resource in kitsu-episodes.jsonl; omit only the
      // normalized row because the Hikari season schema requires a positive integer.
      warnings += 1;
      continue;
    }

    const rawTitle = [attrs.canonicalTitle, attrs.titles?.en_us, attrs.titles?.en_jp, attrs.titles?.ja_jp]
      .find((value) => typeof value === "string" && value.trim());
    const title = typeof rawTitle === "string" ? rawTitle.trim() : null;
    const synopsisRaw = attrs.synopsis || attrs.description || "";
    const synopsis = typeof synopsisRaw === "string"
      ? synopsisRaw.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/\r\n/g, "\n").trim() || null
      : null;
    const airdate = typeof attrs.airdate === "string" && attrs.airdate.trim() ? attrs.airdate.trim() : null;
    const duration = typeof attrs.length === "number" && Number.isFinite(attrs.length) && attrs.length > 0
      ? `${Math.round(attrs.length)} min`
      : null;
    if (!airdate) missingAirdates += 1;
    if (!synopsis) missingSynopses += 1;

    candidates.push({
      resource,
      seasonNumber,
      number,
      relativeNumber: Number.isSafeInteger(Number(attrs.relativeNumber)) && Number(attrs.relativeNumber) > 0
        ? Number(attrs.relativeNumber)
        : null,
      title,
      synopsis,
      airdate,
      duration,
    });
  }

  const primaryGroups = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.seasonNumber}::${candidate.number}`;
    const group = primaryGroups.get(key) ?? [];
    group.push(candidate);
    primaryGroups.set(key, group);
  }

  // Resolve relativeNumber only for duplicate primary-number groups. This
  // preserves number=6 when relativeNumber=1, while fixing the known Kitsu
  // case where two resources both have number=39 but relativeNumber=38/39.
  for (const group of primaryGroups.values()) {
    if (group.length < 2) continue;
    const relativeNumbers = group.map((candidate) => candidate.relativeNumber);
    const canResolve = relativeNumbers.every((value): value is number => value !== null) &&
      new Set(relativeNumbers).size === group.length &&
      candidates.every((candidate) =>
        group.includes(candidate) ||
        candidate.seasonNumber !== group[0]!.seasonNumber ||
        !relativeNumbers.includes(candidate.number),
      );
    if (!canResolve) {
      // Preserve every conflicting record with its original primary number.
      // The raw Kitsu resources remain available for later manual review.
      warnings += group.length;
      continue;
    }
    group.forEach((candidate) => {
      candidate.number = candidate.relativeNumber!;
    });
  }

  const episodesByKey = new Map<string, EpisodeRecord>();
  for (const candidate of candidates) {
    const key = candidate.resource.id;
    const record: EpisodeRecord = {
      id: `kitsu-ep-${kitsuId}-${candidate.resource.id}`,
      animeId,
      seasonNumber: candidate.seasonNumber,
      number: candidate.number,
      title: candidate.title,
      duration: candidate.duration,
      synopsis: candidate.synopsis,
      published: 1,
      publishedAt: candidate.airdate,
    };
    if (!episodesByKey.has(key)) {
      episodesByKey.set(key, record);
    }
    seasonNumbers.add(candidate.seasonNumber);
  }

  const sortedSeasons = Array.from(seasonNumbers).sort((a, b) => a - b);
  return {
    seasons: sortedSeasons.map((number) => ({
      animeId,
      number,
      title: `Temporada ${number}`,
      position: number - 1,
    })),
    episodes: Array.from(episodesByKey.values()).sort(
      (a, b) => a.seasonNumber - b.seasonNumber || a.number - b.number,
    ),
    missingAirdates: missingAirdates,
    missingSynopses: missingSynopses,
    warnings,
  };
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

interface AnimeSnapshotEntry {
  anime: KitsuResource<KitsuAnimeAttributes>;
  included: KitsuResource[];
}

interface AnimeSnapshot {
  entries: AnimeSnapshotEntry[];
  pagesFetched: number;
  expectedCount: number | null;
  retries: number;
}

async function fetchStableAnimeSnapshot(client: KitsuEpisodesClient, maxPages: number): Promise<AnimeSnapshot> {
  const maxAttempts = 3;
  let totalPagesFetched = 0;
  let lastInstability = "catálogo instável";

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let nextUrl: string | undefined = `${DEFAULT_KITSU_BASE_URL}${INITIAL_PATH}`;
    const visited = new Set<string>();
    const ids = new Set<string>();
    const entries: AnimeSnapshotEntry[] = [];
    let expectedCount: number | null = null;
    let pagesFetched = 0;
    let instability: string | null = null;

    while (nextUrl) {
      if (pagesFetched >= maxPages) throw new Error(`Limite de páginas da listagem atingido (${maxPages}); exportação incompleta.`);
      if (visited.has(nextUrl)) throw new Error(`Ciclo detectado na paginação Kitsu: ${nextUrl}`);
      visited.add(nextUrl);
      const page = await client.fetchAnimePage(nextUrl);
      pagesFetched += 1;
      totalPagesFetched += 1;
      if (page.incompleteResponse) throw new Error(`Resposta incompleta na página de animes ${pagesFetched}.`);
      if (page.totalCount !== null) {
        if (expectedCount !== null && expectedCount !== page.totalCount) {
          instability = `meta.count mudou durante a coleta (${expectedCount} → ${page.totalCount})`;
          break;
        }
        expectedCount = page.totalCount;
      }
      for (const anime of page.items) {
        if (!anime || anime.type !== "anime" || typeof anime.id !== "string") {
          throw new Error(`Registro de anime inválido na página ${pagesFetched}.`);
        }
        positiveKitsuId(anime.id);
        if (ids.has(anime.id)) {
          instability = `ID de anime repetido durante a paginação: ${anime.id}`;
          break;
        }
        ids.add(anime.id);
        entries.push({ anime, included: page.included });
      }
      if (instability) break;
      nextUrl = page.nextUrl ?? undefined;
    }

    if (!instability && expectedCount !== null && entries.length !== expectedCount) {
      instability = `Kitsu informou ${expectedCount} animes, mas a listagem retornou ${entries.length}`;
    }
    if (!instability) return { entries, pagesFetched: totalPagesFetched, expectedCount, retries: attempt - 1 };
    lastInstability = instability;
  }
  throw new Error(`Listagem de animes instável após ${maxAttempts} tentativas; exportação bloqueada. Última divergência: ${lastInstability}.`);
}

async function writeChunk(stream: ReturnType<typeof createWriteStream>, chunk: string): Promise<void> {
  await new Promise<void>((resolveWrite, rejectWrite) => {
    stream.write(chunk, (error) => error ? rejectWrite(error) : resolveWrite());
  });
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
  const checkpointPath = resolve(outputDir, "checkpoint.json");
  const checkpointTemp = `${checkpointPath}.tmp`;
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

  let animePagesFetched = 0;
  let animeListRetries = 0;
  let expectedAnimeCount: number | null = null;
  let episodePagesFetched = 0;
  let animeRecords = 0;
  let warningCount = 0;
  const processedAnimeIds: string[] = [];
  const failedAnime: KitsuEpisodesExportManifest["failedAnime"] = [];
  let missingEpisodeAirdates = 0;
  let missingEpisodeSynopses = 0;
  let closed = false;
  let hasCheckpoint = false;
  let allAnimeIds: string[] = [];

  const writeCheckpoint = async () => {
    const stats = client.getStats();
    const checkpoint = {
      version: 1,
      generatedAt: now().toISOString(),
      allAnimeIds,
      processedAnimeIds,
      failedAnime,
      animeRecords,
      animePagesFetched,
      animeListRetries,
      expectedAnimeCount,
      episodePagesFetched,
      counts,
      duplicates,
      warningCount,
      missingEpisodeAirdates,
      missingEpisodeSynopses,
      recoveredFailures: stats.recoveredFailures,
      unrecoveredFailures: stats.unrecoveredFailures,
    };
    await writeFile(checkpointTemp, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
    await rename(checkpointTemp, checkpointPath);
    hasCheckpoint = true;
  };

  const emit = async (file: FileName, key: string, record: object) => {
    if (!key.trim() || key === "undefined" || key === "null") {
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
    const snapshot = await fetchStableAnimeSnapshot(client, maxPages);
    animePagesFetched = snapshot.pagesFetched;
    animeListRetries = snapshot.retries;
    expectedAnimeCount = snapshot.expectedCount;
    if (snapshot.entries.length === 0) throw new Error("Kitsu não retornou animes; exportação bloqueada.");

    allAnimeIds = snapshot.entries.map(({ anime }) => anime.id);
    const requestedIds = options.animeIds ? new Set(options.animeIds) : null;
    const selectedEntries = requestedIds
      ? snapshot.entries.filter(({ anime }) => requestedIds.has(anime.id))
      : snapshot.entries;
    if (requestedIds && selectedEntries.length !== requestedIds.size) {
      const found = new Set(selectedEntries.map(({ anime }) => anime.id));
      const missing = [...requestedIds].filter((id) => !found.has(id));
      throw new Error(`IDs de anime ausentes no snapshot Kitsu: ${missing.join(", ")}.`);
    }

    await writeCheckpoint();
    for (let index = 0; index < selectedEntries.length; index += 1) {
      const { anime, included } = selectedEntries[index]!;
      const kitsuId = positiveKitsuId(anime.id);
      try {
        const result = await client.fetchAnimeEpisodes(kitsuId);
        episodePagesFetched += result.pagesFetched;
        if (
          result.incompleteResponse ||
          result.truncated ||
          result.maxPagesReachedWithoutEndConfirmation ||
          result.nextUrl
        ) {
          throw new Error(
            `Coleta incompleta de episódios (páginas=${result.pagesFetched}, truncada=${result.truncated}, respostaIncompleta=${result.incompleteResponse}).`,
          );
        }

        const bundle = mapKitsuAnimeBundle({
          anime,
          animeIncluded: included,
          episodesData: [],
        });

        // Preserve raw Kitsu resources before normalization can reject an anomaly.
        const rawFingerprints = new Map<string, Map<string, string>>();
        for (const episode of result.episodes) {
          if (!episode || episode.type !== "episodes" || typeof episode.id !== "string") {
            throw new Error(`Recurso de episódio inválido para anime Kitsu ${kitsuId}.`);
          }
          const fingerprint = stableJson(episode);
          const variants = rawFingerprints.get(episode.id) ?? new Map<string, string>();
          let rawKey = variants.get(fingerprint);
          if (!rawKey) {
            rawKey = variants.size === 0
              ? `${kitsuId}::${episode.id}`
              : `${kitsuId}::${episode.id}::conflict-${createHash("sha256").update(fingerprint).digest("hex").slice(0, 12)}`;
            variants.set(fingerprint, rawKey);
            rawFingerprints.set(episode.id, variants);
          }
          await emit("kitsu-episodes", rawKey, {
            animeId: bundle.anime.id,
            kitsuEpisodeId: episode.id,
            recordKey: rawKey,
            resource: episode,
          });
        }

        const seasonAware = mapEpisodesBySeason(kitsuId, bundle.anime.id, result.episodes);
        warningCount += bundle.warnings.length + seasonAware.warnings;
        missingEpisodeAirdates += seasonAware.missingAirdates;
        missingEpisodeSynopses += seasonAware.missingSynopses;
        for (const season of seasonAware.seasons) {
          await emit("seasons", `${season.animeId}::${season.number}`, season);
        }
        for (const episode of seasonAware.episodes) {
          await emit("episodes", episode.id, episode);
        }
        animeRecords += 1;
        processedAnimeIds.push(anime.id);
      } catch (error) {
        failedAnime.push({
          animeId: anime.id,
          animeTitle: anime.attributes?.canonicalTitle ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        warningCount += 1;
        process.stderr.write(`Falha isolada no anime Kitsu ${anime.id}; será possível retomar apenas este anime. ${failedAnime.at(-1)!.error}\n`);
      }
      if ((index + 1) % 25 === 0 || index + 1 === selectedEntries.length) {
        await writeCheckpoint();
        process.stdout.write(`Progresso: ${index + 1}/${selectedEntries.length} animes selecionados; ${animeRecords} concluídos; ${failedAnime.length} pendentes.\n`);
      }
    }

    if (animeRecords === 0 && failedAnime.length === 0) {
      throw new Error("Kitsu não retornou animes; exportação bloqueada.");
    }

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
      version: 2,
      source: "https://kitsu.io/api/edge",
      generatedAt: now().toISOString(),
      animeRecords,
      animePagesFetched,
      animeListRetries,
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
      paginationComplete: failedAnime.length === 0 &&
        (!requestedIds && expectedAnimeCount !== null ? animeRecords === expectedAnimeCount : !requestedIds),
      exportComplete: !requestedIds && failedAnime.length === 0 &&
        processedAnimeIds.length === selectedEntries.length &&
        (expectedAnimeCount === null || animeRecords === expectedAnimeCount),
      processedAnimeIds,
      failedAnime,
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
    if (!hasCheckpoint) {
      for (const tempPath of tempPaths.values()) {
        await rm(tempPath, { force: true }).catch(() => undefined);
      }
    }
    await rm(manifestTemp, { force: true }).catch(() => undefined);
    await rm(checkpointTemp, { force: true }).catch(() => undefined);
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
