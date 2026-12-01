import {
  areFormatsCompatible,
  areYearsCompatible,
  collectNormalizedTitles,
  extractIdentityFromSnapshot,
  inferIsDubbedFromTitles,
  isTitleFallbackCompatible,
  parseNullableYear,
  parsePositiveIntId,
  type ResolvedCatalogMetadata,
} from "@/lib/anime-identity";

export function parseReadSnapshot(
  raw: unknown,
): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function buildReadSnapshotMap<T>(
  entries: ReadonlyArray<T>,
  getAnimeId: (entry: T) => string,
  getSnapshot: (entry: T) => unknown,
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  for (const entry of entries) {
    const animeId = getAnimeId(entry)?.trim();
    if (!animeId) continue;
    const snap = parseReadSnapshot(getSnapshot(entry));
    if (!snap) continue;
    const existing = map.get(animeId);
    if (!existing) {
      map.set(animeId, snap);
    } else {
      map.set(animeId, { ...snap, ...existing });
    }
  }
  return map;
}

export function deriveEffectiveIsDubbed(
  animeId: string,
  snapshot: Record<string, unknown> | null,
  meta?: ResolvedCatalogMetadata,
): boolean {
  if (meta?.isActive) {
    return meta.isDubbed;
  }
  if (snapshot) {
    const identity = extractIdentityFromSnapshot(snapshot, animeId);
    const inferred = inferIsDubbedFromTitles(identity);
    if (typeof inferred === "boolean") {
      return inferred;
    }
  }
  if (meta) {
    return meta.isDubbed;
  }
  return false;
}

type UncatalogedReadIdentity = {
  animeId: string;
  isDubbed: boolean;
  anilistId: number | null;
  malId: number | null;
  kitsuId: number | null;
  format: string | null;
  year: number | null;
  normTitles: string[];
};

function buildUncatalogedIdentity(
  animeId: string,
  snapshot: Record<string, unknown> | null,
  meta?: ResolvedCatalogMetadata,
): UncatalogedReadIdentity {
  const snapIdentity = extractIdentityFromSnapshot(snapshot, animeId);
  const isDubbed = deriveEffectiveIsDubbed(animeId, snapshot, meta);
  const anilistId =
    parsePositiveIntId(meta?.anilistId) ??
    parsePositiveIntId(snapIdentity.anilistId);
  const malId =
    parsePositiveIntId(meta?.malId) ??
    parsePositiveIntId(snapIdentity.malId);
  const kitsuId =
    parsePositiveIntId(meta?.kitsuId) ??
    parsePositiveIntId(snapIdentity.kitsuId);
  const format = meta?.format ?? snapIdentity.format ?? null;
  const year =
    parseNullableYear(meta?.year) ?? parseNullableYear(snapIdentity.year);
  const normTitles = Array.from(
    new Set([
      ...(meta ? collectNormalizedTitles(meta) : []),
      ...collectNormalizedTitles(snapIdentity),
    ]),
  );

  return {
    animeId,
    isDubbed,
    anilistId,
    malId,
    kitsuId,
    format,
    year,
    normTitles,
  };
}

function hasReadExternalIdConflict(
  a: UncatalogedReadIdentity,
  b: UncatalogedReadIdentity,
): boolean {
  if (a.anilistId !== null && b.anilistId !== null && a.anilistId !== b.anilistId) {
    return true;
  }
  if (a.malId !== null && b.malId !== null && a.malId !== b.malId) {
    return true;
  }
  if (a.kitsuId !== null && b.kitsuId !== null && a.kitsuId !== b.kitsuId) {
    return true;
  }
  return false;
}

function sharesReadExternalId(
  a: UncatalogedReadIdentity,
  b: UncatalogedReadIdentity,
): boolean {
  if (a.anilistId !== null && b.anilistId !== null && a.anilistId === b.anilistId) {
    return true;
  }
  if (a.malId !== null && b.malId !== null && a.malId === b.malId) {
    return true;
  }
  if (a.kitsuId !== null && b.kitsuId !== null && a.kitsuId === b.kitsuId) {
    return true;
  }
  return false;
}

function areUncatalogedIdentitiesEquivalent(
  a: UncatalogedReadIdentity,
  b: UncatalogedReadIdentity,
): boolean {
  if (a.animeId === b.animeId) {
    return a.isDubbed === b.isDubbed;
  }
  // Never merge Sub and Dub
  if (a.isDubbed !== b.isDubbed) {
    return false;
  }
  if (hasReadExternalIdConflict(a, b)) {
    return false;
  }
  if (sharesReadExternalId(a, b)) {
    return (
      areFormatsCompatible(a.format, b.format) &&
      areYearsCompatible(a.year, b.year)
    );
  }
  if (a.normTitles.length === 0 || b.normTitles.length === 0) {
    return false;
  }
  const bSet = new Set(b.normTitles);
  const matchedNorms = a.normTitles.filter((t) => bSet.has(t));
  if (matchedNorms.length === 0) {
    return false;
  }
  return isTitleFallbackCompatible(
    {
      titleNorms: matchedNorms,
      format: a.format,
      year: a.year,
      anilistId: a.anilistId,
      malId: a.malId,
      kitsuId: a.kitsuId,
    },
    {
      format: b.format,
      year: b.year,
      anilistId: b.anilistId,
      malId: b.malId,
      kitsuId: b.kitsuId,
    },
  );
}

export type ConvergentGroup<T> = {
  key: string;
  isActive: boolean;
  canonicalId: string | null;
  isDubbed: boolean;
  meta: ResolvedCatalogMetadata | undefined;
  entries: T[];
};

