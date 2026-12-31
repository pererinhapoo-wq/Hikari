import type { SlimAnime, TodayEpisodeInfo } from "@/lib/types";
import { getTodayRangeSaoPaulo } from "@/lib/calendar-timezone";

const TAIZEN_GRAPHQL = "https://taizen.moe/api/graphql";
const PAGE_SIZE = 100;

type TaizenAnime = {
  id: number;
  title?: {
    preferred?: string | null;
    romaji?: string | null;
    native?: string | null;
  } | null;
  coverImage?: {
    large?: string | null;
    medium?: string | null;
    extraLarge?: string | null;
  } | null;
  format?: string | null;
  status?: string | null;
  isAdult?: boolean | null;
  externalIds?: {
    kitsu?: number | null;
  } | null;
};

type TaizenScheduleEntry = {
  airingAt: number;
  episode: { number: number };
  anime: TaizenAnime;
};

type TaizenScheduleResponse = {
  data?: {
    airingSchedule?: {
      pageInfo?: { total?: number };
      items?: TaizenScheduleEntry[];
    } | null;
  };
  errors?: Array<{ message?: string }>;
};

export type TaizenWeeklyScheduleItem = {
  id: number;
  airingAt: number;
  episode: number;
  media: {
    id: number;
    animeId: string;
    title: { romaji: string; english: string; native: string };
    coverImage: { large: string; medium: string; extraLarge: string };
    bannerImage: string;
    genres: string[];
    format: string;
    status: string;
  };
};

async function fetchTaizenSchedulePage(
  from: number,
  to: number,
  page: number,
): Promise<{ total: number; items: TaizenScheduleEntry[] }> {
  const query = `
    query HikariAiringSchedule {
      airingSchedule(from: ${from}, to: ${to}, page: ${page}, perPage: ${PAGE_SIZE}) {
        pageInfo { total }
        items {
          airingAt
          episode { number }
          anime {
            id
            title { preferred romaji native }
            coverImage { large medium extraLarge }
            format
            status
            isAdult
            externalIds { kitsu }
          }
        }
      }
    }
  `;
  const url = new URL(TAIZEN_GRAPHQL);
  url.searchParams.set("query", query);

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Hikari/1.0 (anime calendar)",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Taizen schedule indisponível (${response.status})`);
  }

  const payload = (await response.json()) as TaizenScheduleResponse;
  if (payload.errors?.length) {
    throw new Error(
      payload.errors.map((error) => error.message || "GraphQL error").join("; "),
    );
  }

  const schedule = payload.data?.airingSchedule;
  if (!schedule) {
    throw new Error("Taizen não retornou a programação solicitada");
  }

  return {
    total: Number(schedule.pageInfo?.total) || 0,
    items: Array.isArray(schedule.items) ? schedule.items : [],
  };
}

function mapScheduleEntry(entry: TaizenScheduleEntry): TaizenWeeklyScheduleItem | null {
  const anime = entry.anime;
  const kitsuId = Number(anime?.externalIds?.kitsu);
  const episode = Number(entry.episode?.number);
  const airingAt = Number(entry.airingAt);

  // Sem ID Kitsu não há como abrir o detalhe correspondente com segurança no Hikari.
  if (
    anime?.isAdult === true ||
    !Number.isInteger(kitsuId) ||
    kitsuId <= 0 ||
    !Number.isInteger(episode) ||
    episode < 1 ||
    !Number.isFinite(airingAt) ||
    airingAt <= 0
  ) {
    return null;
  }

  const preferred = anime.title?.preferred?.trim() || "";
  const romaji = anime.title?.romaji?.trim() || preferred;
  const native = anime.title?.native?.trim() || "";

  return {
    id: anime.id * 10000 + episode,
    airingAt,
    episode,
    media: {
      id: anime.id,
      animeId: `kitsu-${kitsuId}`,
      title: {
        romaji: romaji || preferred || `Anime ${anime.id}`,
        english: preferred || romaji || `Anime ${anime.id}`,
        native,
      },
      coverImage: {
        large: anime.coverImage?.large || "",
        medium: anime.coverImage?.medium || anime.coverImage?.large || "",
        extraLarge: anime.coverImage?.extraLarge || anime.coverImage?.large || "",
      },
      bannerImage: "",
      genres: [],
      format: anime.format || "ANIME",
      status: anime.status || "RELEASING",
    },
  };
}

