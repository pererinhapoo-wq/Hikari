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
  nextUrl: string | null;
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

  constructor(options: KitsuClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_KITSU_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.minDelayMs = Math.max(0, options.minDelayMs ?? 150);
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 400);
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 15_000);
    this.maxPagesPerResource = Math.max(1, options.maxPagesPerResource ?? 250);
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.onRequest = options.onRequest;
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
          return (await response.json()) as KitsuJsonApiResponse<TData>;
        }

        const retryable = isRetryableStatus(response.status);
        if (!retryable || attempt >= this.maxRetries) {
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
          throw new Error(`Falha ao consultar Kitsu (${msg})`);
        }
        const backoffMs = Math.min(30_000, this.baseBackoffMs * 2 ** attempt);
        await this.sleepImpl(backoffMs);
      }
    }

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

    while (nextUrl && pagesFetched < limit) {
      if (visited.has(nextUrl)) {
        throw new Error(`Ciclo detectado na paginação Kitsu em ${new URL(nextUrl).pathname}`);
      }
      visited.add(nextUrl);

      const page = await this.getJson<KitsuResource[]>(nextUrl);
      pagesFetched += 1;

      const items = Array.isArray(page.data) ? page.data : [];
      for (const item of items) {
        if (item?.type && item?.id) {
          dataMap.set(`${item.type}:${item.id}`, item);
        }
      }
      for (const inc of page.included ?? []) {
        if (inc?.type && inc?.id) {
          includedMap.set(`${inc.type}:${inc.id}`, inc);
        }
      }

      const rawNext = typeof page.links?.next === "string" ? page.links.next.trim() : "";
      nextUrl = rawNext ? this.resolveUrl(rawNext) : null;
    }

    return {
      data: Array.from(dataMap.values()),
      included: Array.from(includedMap.values()),
      pagesFetched,
      truncated: Boolean(nextUrl),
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
  }> {
    const response = await this.getJson<KitsuResource<KitsuAnimeAttributes>[]>(pathOrUrl);
    const items = Array.isArray(response.data) ? response.data : [];
    const included = Array.isArray(response.included) ? response.included : [];
    const rawNext = typeof response.links?.next === "string" ? response.links.next.trim() : "";
    return {
      items,
      included,
      nextUrl: rawNext ? this.resolveUrl(rawNext) : null,
      totalCount: typeof response.meta?.count === "number" ? response.meta.count : null,
    };
  }

  async fetchAnimeById(kitsuId: number): Promise<{
    item: KitsuResource<KitsuAnimeAttributes> | null;
    included: KitsuResource[];
  }> {
    const response = await this.getJson<KitsuResource<KitsuAnimeAttributes>>(
      `/anime/${kitsuId}?include=categories,genres,mappings`,
    );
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
  }> {
    const result = await this.fetchAllPages(
      `/anime/${kitsuId}/episodes?sort=number&page[limit]=${KITSU_MAX_PAGE_LIMIT}`,
    );
    return {
      episodes: result.data as KitsuResource<KitsuEpisodeAttributes>[],
      pagesFetched: result.pagesFetched,
      truncated: result.truncated,
    };
  }
}
