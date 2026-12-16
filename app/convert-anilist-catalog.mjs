import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

const episodeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  number: z.number().int().min(0),
  title: z.string().max(255).optional().nullable(),
  thumbnail: z.string().max(2048).optional().nullable(),
  duration: z.string().max(64).optional().nullable(),
  synopsis: z.string().max(10000).optional().nullable(),
  videoUrl: z.string().max(2048).optional().nullable(),
  videoUrl2: z.string().max(2048).optional().nullable(),
  videoUrl3: z.string().max(2048).optional().nullable(),
  videoUrl4: z.string().max(2048).optional().nullable(),
  videoUrl5: z.string().max(2048).optional().nullable(),
  hikariPlayerEpisodeId: z.string().max(255).optional().nullable(),
  audio: z.enum(["sub", "dub"]).nullable().optional(),
  recentBadges: z
    .object({
      lancamento: z.boolean().optional(),
      novo: z.boolean().optional(),
      final: z.boolean().optional(),
    })
    .optional()
    .nullable(),
  published: z.boolean().optional(),
});

const seasonSchema = z.object({
  id: z.string().optional().nullable(),
  number: z.number().int().min(1),
  title: z.string().max(255).optional().nullable(),
  position: z.number().int().min(0).optional().nullable(),
  episodes: z.array(episodeSchema).default([]),
});

const animeSchema = z.object({
  id: z.string().trim().min(1).max(128),
  titleRomaji: z.string().max(255).optional().nullable(),
  titleEnglish: z.string().max(255).optional().nullable(),
  titleNative: z.string().max(255).optional().nullable(),
  cover: z.string().max(2048).optional().nullable(),
  banner: z.string().max(2048).optional().nullable(),
  synopsis: z.string().max(15000).optional().nullable(),
  score: z.number().min(0).max(100).optional().nullable(),
  genres: z.array(z.string().max(64)).default([]),
  format: z.string().max(32).optional().nullable(),
  status: z.string().max(32).optional().nullable(),
  episodesCount: z.number().int().optional().nullable(),
  season: z.string().max(32).optional().nullable(),
  year: z.number().int().optional().nullable(),
  trailerId: z.string().max(255).optional().nullable(),
  anilistId: z.number().int().optional().nullable(),
  malId: z.number().int().optional().nullable(),
  kitsuId: z.number().int().optional().nullable(),
  duplicateOfId: z.string().max(128).optional().nullable(),
  hidden: z.boolean().optional().nullable(),
  seasons: z.array(seasonSchema).default([]),
});

