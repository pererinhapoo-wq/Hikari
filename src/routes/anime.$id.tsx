import { createFileRoute } from "@tanstack/react-router";
import { AnimeDetailView } from "@/components/anime/AnimeDetailView";
import { getAnimeById } from "@/lib/anime-details-data";

export const Route = createFileRoute("/anime/$id")({
  component: AnimeDetailRoute,
});

function AnimeDetailRoute() {
  const { id } = Route.useParams();
  const anime = getAnimeById(id);
  return <AnimeDetailView anime={anime} />;
}
