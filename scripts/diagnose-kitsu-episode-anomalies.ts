import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DEFAULT_KITSU_BASE_URL,
  KitsuApiClient,
} from "../src/lib/kitsu-import/kitsu-client.server";
import type {
  KitsuAnimeAttributes,
  KitsuEpisodeAttributes,
  KitsuResource,
} from "../src/lib/kitsu-import/types";

const OUTPUT_DIR = "artifacts/kitsu-episode-anomaly-diagnosis";

const TARGETS: Array<{ animeId: number; episodeIds: string[]; seasonNumber: number }> = [
  { animeId: 59, episodeIds: ["1909", "1910"], seasonNumber: 1 },
  { animeId: 8351, episodeIds: ["198386", "198387", "198390", "198391"], seasonNumber: 1 },
  { animeId: 41079, episodeIds: ["411610", "240568"], seasonNumber: 1 },
  { animeId: 856, episodeIds: ["257042", "257043"], seasonNumber: 1 },
  { animeId: 11415, episodeIds: ["257054"], seasonNumber: 3 },
  { animeId: 13769, episodeIds: ["257045", "257046", "257047", "257048", "257049", "257050", "257051", "257052", "257053"], seasonNumber: 9 },
  { animeId: 41470, episodeIds: ["257044"], seasonNumber: 1 },
] as const;

type AnimeDiagnosis = {
  animeId: number;
  targetEpisodeIds: readonly string[];
  anime: KitsuResource<KitsuAnimeAttributes> | null;
  animeIncluded: KitsuResource[];
  episodeDetails: Array<{
    requestedId: string;
    resource: KitsuResource<KitsuEpisodeAttributes> | null;
    included: KitsuResource[];
    error: string | null;
  }>;
  episodeContext: {
    complete: boolean;
    pagesFetched: number;
    totalEpisodes: number;
    selectedSeason: number;
    selectedNumberRange: { min: number; max: number };
    episodes: KitsuResource<KitsuEpisodeAttributes>[];
    error: string | null;
  };
  error: string | null;
};

