import { createFileRoute } from "@tanstack/react-router";
import { AnimeDetailView } from "@/components/anime/AnimeDetailView";
import { FEATURED_ANIME_ID, getAnimeById } from "@/lib/anime-details-data";

export const Route = createFileRoute("/")({
  component: HomeAnimeDetailsRoute,
});

function HomeAnimeDetailsRoute() {
  const anime = getAnimeById(FEATURED_ANIME_ID);
  return <AnimeDetailView anime={anime} />;
}
