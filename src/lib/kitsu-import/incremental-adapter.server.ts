import type {
  CatalogSyncAdapter,
  CatalogSyncCursor,
  CatalogSyncPage,
} from "@/lib/catalog-sync-coordinator.server";
import {
  KitsuApiClient,
  KITSU_MAX_PAGE_LIMIT,
  sanitizeKitsuErrorMessage,
} from "./kitsu-client.server";
import {
  kitsuAnimeCanonicalId,
  mapKitsuAnimeBundle,
} from "./mapper";
import type {
  KitsuAnimeAttributes,
  KitsuEpisodeAttributes,
  KitsuResource,
  MappedAnimeBundle,
} from "./types";

/**
 * Matriz documental e verificada (GET somente leitura em 2026-12-27 em https://kitsu.io/api/edge)
 * do suporte real da API Kitsu JSON:API para sincronização incremental.
 *
 * IMPORTANTE:
 * - `filter[updatedAt]` NÃO é aceito (HTTP 400: "updated_at is not allowed.", code "102").
 * - `filter[since]=<ISO-8601>` É aceito e inclusivo (`updated_at >= since`), com precisão em ms.
 * - `filter[since]` combinado com QUALQUER `include=` retorna HTTP 500 Internal Server Error.
 * - `filter[since]` com data inválida retorna silenciosamente HTTP 200 com `data: []`.
 * - `GET /anime?filter[id]=...&include=...` É aceito (HTTP 200) e permite hidratação em lote
 *   sem chamadas individuais por anime.
 * - `GET /episodes?filter[since]=...` NÃO é aceito (HTTP 400: "since is not allowed.").
 * - Não existe filtro keyset `(updatedAt, id) > (cursorUpdatedAt, cursorId)` no servidor Kitsu;
 *   a paginação usa `page[offset]` e é suscetível a deslocamento em blocos com o mesmo timestamp.
 */
export const KITSU_INCREMENTAL_API_CAPABILITIES = {
  verifiedAt: "2026-12-27",
  baseUrl: "https://kitsu.io/api/edge",
  filterUpdatedAtSupported: false,
  filterSinceSupported: true,
  filterSinceInclusive: true,
  filterSinceAllowsInclude: false,
  filterSinceRejectsInvalidDate: false,
  filterIdBatchSupported: true,
  filterIdBatchAllowsInclude: true,
  sortUpdatedAtAscSupported: true,
  sortUpdatedAtTieBreakerIdSupported: true,
  keysetCursorFilterSupported: false,
  episodesFilterSinceSupported: false,
  animeCharactersBatchByAnimeIdSupported: true,
  animeStaffBatchByAnimeIdSupported: false,
  animeProductionsBatchByAnimeIdSupported: false,
  maxPageLimit: KITSU_MAX_PAGE_LIMIT,
  batchIncludeCompletenessGuaranteed: false,
  strategy: "two_step_since_then_batch_filter_id",
} as const;

export const KITSU_DEFAULT_OVERLAP_MS = 5 * 60 * 1000;
export const KITSU_MAX_OVERLAP_MS = 7 * 24 * 60 * 60 * 1000;

export class KitsuUnsupportedQueryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KitsuUnsupportedQueryError";
  }
}

export class KitsuIncrementalPageError extends Error {
  public readonly reasons: string[];

  constructor(message: string, reasons: string[] = []) {
    super(message);
    this.name = "KitsuIncrementalPageError";
    this.reasons = reasons;
  }
}

export interface KitsuIncrementalQueryParams {
  filter?: Record<string, string | undefined>;
  sort?: string;
  include?: string[];
  pageLimit: number;
  pageOffset?: number;
}

const ISO_8601_UTC_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

export function isValidIsoTimestamp(value: string | null | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!ISO_8601_UTC_REGEX.test(trimmed)) return false;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed);
}

/**
 * Valida explicitamente filtros, ordenações e includes contra as capacidades
 * comprovadas da API Kitsu. Rejeita suposições não suportadas (ex.: filter[updatedAt]).
 */
