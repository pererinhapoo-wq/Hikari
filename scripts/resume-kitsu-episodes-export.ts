import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { exportKitsuEpisodes, type KitsuEpisodesExportManifest } from "./export-kitsu-episodes";

const FILES = ["seasons", "episodes", "kitsu-episodes"] as const;
type FileName = (typeof FILES)[number];

function readArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

function parseJsonl(text: string): unknown[] {
  return text.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
}

function keyFor(file: FileName, value: any): string {
  if (file === "seasons") return `${value.animeId}::${value.number}`;
  if (file === "episodes") return String(value.id);
  return `${value.animeId}::${value.kitsuEpisodeId}`;
}

async function mergeFile(file: FileName, previousDir: string, retryDir: string, outputDir: string) {
  const previous = parseJsonl(await readFile(resolve(previousDir, `${file}.jsonl`), "utf8"));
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
  return {
    count: lines.length,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

async function main() {
  const previousDir = resolve(readArg("resume-dir") ?? "artifacts/kitsu-episodes-resume");
  const outputDir = resolve(readArg("output-dir") ?? "artifacts/kitsu-episodes-export");
  const retryDir = resolve("artifacts/kitsu-episodes-retry");
  const previous = JSON.parse(await readFile(resolve(previousDir, "manifest.json"), "utf8")) as KitsuEpisodesExportManifest;
  const failed = Array.isArray(previous.failedAnime) ? previous.failedAnime : [];
  if (failed.length === 0) throw new Error("O artefato informado não contém animes pendentes para retomar.");
  const failedIds = [...new Set(failed.map((entry) => String(entry.animeId)))];
  process.stdout.write(`Retomada solicitada: ${failedIds.length} animes pendentes de ${previous.expectedAnimeCount ?? "total desconhecido"}.\n`);

  await rm(retryDir, { recursive: true, force: true });
  await mkdir(retryDir, { recursive: true });
  const maxPages = Number(process.env.KITSU_EXPORT_MAX_PAGES ?? 10_000);
  await exportKitsuEpisodes({ outputDir: retryDir, animeIds: failedIds, maxPages });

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
  const expectedAnimeCount = previous.expectedAnimeCount ?? retried.expectedAnimeCount;
  const manifest: KitsuEpisodesExportManifest = {
    ...previous,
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
    warningCount: Math.max(0, previous.warningCount - failed.length) + retried.warningCount,
    paginationComplete: failedAnime.length === 0 &&
      expectedAnimeCount !== null && processedAnimeIds.length === expectedAnimeCount,
    exportComplete: failedAnime.length === 0 &&
      expectedAnimeCount !== null && processedAnimeIds.length === expectedAnimeCount,
    processedAnimeIds,
    failedAnime,
  };
  await writeFile(resolve(outputDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(`Retomada concluída: ${manifest.animeRecords}/${expectedAnimeCount ?? "?"} animes; pendentes=${failedAnime.length}; exportComplete=${manifest.exportComplete}.\n`);
}

main().catch((error) => {
  process.stderr.write(`Retomada da exportação Kitsu falhou: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
