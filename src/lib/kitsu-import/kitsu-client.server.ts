import type {
  KitsuAnimeAttributes,
  KitsuEpisodeAttributes,
  KitsuJsonApiResponse,
  KitsuResource,
} from "./types";

export const DEFAULT_KITSU_BASE_URL = "https://kitsu.io/api/edge";
export const KITSU_MAX_PAGE_LIMIT = 20;

export interface KitsuClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  minDelayMs?: number;
  maxRetries?: number;
  baseBackoffMs?: number;
  timeoutMs?: number;
  maxPagesPerResource?: number;
  sleepImpl?: (ms: number) => Promise<void>;
  onRequest?: (url: string, attempt: number) => void;
}

export interface KitsuPaginatedResult {
  data: KitsuResource[];
  included: KitsuResource[];
  pagesFetched: number;
  truncated: boolean;
  incompleteResponse: boolean;
  maxPagesReachedWithoutEndConfirmation: boolean;
  recoveredFailures: number;
  nextUrl: string | null;
}

export interface KitsuClientStats {
  pagesFetched: number;
  recoveredFailures: number;
  unrecoveredFailures: number;
}

export function sanitizeKitsuErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "Erro desconhecido");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/(authToken|token|password|secret|apikey|api_key)=([^&\s]+)/gi, "$1=[REDACTED]")
    .slice(0, 400);
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.min(60_000, Math.max(0, parsedDate - Date.now()));
  }
  return null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export class KitsuApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly minDelayMs: number;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly timeoutMs: number;
  private readonly maxPagesPerResource: number;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly onRequest?: (url: string, attempt: number) => void;
  private lastRequestAt = 0;
  private stats: KitsuClientStats = {
    pagesFetched: 0,
    recoveredFailures: 0,
    unrecoveredFailures: 0,
  };

  constructor(options: KitsuClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_KITSU_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
    this.minDelayMs = Math.max(0, options.minDelayMs ?? 150);
    this.maxRetries = Math.max(0, options.maxRetries ?? 5);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 1_000);
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000);
    this.maxPagesPerResource = Math.max(1, options.maxPagesPerResource ?? 250);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.onRequest = options.onRequest;
  }

  getStats(): KitsuClientStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats = {
      pagesFetched: 0,
      recoveredFailures: 0,
      unrecoveredFailures: 0,
    };
  }

  private resolveUrl(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) {
      const target = new URL(pathOrUrl);
      const allowed = new URL(this.baseUrl);
      if (target.origin !== allowed.origin) {
        throw new Error(`Kitsu pagination URL aponta para origem inesperada: ${target.origin}`);
      }
      return target.toString();
    }
    const cleanPath = pathOrUrl.startsWith("/") ? pathOrUrl : `/${pathOrUrl}`;
    return `${this.baseUrl}${cleanPath}`;
  }

  async getJson<TData = KitsuResource | KitsuResource[]>(
    pathOrUrl: string,
  ): Promise<KitsuJsonApiResponse<TData>> {
    const url = this.resolveUrl(pathOrUrl);

    let lastError: unknown = null;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.minDelayMs > 0) {
        const elapsed = Date.now() - this.lastRequestAt;
        if (elapsed < this.minDelayMs) {
          await this.sleepImpl(this.minDelayMs - elapsed);
        }
      }
      this.lastRequestAt = Date.now();
      this.onRequest?.(url, attempt);

      try {
        const response = await this.fetchImpl(url, {
          headers: {
            Accept: "application/vnd.api+json",
            "User-Agent": "HikariCatalogImporter/1.0",
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (response.ok) {
          const parsed = (await response.json()) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error(`Resposta incompleta/inválida do Kitsu em ${new URL(url).pathname}`);
          }
          if (attempt > 0) {
            this.stats.recoveredFailures += 1;
          }
          return parsed as KitsuJsonApiResponse<TData>;
        }

        const retryable = isRetryableStatus(response.status);
        if (!retryable || attempt >= this.maxRetries) {
          this.stats.unrecoveredFailures += 1;
          throw new Error(`Kitsu HTTP ${response.status} em ${new URL(url).pathname}`);
        }

        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const backoffMs =
          retryAfterMs !== null
            ? retryAfterMs
            : Math.min(30_000, this.baseBackoffMs * 2 ** attempt);
        await this.sleepImpl(backoffMs);
      } catch (error) {
        lastError = error;
        const msg = sanitizeKitsuErrorMessage(error);
        const isHttpNonRetryable = /^Kitsu HTTP (4\d\d)/.test(msg) && !/^Kitsu HTTP 429/.test(msg);
        if (isHttpNonRetryable || attempt >= this.maxRetries) {
          if (!/^Kitsu HTTP /.test(msg)) {
            this.stats.unrecoveredFailures += 1;
          }
          throw new Error(`Falha ao consultar Kitsu (${msg})`);
        }
        const backoffMs = Math.min(30_000, this.baseBackoffMs * 2 ** attempt);
        await this.sleepImpl(backoffMs);
      }
    }

    this.stats.unrecoveredFailures += 1;
    throw new Error(`Falha ao consultar Kitsu (${sanitizeKitsuErrorMessage(lastError)})`);
  }

  async fetchAllPages(
    initialPathOrUrl: string,
    maxPagesOverride?: number,
  ): Promise<KitsuPaginatedResult> {
    const limit = Math.max(1, maxPagesOverride ?? this.maxPagesPerResource);
    let nextUrl: string | null = this.resolveUrl(initialPathOrUrl);
    const visited = new Set<string>();
    const dataMap = new Map<string, KitsuResource>();
    const includedMap = new Map<string, KitsuResource>();
    let pagesFetched = 0;
    let incompleteResponse = false;
    const recoveredBefore = this.stats.recoveredFailures;

    while (nextUrl && pagesFetched < limit) {
      if (visited.has(nextUrl)) {
        throw new Error(`Ciclo detectado na paginação Kitsu em ${new URL(nextUrl).pathname}`);
      }
      visited.add(nextUrl);

      const page = await this.getJson<KitsuResource[]>(nextUrl);
      pagesFetched += 1;
      this.stats.pagesFetched += 1;

      if (!Array.isArray(page.data)) {
        incompleteResponse = true;
        break;
      }

      const items = page.data;
      for (const item of items) {
        if (item?.type && item?.id) {
          dataMap.set(`${item.type}:${item.id}`, item);
        }
      }
      if (page.included !== undefined && !Array.isArray(page.included)) {
        incompleteResponse = true;
      } else {
        for (const inc of page.included ?? []) {
          if (inc?.type && inc?.id) {
            includedMap.set(`${inc.type}:${inc.id}`, inc);
          }
        }
      }

      const hasLinksObject = Boolean(page.links && typeof page.links === "object");
      const rawNextValue = hasLinksObject ? page.links!.next : undefined;
      if (
        rawNextValue !== undefined &&
        rawNextValue !== null &&
        typeof rawNextValue !== "string"
      ) {
        incompleteResponse = true;
        break;
      }

      const rawNext = typeof rawNextValue === "string" ? rawNextValue.trim() : "";
      if (rawNext) {
        nextUrl = this.resolveUrl(rawNext);
      } else if (rawNextValue === null) {
        // links.next=null é uma confirmação explícita de fim. Se meta.count
        // contradiz essa confirmação, a relação está incompleta.
        const totalCount = page.meta?.count;
        const offset = Number(new URL(nextUrl).searchParams.get("page[offset]") ?? 0);
        if (
          typeof totalCount === "number" &&
          Number.isSafeInteger(totalCount) &&
          totalCount >= 0 &&
          offset + items.length < totalCount
        ) {
          incompleteResponse = true;
        }
        nextUrl = null;
      } else {
        // Algumas respostas omitem links.next. Só continuamos quando meta.count
        // permite calcular o próximo offset; sem contagem não presumimos o fim.
        const totalCount = page.meta?.count;
        const currentUrl: URL = new URL(nextUrl);
        const rawOffset = currentUrl.searchParams.get("page[offset]");
        const offset = rawOffset === null ? 0 : Number(rawOffset);
        if (
          typeof totalCount !== "number" ||
          !Number.isSafeInteger(totalCount) ||
          totalCount < 0 ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset + items.length > totalCount
        ) {
          incompleteResponse = true;
          nextUrl = null;
        } else if (offset + items.length < totalCount) {
          if (items.length === 0) {
            incompleteResponse = true;
            nextUrl = null;
          } else {
            currentUrl.searchParams.set("page[offset]", String(offset + items.length));
            nextUrl = currentUrl.toString();
          }
        } else {
          nextUrl = null;
        }
      }
    }

    const maxPagesReachedWithoutEndConfirmation = Boolean(nextUrl) && pagesFetched >= limit;
    const truncated = maxPagesReachedWithoutEndConfirmation || incompleteResponse;

    return {
      data: Array.from(dataMap.values()),
      included: Array.from(includedMap.values()),
      pagesFetched,
      truncated,
      incompleteResponse,
      maxPagesReachedWithoutEndConfirmation,
      recoveredFailures: this.stats.recoveredFailures - recoveredBefore,
      nextUrl,
    };
  }

  async fetchAnimePage(
    pathOrUrl = `/anime?sort=id&page[limit]=${KITSU_MAX_PAGE_LIMIT}&page[offset]=0&include=categories,genres,mappings`,
  ): Promise<{
    items: KitsuResource<KitsuAnimeAttributes>[];
    included: KitsuResource[];
    nextUrl: string | null;
    totalCount: number | null;
    incompleteResponse: boolean;
  }> {
    const response = await this.getJson<KitsuResource<KitsuAnimeAttributes>[]>(pathOrUrl);
    this.stats.pagesFetched += 1;
    if (!Array.isArray(response.data)) {
      throw new Error("Resposta incompleta do Kitsu na listagem de animes (campo data ausente ou inválido).");
    }
    const items = response.data;
    const included = Array.isArray(response.included) ? response.included : [];
    const hasLinksObject = Boolean(response.links && typeof response.links === "object");
    const rawNextValue = hasLinksObject ? response.links!.next : undefined;
    if (
      rawNextValue !== undefined &&
      rawNextValue !== null &&
      typeof rawNextValue !== "string"
    ) {
      throw new Error("Resposta incompleta do Kitsu na listagem de animes (links.next inválido).");
    }

    const rawNext = typeof rawNextValue === "string" ? rawNextValue.trim() : "";
    const totalCount =
      typeof response.meta?.count === "number" &&
      Number.isSafeInteger(response.meta.count) &&
      response.meta.count >= 0
        ? response.meta.count
        : null;
    const currentUrl = new URL(this.resolveUrl(pathOrUrl));
    const rawOffset = currentUrl.searchParams.get("page[offset]");
    const offset = rawOffset === null ? 0 : Number(rawOffset);
    let nextUrl: string | null = rawNext ? this.resolveUrl(rawNext) : null;
    let incompleteResponse = false;

    if (!Number.isSafeInteger(offset) || offset < 0) {
      incompleteResponse = true;
    } else if (rawNextValue === null) {
      // links.next=null é a confirmação normal de fim; se meta.count contradiz
      // essa confirmação, a resposta não pode ser aceita como completa.
      incompleteResponse = totalCount !== null && offset + items.length < totalCount;
    } else if (!rawNext) {
      // Algumas respostas do Kitsu omitem links.next. Nesse caso, meta.count
      // permite continuar por offset sem perder registros nem presumir o fim.
      if (totalCount === null) {
        incompleteResponse = true;
      } else if (offset + items.length > totalCount) {
        incompleteResponse = true;
      } else if (offset + items.length < totalCount) {
        if (items.length === 0) {
          incompleteResponse = true;
        } else {
          currentUrl.searchParams.set("page[offset]", String(offset + items.length));
          nextUrl = currentUrl.toString();
        }
      }
    }

    return {
      items,
      included,
      nextUrl,
      totalCount,
      incompleteResponse,
    };
  }

  async fetchAnimeById(kitsuId: number): Promise<{
    item: KitsuResource<KitsuAnimeAttributes> | null;
    included: KitsuResource[];
  }> {
    const response = await this.getJson<KitsuResource<KitsuAnimeAttributes>>(
      `/anime/${kitsuId}?include=categories,genres,mappings`,
    );
    this.stats.pagesFetched += 1;
    return {
      item: response.data ?? null,
      included: Array.isArray(response.included) ? response.included : [],
    };
  }

  async fetchAnimeCharacters(kitsuId: number): Promise<KitsuPaginatedResult> {
    return this.fetchAllPages(
      `/anime/${kitsuId}/characters?sort=role&page[limit]=${KITSU_MAX_PAGE_LIMIT}&include=character,voices.person`,
    );
  }

  async fetchAnimeStaff(kitsuId: number): Promise<KitsuPaginatedResult> {
    return this.fetchAllPages(
      `/anime/${kitsuId}/staff?page[limit]=${KITSU_MAX_PAGE_LIMIT}&include=person`,
    );
  }

  async fetchAnimeProductions(kitsuId: number): Promise<KitsuPaginatedResult> {
    return this.fetchAllPages(
      `/anime/${kitsuId}/productions?page[limit]=${KITSU_MAX_PAGE_LIMIT}&include=company`,
    );
  }

  async fetchAnimeEpisodes(kitsuId: number): Promise<{
    episodes: KitsuResource<KitsuEpisodeAttributes>[];
    pagesFetched: number;
    truncated: boolean;
    incompleteResponse: boolean;
    maxPagesReachedWithoutEndConfirmation: boolean;
    recoveredFailures: number;
    nextUrl: string | null;
  }> {
    const result = await this.fetchAllPages(
      `/anime/${kitsuId}/episodes?sort=number&page[limit]=${KITSU_MAX_PAGE_LIMIT}`,
    );
    return {
      episodes: result.data as KitsuResource<KitsuEpisodeAttributes>[],
      pagesFetched: result.pagesFetched,
      truncated: result.truncated,
      incompleteResponse: result.incompleteResponse,
      maxPagesReachedWithoutEndConfirmation: result.maxPagesReachedWithoutEndConfirmation,
      recoveredFailures: result.recoveredFailures,
      nextUrl: result.nextUrl,
    };
  }
}