export function validateKitsuIncrementalQuery(
  params: KitsuIncrementalQueryParams,
): void {
  if (
    !Number.isSafeInteger(params.pageLimit) ||
    params.pageLimit <= 0 ||
    params.pageLimit > KITSU_MAX_PAGE_LIMIT
  ) {
    throw new KitsuUnsupportedQueryError(
      `page[limit] inválido para Kitsu: ${String(params.pageLimit)}. Use inteiro entre 1 e ${KITSU_MAX_PAGE_LIMIT}.`,
    );
  }

  if (params.pageOffset !== undefined) {
    if (!Number.isSafeInteger(params.pageOffset) || params.pageOffset < 0) {
      throw new KitsuUnsupportedQueryError(
        `page[offset] inválido para Kitsu: ${String(params.pageOffset)}.`,
      );
    }
  }

  const filter = params.filter ?? {};
  for (const [key, value] of Object.entries(filter)) {
    if (value === undefined) continue;
    const normalized = key.trim().toLowerCase();
    if (normalized === "updatedat" || normalized === "updated_at") {
      throw new KitsuUnsupportedQueryError(
        `Filtro Kitsu não suportado: filter[${key}] retorna HTTP 400 ("updated_at is not allowed"). Use filter[since] com ISO-8601 válido.`,
      );
    }
    if (normalized === "since") {
      if (!isValidIsoTimestamp(value)) {
        throw new KitsuUnsupportedQueryError(
          `filter[since] inválido (${String(value)}): Kitsu silencia datas inválidas retornando data=[] com HTTP 200.`,
        );
      }
      if (params.include && params.include.length > 0) {
        throw new KitsuUnsupportedQueryError(
          `Combinação Kitsu não suportada: filter[since] + include=[${params.include.join(",")}] retorna HTTP 500. Use hidratação em lote separada via filter[id].`,
        );
      }
    } else if (normalized !== "id") {
      throw new KitsuUnsupportedQueryError(
        `Filtro Kitsu não homologado no adaptador incremental: filter[${key}].`,
      );
    }
  }

  if (params.sort !== undefined) {
    const allowedSortFields = new Set([
      "id",
      "-id",
      "updatedAt",
      "-updatedAt",
    ]);
    const fields = params.sort
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    if (fields.length === 0) {
      throw new KitsuUnsupportedQueryError("Parâmetro sort não pode ser vazio.");
    }
    for (const field of fields) {
      if (!allowedSortFields.has(field)) {
        throw new KitsuUnsupportedQueryError(
          `Campo de ordenação Kitsu não homologado: sort=${field}.`,
        );
      }
    }
  }
}

export function compareKitsuCursor(
  left: CatalogSyncCursor,
  right: CatalogSyncCursor,
): number {
  const leftTs =
    left.updatedAt && isValidIsoTimestamp(left.updatedAt)
      ? Date.parse(left.updatedAt)
      : Number.NEGATIVE_INFINITY;
  const rightTs =
    right.updatedAt && isValidIsoTimestamp(right.updatedAt)
      ? Date.parse(right.updatedAt)
      : Number.NEGATIVE_INFINITY;

  if (leftTs !== rightTs) {
    return leftTs < rightTs ? -1 : 1;
  }

  const leftNum = left.id !== null ? Number(left.id) : Number.NEGATIVE_INFINITY;
  const rightNum = right.id !== null ? Number(right.id) : Number.NEGATIVE_INFINITY;
  if (
    Number.isSafeInteger(leftNum) &&
    Number.isSafeInteger(rightNum) &&
    leftNum !== rightNum
  ) {
    return leftNum < rightNum ? -1 : 1;
  }

  const leftId = left.id ?? "";
  const rightId = right.id ?? "";
  if (leftId === rightId) return 0;
  return leftId < rightId ? -1 : 1;
}

export function buildKitsuSinceListPath(params: {
  sinceIso: string;
  limit: number;
  offset: number;
  sort?: "updatedAt,id" | "-updatedAt,-id";
}): string {
  const sort = params.sort ?? "updatedAt,id";
  validateKitsuIncrementalQuery({
    filter: { since: params.sinceIso },
    sort,
    pageLimit: params.limit,
    pageOffset: params.offset,
  });

  const qs = new URLSearchParams();
  qs.set("filter[since]", params.sinceIso.trim());
  qs.set("sort", sort);
  qs.set("page[limit]", String(params.limit));
  qs.set("page[offset]", String(params.offset));
  return `/anime?${qs.toString()}`;
}

