import type { SearchResult, SlimAnime } from "@/lib/types";

/**
 * Cache entries may outlive the shape that produced them. Treat every cached
 * or remote search payload as untrusted before code reads result.items.
 */
export function normalizeSearchResult(
  value: unknown,
  fallbackPage = 1,
): SearchResult {
  const candidate =
    value && typeof value === "object"
      ? (value as Partial<SearchResult>)
      : {};

  const items = Array.isArray(candidate.items)
    ? candidate.items.filter(
        (item): item is SlimAnime =>
          Boolean(item && typeof item === "object" && typeof item.id === "string"),
      )
    : [];

  const page =
    typeof candidate.page === "number" &&
    Number.isFinite(candidate.page) &&
    candidate.page > 0
      ? Math.floor(candidate.page)
      : Math.max(1, Math.floor(fallbackPage) || 1);

  const result: SearchResult = {
    items,
    page,
    hasNext: candidate.hasNext === true,
  };

  if (typeof candidate.total === "number" && Number.isFinite(candidate.total)) {
    result.total = candidate.total;
  }
  if (typeof candidate.lastPage === "number" && Number.isFinite(candidate.lastPage)) {
    result.lastPage = candidate.lastPage;
  }
  if (typeof candidate.hasNextPage === "boolean") {
    result.hasNextPage = candidate.hasNextPage;
  }
  if (
    candidate.source === "anilist" ||
    candidate.source === "kitsu" ||
    candidate.source === "jikan"
  ) {
    result.source = candidate.source;
  }

  return result;
}