/**
 * Groups user rows pointing to the same anime across aliases / historical IDs / snapshots,
 * while strictly isolating Sub (`isDubbed = false`) vs Dub (`isDubbed = true`),
 * never merging distinct active catalog IDs or ambiguous identities,
 * and preserving original ordering of the first occurrence in each group.
 */
export function groupConvergentEntriesByIdentity<T>(
  entries: ReadonlyArray<T>,
  options: {
    getAnimeId: (entry: T) => string;
    getSnapshot: (entry: T) => unknown;
    metaMap: ReadonlyMap<string, ResolvedCatalogMetadata>;
  },
): ConvergentGroup<T>[] {
  const groups: ConvergentGroup<T>[] = [];
  const keyToGroupIndex = new Map<string, number>();
  const nonActiveMatchCandidates: Array<{
    groupIndex: number;
    hasCatalogId: boolean;
    identity: UncatalogedReadIdentity;
  }> = [];

  for (const entry of entries) {
    const rawId = options.getAnimeId(entry).trim();
    const snap = parseReadSnapshot(options.getSnapshot(entry));
    const meta = options.metaMap.get(rawId);
    const isDubbed = deriveEffectiveIsDubbed(rawId, snap, meta);
    const audioTag = isDubbed ? "dub" : "sub";

    if (meta && meta.canonicalId) {
      const key = `${meta.isActive ? "active" : "arch"}:${meta.canonicalId}::${audioTag}`;
      const existingIdx = keyToGroupIndex.get(key);
      if (existingIdx !== undefined) {
        groups[existingIdx].entries.push(entry);
      } else {
        const groupIdx = groups.length;
        groups.push({
          key,
          isActive: meta.isActive,
          canonicalId: meta.canonicalId,
          isDubbed,
          meta,
          entries: [entry],
        });
        keyToGroupIndex.set(key, groupIdx);
        if (!meta.isActive) {
          nonActiveMatchCandidates.push({
            groupIndex: groupIdx,
            hasCatalogId: true,
            identity: buildUncatalogedIdentity(rawId, snap, meta),
          });
        }
      }
      continue;
    }

    // No catalog row resolved via direct/alias/external/unambiguous title.
    // Only merge against other non-active/uncataloged entries when identity matches unambiguously.
    const identity = buildUncatalogedIdentity(rawId, snap, meta);
    const compatibleMatches = nonActiveMatchCandidates.filter((g) =>
      areUncatalogedIdentitiesEquivalent(g.identity, identity),
    );

    // If >1 distinct groups match, abort merge (ambiguous!) and keep separate
    if (compatibleMatches.length === 1) {
      groups[compatibleMatches[0].groupIndex].entries.push(entry);
    } else {
      const groupIdx = groups.length;
      const key = `unresolved:${rawId}::${audioTag}::${groupIdx}`;
      groups.push({
        key,
        isActive: false,
        canonicalId: null,
        isDubbed,
        meta: undefined,
        entries: [entry],
      });
      if (compatibleMatches.length === 0) {
        nonActiveMatchCandidates.push({
          groupIndex: groupIdx,
          hasCatalogId: false,
          identity,
        });
      }
    }
  }

  return groups;
}

export function pickCanonicalTextField(opts: {
  isActive: boolean;
  activeValue?: string | null;
  snapshotValue?: unknown;
  archivedValue?: string | null;
}): string | null {
  if (opts.isActive && typeof opts.activeValue === "string" && opts.activeValue.trim()) {
    return opts.activeValue.trim();
  }
  if (typeof opts.snapshotValue === "string" && opts.snapshotValue.trim()) {
    return opts.snapshotValue.trim();
  }
  if (!opts.isActive && typeof opts.archivedValue === "string" && opts.archivedValue.trim()) {
    return opts.archivedValue.trim();
  }
  return null;
}

export function pickCanonicalNumberField(opts: {
  isActive: boolean;
  activeValue?: number | null;
  snapshotValue?: unknown;
  archivedValue?: number | null;
}): number | null {
  if (
    opts.isActive &&
    opts.activeValue !== null &&
    opts.activeValue !== undefined &&
    Number.isFinite(Number(opts.activeValue))
  ) {
    return Number(opts.activeValue);
  }
  if (
    opts.snapshotValue !== null &&
    opts.snapshotValue !== undefined &&
    String(opts.snapshotValue).trim() !== "" &&
    Number.isFinite(Number(opts.snapshotValue))
  ) {
    return Number(opts.snapshotValue);
  }
  if (
    !opts.isActive &&
    opts.archivedValue !== null &&
    opts.archivedValue !== undefined &&
    Number.isFinite(Number(opts.archivedValue))
  ) {
    return Number(opts.archivedValue);
  }
  return null;
}

export function mergeReadSnapshots(
  snapshots: ReadonlyArray<Record<string, unknown> | null>,
): Record<string, unknown> | null {
  let merged: Record<string, unknown> | null = null;
  for (const snap of snapshots) {
    if (!snap) continue;
    if (!merged) {
      merged = { ...snap };
    } else {
      for (const [k, v] of Object.entries(snap)) {
        if (
          (merged[k] === null ||
            merged[k] === undefined ||
            (typeof merged[k] === "string" && !String(merged[k]).trim())) &&
          v !== null &&
          v !== undefined &&
          (typeof v !== "string" || v.trim().length > 0)
        ) {
          merged[k] = v;
        }
      }
    }
  }
  return merged;
}
