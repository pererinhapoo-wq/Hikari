import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { exportKitsuEpisodes, type KitsuEpisodesExportManifest } from "./export-kitsu-episodes";

const FILES = ["seasons", "episodes", "kitsu-episodes"] as const;
type FileName = (typeof FILES)[number];

interface ResumeState {
  generatedAt: string;
  animeRecords: number;
  animePagesFetched: number;
  animeListRetries: number;
  episodePagesFetched: number;
  pagesFetched: number;
  expectedAnimeCount: number | null;
  duplicateRecords: Record<FileName, number>;
  missingEpisodeAirdates: number;
  missingEpisodeSynopses: number;
  recoveredFailures: number;
  unrecoveredFailures: number;
  warningCount: number;
  processedAnimeIds: string[];
  failedAnime: Array<{ animeId: string; animeTitle: string | null; error: string }>;
}

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

function parseJsonl(text: string): unknown[] {
  const lines = text.split("\n");
  if (!text.endsWith("\n") && lines.length > 0 && lines.at(-1)?.trim()) {
    try { JSON.parse(lines.at(-1)!); } catch { lines.pop(); }
  }
  return lines.filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function keyFor(file: FileName, value: any): string {
  if (file === "seasons") return `${value.animeId}::${value.number}`;
  if (file === "episodes") return String(value.id);
  return String(value.recordKey ?? `${value.animeId}::${value.kitsuEpisodeId}`);
}

async function readPreviousFile(directory: string, file: FileName): Promise<unknown[]> {
  const normal = resolve(directory, `${file}.jsonl`);
  const temporary = `${normal}.tmp`;
  const path = await exists(normal) ? normal : temporary;
  if (!await exists(path)) return [];
  return parseJsonl(await readFile(path, "utf8"));
}

async function mergeFile(file: FileName, previousDir: string, retryDir: string, outputDir: string) {
  const previous = await readPreviousFile(previousDir, file);
  const retried = parseJsonl(await readFile(resolve(retryDir, `${file}.jsonl`), "utf8"));
  const records = new Map<string, unknown>();
  for (const record of [...previous, ...retried]) {
    const key = keyFor(file, record);
    const existing = records.get(key);
    if (existing !== undefined) {
      if (JSON.stringify(existing) !== JSON.stringify(record)) {
        throw new Error(`Conflito ao retomar ${file}: ${key}.`);
      }
      continue;
    }
    records.set(key, record);
  }
  const lines = [...records.values()].map((record) => JSON.stringify(record));
  const data = lines.length ? `${lines.join("\n")}\n` : "";
  await writeFile(resolve(outputDir, `${file}.jsonl`), data, "utf8");
  await rm(resolve(outputDir, `${file}.jsonl.tmp`), { force: true });
  return {
    count: lines.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

async function main() {
  const previousDir = resolve(readArg("resume-dir") ?? "artifacts/kitsu-episodes-resume");
  const outputDir = resolve(readArg("output-dir") ?? "artifacts/kitsu-episodes-export");
  const retryDir = resolve("artifacts/kitsu-episodes-retry");
  const manifestPath = resolve(previousDir, "manifest.json");
  const checkpointPath = resolve(previousDir, "checkpoint.json");
  const manifestExists = await exists(manifestPath);
  const checkpointExists = await exists(checkpointPath);
  if (!manifestExists && !checkpointExists) {
    throw new Error("O artefato anterior não contém manifesto nem checkpoint recuperável.");
  }

  const manifest = manifestExists
    ? JSON.parse(await readFile(manifestPath, "utf8")) as KitsuEpisodesExportManifest
    : null;
  const checkpoint = checkpointExists
    ? JSON.parse(await readFile(checkpointPath, "utf8")) as {
        generatedAt: string;
        allAnimeIds: string[];
        processedAnimeIds: string[];
        failedAnime: ResumeState["failedAnime"];
        animeRecords: number;
        animePagesFetched: number;
        animeListRetries: number;
        expectedAnimeCount: number | null;
        episodePagesFetched: number;
        duplicates: Record<FileName, number>;
        warningCount: number;
        missingEpisodeAirdates: number;
        missingEpisodeSynopses: number;
        recoveredFailures: number;
        unrecoveredFailures: number;
      }
    : null;

  const previous: ResumeState = manifest ?? {
    generatedAt: checkpoint!.generatedAt,
    animeRecords: checkpoint!.animeRecords,
    animePagesFetched: checkpoint!.animePagesFetched,
    animeListRetries: checkpoint!.animeListRetries,
    episodePagesFetched: checkpoint!.episodePagesFetched,
    pagesFetched: checkpoint!.animePagesFetched + checkpoint!.episodePagesFetched,
    expectedAnimeCount: checkpoint!.expectedAnimeCount,
    duplicateRecords: checkpoint!.duplicates,
    missingEpisodeAirdates: checkpoint!.missingEpisodeAirdates,
    missingEpisodeSynopses: checkpoint!.missingEpisodeSynopses,
    recoveredFailures: checkpoint!.recoveredFailures,
    unrecoveredFailures: checkpoint!.unrecoveredFailures,
    warningCount: checkpoint!.warningCount,
    processedAnimeIds: checkpoint!.processedAnimeIds,
    failedAnime: checkpoint!.failedAnime,
  };

  const processed = new Set(previous.processedAnimeIds ?? []);
  const pendingIds = checkpoint?.allAnimeIds?.length
    ? checkpoint.allAnimeIds.filter((id) => !processed.has(id))
    : (previous.failedAnime ?? []).map((entry) => String(entry.animeId));
  const uniquePendingIds = [...new Set(pendingIds)];
  if (uniquePendingIds.length === 0) {
    throw new Error("O artefato não possui animes pendentes; a exportação já está completa ou não há estado retomável.");
  }
  process.stdout.write(`Retomada: ${uniquePendingIds.length} animes pendentes; ${processed.size} já concluídos.\n`);

  await rm(retryDir, { recursive: true, force: true });
  await mkdir(retryDir, { recursive: true });
  const maxPages = Number(process.env.KITSU_EXPORT_MAX_PAGES ?? 10_000);
  await exportKitsuEpisodes({ outputDir: retryDir, animeIds: uniquePendingIds, maxPages });

  await mkdir(outputDir, { recursive: true });
  const mergedFiles = {} as KitsuEpisodesExportManifest["files"];
  const records = {} as KitsuEpisodesExportManifest["records"];
  for (const file of FILES) {
    const merged = await mergeFile(file, previousDir, retryDir, outputDir);
    records[file] = merged.count;
    mergedFiles[file] = { file: `${file}.jsonl`, sha256: merged.sha256 };
  }

  const retried = JSON.parse(await readFile(resolve(retryDir, "manifest.json"), "utf8")) as KitsuEpisodesExportManifest;
  const processedAnimeIds = [...new Set([...(previous.processedAnimeIds ?? []), ...retried.processedAnimeIds])];
  const failedAnime = retried.failedAnime;
  const expectedAnimeCount = previous.expectedAnimeCount ?? retried.expectedAnimeCount ?? checkpoint?.allAnimeIds.length ?? null;
  const exportComplete = failedAnime.length === 0 &&
    expectedAnimeCount !== null && processedAnimeIds.length === expectedAnimeCount;
  const manifestOut: KitsuEpisodesExportManifest = {
    version: 2,
    source: "https://kitsu.io/api/edge",
    generatedAt: new Date().toISOString(),
    animeRecords: processedAnimeIds.length,
    animePagesFetched: previous.animePagesFetched + retried.animePagesFetched,
    animeListRetries: previous.animeListRetries + retried.animeListRetries,
    episodePagesFetched: previous.episodePagesFetched + retried.episodePagesFetched,
    pagesFetched: previous.pagesFetched + retried.pagesFetched,
    expectedAnimeCount,
    duplicateRecords: {
      seasons: previous.duplicateRecords.seasons + retried.duplicateRecords.seasons,
      episodes: previous.duplicateRecords.episodes + retried.duplicateRecords.episodes,
      "kitsu-episodes": previous.duplicateRecords["kitsu-episodes"] + retried.duplicateRecords["kitsu-episodes"],
    },
    records,
    files: mergedFiles,
    missingEpisodeAirdates: previous.missingEpisodeAirdates + retried.missingEpisodeAirdates,
    missingEpisodeSynopses: previous.missingEpisodeSynopses + retried.missingEpisodeSynopses,
    recoveredFailures: previous.recoveredFailures + retried.recoveredFailures,
    unrecoveredFailures: previous.unrecoveredFailures + retried.unrecoveredFailures,
    warningCount: Math.max(0, previous.warningCount - previous.failedAnime.length) + retried.warningCount,
    paginationComplete: exportComplete,
    exportComplete,
    processedAnimeIds,
    failedAnime,
  };
  await writeFile(resolve(outputDir, "manifest.json"), `${JSON.stringify(manifestOut, null, 2)}\n`, "utf8");
  await writeFile(resolve(outputDir, "checkpoint.json"), `${JSON.stringify({
    version: 1,
    generatedAt: manifestOut.generatedAt,
    allAnimeIds: checkpoint?.allAnimeIds ?? [...processedAnimeIds, ...failedAnime.map((entry) => String(entry.animeId))],
    processedAnimeIds,
    failedAnime,
    animeRecords: manifestOut.animeRecords,
    animePagesFetched: manifestOut.animePagesFetched,
    animeListRetries: manifestOut.animeListRetries,
    expectedAnimeCount,
    episodePagesFetched: manifestOut.episodePagesFetched,
    counts: records,
    duplicates: manifestOut.duplicateRecords,
    warningCount: manifestOut.warningCount,
    missingEpisodeAirdates: manifestOut.missingEpisodeAirdates,
    missingEpisodeSynopses: manifestOut.missingEpisodeSynopses,
    recoveredFailures: manifestOut.recoveredFailures,
    unrecoveredFailures: manifestOut.unrecoveredFailures,
  }, null, 2)}\n`, "utf8");
  process.stdout.write(`Retomada concluída: ${manifestOut.animeRecords}/${expectedAnimeCount ?? "?"} animes; pendentes=${failedAnime.length}; exportComplete=${manifestOut.exportComplete}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Retomada da exportação Kitsu falhou: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
