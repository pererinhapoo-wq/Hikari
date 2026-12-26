export interface RecentAnimeCandidate {
  id: string;
  year: number | null;
}

/**
 * Keeps Kitsu's current trending order but excludes releases older than the
 * previous calendar year. Recent popularity fills any remaining slots.
 */
export function selectRecentKitsuTrending<T extends RecentAnimeCandidate>(
  trending: readonly T[],
  popular: readonly T[],
  currentYear: number,
  limit = 18,
): T[] {
  const minimumYear = currentYear - 1;
  const selected: T[] = [];
  const seen = new Set<string>();

  for (const anime of [...trending, ...popular]) {
    if (
      !Number.isInteger(anime.year) ||
      anime.year! < minimumYear ||
      anime.year! > currentYear
    ) {
      continue;
    }

    const id = anime.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    selected.push(anime);
    if (selected.length >= limit) break;
  }

  return selected;
}