export function buildKitsuBatchHydratePath(params: {
  kitsuIds: number[];
  includeEntities?: boolean;
  includeCharacters?: boolean;
  includeEpisodes?: boolean;
}): string {
  const uniqueIds = Array.from(
    new Set(
      params.kitsuIds.filter((id) => Number.isSafeInteger(id) && id > 0),
    ),
  ).sort((a, b) => a - b);

  if (uniqueIds.length === 0) {
    throw new KitsuUnsupportedQueryError("Lista de IDs vazia para hidratação em lote.");
  }
  if (uniqueIds.length > KITSU_MAX_PAGE_LIMIT) {
    throw new KitsuUnsupportedQueryError(
      `Hidratação em lote excede KITSU_MAX_PAGE_LIMIT (${uniqueIds.length} > ${KITSU_MAX_PAGE_LIMIT}).`,
    );
  }

  const include = ["categories", "genres", "mappings"];
  if (params.includeEntities !== false) {
    include.push("staff.person", "productions.company");
  }
  if (params.includeCharacters) {
    include.push("characters.character", "characters.voices.person");
  }
  if (params.includeEpisodes) {
    include.push("episodes");
  }

  validateKitsuIncrementalQuery({
    filter: { id: uniqueIds.join(",") },
    sort: "id",
    include,
    pageLimit: uniqueIds.length,
    pageOffset: 0,
  });

  const qs = new URLSearchParams();
  qs.set("filter[id]", uniqueIds.join(","));
  qs.set("sort", "id");
  qs.set("page[limit]", String(uniqueIds.length));
  qs.set("include", include.join(","));
  return `/anime?${qs.toString()}`;
}

export interface KitsuIncrementalSourceItem {
  kitsuId: number;
  canonicalId: string;
  updatedAt: string | null;
  anime: KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>;
  included: KitsuResource[];
  sourceIncludedCompleteness: "core_only" | "batch_include_unverified";
}

export interface KitsuIncrementalPreparedRecord {
  kitsuId: number;
  canonicalId: string;
  updatedAt: string | null;
  catalog: {
    anime: MappedAnimeBundle["anime"];
    aliases: MappedAnimeBundle["aliases"];
    idAliases: MappedAnimeBundle["idAliases"];
  };
  entities: {
    characters: MappedAnimeBundle["characters"];
    animeCharacters: MappedAnimeBundle["animeCharacters"];
    people: MappedAnimeBundle["people"];
    voiceActors: MappedAnimeBundle["voiceActors"];
    studios: MappedAnimeBundle["studios"];
    animeStudios: MappedAnimeBundle["animeStudios"];
    companies: MappedAnimeBundle["companies"];
    animeCompanies: MappedAnimeBundle["animeCompanies"];
    staff: MappedAnimeBundle["staff"];
  };
  episodes: {
    seasons: MappedAnimeBundle["seasons"];
    episodes: MappedAnimeBundle["episodes"];
  };
  warnings: string[];
}

export interface KitsuIncrementalAnomaly {
  code:
    | "invalid_kitsu_id"
    | "missing_updated_at"
    | "duplicate_anime_in_page"
    | "duplicate_anime_conflict"
    | "same_timestamp_saturation"
    | "hydration_missing_id"
    | "batch_include_completeness_unverified"
    | "no_initial_since_cursor"
    | "mapper_warning";
  kitsuId?: number;
  canonicalId?: string;
  message: string;
}

export interface KitsuIncrementalAdapterOptions {
  kitsuClient?: KitsuApiClient;
  /**
   * Cursor temporal explícito para primeira execução quando não houver checkpoint salvo.
   * Sem este valor e sem checkpoint, o adaptador RECUSA iniciar varredura integral automática.
   */
  initialSinceIso?: string | null;
  /** Janela de sobreposição controlada (ms) aplicada ao consultar filter[since]. */
  overlapMs?: number;
  /** Hidrata staff.person e productions.company no mesmo lote filter[id] (padrão: true). */
  includeEntities?: boolean;
  /** Opcional: solicita characters.character,characters.voices.person no lote filter[id]. */
  includeCharacters?: boolean;
  /** Opcional: solicita episodes no lote filter[id] (padrão: false — Taizen/separado). */
  includeEpisodes?: boolean;
  /** Nome da entidade usada no coordenador (padrão: "anime"). */
  entity?: string;
}

export interface KitsuIncrementalAdapterStats {
  listRequests: number;
  batchHydrationRequests: number;
  perAnimeRequests: number;
  pagesFetched: number;
  rawItemsSeen: number;
  deduplicatedItems: number;
  duplicatesRemoved: number;
  filteredByCursor: number;
  tieBlockSaturationDetected: boolean;
  anomalies: KitsuIncrementalAnomaly[];
}

