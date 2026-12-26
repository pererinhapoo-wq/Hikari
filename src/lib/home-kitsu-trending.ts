export interface RecentAnimeCandidate {
  id: string;
  year: number | null;
}

/**
 * Preserves Kitsu's trending order and fills remaining slots with popular
 * titles, regardless of release year. Older classics and current releases
 * can appear together, as in the original Home behavior.
 */
export function selectRecentKitsuTrending<T extends RecentAnimeCandidate>(
  trending: readonly T[],
  popular: readonly T[],
  _currentYear: number,
  limit = 18,
): T[] {
  const selected: T[] = [];
  const seen = new Set<string>();

  for (const anime of [...trending, ...popular]) {
    const id = anime.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    selected.push(anime);
    if (selected.length >= limit) break;
  }

  return selected;
}
