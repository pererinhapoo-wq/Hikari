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
  error,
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
      const serverItem = filtered.find((f) => f.id === item.id);
      seenIds.add(item.id);
      deduped.push(
        serverItem?.showInRecent === true
          ? { ...item, showInRecent: true }
          : item,
      );
      if (deduped.length >= 18) break;
    }
    return deduped;
  }, [initialItems, locals, status]);

  if (status === "error") {
    return (
      <SectionReveal minHeight="140px" rootMargin="300px 0px" lazy={false}>
        <section
          aria-label="Animes Recém-Adicionados"
          className="mx-auto w-full max-w-[1600px] px-4 py-4 sm:px-6 lg:px-10"
        >
          <h2 className="font-display mb-3 text-lg font-semibold tracking-tight text-[var(--color-fg)] sm:text-xl">
            Animes Recém-Adicionados
          </h2>
          <div className="rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-4 py-3 text-sm text-amber-200/90">
            Não foi possível carregar os animes recém-adicionados no momento.
            {error ? (
              <span className="mt-1 block text-xs text-amber-200/65">
                {error}
              </span>
            ) : null}
          </div>
        </section>
      </SectionReveal>
    );
  }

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