export type TaizenScheduleCompletenessAnomalyCode =
  | "invalid_page_response"
  | "missing_page"
  | "unexpected_empty_page"
  | "duplicate_page"
  | "incomplete_page"
  | "total_mismatch"
  | "total_changed_during_pagination"
  | "page_limit_exceeded"
  | "fetch_failed";

export interface TaizenScheduleCompletenessAnomaly {
  code: TaizenScheduleCompletenessAnomalyCode;
  page?: number;
  message: string;
}

export interface TaizenScheduleRawPage {
  total: unknown;
  items: unknown;
}

export interface TaizenScheduleWindowFetchResult {
  items: TaizenWeeklyScheduleItem[];
  window: { fromSec: number; toSec: number };
  complete: boolean;
  expectedTotal: number | null;
  rawItemsReceived: number;
  filteredOutCount: number;
  expectedPages: number | null;
  receivedPages: number;
  missingPages: number[];
  duplicatePages: number[];
  anomalies: TaizenScheduleCompletenessAnomaly[];
}

export interface FetchTaizenWindowOptions {
  enrichImages?: boolean;
  /** Função injetável de paginação para testes isolados da validação de completude. */
  fetchPageFn?: (from: number, to: number, page: number) => Promise<TaizenScheduleRawPage>;
}

function validateTaizenRawPage(
  rawPage: TaizenScheduleRawPage,
  pageNumber: number,
):
  | { ok: true; total: number; items: TaizenScheduleEntry[] }
  | { ok: false; anomaly: TaizenScheduleCompletenessAnomaly } {
  if (!rawPage || typeof rawPage !== "object") {
    return {
      ok: false,
      anomaly: {
        code: "invalid_page_response",
        page: pageNumber,
        message: `Página Taizen ${pageNumber} retornou resposta nula ou inválida.`,
      },
    };
  }

  const totalNum = rawPage.total;
  if (
    typeof totalNum !== "number" ||
    !Number.isSafeInteger(totalNum) ||
    totalNum < 0
  ) {
    return {
      ok: false,
      anomaly: {
        code: "invalid_page_response",
        page: pageNumber,
        message: `Página Taizen ${pageNumber} sem pageInfo.total inteiro válido (${String(rawPage.total)}).`,
      },
    };
  }

  if (!Array.isArray(rawPage.items)) {
    return {
      ok: false,
      anomaly: {
        code: "invalid_page_response",
        page: pageNumber,
        message: `Página Taizen ${pageNumber} sem array válido em items.`,
      },
    };
  }

  if (rawPage.items.length > PAGE_SIZE) {
    return {
      ok: false,
      anomaly: {
        code: "invalid_page_response",
        page: pageNumber,
        message: `Página Taizen ${pageNumber} retornou ${rawPage.items.length} itens (acima de PAGE_SIZE=${PAGE_SIZE}).`,
      },
    };
  }

  for (let i = 0; i < rawPage.items.length; i += 1) {
    const entry = rawPage.items[i] as Partial<TaizenScheduleEntry> | null | undefined;
    if (!entry || typeof entry !== "object") {
      return {
        ok: false,
        anomaly: {
          code: "invalid_page_response",
          page: pageNumber,
          message: `Página Taizen ${pageNumber} contém item inválido no índice ${i}.`,
        },
      };
    }
    if (
      typeof entry.airingAt !== "number" ||
      !Number.isFinite(entry.airingAt) ||
      !entry.episode ||
      typeof entry.episode !== "object" ||
      typeof entry.episode.number !== "number" ||
      !Number.isFinite(entry.episode.number) ||
      !entry.anime ||
      typeof entry.anime !== "object" ||
      typeof entry.anime.id !== "number" ||
      !Number.isFinite(entry.anime.id)
    ) {
      return {
        ok: false,
        anomaly: {
          code: "invalid_page_response",
          page: pageNumber,
          message: `Página Taizen ${pageNumber} contém estrutura incompleta no índice ${i}.`,
        },
      };
    }
  }

  return {
    ok: true,
    total: totalNum,
    items: rawPage.items as TaizenScheduleEntry[],
  };
}