function parsePositiveIntId(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.trunc(val);
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

function runConverter() {
  console.log("=== [Hikari] Iniciando Conversor Local de Catálogo AniList ===");

  const anilistPath = path.resolve(process.cwd(), "hikari-anilist-catalog.json");
  const backupPath = path.resolve(process.cwd(), "hikari-catalog-backup.json");

  let rawAnilist: any = { metadata: {}, currentSeason: [], finishedSeasons: [], announced: [], airingCalendar: [] };
  if (fs.existsSync(anilistPath)) {
    try {
      rawAnilist = JSON.parse(fs.readFileSync(anilistPath, "utf8"));
    } catch (err) {
      console.error("[Erro] Falha ao parsear hikari-anilist-catalog.json:", err);
      process.exit(1);
    }
  } else {
    console.log("[Info] hikari-anilist-catalog.json não encontrado. Usando dados de demonstração/exemplo.");
    rawAnilist = {
      metadata: { exportedAt: new Date().toISOString() },
      currentSeason: [
        {
          id: 999999,
          title: { romaji: "New Test Anime", english: "New Test English", native: "テスト" },
          coverImage: { large: "https://s4.anilist.co/file/test.jpg" },
          bannerImage: "https://s4.anilist.co/file/test-banner.jpg",
          description: "Sinopse de teste",
          averageScore: 88,
          genres: ["Action"],
          format: "TV",
          status: "RELEASING",
          episodes: 12,
          season: "SPRING",
          startDate: { year: 2026 },
          idMal: 999999,
        },
      ],
      finishedSeasons: [],
      announced: [],
      airingCalendar: [{ id: 1, media: { id: 999999 } }],
    };
  }

  let existingAnimes: any[] = [];
  if (fs.existsSync(backupPath)) {
    try {
      const parsedBackup = JSON.parse(fs.readFileSync(backupPath, "utf8"));
      existingAnimes = parsedBackup.catalog || parsedBackup.animes || [];
    } catch (err) {
      console.warn("[Aviso] Falha ao ler hikari-catalog-backup.json. Assumindo catálogo vazio:", err);
    }
  }

  const existingAnilistIds = new Set<number>();
  const existingMalIds = new Set<number>();
  const existingKitsuIds = new Set<number>();
  const existingCanonicalIds = new Set<string>();

  for (const item of existingAnimes) {
    if (item.id) existingCanonicalIds.add(String(item.id).trim().toLowerCase());
    const aId = parsePositiveIntId(item.anilistId) ?? parsePositiveIntId(item.id);
    if (aId) existingAnilistIds.add(aId);
    const mId = parsePositiveIntId(item.malId);
    if (mId) existingMalIds.add(mId);
    const kId = parsePositiveIntId(item.kitsuId);
    if (kId) existingKitsuIds.add(kId);
  }

  const incomingPool: any[] = [
    ...(Array.isArray(rawAnilist.currentSeason) ? rawAnilist.currentSeason : []),
    ...(Array.isArray(rawAnilist.finishedSeasons) ? rawAnilist.finishedSeasons : []),
    ...(Array.isArray(rawAnilist.announced) ? rawAnilist.announced : []),
    ...(Array.isArray(rawAnilist.animes) ? rawAnilist.animes : []),
  ];

  let totalInputCount = incomingPool.length;
  let duplicateCount = 0;
  let reviewCount = 0;
  let newValidCount = 0;
  const validationErrors: string[] = [];

  const newAnimesList: any[] = [];
  const reviewList: any[] = [];
  const seenIncomingIds = new Set<string>();

  for (const raw of incomingPool) {
    const anilistId = parsePositiveIntId(raw?.id);
    const malId = parsePositiveIntId(raw?.idMal ?? raw?.malId);
    const kitsuId = parsePositiveIntId(raw?.kitsuId);

    if (!anilistId) {
      reviewCount++;
      reviewList.push({
        reason: "ID AniList ausente ou inválido no registro de origem",
        raw,
      });
      continue;
    }

    const stringId = String(anilistId);

    if (seenIncomingIds.has(stringId)) {
      duplicateCount++;
      continue;
    }
    seenIncomingIds.add(stringId);

    const matchesExisting =
      existingAnilistIds.has(anilistId) ||
      (malId !== null && existingMalIds.has(malId)) ||
      (kitsuId !== null && existingKitsuIds.has(kitsuId)) ||
      existingCanonicalIds.has(stringId) ||
      existingCanonicalIds.has(`anilist-${stringId}`);

    if (matchesExisting) {
      duplicateCount++;
      continue;
    }

    const titleRomaji = raw?.title?.romaji || raw?.titleRomaji || raw?.title || `Anime ${anilistId}`;
    const titleEnglish = raw?.title?.english || raw?.titleEnglish || null;
    const titleNative = raw?.title?.native || raw?.titleNative || null;
    const cover = raw?.coverImage?.large || raw?.coverImage?.medium || raw?.cover || null;
    const banner = raw?.bannerImage || raw?.banner || null;
    const synopsis = raw?.description || raw?.synopsis || null;
    const score = parsePositiveIntId(raw?.averageScore ?? raw?.score);
    const genres = Array.isArray(raw?.genres) ? raw.genres.map(String) : [];
    const format = raw?.format ? String(raw.format).trim().toUpperCase() : "TV";
    const status = raw?.status ? String(raw.status).trim().toUpperCase() : "FINISHED";
    const episodesCount = parsePositiveIntId(raw?.episodes ?? raw?.episodesCount);
    const season = raw?.season ? String(raw.season).trim().toUpperCase() : null;
    const year = parsePositiveIntId(raw?.startDate?.year ?? raw?.year);

    const convertedAnime = {
      id: stringId,
      titleRomaji,
      titleEnglish,
      titleNative,
      cover,
      banner,
      synopsis,
      score: score !== null ? Math.min(100, Math.round(score)) : null,
      genres,
      format,
      status,
      episodesCount,
      season,
      year,
      anilistId,
      malId,
      kitsuId,
      hidden: false,
      seasons: [],
    };

    const zodResult = animeSchema.safeParse(convertedAnime);
    if (!zodResult.success) {
      validationErrors.push(`Anime ID ${anilistId}: ${zodResult.error.issues.map((i) => i.message).join(", ")}`);
      reviewCount++;
      reviewList.push({
        reason: "Falha na validação do schema Zod do Hikari",
        errors: zodResult.error.issues,
        raw,
      });
      continue;
    }

    newAnimesList.push(zodResult.data);
    newValidCount++;
  }

  const outputDir = process.cwd();

  const newPackage = {
    version: "2.0",
    exportedAt: new Date().toISOString(),
    type: "imported_anilist_catalog",
    counts: { animes: newAnimesList.length },
    animes: newAnimesList,
  };

  const reviewPackage = {
    version: "2.0",
    exportedAt: new Date().toISOString(),
    type: "review_anilist_catalog",
    counts: { items: reviewList.length },
    items: reviewList,
  };

  const report = {
    generatedAt: new Date().toISOString(),
    totalInputRecords: totalInputCount,
    duplicatesIdentified: duplicateCount,
    newValidRecords: newValidCount,
    reviewRecords: reviewCount,
    validationErrorsCount: validationErrors.length,
    validationErrors,
  };

  fs.writeFileSync(path.join(outputDir, "hikari-import-new.json"), JSON.stringify(newPackage, null, 2), "utf8");
  fs.writeFileSync(path.join(outputDir, "hikari-import-review.json"), JSON.stringify(reviewPackage, null, 2), "utf8");
  fs.writeFileSync(path.join(outputDir, "hikari-import-report.json"), JSON.stringify(report, null, 2), "utf8");

  console.log("=== Conversão Concluída com Sucesso ===");
  console.log(`- Registros de Entrada: ${totalInputCount}`);
  console.log(`- Duplicatas/Existentes Filtradas: ${duplicateCount}`);
  console.log(`- Novos Registros Prontos (hikari-import-new.json): ${newValidCount}`);
  console.log(`- Registros para Revisão (hikari-import-review.json): ${reviewCount}`);
  console.log(`- Relatório Gerado (hikari-import-report.json)`);
}

runConverter();
