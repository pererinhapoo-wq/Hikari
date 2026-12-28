import {
  DEFAULT_KITSU_BASE_URL,
  KitsuApiClient,
} from "../src/lib/kitsu-import/kitsu-client.server";
import type {
  KitsuAnimeAttributes,
  KitsuEpisodeAttributes,
  KitsuResource,
} from "../src/lib/kitsu-import/types";

const ANIME_ID = 359;
const EPISODE_IDS = ["9397", "168547"] as const;

async function main(): Promise<void> {
  const client = new KitsuApiClient();

  process.stdout.write(
    `Diagnóstico pontual Kitsu: anime ${ANIME_ID}; episódios ${EPISODE_IDS.join(", ")}\n`,
  );
  process.stdout.write(`Origem: ${DEFAULT_KITSU_BASE_URL}\n\n`);

  const animeResponse = await client.getJson<KitsuResource<KitsuAnimeAttributes>>(`/anime/${ANIME_ID}`);
  const anime = animeResponse.data;
  if (!anime || anime.type !== "anime" || anime.id !== String(ANIME_ID)) {
    throw new Error(`Resposta inesperada para anime ${ANIME_ID}: ${JSON.stringify(anime ?? null)}`);
  }

  process.stdout.write(`${JSON.stringify({ requestedAnimeId: ANIME_ID, anime, meta: animeResponse.meta ?? null, links: animeResponse.links ?? null }, null, 2)}\n\n`);

  for (const id of EPISODE_IDS) {
    const path = `/episodes/${id}`;
    const response = await client.getJson<KitsuResource<KitsuEpisodeAttributes>>(path);
    const resource = response.data;

    if (!resource || resource.type !== "episodes" || resource.id !== id) {
      throw new Error(
        `Resposta inesperada para episódio ${id}: ${JSON.stringify(resource ?? null)}`,
      );
    }

    process.stdout.write(
      `${JSON.stringify(
        {
          requestedId: id,
          resource,
          meta: response.meta ?? null,
          links: response.links ?? null,
        },
        null,
        2,
      )}\n\n`,
    );
  }

  const stats = client.getStats();
  process.stdout.write(
    `Diagnóstico concluído: ${stats.pagesFetched} consultas, ${stats.recoveredFailures} falhas recuperadas, ${stats.unrecoveredFailures} falhas não recuperadas.\n`,
  );
}

main().catch((error) => {
  process.stderr.write(
    `Diagnóstico Kitsu falhou: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