function buildTaizenPageSignature(items: TaizenScheduleEntry[]): string {
  return items
    .map((entry) => `${entry.anime.id}:${entry.episode.number}:${Math.floor(entry.airingAt)}`)
    .sort()
    .join("|");
}

async function fetchTaizenSchedulePageRaw(
  from: number,
  to: number,
  page: number,
): Promise<TaizenScheduleRawPage> {
  const query = `
    query HikariAiringSchedule {
      airingSchedule(from: ${from}, to: ${to}, page: ${page}, perPage: ${PAGE_SIZE}) {
        pageInfo { total }
        items {
          airingAt
          episode { number }
          anime {
            id
            title { preferred romaji native }
            coverImage { large medium extraLarge }
            format
            status
            isAdult
            externalIds { kitsu }
          }
        }
      }
    }
  `;
  const url = new URL(TAIZEN_GRAPHQL);
  url.searchParams.set("query", query);

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      "User-Agent": "Hikari/1.0 (anime calendar)",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    throw new Error(`Taizen schedule indisponível (${response.status})`);
  }

  const payload = (await response.json()) as TaizenScheduleResponse;
  if (payload.errors?.length) {
    throw new Error(
      payload.errors.map((error) => error.message || "GraphQL error").join("; "),
    );
  }

  const schedule = payload.data?.airingSchedule;
  if (!schedule) {
    throw new Error("Taizen não retornou a programação solicitada");
  }

  return {
    total: schedule.pageInfo?.total,
    items: schedule.items,
  };
}

/**
 * Consulta paginada Taizen com validação estrita de completude para sincronização incremental.
 * Não descarta falhas nem presume que uma página parcial/repetida representa a janela completa.
 */
