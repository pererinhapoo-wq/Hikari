import { useMemo } from "react";
import { useHikariStore } from "@/lib/store";
import { overlayList } from "@/lib/overlay";
import { filterPublicAnimes, EMPTY_PUBLIC_VISIBILITY_CONTEXT } from "@/lib/public-visibility";
import { AnimeRow } from "@/components/anime-row";
import { SectionReveal } from "@/components/section-reveal";
import type { SlimAnime } from "@/lib/types";

export function HomeRecentlyAddedSection({
  initialItems = [],
}: {
  initialItems?: SlimAnime[];
}) {
  const locals = useHikariStore((s) => s.animes);

  const recentlyAdded = useMemo(() => {
    const base = Array.isArray(initialItems) ? initialItems : [];
    const filtered = filterPublicAnimes(base, EMPTY_PUBLIC_VISIBILITY_CONTEXT);
    if (locals.length === 0) {
      return filtered.slice(0, 18);
    }
    return overlayList(filtered, locals, { includeExtras: false }).slice(0, 18);
  }, [initialItems, locals]);

  if (recentlyAdded.length === 0) {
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
