export interface Episode {
  id: string;
  animeId: string;
  episodeNumber: number;
  title: string;
  duration?: string | null;
  publishedAt?: string | null;
  createdAt?: string | null;
  thumbnailUrl?: string | null;
}

export interface AnimeItem {
  id: string;
  title: string;
  synopsis?: string;
  coverImage?: string;
  episodes?: Episode[];
}