export async function fetchTaizenScheduleWindowDetailed(
  startTimestamp: number,
  endTimestamp: number,
  options: FetchTaizenWindowOptions = {},
): Promise<TaizenScheduleWindowFetchResult> {
  const from = Math.floor(startTimestamp);
  const to = Math.floor(endTimestamp) + 1;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 1 ||
    to <= from ||
    to - from > 31 * 24 * 60 * 60
  ) {
    throw new Error("Intervalo inválido para a programação Taizen");
  }

  const fetchPageFn = options.fetchPageFn ?? fetchTaizenSchedulePageRaw;
  const anomalies: TaizenScheduleCompletenessAnomaly[] = [];
  const missingPages: number[] = [];
  const duplicatePages: number[] = [];
  const window = { fromSec: from, toSec: Math.floor(endTimestamp) };

  let rawFirstPage: TaizenScheduleRawPage;
  try {
    rawFirstPage = await fetchPageFn(from, to, 1);
  } catch (error) {
    anomalies.push({
      code: "fetch_failed",
      page: 1,
      message: `Falha ao consultar página 1 do Taizen: ${error instanceof Error ? error.message : String(error)}`,
    });
    return {
      items: [],
      window,
      complete: false,
      expectedTotal: null,
      rawItemsReceived: 0,
      filteredOutCount: 0,
      expectedPages: null,
      receivedPages: 0,
      missingPages: [1],
      duplicatePages: [],
      anomalies,
    };
  }

  const validatedFirst = validateTaizenRawPage(rawFirstPage, 1);
  if (!validatedFirst.ok) {
    anomalies.push(validatedFirst.anomaly);
    return {
      items: [],
      window,
      complete: false,
      expectedTotal: null,
      rawItemsReceived: 0,
      filteredOutCount: 0,
      expectedPages: null,
      receivedPages: 0,
      missingPages: [1],
      duplicatePages: [],
      anomalies,
    };
  }

  const expectedTotal = validatedFirst.total;
  const expectedPages = expectedTotal === 0 ? 1 : Math.ceil(expectedTotal / PAGE_SIZE);
  if (expectedPages > 500) {
    anomalies.push({
      code: "page_limit_exceeded",
      message: `A programação Taizen excedeu o limite de 500 páginas (${expectedPages} páginas para total=${expectedTotal}).`,
    });
    return {
      items: [],
      window,
      complete: false,
      expectedTotal,
      rawItemsReceived: validatedFirst.items.length,
      filteredOutCount: 0,
      expectedPages,
      receivedPages: 1,
      missingPages: [],
      duplicatePages: [],
      anomalies,
    };
  }

  const validPages: Array<{ page: number; total: number; items: TaizenScheduleEntry[] }> = [
    { page: 1, total: validatedFirst.total, items: validatedFirst.items },
  ];
  const seenSignatures = new Set<string>();

  if (expectedTotal === 0) {
    if (validatedFirst.items.length > 0) {
      anomalies.push({
        code: "total_mismatch",
        page: 1,
        message: `Taizen informou total=0, mas retornou ${validatedFirst.items.length} itens na página 1.`,
      });
    }
  } else {
    if (validatedFirst.items.length === 0) {
      anomalies.push({
        code: "unexpected_empty_page",
        page: 1,
        message: `Página Taizen 1 veio vazia apesar de total=${expectedTotal}.`,
      });
    } else if (expectedPages > 1 && validatedFirst.items.length < PAGE_SIZE) {
      anomalies.push({
        code: "incomplete_page",
        page: 1,
        message: `Página Taizen 1 incompleta: recebeu ${validatedFirst.items.length} itens (esperado ${PAGE_SIZE} para total=${expectedTotal}).`,
      });
    }
    if (validatedFirst.items.length > 0) {
      seenSignatures.add(buildTaizenPageSignature(validatedFirst.items));
    }
  }

  if (expectedPages > 1) {
    const pageNumbers = Array.from({ length: expectedPages - 1 }, (_, index) => index + 2);
    const settled = await Promise.allSettled(
      pageNumbers.map(async (pageNumber) => ({
        pageNumber,
        raw: await fetchPageFn(from, to, pageNumber),
      })),
    );

    for (let i = 0; i < settled.length; i += 1) {
      const pageNumber = pageNumbers[i]!;
      const outcome = settled[i]!;
      if (outcome.status === "rejected") {
        missingPages.push(pageNumber);
        anomalies.push({
          code: "missing_page",
          page: pageNumber,
          message: `Página Taizen ${pageNumber} falhou ou está ausente: ${outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)}`,
        });
        continue;
      }

      const validated = validateTaizenRawPage(outcome.value.raw, pageNumber);
      if (!validated.ok) {
        missingPages.push(pageNumber);
        anomalies.push(validated.anomaly);
        continue;
      }

      if (validated.total !== expectedTotal) {
        anomalies.push({
          code: "total_changed_during_pagination",
          page: pageNumber,
          message: `Total Taizen mudou durante a paginação: página 1=${expectedTotal}, página ${pageNumber}=${validated.total}.`,
        });
      }

      if (validated.items.length === 0) {
        anomalies.push({
          code: "unexpected_empty_page",
          page: pageNumber,
          message: `Página Taizen ${pageNumber} veio vazia inesperadamente (expectedPages=${expectedPages}, total=${expectedTotal}).`,
        });
      } else {
        if (pageNumber < expectedPages && validated.items.length < PAGE_SIZE) {
          anomalies.push({
            code: "incomplete_page",
            page: pageNumber,
            message: `Página intermediária Taizen ${pageNumber} incompleta: recebeu ${validated.items.length} itens (esperado ${PAGE_SIZE}).`,
          });
        }
        const sig = buildTaizenPageSignature(validated.items);
        if (seenSignatures.has(sig)) {
          duplicatePages.push(pageNumber);
          anomalies.push({
            code: "duplicate_page",
            page: pageNumber,
            message: `Página Taizen ${pageNumber} repetiu exatamente os mesmos itens de uma página anterior.`,
          });
        } else {
          seenSignatures.add(sig);
        }
      }

      validPages.push({ page: pageNumber, total: validated.total, items: validated.items });
    }
  }

  validPages.sort((a, b) => a.page - b.page);
  const allRawItems = validPages.flatMap((p) => p.items);
  const rawItemsReceived = allRawItems.length;

  if (rawItemsReceived !== expectedTotal) {
    anomalies.push({
      code: "total_mismatch",
      message: `Total de itens Taizen divergente: esperado ${expectedTotal}, recebido ${rawItemsReceived} em ${validPages.length}/${expectedPages} páginas.`,
    });
  }

  const mappedItems = allRawItems
    .map(mapScheduleEntry)
    .filter((item): item is TaizenWeeklyScheduleItem => item !== null);
  const filteredOutCount = rawItemsReceived - mappedItems.length;

  const enrichedItems = mappedItems;

  const sortedItems = enrichedItems.sort(
    (a, b) => a.airingAt - b.airingAt || a.episode - b.episode,
  );

  const complete =
    anomalies.length === 0 &&
    missingPages.length === 0 &&
    duplicatePages.length === 0 &&
    validPages.length === expectedPages &&
    rawItemsReceived === expectedTotal;

  return {
    items: sortedItems,
    window,
    complete,
    expectedTotal,
    rawItemsReceived,
    filteredOutCount,
    expectedPages,
    receivedPages: validPages.length,
    missingPages,
    duplicatePages,
    anomalies,
  };
}

