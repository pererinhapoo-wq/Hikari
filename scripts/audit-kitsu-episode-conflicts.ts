import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  DEFAULT_KITSU_BASE_URL,
  KITSU_MAX_PAGE_LIMIT,
  KitsuApiClient,
} from "../src/lib/kitsu-import/kitsu-client.server";
import { mapKitsuAnimeBundle } from "../src/lib/kitsu-import/mapper";
import type { KitsuAnimeAttributes, KitsuEpisodeAttributes, KitsuResource } from "../src/lib/kitsu-import/types";
import { auditEpisodeConflicts } from "./kitsu-episode-conflict-audit";

const OUTPUT_DIR = resolve("artifacts/kitsu-episode-conflict-audit");
const INITIAL_PATH = `/anime?sort=id&page[limit]=${KITSU_MAX_PAGE_LIMIT}&page[offset]=0&include=categories,genres,mappings`;

interface AnimeEntry {
  anime: KitsuResource<KitsuAnimeAttributes>;
  included: KitsuResource[];
}

async function fetchStableAnimeList(client: KitsuApiClient): Promise<{ entries: AnimeEntry[]; pagesFetched: number; retries: number; expectedCount: number | null }> {
  let pagesFetched = 0;
  let lastIssue = "listagem instável";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let nextUrl: string | undefined = `${DEFAULT_KITSU_BASE_URL}${INITIAL_PATH}`;
    const visited = new Set<string>();
    const ids = new Set<string>();
    const entries: AnimeEntry[] = [];
    let expectedCount: number | null = null;
    let issue: string | null = null;
    let attemptPages = 0;
    while (nextUrl) {
      if (visited.has(nextUrl)) throw new Error("Ciclo detectado na listagem Kitsu de animes.");
      visited.add(nextUrl);
      const page = await client.fetchAnimePage(nextUrl);
      attemptPages += 1;
      pagesFetched += 1;
      if (page.incompleteResponse) throw new Error(`Resposta incompleta na listagem de animes, página ${attemptPages}.`);
      if (page.totalCount !== null) {
        if (expectedCount !== null && expectedCount !== page.totalCount) {
          issue = `meta.count mudou (${expectedCount} → ${page.totalCount})`;
          break;
        }
        expectedCount = page.totalCount;
      }
      for (const anime of page.items) {
        if (!anime || anime.type !== "anime" || typeof anime.id !== "string" || !/^\\d+$/.test(anime.id)) {
          throw new Error(`Registro de anime inválido na página ${attemptPages}.`);
        }
        if (ids.has(anime.id)) {
          issue = `ID de anime repetido: ${anime.id}`;
          break;
        }
        ids.add(anime.id);
        entries.push({ anime, included: page.included });
      }
      if (issue) break;
      nextUrl = page.nextUrl ?? undefined;
    }
    if (!issue && expectedCount !== null && entries.length !== expectedCount) {
      issue = `Kitsu informou ${expectedCount} animes, mas retornou ${entries.length}`;
    }
    if (!issue) return { entries, pagesFetched, retries: attempt - 1, expectedCount };
    lastIssue = issue;
  }
  throw new Error(`Listagem instável após 3 tentativas: ${lastIssue}.`);
}

