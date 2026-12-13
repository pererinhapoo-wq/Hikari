import { useMemo } from "react";
import { useHikariStore } from "@/lib/store";
import { overlayList } from "@/lib/overlay";
import { filterPublicAnimes, EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import { AnimeRow } from "@/components/anime-row";
import { SectionReveal } from "@/components/section-reveal";
import type { SlimAnime } from "@/lib/types";

export function HomeRecentlyAddedSection({
  initialItems = [],
  status = "success",
}: {
  initialItems?: SlimAnime[];
  status?: "success" | "empty" | "error";
  error?: string;
}) {
  const locals = useHikariStore((s) => s.animes);

  const recentlyAdded = useMemo(() => {
    if (status === "error") return [];
    const base = Array.isArray(initialItems) ? initialItems : [];
    const filtered = filterPublicAnimes(base, EMPTY_PUBLIC_VISIBILITY_CONTEXT);
    const overlaid =
      locals.length === 0
        ? filtered
        : overlayList(filtered, locals, { includeExtras: false });
    const seenIds = new Set<string>();
    const deduped: SlimAnime[] = [];
    for (const item of overlaid) {
      if (!item?.id || seenIds.has(item.id)) continue;
      const localMatch = locals.find(
        (l) => l.id === item.id || (item.serverCatalogId && l.id === item.serverCatalogId),
      );
      if (localMatch && localMatch.showInRecent === false) {
        continue;
      }
      seenIds.add(item.id);
      deduped.push(item);
      if (deduped.length >= 18) break;
    }
    return deduped;
  }, [initialItems, locals, status]);

  if (status === "error" || recentlyAdded.length === 0) {
    return null;
  }

  return (
    <SectionReveal minHeight="260px" rootMargin="300px 0px" lazy={false}>
      <AnimeRow
        title="Animes Recém-Adicionados"
        items={recentlyAdded}
        showBookmark={false}
        showRank={false}
        priorityCount={0}
      />
    </SectionReveal>
  );
}