export async function fetchWeeklyScheduleFromTaizen(
  startTimestamp: number,
  endTimestamp: number,
  options: { enrichImages?: boolean } = {},
): Promise<TaizenWeeklyScheduleItem[]> {
  const from = Math.floor(startTimestamp);
  const to = Math.floor(endTimestamp) + 1;
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 1 ||
    to <= from ||
    to - from > 31 * 24 * 60 * 60
  ) {
    throw new Error("Intervalo inválido para a programação Taizen");
  }

  const firstPage = await fetchTaizenSchedulePage(from, to, 1);
  const pageCount = Math.ceil(firstPage.total / PAGE_SIZE);
  if (pageCount > 500) {
    throw new Error("A programação Taizen excedeu o limite de páginas");
  }

  const remainingPages = await Promise.all(
    Array.from({ length: Math.max(0, pageCount - 1) }, (_, index) =>
      fetchTaizenSchedulePage(from, to, index + 2),
    ),
  );

  const mappedItems = [firstPage, ...remainingPages]
    .flatMap((page) => page.items)
    .map(mapScheduleEntry)
    .filter((item): item is TaizenWeeklyScheduleItem => item !== null);

  const enrichedItems = mappedItems;
  return enrichedItems.sort(
    (a, b) => a.airingAt - b.airingAt || a.episode - b.episode,
  );
}

export async function fetchTodayScheduleFromTaizen(): Promise<SlimAnime[]> {
  const { startTimestamp, endTimestamp } = getTodayRangeSaoPaulo();
  const entries = await fetchWeeklyScheduleFromTaizen(startTimestamp, endTimestamp);
  const byAnime = new Map<string, SlimAnime>();

  for (const item of entries) {
    const animeId = item.media.animeId;
    const kitsuId = Number(animeId.replace("kitsu-", ""));
    const episode: TodayEpisodeInfo = {
      id: String(item.id),
      number: item.episode,
      airingAt: item.airingAt,
    };
    const existing = byAnime.get(animeId);

    if (existing) {
      const episodes = [...(existing.todayUpcomingEpisodes ?? []), episode]
        .sort((a, b) => a.airingAt - b.airingAt || a.number - b.number);
      existing.todayUpcomingEpisodes = episodes;
      existing.todayEpisode = episodes[0];
      continue;
    }

    byAnime.set(animeId, {
      id: animeId,
      kitsuId,
      anilistId: item.media.id,
      titles: item.media.title,
      cover: item.media.coverImage.large || item.media.coverImage.medium || "",
      banner: "",
      synopsis: "",
      score: null,
      genres: [],
      format: item.media.format,
      status: item.media.status,
      episodesCount: null,
      season: null,
      year: null,
      trailerId: null,
      source: "taizen",
      todayEpisode: episode,
      todayUpcomingEpisodes: [episode],
    });
  }

  return [...byAnime.values()].sort(
    (a, b) =>
      (a.todayEpisode?.airingAt ?? Number.MAX_SAFE_INTEGER) -
      (b.todayEpisode?.airingAt ?? Number.MAX_SAFE_INTEGER),
  );
}