async function main(): Promise<void> {
  await mkdir(OUTPUT_DIR, { recursive: true });
  const findingsPath = resolve(OUTPUT_DIR, "findings.jsonl");
  const failuresPath = resolve(OUTPUT_DIR, "anime-failures.jsonl");
  await writeFile(findingsPath, "", "utf8");
  await writeFile(failuresPath, "", "utf8");

  const client = new KitsuApiClient();
  const snapshot = await fetchStableAnimeList(client);
  const maxAnime = Number(process.env.KITSU_AUDIT_MAX_ANIME ?? 0);
  if (!Number.isSafeInteger(maxAnime) || maxAnime < 0 || maxAnime > snapshot.entries.length) {
    throw new Error(`KITSU_AUDIT_MAX_ANIME inválido: ${String(process.env.KITSU_AUDIT_MAX_ANIME)}.`);
  }
  const selectedEntries = maxAnime > 0 ? snapshot.entries.slice(0, maxAnime) : snapshot.entries;
  let animeProcessed = 0;
  let episodeRecordsRead = 0;
  let findingCount = 0;
  let resolvableCount = 0;
  let reviewCount = 0;
  let invalidCount = 0;
  let failedAnime = 0;

  process.stdout.write(`Auditoria em lote iniciada: ${selectedEntries.length}/${snapshot.entries.length} animes; listagem consultada em ${snapshot.pagesFetched} páginas.\\n`);
  for (let index = 0; index < selectedEntries.length; index += 1) {
    const { anime, included } = selectedEntries[index]!;
    const kitsuId = Number(anime.id);
    try {
      const result = await client.fetchAnimeEpisodes(kitsuId);
      if (result.incompleteResponse || result.truncated || result.maxPagesReachedWithoutEndConfirmation || result.nextUrl) {
        throw new Error(`Paginação de episódios incompleta (páginas=${result.pagesFetched}).`);
      }
      episodeRecordsRead += result.episodes.length;
      const bundle = mapKitsuAnimeBundle({ anime, animeIncluded: included, episodesData: [] });
      const findings = auditEpisodeConflicts(anime.id, result.episodes);
      for (const finding of findings) {
        const enriched = {
          ...finding,
          animeTitle: bundle.anime.title ?? anime.attributes?.canonicalTitle ?? null,
          animeSlug: anime.attributes?.slug ?? null,
        };
        await appendFile(findingsPath, `${JSON.stringify(enriched)}\\n`, "utf8");
        findingCount += 1;
        if (finding.classification === "relative-number-resolvable") resolvableCount += 1;
        else if (finding.classification === "requires-review") reviewCount += 1;
        else invalidCount += 1;
      }
      animeProcessed += 1;
    } catch (error) {
      failedAnime += 1;
      const failure = {
        animeId: anime.id,
        animeTitle: anime.attributes?.canonicalTitle ?? null,
        error: error instanceof Error ? error.message : String(error),
      };
      await appendFile(failuresPath, `${JSON.stringify(failure)}\\n`, "utf8");
    }
    if ((index + 1) % 250 === 0 || index + 1 === snapshot.entries.length) {
      process.stdout.write(`Progresso: ${index + 1}/${snapshot.entries.length} animes; ${findingCount} ocorrências; ${failedAnime} falhas de coleta.\\n`);
    }
  }

  const stats = client.getStats();
  const manifest = {
    version: 1,
    source: DEFAULT_KITSU_BASE_URL,
    generatedAt: new Date().toISOString(),
    auditComplete: maxAnime === 0 && failedAnime === 0 && animeProcessed === snapshot.entries.length,
    partialRun: maxAnime > 0,
    animeListed: snapshot.entries.length,
    animeSelected: selectedEntries.length,
    expectedAnimeCount: snapshot.expectedCount,
    animeProcessed,
    animeListPagesFetched: snapshot.pagesFetched,
    animeListRetries: snapshot.retries,
    episodeRecordsRead,
    findings: findingCount,
    relativeNumberResolvable: resolvableCount,
    requiresReview: reviewCount,
    invalidData: invalidCount,
    failedAnime,
    findingsFile: "findings.jsonl",
    failuresFile: "anime-failures.jsonl",
    pagesFetched: stats.pagesFetched,
    recoveredFailures: stats.recoveredFailures,
    unrecoveredFailures: stats.unrecoveredFailures,
    databaseAccess: false,
    dataModified: false,
  };
  await writeFile(resolve(OUTPUT_DIR, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\\n`, "utf8");
  process.stdout.write(`Auditoria concluída: ${JSON.stringify(manifest)}\\n`);
}

main().catch((error) => {
  process.stderr.write(`Auditoria Kitsu em lote falhou antes de concluir: ${error instanceof Error ? error.message : String(error)}\\n`);
  process.exitCode = 1;
});
