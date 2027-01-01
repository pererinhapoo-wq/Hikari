import { createFileRoute } from "@tanstack/react-router";
import { assertSameSiteRequest, CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { requireAdminUser, AdminGuardError } from "@/lib/auth/admin-guard";

type KitsuResource = {
  id: string;
  type?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: Array<{ id: string; type: string }> }>;
};

function cleanText(value: unknown): string {
  return typeof value === "string" ? value.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() : "";
}

function imageUrl(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const image = value as Record<string, unknown>;
  for (const key of ["large", "original", "medium", "small"]) {
    const candidate = image[key];
    if (typeof candidate === "string" && /^https:\/\//i.test(candidate)) return candidate;
  }
  return null;
}

function mapStatus(value: unknown): string {
  switch (String(value ?? "").toLowerCase()) {
    case "current": return "RELEASING";
    case "finished": return "FINISHED";
    case "upcoming": return "NOT_YET_RELEASED";
    default: return "FINISHED";
  }
}

function mapSeason(date: string): { year: number | null; season: string | null } {
  if (!date) return { year: null, season: null };
  const parsed = new Date(date);
  if (Number.isNaN(parsed.getTime())) return { year: null, season: null };
  const month = parsed.getUTCMonth();
  return {
    year: parsed.getUTCFullYear(),
    season: month <= 2 ? "WINTER" : month <= 5 ? "SPRING" : month <= 8 ? "SUMMER" : "FALL",
  };
}

export const Route = createFileRoute("/api/admin/kitsu-image-search")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        try {
          assertSameSiteRequest();
          await requireAdminUser(request);
          const url = new URL(request.url);
          const query = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
          if (query.length < 2) {
            return Response.json({ error: "Digite pelo menos 2 caracteres para pesquisar." }, { status: 400 });
          }

          const kitsuUrl = new URL("https://kitsu.io/api/edge/anime");
          kitsuUrl.searchParams.set("filter[text]", query);
          kitsuUrl.searchParams.set("page[limit]", "10");
          kitsuUrl.searchParams.set("include", "genres,categories,mappings");

          const response = await fetch(kitsuUrl, {
            headers: { Accept: "application/vnd.api+json", "User-Agent": "Hikari-Admin/1.0" },
            signal: AbortSignal.timeout(10000),
          });
          if (!response.ok) {
            return Response.json(
              { error: response.status === 429 ? "O Kitsu limitou temporariamente as pesquisas. Aguarde um pouco." : "Não foi possível consultar o Kitsu agora." },
              { status: response.status === 429 ? 429 : 502 },
            );
          }

          const payload = await response.json() as { data?: KitsuResource[]; included?: KitsuResource[] };
          const included = new Map((payload.included ?? []).map((item) => [`${item.type ?? ""}:${item.id}`, item]));
          const items = (payload.data ?? []).slice(0, 10).map((anime) => {
            const attrs = anime.attributes ?? {};
            const titles = (attrs.titles && typeof attrs.titles === "object" ? attrs.titles : {}) as Record<string, unknown>;
            const titleRomaji = cleanText(titles.en_jp) || cleanText(attrs.canonicalTitle);
            const titleEnglish = cleanText(titles.en) || cleanText(titles.en_us);
            const titleNative = cleanText(titles.ja_jp);
            const title = cleanText(attrs.canonicalTitle) || titleRomaji || titleEnglish || titleNative || `Anime ${anime.id}`;
            const refs = anime.relationships?.mappings?.data ?? [];
            let anilistId: number | null = null;
            let malId: number | null = null;
            for (const ref of refs) {
              const mapping = included.get(`${ref.type}:${ref.id}`);
              const mappingAttrs = mapping?.attributes ?? {};
              const site = String(mappingAttrs.externalSite ?? "").toLowerCase();
              const externalId = Number(mappingAttrs.externalId);
              if (!Number.isSafeInteger(externalId) || externalId <= 0) continue;
              if (site === "anilist/anime" && anilistId === null) anilistId = externalId;
              if (site === "myanimelist/anime" && malId === null) malId = externalId;
            }
            const genres = new Set<string>();
            for (const relName of ["genres", "categories"]) {
              for (const ref of anime.relationships?.[relName]?.data ?? []) {
                const rel = included.get(`${ref.type}:${ref.id}`);
                const relAttrs = rel?.attributes ?? {};
                const genre = cleanText(relAttrs.title) || cleanText(relAttrs.name);
                if (genre) genres.add(genre);
              }
            }
            const startDate = typeof attrs.startDate === "string" ? attrs.startDate : "";
            const { year, season } = mapSeason(startDate);
            const scoreValue = attrs.averageRating == null ? Number.NaN : Number(attrs.averageRating);
            const episodeCount = Number(attrs.episodeCount);
            return {
              id: anime.id,
              kitsuId: Number(anime.id),
              title,
              titleRomaji,
              titleEnglish,
              titleNative,
              synopsis: cleanText(attrs.synopsis) || cleanText(attrs.description),
              coverUrl: imageUrl(attrs.posterImage),
              bannerUrl: imageUrl(attrs.coverImage),
              format: cleanText(attrs.subtype).toUpperCase() || "TV",
              status: mapStatus(attrs.status),
              episodesCount: Number.isSafeInteger(episodeCount) && episodeCount > 0 ? episodeCount : null,
              year,
              season,
              trailerId: cleanText(attrs.youtubeVideoId) || null,
              score: Number.isFinite(scoreValue) ? Math.max(0, Math.min(100, Math.round(scoreValue))) : null,
              anilistId,
              malId,
              genres: Array.from(genres).sort((a, b) => a.localeCompare(b)),
            };
          });
          return Response.json({ items });
        } catch (err) {
          if (err instanceof CrossSiteRequestError) {
            return Response.json({ error: "Origem cruzada não permitida." }, { status: err.status });
          }
          if (err instanceof AdminGuardError) {
            return Response.json({ error: err.message }, { status: err.status });
          }
          console.error("[api/admin/kitsu-image-search] Erro:", err);
          return Response.json({ error: "Erro interno ao consultar o Kitsu." }, { status: 500 });
        }
      },
    },
  },
});
