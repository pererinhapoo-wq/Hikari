import type { KitsuEpisodeAttributes, KitsuResource } from "../src/lib/kitsu-import/types";

export interface EpisodeAuditCandidate {
  id: string;
  seasonNumber: number | null;
  number: number | null;
  relativeNumber: number | null;
  title: string | null;
  airdate: string | null;
  rawSeasonNumber: unknown;
  rawNumber: unknown;
  rawRelativeNumber: unknown;
}

export interface EpisodeAuditFinding {
  kind: "episode-number-collision" | "duplicate-id-conflict" | "invalid-season" | "invalid-number";
  classification: "relative-number-resolvable" | "requires-review" | "invalid-data";
  animeId: string;
  seasonNumber: number | null;
  episodeNumber: number | null;
  explanation: string;
  episodes: EpisodeAuditCandidate[];
  suggestedNumbers: Array<{ id: string; number: number }> | null;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function auditEpisodeConflicts(
  animeId: string,
  resources: KitsuResource<KitsuEpisodeAttributes>[],
): EpisodeAuditFinding[] {
  const findings: EpisodeAuditFinding[] = [];
  const byId = new Map<string, string>();
  const unique: KitsuResource<KitsuEpisodeAttributes>[] = [];

  for (const resource of resources) {
    if (!resource || resource.type !== "episodes" || typeof resource.id !== "string" || !resource.id.trim()) {
      findings.push({
        kind: "invalid-number", classification: "invalid-data", animeId,
        seasonNumber: null, episodeNumber: null,
        explanation: "Recurso de episódio sem type/id válido.",
        episodes: [], suggestedNumbers: null,
      });
      continue;
    }
    const serialized = stableJson(resource);
    const previous = byId.get(resource.id);
    if (previous !== undefined) {
      if (previous !== serialized) {
        findings.push({
          kind: "duplicate-id-conflict", classification: "requires-review", animeId,
          seasonNumber: null, episodeNumber: null,
          explanation: "O mesmo ID Kitsu apareceu com atributos diferentes na coleta.",
          episodes: [{
            id: resource.id, seasonNumber: null, number: null, relativeNumber: null,
            title: resource.attributes?.canonicalTitle ?? null, airdate: resource.attributes?.airdate ?? null,
            rawSeasonNumber: resource.attributes?.seasonNumber, rawNumber: resource.attributes?.number,
            rawRelativeNumber: resource.attributes?.relativeNumber,
          }],
          suggestedNumbers: null,
        });
      }
      continue;
    }
    byId.set(resource.id, serialized);
    unique.push(resource);
  }

  const candidates: EpisodeAuditCandidate[] = [];
  for (const resource of unique) {
    const attrs = resource.attributes ?? {};
    const rawSeason = attrs.seasonNumber;
    const season = rawSeason === null || rawSeason === undefined || rawSeason === 0 ? 1 : Number(rawSeason);
    const rawNumber = attrs.number ?? attrs.relativeNumber;
    const number = Number(rawNumber);
    const rawRelative = attrs.relativeNumber;
    const relative = rawRelative === null || rawRelative === undefined || rawRelative === ""
      ? null : Number(rawRelative);
    const candidate: EpisodeAuditCandidate = {
      id: resource.id,
      seasonNumber: Number.isSafeInteger(season) && season > 0 ? season : null,
      number: Number.isSafeInteger(number) && number > 0 ? number : null,
      relativeNumber: Number.isSafeInteger(relative) && relative! > 0 ? relative : null,
      title: typeof attrs.canonicalTitle === "string" ? attrs.canonicalTitle : null,
      airdate: typeof attrs.airdate === "string" ? attrs.airdate : null,
      rawSeasonNumber: rawSeason,
      rawNumber: attrs.number,
      rawRelativeNumber: rawRelative,
    };
    if (candidate.seasonNumber === null) {
      findings.push({
        kind: "invalid-season", classification: "invalid-data", animeId,
        seasonNumber: null, episodeNumber: candidate.number,
        explanation: `seasonNumber inválido: ${String(rawSeason)}.`,
        episodes: [candidate], suggestedNumbers: null,
      });
      continue;
    }
    if (candidate.number === null) {
      findings.push({
        kind: "invalid-number", classification: "invalid-data", animeId,
        seasonNumber: candidate.seasonNumber, episodeNumber: null,
        explanation: `number/relativeNumber inválido: ${String(rawNumber)}.`,
        episodes: [candidate], suggestedNumbers: null,
      });
      continue;
    }
    candidates.push(candidate);
  }

  const groups = new Map<string, EpisodeAuditCandidate[]>();
  for (const candidate of candidates) {
    const key = `${candidate.seasonNumber}::${candidate.number}`;
    const group = groups.get(key) ?? [];
    group.push(candidate);
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const relativeNumbers = group.map((candidate) => candidate.relativeNumber);
    const canResolve = relativeNumbers.every((value): value is number => value !== null) &&
      new Set(relativeNumbers).size === group.length &&
      candidates.every((candidate) =>
        group.includes(candidate) ||
        candidate.seasonNumber !== group[0]!.seasonNumber ||
        !relativeNumbers.includes(candidate.number!),
      );
    findings.push({
      kind: "episode-number-collision",
      classification: canResolve ? "relative-number-resolvable" : "requires-review",
      animeId,
      seasonNumber: group[0]!.seasonNumber,
      episodeNumber: group[0]!.number,
      explanation: canResolve
        ? "Colisão de number primário; relativeNumber é único e não ocupa outro número primário da mesma temporada. Sugestão apenas diagnóstica, sem alterar dados."
        : "Colisão não pode ser resolvida com segurança apenas por relativeNumber.",
      episodes: group,
      suggestedNumbers: canResolve
        ? group.map((candidate) => ({ id: candidate.id, number: candidate.relativeNumber! }))
        : null,
    });
  }
  return findings;
}