function numericEpisodeNumber(resource: KitsuResource<KitsuEpisodeAttributes>): number | null {
  const value = resource.attributes?.number;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function main(): Promise<void> {
  const client = new KitsuApiClient();
  const diagnoses: AnimeDiagnosis[] = [];
  const failures: Array<{ animeId: number; episodeId?: string; error: string }> = [];

  for (const target of TARGETS) {
    const diagnosis: AnimeDiagnosis = {
      animeId: target.animeId,
      targetEpisodeIds: target.episodeIds,
      anime: null,
      animeIncluded: [],
      episodeDetails: [],
      episodeContext: {
        complete: false,
        pagesFetched: 0,
        totalEpisodes: 0,
        selectedSeason: target.seasonNumber,
        selectedNumberRange: { min: 0, max: 0 },
        episodes: [],
        error: null,
      },
      error: null,
    };

    try {
      const animeResponse = await client.getJson<KitsuResource<KitsuAnimeAttributes>>(
        `/anime/${target.animeId}?include=categories,genres,mappings`,
      );
      const anime = animeResponse.data;
      if (!anime || anime.type !== "anime" || anime.id !== String(target.animeId)) {
        throw new Error(`Resposta inesperada para anime Kitsu ${target.animeId}.`);
      }
      diagnosis.anime = anime;
      diagnosis.animeIncluded = Array.isArray(animeResponse.included) ? animeResponse.included : [];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnosis.error = message;
      failures.push({ animeId: target.animeId, error: message });
    }

    try {
      const result = await client.fetchAnimeEpisodes(target.animeId);
      diagnosis.episodeContext.pagesFetched = result.pagesFetched;
      diagnosis.episodeContext.totalEpisodes = result.episodes.length;
      diagnosis.episodeContext.complete = !result.incompleteResponse &&
        !result.truncated &&
        !result.maxPagesReachedWithoutEndConfirmation &&
        !result.nextUrl;

      const targetResources = result.episodes.filter((episode) =>
        target.episodeIds.includes(episode.id),
      );
      const numbers = targetResources
        .map(numericEpisodeNumber)
        .filter((value): value is number => value !== null);
      const min = numbers.length > 0 ? Math.min(...numbers) - 3 : -10;
      const max = numbers.length > 0 ? Math.max(...numbers) + 3 : 10;
      diagnosis.episodeContext.selectedNumberRange = { min, max };

      diagnosis.episodeContext.episodes = result.episodes.filter((episode) => {
        const season = episode.attributes?.seasonNumber;
        const number = numericEpisodeNumber(episode);
        return season === target.seasonNumber &&
          (number === null || (number >= min && number <= max));
      });

      const missingIds = target.episodeIds.filter((id) =>
        !result.episodes.some((episode) => episode.id === id),
      );
      if (missingIds.length > 0) {
        failures.push({
          animeId: target.animeId,
          error: `Episódios-alvo ausentes na listagem completa: ${missingIds.join(", ")}.`,
        });
      }
      if (!diagnosis.episodeContext.complete) {
        const message = `Listagem de episódios incompleta (pages=${result.pagesFetched}, truncated=${result.truncated}, incomplete=${result.incompleteResponse}, nextUrl=${Boolean(result.nextUrl)}).`;
        diagnosis.episodeContext.error = message;
        failures.push({ animeId: target.animeId, error: message });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnosis.episodeContext.error = message;
      failures.push({ animeId: target.animeId, error: message });
    }

    for (const episodeId of target.episodeIds) {
      try {
        const response = await client.getJson<KitsuResource<KitsuEpisodeAttributes>>(
          `/episodes/${episodeId}?include=media,videos`,
        );
        const resource = response.data;
        if (!resource || resource.type !== "episodes" || resource.id !== episodeId) {
          throw new Error(`Resposta inesperada para episódio Kitsu ${episodeId}.`);
        }
        const mediaRelation = resource.relationships?.media?.data;
        if (mediaRelation && !Array.isArray(mediaRelation) && mediaRelation.id !== String(target.animeId)) {
          throw new Error(
            `Episódio ${episodeId} aponta para anime ${mediaRelation.id}, esperado ${target.animeId}.`,
          );
        }
        diagnosis.episodeDetails.push({
          requestedId: episodeId,
          resource,
          included: Array.isArray(response.included) ? response.included : [],
          error: null,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        diagnosis.episodeDetails.push({
          requestedId: episodeId,
          resource: null,
          included: [],
          error: message,
        });
        failures.push({ animeId: target.animeId, episodeId, error: message });
      }
    }

    diagnoses.push(diagnosis);
    process.stdout.write(
      `Diagnóstico ${target.animeId}: ${diagnosis.episodeDetails.filter((item) => item.resource).length}/${target.episodeIds.length} episódios, contexto ${diagnosis.episodeContext.episodes.length}/${diagnosis.episodeContext.totalEpisodes} selecionados.\n`,
    );
  }

  const stats = client.getStats();
  const report = {
    version: 1,
    source: DEFAULT_KITSU_BASE_URL,
    generatedAt: new Date().toISOString(),
    complete: failures.length === 0 && diagnoses.every((item) =>
      item.anime !== null &&
      item.episodeContext.complete &&
      item.episodeDetails.every((episode) => episode.resource !== null),
    ),
    targetAnimeCount: TARGETS.length,
    targetEpisodeCount: TARGETS.reduce((sum, target) => sum + target.episodeIds.length, 0),
    animeDiagnosed: diagnoses.filter((item) => item.anime !== null).length,
    episodesDiagnosed: diagnoses.reduce(
      (sum, item) => sum + item.episodeDetails.filter((episode) => episode.resource !== null).length,
      0,
    ),
    failures,
    episodeListPagesFetched: stats.pagesFetched,
    animeDetailRequests: TARGETS.length,
    episodeDetailRequests: TARGETS.reduce((sum, target) => sum + target.episodeIds.length, 0),
    totalRequests: stats.pagesFetched + TARGETS.length + TARGETS.reduce((sum, target) => sum + target.episodeIds.length, 0),
    recoveredFailures: stats.recoveredFailures,
    unrecoveredFailures: stats.unrecoveredFailures,
    databaseAccess: false,
    dataModified: false,
    diagnoses,
  };

  await mkdir(resolve(OUTPUT_DIR), { recursive: true });
  await writeFile(
    resolve(OUTPUT_DIR, "report.json"),
    `${JSON.stringify(report, null, 2)}\n`,
    "utf8",
  );

  process.stdout.write(
    `Diagnóstico direcionado concluído: ${report.episodesDiagnosed}/${report.targetEpisodeCount} episódios, ${failures.length} falhas, ${stats.pagesFetched} páginas.\nRelatório: ${resolve(OUTPUT_DIR, "report.json")}\n`,
  );

  if (!report.complete) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(
    `Diagnóstico direcionado Kitsu falhou: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