function parsePositiveKitsuId(raw: unknown): number | null {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function extractIncludedForRefs(
  anime: {
    relationships?: Record<
      string,
      { data?: { type: string; id: string } | Array<{ type: string; id: string }> | null } | undefined
    >;
  },
  relationshipKey: string,
  allIncluded: Map<string, KitsuResource>,
  acceptedTypes?: ReadonlySet<string>,
): KitsuResource[] {
  const relData = anime.relationships?.[relationshipKey]?.data;
  const refs = Array.isArray(relData) ? relData : relData ? [relData] : [];
  const results: KitsuResource[] = [];
  const seen = new Set<string>();

  for (const ref of refs) {
    if (!ref?.type || !ref?.id) continue;
    if (acceptedTypes && !acceptedTypes.has(ref.type)) continue;
    const key = `${ref.type}:${ref.id}`;
    if (seen.has(key)) continue;
    const resource = allIncluded.get(key);
    if (resource) {
      seen.add(key);
      results.push(resource);
    }
  }
  return results;
}

function collectNestedIncluded(
  roots: KitsuResource[],
  allIncluded: Map<string, KitsuResource>,
): KitsuResource[] {
  const collected = new Map<string, KitsuResource>();
  const queue = [...roots];
  const visited = new Set<string>();

  while (queue.length > 0) {
    const current = queue.shift()!;
    const key = `${current.type}:${current.id}`;
    if (visited.has(key)) continue;
    visited.add(key);
    collected.set(key, current);

    const relationships = current.relationships ?? {};
    for (const rel of Object.values(relationships)) {
      const data = rel?.data;
      const refs = Array.isArray(data) ? data : data ? [data] : [];
      for (const ref of refs) {
        if (!ref?.type || !ref?.id) continue;
        const refKey = `${ref.type}:${ref.id}`;
        const child = allIncluded.get(refKey);
        if (child && !visited.has(refKey)) {
          queue.push(child);
        }
      }
    }
  }

  return Array.from(collected.values());
}

function computeOverlapSinceIso(
  cursorUpdatedAt: string,
  overlapMs: number,
): string {
  const baseMs = Date.parse(cursorUpdatedAt);
  const clampedOverlap = Math.max(0, Math.min(KITSU_MAX_OVERLAP_MS, Math.floor(overlapMs)));
  return new Date(Math.max(0, baseMs - clampedOverlap)).toISOString();
}

function indexIncludedResources(included: KitsuResource[]): Map<string, KitsuResource> {
  const map = new Map<string, KitsuResource>();
  for (const res of included) {
    if (res?.type && res?.id) {
      map.set(`${res.type}:${res.id}`, res);
    }
  }
  return map;
}

function buildPreparedRecordFromItem(
  item: KitsuIncrementalSourceItem,
  options: {
    includeEntities: boolean;
    includeCharacters: boolean;
    includeEpisodes: boolean;
  },
): {
  record: KitsuIncrementalPreparedRecord;
  anomalies: KitsuIncrementalAnomaly[];
} {
  const anomalies: KitsuIncrementalAnomaly[] = [];
  const allIncluded = indexIncludedResources(item.included);

  const animeInc = collectNestedIncluded(
    [
      ...extractIncludedForRefs(item.anime, "categories", allIncluded),
      ...extractIncludedForRefs(item.anime, "genres", allIncluded),
      ...extractIncludedForRefs(item.anime, "mappings", allIncluded),
    ],
    allIncluded,
  );

  const staffData = options.includeEntities
    ? extractIncludedForRefs(item.anime, "staff", allIncluded)
    : [];
  const staffIncluded = options.includeEntities
    ? collectNestedIncluded(staffData, allIncluded)
    : [];

  const productionsData = options.includeEntities
    ? extractIncludedForRefs(item.anime, "productions", allIncluded)
    : [];
  const productionsIncluded = options.includeEntities
    ? collectNestedIncluded(productionsData, allIncluded)
    : [];

  const charactersData = options.includeCharacters
    ? extractIncludedForRefs(item.anime, "characters", allIncluded)
    : [];
  const charactersIncluded = options.includeCharacters
    ? collectNestedIncluded(charactersData, allIncluded)
    : [];

  const episodesData = options.includeEpisodes
    ? (extractIncludedForRefs(item.anime, "episodes", allIncluded) as KitsuResource<KitsuEpisodeAttributes>[])
    : [];

  if (options.includeEntities || options.includeCharacters || options.includeEpisodes) {
    anomalies.push({
      code: "batch_include_completeness_unverified",
      kitsuId: item.kitsuId,
      canonicalId: item.canonicalId,
      message:
        "Relações carregadas via batch include em /anime?filter[id]=...; Kitsu não garante exaustividade de sub-coleções extensas sem paginação dedicada.",
    });
  }

  const bundle = mapKitsuAnimeBundle({
    anime: item.anime,
    animeIncluded: animeInc,
    charactersData,
    charactersIncluded,
    staffData,
    staffIncluded,
    productionsData,
    productionsIncluded,
    episodesData,
  });

  for (const warning of bundle.warnings) {
    anomalies.push({
      code: "mapper_warning",
      kitsuId: item.kitsuId,
      canonicalId: item.canonicalId,
      message: warning,
    });
  }

  return {
    record: {
      kitsuId: bundle.kitsuId,
      canonicalId: bundle.anime.id,
      updatedAt: item.updatedAt,
      catalog: {
        anime: bundle.anime,
        aliases: bundle.aliases,
        idAliases: bundle.idAliases,
      },
      entities: {
        characters: bundle.characters,
        animeCharacters: bundle.animeCharacters,
        people: bundle.people,
        voiceActors: bundle.voiceActors,
        studios: bundle.studios,
        animeStudios: bundle.animeStudios,
        companies: bundle.companies,
        animeCompanies: bundle.animeCompanies,
        staff: bundle.staff,
      },
      episodes: {
        seasons: bundle.seasons,
        episodes: bundle.episodes,
      },
      warnings: bundle.warnings,
    },
    anomalies,
  };
}

export interface KitsuIncrementalAdapterBundle {
  adapter: CatalogSyncAdapter<KitsuIncrementalSourceItem, KitsuIncrementalPreparedRecord>;
  getStats(): KitsuIncrementalAdapterStats;
  resetSession(): void;
}

/**
 * Adaptador incremental Kitsu compatível com `runCatalogSyncCycle`.
 *
 * - Reaproveita `KitsuApiClient` (timeout, retries, backoff, validação de origem).
 * - Reaproveita `mapKitsuAnimeBundle` (sem duplicar regras de mapeamento).
 * - Usa estratégia em duas etapas para contornar limitações comprovadas da API Kitsu:
 *   1) GET /anime?filter[since]=<ISO>&sort=updatedAt,id&page[limit]=N&page[offset]=O (sem include)
 *   2) GET /anime?filter[id]=<ids>&sort=id&page[limit]=K&include=categories,genres,mappings[,...]
 * - Nunca inicia varredura integral automática sem `cursor` ou `initialSinceIso`.
 * - Não avança o cursor quando há página incompleta, truncada, erro ou saturação de timestamp.
 */
export function createKitsuIncrementalAdapter(
  options: KitsuIncrementalAdapterOptions = {},
): KitsuIncrementalAdapterBundle {
  const client = options.kitsuClient ?? new KitsuApiClient();
  const overlapMs = Math.max(
    0,
    Math.min(KITSU_MAX_OVERLAP_MS, options.overlapMs ?? KITSU_DEFAULT_OVERLAP_MS),
  );
  const includeEntities = options.includeEntities !== false;
  const includeCharacters = options.includeCharacters === true;
  const includeEpisodes = options.includeEpisodes === true;
  const entity = options.entity?.trim() || "anime";

  if (
    options.initialSinceIso !== undefined &&
    options.initialSinceIso !== null &&
    !isValidIsoTimestamp(options.initialSinceIso)
  ) {
    throw new KitsuUnsupportedQueryError(
      `initialSinceIso inválido: "${String(options.initialSinceIso)}". Use ISO-8601 completo.`,
    );
  }

  let sessionSinceIso: string | null = null;
  let sessionOffset = 0;
  let seenNextUrls = new Set<string>();
  let stats: KitsuIncrementalAdapterStats = {
    listRequests: 0,
    batchHydrationRequests: 0,
    perAnimeRequests: 0,
    pagesFetched: 0,
    rawItemsSeen: 0,
    deduplicatedItems: 0,
    duplicatesRemoved: 0,
    filteredByCursor: 0,
    tieBlockSaturationDetected: false,
    anomalies: [],
  };

  function resetSession(): void {
    sessionSinceIso = null;
    sessionOffset = 0;
    seenNextUrls = new Set<string>();
    stats = {
      listRequests: 0,
      batchHydrationRequests: 0,
      perAnimeRequests: 0,
      pagesFetched: 0,
      rawItemsSeen: 0,
      deduplicatedItems: 0,
      duplicatesRemoved: 0,
      filteredByCursor: 0,
      tieBlockSaturationDetected: false,
      anomalies: [],
    };
  }

  const adapter: CatalogSyncAdapter<
    KitsuIncrementalSourceItem,
    KitsuIncrementalPreparedRecord
  > = {
    source: "kitsu",
    entity,

    async fetchPage(
      cursor: CatalogSyncCursor | null,
      limit: number,
    ): Promise<CatalogSyncPage<KitsuIncrementalSourceItem>> {
      const effectiveLimit = Math.min(limit, KITSU_MAX_PAGE_LIMIT);
      if (effectiveLimit <= 0 || !Number.isSafeInteger(limit) || limit <= 0) {
        throw new KitsuUnsupportedQueryError(
          `pageSize inválido para adaptador Kitsu: ${String(limit)}.`,
        );
      }

      // Bloqueia varredura integral automática quando não há cursor nem marco temporal explícito.
      const anchorUpdatedAt = cursor?.updatedAt ?? options.initialSinceIso ?? null;
      if (!anchorUpdatedAt) {
        stats.anomalies.push({
          code: "no_initial_since_cursor",
          message:
            "Nenhum checkpoint ou initialSinceIso informado; varredura integral automática bloqueada por segurança.",
        });
        throw new KitsuIncrementalPageError(
          "Adaptador incremental Kitsu bloqueado: informe um checkpoint salvo ou initialSinceIso explícito para evitar varredura integral automática.",
          ["missing_since_anchor"],
        );
      }
      if (!isValidIsoTimestamp(anchorUpdatedAt)) {
        throw new KitsuIncrementalPageError(
          `Cursor updatedAt inválido para Kitsu: "${anchorUpdatedAt}".`,
          ["invalid_cursor_updated_at"],
        );
      }

      if (sessionSinceIso === null) {
        sessionSinceIso = cursor?.updatedAt
          ? computeOverlapSinceIso(cursor.updatedAt, overlapMs)
          : anchorUpdatedAt;
        sessionOffset = 0;
      }

      // Etapa 1: listagem leve e ordenada via filter[since] SEM include (evita HTTP 500 comprovado).
      const listPath = buildKitsuSinceListPath({
        sinceIso: sessionSinceIso,
        limit: effectiveLimit,
        offset: sessionOffset,
        sort: "updatedAt,id",
      });

      if (seenNextUrls.has(listPath)) {
        throw new KitsuIncrementalPageError(
          `Página repetida detectada na listagem incremental Kitsu (offset=${sessionOffset}). Checkpoint não será avançado.`,
          ["repeated_page"],
        );
      }
      seenNextUrls.add(listPath);

      stats.listRequests += 1;
      let listPage: Awaited<ReturnType<KitsuApiClient["fetchAnimePage"]>>;
      try {
        listPage = await client.fetchAnimePage(listPath);
      } catch (error) {
        throw new KitsuIncrementalPageError(
          `Falha ao buscar página incremental Kitsu: ${sanitizeKitsuErrorMessage(error)}`,
          ["list_fetch_failed"],
        );
      }

      stats.pagesFetched += 1;
      if (listPage.incompleteResponse) {
        throw new KitsuIncrementalPageError(
          "Resposta incompleta/truncada do Kitsu na listagem incremental (links.next ausente em página cheia). Checkpoint não será avançado.",
          ["incomplete_list_response"],
        );
      }

      if (listPage.items.length > effectiveLimit) {
        throw new KitsuIncrementalPageError(
          `Kitsu retornou mais itens (${listPage.items.length}) do que o page[limit] solicitado (${effectiveLimit}).`,
          ["oversized_page"],
        );
      }

      const rawItems = listPage.items;
      stats.rawItemsSeen += rawItems.length;

      // Validação, deduplicação e filtragem por cursor composto (updatedAt, numericId).
      const dedupById = new Map<
        number,
        {
          kitsuId: number;
          updatedAt: string;
          listItem: KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>;
        }
      >();
      let highestCursorInPage: CatalogSyncCursor | null = null;
      let allMatchCursorUpdatedAt = rawItems.length > 0 && Boolean(cursor?.updatedAt);

      for (const rawItem of rawItems) {
        const kitsuId = parsePositiveKitsuId(rawItem?.id);
        if (!kitsuId) {
          stats.anomalies.push({
            code: "invalid_kitsu_id",
            message: `Item Kitsu com ID inválido ignorado: "${String(rawItem?.id)}".`,
          });
          continue;
        }

        const rawUpdatedAt = (rawItem.attributes as Record<string, unknown> | undefined)?.updatedAt;
        if (typeof rawUpdatedAt !== "string" || !isValidIsoTimestamp(rawUpdatedAt)) {
          stats.anomalies.push({
            code: "missing_updated_at",
            kitsuId,
            canonicalId: kitsuAnimeCanonicalId(kitsuId),
            message: `Anime kitsu-${kitsuId} sem atributo updatedAt ISO-8601 válido; checkpoint bloqueado para evitar salto de registros.`,
          });
          throw new KitsuIncrementalPageError(
            `Resposta Kitsu incompleta: anime kitsu-${kitsuId} sem updatedAt válido.`,
            ["missing_updated_at"],
          );
        }

        if (cursor?.updatedAt && Date.parse(rawUpdatedAt) !== Date.parse(cursor.updatedAt)) {
          allMatchCursorUpdatedAt = false;
        }

        const itemCursor: CatalogSyncCursor = {
          updatedAt: rawUpdatedAt,
          id: String(kitsuId),
        };
        if (!highestCursorInPage || compareKitsuCursor(itemCursor, highestCursorInPage) > 0) {
          highestCursorInPage = itemCursor;
        }

        const existing = dedupById.get(kitsuId);
        if (existing) {
          stats.duplicatesRemoved += 1;
          const prevTitle = existing.listItem.attributes?.canonicalTitle ?? "";
          const nextTitle = rawItem.attributes?.canonicalTitle ?? "";
          if (existing.updatedAt !== rawUpdatedAt || prevTitle !== nextTitle) {
            stats.anomalies.push({
              code: "duplicate_anime_conflict",
              kitsuId,
              canonicalId: kitsuAnimeCanonicalId(kitsuId),
              message: `Registro duplicado conflitante na página para kitsu-${kitsuId} (updatedAt: ${existing.updatedAt} vs ${rawUpdatedAt}).`,
            });
          } else {
            stats.anomalies.push({
              code: "duplicate_anime_in_page",
              kitsuId,
              canonicalId: kitsuAnimeCanonicalId(kitsuId),
              message: `Registro duplicado deduplicado na página para kitsu-${kitsuId}.`,
            });
          }
          if (Date.parse(rawUpdatedAt) >= Date.parse(existing.updatedAt)) {
            dedupById.set(kitsuId, {
              kitsuId,
              updatedAt: rawUpdatedAt,
              listItem: rawItem as KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>,
            });
          }
          continue;
        }

        dedupById.set(kitsuId, {
          kitsuId,
          updatedAt: rawUpdatedAt,
          listItem: rawItem as KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>,
        });
      }

      // Detecta saturação de bloco com mesmo updatedAt (limitação da API Kitsu sem keyset filter).
      const hasMore = Boolean(listPage.nextUrl);
      if (
        hasMore &&
        rawItems.length >= effectiveLimit &&
        allMatchCursorUpdatedAt &&
        cursor?.updatedAt &&
        (!highestCursorInPage || compareKitsuCursor(highestCursorInPage, cursor) <= 0)
      ) {
        stats.tieBlockSaturationDetected = true;
        stats.anomalies.push({
          code: "same_timestamp_saturation",
          message:
            `Todos os ${rawItems.length} itens da página compartilham updatedAt=${cursor.updatedAt} sem avançar o cursor composto. Kitsu não suporta filtro keyset (updatedAt,id).`,
        });
      }

      // Filtragem incremental estrita no cliente (sobreposição segura + idempotência).
      const orderedCandidates = Array.from(dedupById.values()).sort((a, b) =>
        compareKitsuCursor(
          { updatedAt: a.updatedAt, id: String(a.kitsuId) },
          { updatedAt: b.updatedAt, id: String(b.kitsuId) },
        ),
      );

      const candidatesToHydrate = cursor
        ? orderedCandidates.filter((entry) => {
            const keep =
              compareKitsuCursor(
                { updatedAt: entry.updatedAt, id: String(entry.kitsuId) },
                cursor,
              ) > 0;
            if (!keep) stats.filteredByCursor += 1;
            return keep;
          })
        : orderedCandidates;

      stats.deduplicatedItems += candidatesToHydrate.length;

      // Etapa 2: hidratação em lote único via filter[id]=...&include=... (ZERO chamadas individuais por anime).
      const hydratedById = new Map<
        number,
        KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>
      >();
      let batchIncluded: KitsuResource[] = [];

      if (candidatesToHydrate.length > 0) {
        const hydratePath = buildKitsuBatchHydratePath({
          kitsuIds: candidatesToHydrate.map((entry) => entry.kitsuId),
          includeEntities,
          includeCharacters,
          includeEpisodes,
        });
        stats.batchHydrationRequests += 1;

        let hydratedPage: Awaited<ReturnType<KitsuApiClient["fetchAnimePage"]>>;
        try {
          hydratedPage = await client.fetchAnimePage(hydratePath);
        } catch (error) {
          throw new KitsuIncrementalPageError(
            `Falha na hidratação em lote Kitsu (filter[id]): ${sanitizeKitsuErrorMessage(error)}`,
            ["batch_hydration_failed"],
          );
        }

        if (hydratedPage.incompleteResponse) {
          throw new KitsuIncrementalPageError(
            "Resposta incompleta/truncada na hidratação em lote Kitsu (filter[id]).",
            ["incomplete_hydration_response"],
          );
        }

        batchIncluded = hydratedPage.included;
        for (const hItem of hydratedPage.items) {
          const hid = parsePositiveKitsuId(hItem?.id);
          if (hid) {
            hydratedById.set(
              hid,
              hItem as KitsuResource<KitsuAnimeAttributes & { updatedAt?: string | null }>,
            );
          }
        }
      }

      const items: KitsuIncrementalSourceItem[] = [];
      for (const candidate of candidatesToHydrate) {
        const hydrated = hydratedById.get(candidate.kitsuId);
        if (!hydrated) {
          stats.anomalies.push({
            code: "hydration_missing_id",
            kitsuId: candidate.kitsuId,
            canonicalId: kitsuAnimeCanonicalId(candidate.kitsuId),
            message: `Anime kitsu-${candidate.kitsuId} presente na listagem filter[since], mas ausente na hidratação em lote filter[id].`,
          });
          throw new KitsuIncrementalPageError(
            `Hidratação em lote Kitsu incompleta: kitsu-${candidate.kitsuId} não retornou.`,
            ["hydration_missing_id"],
          );
        }

        const hydratedUpdatedAtRaw = (hydrated.attributes as Record<string, unknown> | undefined)?.updatedAt;
        const effectiveUpdatedAt =
          typeof hydratedUpdatedAtRaw === "string" && isValidIsoTimestamp(hydratedUpdatedAtRaw)
            ? hydratedUpdatedAtRaw
            : candidate.updatedAt;

        items.push({
          kitsuId: candidate.kitsuId,
          canonicalId: kitsuAnimeCanonicalId(candidate.kitsuId),
          updatedAt: effectiveUpdatedAt,
          anime: hydrated,
          included: batchIncluded,
          sourceIncludedCompleteness:
            includeEntities || includeCharacters || includeEpisodes
              ? "batch_include_unverified"
              : "core_only",
        });
      }

      // Avança offset somente internamente na sessão para a próxima chamada fetchPage.
      sessionOffset += rawItems.length;

      const nextCursor =
        highestCursorInPage && (!cursor || compareKitsuCursor(highestCursorInPage, cursor) > 0)
          ? highestCursorInPage
          : null;

      return {
        items,
        nextCursor,
        hasMore,
      };
    },

    async prepare(items: KitsuIncrementalSourceItem[]) {
      const seenCanonicalIds = new Set<string>();
      const records: KitsuIncrementalPreparedRecord[] = [];
      let skipped = 0;

      for (const item of items) {
        if (seenCanonicalIds.has(item.canonicalId)) {
          skipped += 1;
          stats.duplicatesRemoved += 1;
          stats.anomalies.push({
            code: "duplicate_anime_in_page",
            kitsuId: item.kitsuId,
            canonicalId: item.canonicalId,
            message: `Anime duplicado ignorado na etapa prepare: ${item.canonicalId}.`,
          });
          continue;
        }
        seenCanonicalIds.add(item.canonicalId);

        const mapped = buildPreparedRecordFromItem(item, {
          includeEntities,
          includeCharacters,
          includeEpisodes,
        });
        stats.anomalies.push(...mapped.anomalies);
        records.push(mapped.record);
      }

      // As contagens exatas de insert/update/unchanged contra os bancos Turso são calculadas
      // pelo planejador DRY-RUN (`four-db-dry-run-planner.server.ts`).
      return {
        records,
        inserted: 0,
        updated: records.length,
        skipped,
      };
    },
  };

  return {
    adapter,
    getStats: () => ({
      ...stats,
      anomalies: [...stats.anomalies],
    }),
    resetSession,
  };
}
