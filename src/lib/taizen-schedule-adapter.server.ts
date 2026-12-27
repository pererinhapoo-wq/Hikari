import type { Client } from "@libsql/client/web";
import type {
  CatalogSyncAdapter,
  CatalogSyncCursor,
  CatalogSyncPage,
} from "@/lib/catalog-sync-coordinator.server";
import { createReadOnlyClientProxy } from "@/lib/kitsu-import/importer.server";
import {
  fetchTaizenScheduleWindowDetailed,
  type TaizenScheduleCompletenessAnomaly,
  type TaizenScheduleWindowFetchResult,
  type TaizenWeeklyScheduleItem,
} from "@/lib/taizen-calendar.server";
import { kitsuEpisodeCanonicalId } from "@/lib/kitsu-import/mapper";

export const TAIZEN_MAX_RANGE_SECONDS = 31 * 24 * 60 * 60;
export const TAIZEN_DEFAULT_WINDOW_SECONDS = 7 * 24 * 60 * 60;
export const TAIZEN_DEFAULT_OVERLAP_SECONDS = 2 * 24 * 60 * 60;
export const TAIZEN_MAX_PER_RUN_WINDOWS = 4;
export const TAIZEN_SCHEDULE_ENTITY = "airing-schedule";

const TAIZEN_CURSOR_ID_REGEX = /^taizen-window:(\d+):(\d+)$/;

export interface TaizenScheduleWindow {
  fromSec: number;
  toSec: number;
  overlapAppliedSec: number;
}

export interface TaizenNormalizedEpisodeSchedule {
  scheduleKey: string;
  canonicalEpisodeId: string;
  animeId: string;
  kitsuId: number;
  seasonNumber: 1;
  episodeNumber: number;
  airingAt: number;
  airingAtIso: string;
  taizenMediaId: number;
  taizenItemId: number;
}

export interface TaizenRemovedEpisodeEntry {
  canonicalEpisodeId: string;
  animeId: string;
  seasonNumber: number;
  episodeNumber: number;
  previousAiringAtIso: string | null;
  reason: "missing_from_complete_taizen_window";
}

export type TaizenScheduleAnomalyCode =
  | "invalid_kitsu_id"
  | "invalid_episode_number"
  | "invalid_airing_at"
  | "duplicate_episode_exact"
  | "duplicate_episode_time_conflict"
  | "window_exceeds_limit"
  | "kitsu_cursor_rejected"
  | "window_incomplete"
  | "window_completeness_unverified"
  | "existing_episodes_not_queried"
  | "existing_episodes_snapshot_incomplete"
  | "existing_episodes_read_failed";

export interface TaizenScheduleAnomaly {
  code: TaizenScheduleAnomalyCode;
  animeId?: string;
  canonicalEpisodeId?: string;
  message: string;
}

export interface ExistingEpisodeScheduleRow {
  episodeId: string;
  animeId: string;
  seasonNumber: number;
  number: number;
  publishedAt: string | null;
}

/**
 * Diferencia explicitamente banco consultado vazio vs não consultado vs
 * snapshot incompleto vs falha de leitura.
 */
export type ExistingEpisodesLoadStatus =
  | "loaded_with_rows"
  | "loaded_empty"
  | "not_queried"
  | "snapshot_incomplete"
  | "read_failed";

export interface ExistingEpisodesLoadState {
  status: ExistingEpisodesLoadStatus;
  episodes: ExistingEpisodeScheduleRow[];
  source: "explicit_option" | "snapshot" | "turso_episodes_db" | "none";
  queriedWindow?: { fromSec: number; toSec: number };
  errorMessage?: string;
}

export interface TaizenPreparedScheduleRecord {
  kind: "insert" | "rescheduled" | "unchanged" | "removed_from_schedule";
  canonicalEpisodeId: string;
  animeId: string;
  kitsuId: number | null;
  seasonNumber: number;
  episodeNumber: number;
  previousPublishedAt: string | null;
  nextAiringAt: number | null;
  nextAiringAtIso: string | null;
  targetDatabase: "hikari-episodes";
  projectionDatabase: "hikari-public-read";
  /** Taizen NUNCA altera metadados principais de anime ou entidades. */
  catalogMetadataTouched: false;
  entitiesTouched: false;
}

export interface TaizenScheduleAdapterStats {
  windowsFetched: number;
  completeWindowsCount: number;
  incompleteWindowsCount: number;
  lastWindowComplete: boolean | null;
  cursorBlockedByIncompleteWindow: boolean;
  existingEpisodesLoadStatus: ExistingEpisodesLoadStatus;
  existingEpisodesVerified: boolean;
  existingEpisodesCount: number;
  rawItemsSeen: number;
  deduplicatedItems: number;
  duplicatesRemoved: number;
  rescheduledCount: number;
  insertedCount: number;
  unchangedCount: number;
  removedCount: number;
  lastWindow: TaizenScheduleWindow | null;
  lastWindowCompleteness: {
    complete: boolean;
    expectedTotal: number | null;
    rawItemsReceived: number;
    filteredOutCount: number;
    expectedPages: number | null;
    receivedPages: number;
    missingPages: number[];
    duplicatePages: number[];
    anomalies: TaizenScheduleCompletenessAnomaly[];
  } | null;
  anomalies: TaizenScheduleAnomaly[];
}

export interface TaizenScheduleAdapterOptions {
  /**
   * Função recomendada (padrão): reutiliza `fetchTaizenScheduleWindowDetailed`,
   * retornando metadados de paginação comprovando se a janela está completa.
   */
  fetchScheduleWindowFn?: (
    startTimestamp: number,
    endTimestamp: number,
    options?: { enrichImages?: boolean },
  ) => Promise<TaizenScheduleWindowFetchResult>;
  /**
   * Compatibilidade legada: um array simples não comprova completude de paginação;
   * portanto, quando usado sem `fetchScheduleWindowFn`, a janela será marcada como
   * incompleta/não verificada e remoções + avanço de cursor ficam bloqueados.
   */
  fetchScheduleFn?: (
    startTimestamp: number,
    endTimestamp: number,
    options?: { enrichImages?: boolean },
  ) => Promise<TaizenWeeklyScheduleItem[]>;
  /** Âncora UTC (em segundos) para primeira execução quando não houver checkpoint Taizen. */
  initialStartSec?: number;
  /** Limite superior máximo (em segundos) permitido para as janelas desta execução. */
  maxEndSec?: number;
  /** Tamanho da janela de datas em segundos (padrão: 7 dias; máximo: 31 dias). */
  windowSeconds?: number;
  /** Sobreposição temporal controlada entre ciclos (padrão: 2 dias). */
  overlapSeconds?: number;
  /** Estado atual somente leitura de episódios para detectar alterações e remoções. */
  existingEpisodes?: ExistingEpisodeScheduleRow[];
  /** Estado explícito de carregamento dos episódios existentes (evita confundir vazio com erro/ausência). */
  existingEpisodesState?: ExistingEpisodesLoadState;
  /** Hook opcional somente leitura para hidratar episódios existentes fora da janela e detectar reagendamentos. */
  resolveExistingEpisodesFn?: (params: {
    window: TaizenScheduleWindow;
    canonicalEpisodeIds: readonly string[];
  }) => Promise<ExistingEpisodesLoadState>;
}

function chunkValues<T>(values: readonly T[], size = 100): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

/**
 * Consulta somente leitura em `hikari-episodes` (`catalog_episode`) para a janela
 * Taizen (com margem de ±24h para fusos ISO) e/ou IDs de episódios específicos.
 * Nunca retorna lista vazia silenciosa em caso de falha de leitura.
 */
export async function loadExistingEpisodesForTaizenWindow(params: {
  client?: Client;
  window: { fromSec: number; toSec: number };
  canonicalEpisodeIds?: readonly string[];
  marginSeconds?: number;
}): Promise<ExistingEpisodesLoadState> {
  if (!params.client) {
    return {
      status: "not_queried",
      episodes: [],
      source: "none",
      queriedWindow: params.window,
    };
  }

  const roClient = createReadOnlyClientProxy(params.client);
  const margin = Math.max(0, Math.floor(params.marginSeconds ?? 86_400));
  const fromIso = new Date(Math.max(0, params.window.fromSec - margin) * 1000).toISOString();
  const toIso = new Date((params.window.toSec + margin) * 1000).toISOString();

  try {
    const byId = new Map<string, ExistingEpisodeScheduleRow>();
    const windowRes = await roClient.execute({
      sql: `SELECT "id", "animeId", "seasonNumber", "number", "publishedAt"
            FROM "catalog_episode"
            WHERE "publishedAt" IS NOT NULL
              AND "publishedAt" >= ?
              AND "publishedAt" <= ?`,
      args: [fromIso, toIso],
    });
    for (const raw of windowRes.rows as Array<Record<string, unknown>>) {
      const episodeId = String(raw.id ?? "").trim();
      const animeId = String(raw.animeId ?? "").trim();
      if (!episodeId || !animeId) continue;
      byId.set(episodeId, {
        episodeId,
        animeId,
        seasonNumber: Number(raw.seasonNumber) || 1,
        number: Number(raw.number) || 0,
        publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
      });
    }

    const uniqueEpIds = Array.from(new Set(params.canonicalEpisodeIds ?? [])).filter(Boolean);
    for (const chunk of chunkValues(uniqueEpIds, 100)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const idRes = await roClient.execute({
        sql: `SELECT "id", "animeId", "seasonNumber", "number", "publishedAt"
              FROM "catalog_episode"
              WHERE "id" IN (${placeholders})`,
        args: chunk,
      });
      for (const raw of idRes.rows as Array<Record<string, unknown>>) {
        const episodeId = String(raw.id ?? "").trim();
        const animeId = String(raw.animeId ?? "").trim();
        if (!episodeId || !animeId) continue;
        byId.set(episodeId, {
          episodeId,
          animeId,
          seasonNumber: Number(raw.seasonNumber) || 1,
          number: Number(raw.number) || 0,
          publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
        });
      }
    }

    const episodes = Array.from(byId.values());
    return {
      status: episodes.length > 0 ? "loaded_with_rows" : "loaded_empty",
      episodes,
      source: "turso_episodes_db",
      queriedWindow: params.window,
    };
  } catch (error) {
    return {
      status: "read_failed",
      episodes: [],
      source: "turso_episodes_db",
      queriedWindow: params.window,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

export function buildTaizenWindowCursor(window: TaizenScheduleWindow): CatalogSyncCursor {
  return {
    updatedAt: new Date(window.toSec * 1000).toISOString(),
    id: `taizen-window:${window.fromSec}:${window.toSec}`,
  };
}

export function parseTaizenWindowCursor(
  cursor: CatalogSyncCursor | null,
): TaizenScheduleWindow | null {
  if (!cursor) return null;

  // Garante separação absoluta: nunca reutilizar cursor Kitsu em Taizen!
  if (cursor.id !== null) {
    const match = TAIZEN_CURSOR_ID_REGEX.exec(cursor.id);
    if (!match) {
      throw new Error(
        `Cursor incompatível com adaptador Taizen ("${cursor.id}"). Não misture o cursor do Kitsu com o cursor de calendário do Taizen.`,
      );
    }
    const fromSec = Number(match[1]);
    const toSec = Number(match[2]);
    if (!Number.isSafeInteger(fromSec) || !Number.isSafeInteger(toSec) || toSec <= fromSec) {
      throw new Error(`Intervalo inválido no cursor Taizen: "${cursor.id}".`);
    }
    return { fromSec, toSec, overlapAppliedSec: 0 };
  }

  if (cursor.updatedAt) {
    const parsedMs = Date.parse(cursor.updatedAt);
    if (!Number.isFinite(parsedMs)) {
      throw new Error(`Timestamp inválido no cursor Taizen: "${cursor.updatedAt}".`);
    }
    const toSec = Math.floor(parsedMs / 1000);
    return { fromSec: Math.max(1, toSec - TAIZEN_DEFAULT_WINDOW_SECONDS), toSec, overlapAppliedSec: 0 };
  }

  return null;
}

export function computeNextTaizenWindow(params: {
  cursor: CatalogSyncCursor | null;
  initialStartSec: number;
  windowSeconds: number;
  overlapSeconds: number;
  maxEndSec?: number;
}): TaizenScheduleWindow {
  const windowSeconds = Math.floor(params.windowSeconds);
  const overlapSeconds = Math.floor(params.overlapSeconds);

  if (
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds <= 0 ||
    windowSeconds > TAIZEN_MAX_RANGE_SECONDS
  ) {
    throw new Error(
      `windowSeconds Taizen inválido (${params.windowSeconds}). Deve estar entre 1 e ${TAIZEN_MAX_RANGE_SECONDS}s (31 dias).`,
    );
  }
  if (
    !Number.isSafeInteger(overlapSeconds) ||
    overlapSeconds < 0 ||
    overlapSeconds >= windowSeconds
  ) {
    throw new Error(
      `overlapSeconds Taizen inválido (${params.overlapSeconds}). Deve ser >= 0 e menor que windowSeconds (${windowSeconds}).`,
    );
  }

  const parsedCursor = parseTaizenWindowCursor(params.cursor);
  let fromSec: number;
  let overlapAppliedSec = 0;

  if (parsedCursor) {
    overlapAppliedSec = overlapSeconds;
    fromSec = Math.max(1, parsedCursor.toSec - overlapSeconds);
  } else {
    fromSec = Math.floor(params.initialStartSec);
    if (!Number.isSafeInteger(fromSec) || fromSec < 1) {
      throw new Error(`initialStartSec Taizen inválido: ${params.initialStartSec}.`);
    }
  }

  let toSec = fromSec + windowSeconds;
  if (params.maxEndSec !== undefined) {
    const maxEndSec = Math.floor(params.maxEndSec);
    if (toSec > maxEndSec) {
      toSec = maxEndSec;
    }
  }

  // taizen-calendar.server.ts soma +1 em `to`, então (to - from + 1) precisa respeitar 31 dias!
  if (toSec - fromSec + 1 > TAIZEN_MAX_RANGE_SECONDS) {
    toSec = fromSec + TAIZEN_MAX_RANGE_SECONDS - 1;
  }

  if (toSec <= fromSec) {
    throw new Error(
      `Janela Taizen sem avanço (fromSec=${fromSec}, toSec=${toSec}).`,
    );
  }

  return {
    fromSec,
    toSec,
    overlapAppliedSec,
  };
}

function parseKitsuIdFromAnimeId(animeId: string): number | null {
  const match = /^kitsu-(\d+)$/.exec(animeId.trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function parseTimestampSec(isoOrRaw: string | null | undefined): number | null {
  if (!isoOrRaw || typeof isoOrRaw !== "string") return null;
  const trimmed = isoOrRaw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/**
 * Deduplica itens Taizen por chave confiável `animeId::s1::ep{episode}` e detecta
 * conflitos de horário dentro da mesma resposta.
 */
export function normalizeAndDeduplicateTaizenItems(
  rawItems: TaizenWeeklyScheduleItem[],
): {
  items: TaizenNormalizedEpisodeSchedule[];
  duplicatesRemoved: number;
  anomalies: TaizenScheduleAnomaly[];
} {
  const anomalies: TaizenScheduleAnomaly[] = [];
  const byKey = new Map<string, TaizenNormalizedEpisodeSchedule>();
  let duplicatesRemoved = 0;

  for (const raw of rawItems) {
    const animeId = String(raw?.media?.animeId ?? "").trim();
    const kitsuId = parseKitsuIdFromAnimeId(animeId);
    if (!kitsuId) {
      anomalies.push({
        code: "invalid_kitsu_id",
        animeId: animeId || undefined,
        message: `Item Taizen ignorado sem animeId canônico kitsu-{id}: "${animeId}".`,
      });
      continue;
    }

    const episodeNumber = Number(raw?.episode);
    if (!Number.isSafeInteger(episodeNumber) || episodeNumber < 1) {
      anomalies.push({
        code: "invalid_episode_number",
        animeId,
        message: `Episódio Taizen inválido (${String(raw?.episode)}) para ${animeId}.`,
      });
      continue;
    }

    const airingAt = Number(raw?.airingAt);
    if (!Number.isFinite(airingAt) || airingAt <= 0) {
      anomalies.push({
        code: "invalid_airing_at",
        animeId,
        canonicalEpisodeId: kitsuEpisodeCanonicalId(kitsuId, episodeNumber),
        message: `Horário airingAt inválido (${String(raw?.airingAt)}) para ${animeId} ep ${episodeNumber}.`,
      });
      continue;
    }

    const normalizedAiringAt = Math.floor(airingAt);
    const canonicalEpisodeId = kitsuEpisodeCanonicalId(kitsuId, episodeNumber);
    const scheduleKey = `${animeId}::s1::ep${episodeNumber}`;

    const normalized: TaizenNormalizedEpisodeSchedule = {
      scheduleKey,
      canonicalEpisodeId,
      animeId,
      kitsuId,
      seasonNumber: 1,
      episodeNumber,
      airingAt: normalizedAiringAt,
      airingAtIso: new Date(normalizedAiringAt * 1000).toISOString(),
      taizenMediaId: Number(raw.media.id) || 0,
      taizenItemId: Number(raw.id) || 0,
    };

    const existing = byKey.get(scheduleKey);
    if (existing) {
      duplicatesRemoved += 1;
      if (existing.airingAt !== normalized.airingAt) {
        anomalies.push({
          code: "duplicate_episode_time_conflict",
          animeId,
          canonicalEpisodeId,
          message:
            `Conflito de horário duplicado no Taizen para ${canonicalEpisodeId}: ${existing.airingAtIso} vs ${normalized.airingAtIso}. Mantendo o horário mais tardio para revisão.`,
        });
        if (normalized.airingAt > existing.airingAt) {
          byKey.set(scheduleKey, normalized);
        }
      } else {
        anomalies.push({
          code: "duplicate_episode_exact",
          animeId,
          canonicalEpisodeId,
          message: `Entrada duplicada exata removida no Taizen para ${canonicalEpisodeId} (${normalized.airingAtIso}).`,
        });
      }
      continue;
    }

    byKey.set(scheduleKey, normalized);
  }

  const items = Array.from(byKey.values()).sort(
    (a, b) =>
      a.airingAt - b.airingAt ||
      a.kitsuId - b.kitsuId ||
      a.episodeNumber - b.episodeNumber,
  );

  return { items, duplicatesRemoved, anomalies };
}

export interface TaizenScheduleSourceBundle {
  window: TaizenScheduleWindow;
  items: TaizenNormalizedEpisodeSchedule[];
  /** Somente `true` quando todas as páginas e o total informado foram comprovados. */
  complete: boolean;
  completenessAnomalies: TaizenScheduleCompletenessAnomaly[];
}

export interface TaizenScheduleAdapterBundle {
  adapter: CatalogSyncAdapter<TaizenScheduleSourceBundle, TaizenPreparedScheduleRecord>;
  getStats(): TaizenScheduleAdapterStats;
  getRemovedEpisodes(): TaizenRemovedEpisodeEntry[];
  resetSession(): void;
}

function buildInitialExistingState(
  options: TaizenScheduleAdapterOptions,
): ExistingEpisodesLoadState {
  if (options.existingEpisodesState) {
    return {
      ...options.existingEpisodesState,
      episodes: [...options.existingEpisodesState.episodes],
    };
  }
  if (options.existingEpisodes !== undefined) {
    return {
      status: options.existingEpisodes.length > 0 ? "loaded_with_rows" : "loaded_empty",
      episodes: [...options.existingEpisodes],
      source: "explicit_option",
    };
  }
  return {
    status: "not_queried",
    episodes: [],
    source: "none",
  };
}

function isExistingStateVerified(state: ExistingEpisodesLoadState): boolean {
  return state.status === "loaded_with_rows" || state.status === "loaded_empty";
}

function existingStateAnomaly(state: ExistingEpisodesLoadState): TaizenScheduleAnomaly | null {
  if (state.status === "not_queried") {
    return {
      code: "existing_episodes_not_queried",
      message:
        "Episódios existentes não foram consultados; classificação de remoções interrompida para evitar falsos positivos.",
    };
  }
  if (state.status === "snapshot_incomplete") {
    return {
      code: "existing_episodes_snapshot_incomplete",
      message:
        "Snapshot fornecido está incompleto (episodes ausente); classificação de remoções interrompida.",
    };
  }
  if (state.status === "read_failed") {
    return {
      code: "existing_episodes_read_failed",
      message: `Falha ao ler episódios existentes (${state.errorMessage ?? "erro desconhecido"}); classificação de remoções interrompida.`,
    };
  }
  return null;
}

/**
 * Adaptador Taizen independente do Kitsu, compatível com `runCatalogSyncCycle`.
 *
 * - Reaproveita `fetchTaizenScheduleWindowDetailed(..., { enrichImages: false })`.
 *   (Sem requisições Kitsu por item e com validação estrita de paginação!)
 * - Não avança o cursor quando a janela estiver incompleta ou sem prova de completude.
 * - Só classifica `removed_from_schedule` quando janela está comprovadamente completa
 *   E o estado dos episódios existentes foi efetivamente consultado sem falha.
 * - Prepara exclusivamente mudanças previstas para `hikari-episodes` e `hikari-public-read`.
 */
export function createTaizenScheduleAdapter(
  options: TaizenScheduleAdapterOptions = {},
): TaizenScheduleAdapterBundle {
  const fetchScheduleWindowFn =
    options.fetchScheduleWindowFn ??
    (options.fetchScheduleFn
      ? async (
          startTimestamp: number,
          endTimestamp: number,
          opts?: { enrichImages?: boolean },
        ): Promise<TaizenScheduleWindowFetchResult> => {
          const items = await options.fetchScheduleFn!(startTimestamp, endTimestamp, opts);
          return {
            items,
            window: { fromSec: startTimestamp, toSec: endTimestamp },
            complete: false,
            expectedTotal: null,
            rawItemsReceived: items.length,
            filteredOutCount: 0,
            expectedPages: null,
            receivedPages: 1,
            missingPages: [],
            duplicatePages: [],
            anomalies: [
              {
                code: "invalid_page_response",
                message:
                  "fetchScheduleFn legado retornou array sem prova de completude de paginação; janela marcada como não verificada.",
              },
            ],
          };
        }
      : fetchTaizenScheduleWindowDetailed);

  const windowSeconds = options.windowSeconds ?? TAIZEN_DEFAULT_WINDOW_SECONDS;
  const overlapSeconds = options.overlapSeconds ?? TAIZEN_DEFAULT_OVERLAP_SECONDS;
  const initialStartSec =
    options.initialStartSec ??
    Math.floor(Date.now() / 1000) - TAIZEN_DEFAULT_WINDOW_SECONDS;
  const maxEndSec = options.maxEndSec;

  let currentExistingState: ExistingEpisodesLoadState = buildInitialExistingState(options);
  let existingByEpisodeId = new Map<string, ExistingEpisodeScheduleRow>();
  let existingByAnimeSeasonEp = new Map<string, ExistingEpisodeScheduleRow>();

  function indexExistingEpisodes(rows: readonly ExistingEpisodeScheduleRow[]): void {
    existingByEpisodeId = new Map();
    existingByAnimeSeasonEp = new Map();
    for (const row of rows) {
      existingByEpisodeId.set(row.episodeId, row);
      existingByAnimeSeasonEp.set(
        `${row.animeId}::s${row.seasonNumber}::ep${row.number}`,
        row,
      );
    }
  }

  function mergeExistingState(nextState: ExistingEpisodesLoadState): void {
    if (!isExistingStateVerified(nextState)) {
      currentExistingState = nextState;
      stats.existingEpisodesLoadStatus = currentExistingState.status;
      stats.existingEpisodesVerified = false;
      stats.existingEpisodesCount = currentExistingState.episodes.length;
      return;
    }
    const mergedById = new Map<string, ExistingEpisodeScheduleRow>();
    for (const row of currentExistingState.episodes) {
      mergedById.set(row.episodeId, row);
    }
    for (const row of nextState.episodes) {
      mergedById.set(row.episodeId, row);
    }
    const mergedRows = Array.from(mergedById.values());
    currentExistingState = {
      status: mergedRows.length > 0 ? "loaded_with_rows" : "loaded_empty",
      episodes: mergedRows,
      source: nextState.source,
      queriedWindow: nextState.queriedWindow ?? currentExistingState.queriedWindow,
    };
    indexExistingEpisodes(mergedRows);
    stats.existingEpisodesLoadStatus = currentExistingState.status;
    stats.existingEpisodesVerified = isExistingStateVerified(currentExistingState);
    stats.existingEpisodesCount = currentExistingState.episodes.length;
  }

  indexExistingEpisodes(currentExistingState.episodes);

  let removedEpisodes: TaizenRemovedEpisodeEntry[] = [];
  const recordedRemovedIds = new Set<string>();
  let stats: TaizenScheduleAdapterStats = {
    windowsFetched: 0,
    completeWindowsCount: 0,
    incompleteWindowsCount: 0,
    lastWindowComplete: null,
    cursorBlockedByIncompleteWindow: false,
    existingEpisodesLoadStatus: currentExistingState.status,
    existingEpisodesVerified: isExistingStateVerified(currentExistingState),
    existingEpisodesCount: currentExistingState.episodes.length,
    rawItemsSeen: 0,
    deduplicatedItems: 0,
    duplicatesRemoved: 0,
    rescheduledCount: 0,
    insertedCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    lastWindow: null,
    lastWindowCompleteness: null,
    anomalies: [],
  };

  function resetSession(): void {
    currentExistingState = buildInitialExistingState(options);
    indexExistingEpisodes(currentExistingState.episodes);
    removedEpisodes = [];
    recordedRemovedIds.clear();
    stats = {
      windowsFetched: 0,
      completeWindowsCount: 0,
      incompleteWindowsCount: 0,
      lastWindowComplete: null,
      cursorBlockedByIncompleteWindow: false,
      existingEpisodesLoadStatus: currentExistingState.status,
      existingEpisodesVerified: isExistingStateVerified(currentExistingState),
      existingEpisodesCount: currentExistingState.episodes.length,
      rawItemsSeen: 0,
      deduplicatedItems: 0,
      duplicatesRemoved: 0,
      rescheduledCount: 0,
      insertedCount: 0,
      unchangedCount: 0,
      removedCount: 0,
      lastWindow: null,
      lastWindowCompleteness: null,
      anomalies: [],
    };
  }

  const adapter: CatalogSyncAdapter<
    TaizenScheduleSourceBundle,
    TaizenPreparedScheduleRecord
  > = {
    source: "taizen",
    entity: TAIZEN_SCHEDULE_ENTITY,

    async fetchPage(
      cursor: CatalogSyncCursor | null,
      _limit: number,
    ): Promise<CatalogSyncPage<TaizenScheduleSourceBundle>> {
      let window: TaizenScheduleWindow;
      try {
        window = computeNextTaizenWindow({
          cursor,
          initialStartSec,
          windowSeconds,
          overlapSeconds,
          maxEndSec,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.includes("Cursor incompatível")) {
          stats.anomalies.push({
            code: "kitsu_cursor_rejected",
            message: msg,
          });
        }
        throw error;
      }

      // Sempre usa enrichImages: false para impedir chamadas HTTP extras ao Kitsu por item!
      const windowResult = await fetchScheduleWindowFn(window.fromSec, window.toSec, {
        enrichImages: false,
      });
      stats.windowsFetched += 1;
      stats.rawItemsSeen += windowResult.rawItemsReceived;
      stats.lastWindow = window;
      stats.lastWindowCompleteness = {
        complete: windowResult.complete,
        expectedTotal: windowResult.expectedTotal,
        rawItemsReceived: windowResult.rawItemsReceived,
        filteredOutCount: windowResult.filteredOutCount,
        expectedPages: windowResult.expectedPages,
        receivedPages: windowResult.receivedPages,
        missingPages: [...windowResult.missingPages],
        duplicatePages: [...windowResult.duplicatePages],
        anomalies: [...windowResult.anomalies],
      };

      const deduped = normalizeAndDeduplicateTaizenItems(windowResult.items);
      stats.deduplicatedItems += deduped.items.length;
      stats.duplicatesRemoved += deduped.duplicatesRemoved;
      stats.anomalies.push(...deduped.anomalies);

      // Bloqueia conclusão e avanço do cursor se a paginação da janela não estiver comprovadamente completa!
      if (!windowResult.complete) {
        stats.incompleteWindowsCount += 1;
        stats.lastWindowComplete = false;
        stats.cursorBlockedByIncompleteWindow = true;
        const usedLegacyUnverified =
          Boolean(options.fetchScheduleFn && !options.fetchScheduleWindowFn);
        stats.anomalies.push({
          code: usedLegacyUnverified ? "window_completeness_unverified" : "window_incomplete",
          message:
            `Janela Taizen [${window.fromSec}, ${window.toSec}] marcada como incompleta ` +
            `(recebidas ${windowResult.receivedPages}/${windowResult.expectedPages ?? "?"} páginas, ` +
            `${windowResult.rawItemsReceived}/${windowResult.expectedTotal ?? "?"} itens). ` +
            `Cursor NÃO avançado e remoções bloqueadas.` +
            (windowResult.anomalies.length > 0
              ? ` Motivos: ${windowResult.anomalies.map((a) => `${a.code}: ${a.message}`).join(" | ")}`
              : ""),
        });

        return {
          items: [],
          nextCursor: null,
          hasMore: false,
        };
      }

      stats.completeWindowsCount += 1;
      stats.lastWindowComplete = true;

      if (options.resolveExistingEpisodesFn) {
        const resolved = await options.resolveExistingEpisodesFn({
          window,
          canonicalEpisodeIds: deduped.items.map((item) => item.canonicalEpisodeId),
        });
        mergeExistingState(resolved);
      }

      const nextCursor = buildTaizenWindowCursor(window);
      const hasMore = maxEndSec !== undefined ? window.toSec < maxEndSec : false;

      return {
        items: [
          {
            window,
            items: deduped.items,
            complete: true,
            completenessAnomalies: [],
          },
        ],
        nextCursor,
        hasMore,
      };
    },

    async prepare(bundles: TaizenScheduleSourceBundle[]) {
      const records: TaizenPreparedScheduleRecord[] = [];
      let inserted = 0;
      let updated = 0;
      let skipped = 0;

      const existingVerified = isExistingStateVerified(currentExistingState);
      stats.existingEpisodesLoadStatus = currentExistingState.status;
      stats.existingEpisodesVerified = existingVerified;
      stats.existingEpisodesCount = currentExistingState.episodes.length;

      if (!existingVerified) {
        const anomaly = existingStateAnomaly(currentExistingState);
        if (anomaly) stats.anomalies.push(anomaly);
      }

      for (const bundle of bundles) {
        const seenEpisodeIds = new Set<string>();
        const seenCompositeKeys = new Set<string>();

        for (const item of bundle.items) {
          seenEpisodeIds.add(item.canonicalEpisodeId);
          seenCompositeKeys.add(item.scheduleKey);

          const existing =
            existingByEpisodeId.get(item.canonicalEpisodeId) ??
            existingByAnimeSeasonEp.get(item.scheduleKey);

          if (!existing) {
            inserted += 1;
            stats.insertedCount += 1;
            records.push({
              kind: "insert",
              canonicalEpisodeId: item.canonicalEpisodeId,
              animeId: item.animeId,
              kitsuId: item.kitsuId,
              seasonNumber: item.seasonNumber,
              episodeNumber: item.episodeNumber,
              previousPublishedAt: null,
              nextAiringAt: item.airingAt,
              nextAiringAtIso: item.airingAtIso,
              targetDatabase: "hikari-episodes",
              projectionDatabase: "hikari-public-read",
              catalogMetadataTouched: false,
              entitiesTouched: false,
            });
            continue;
          }

          const prevSec = parseTimestampSec(existing.publishedAt);
          if (prevSec === item.airingAt) {
            skipped += 1;
            stats.unchangedCount += 1;
            records.push({
              kind: "unchanged",
              canonicalEpisodeId: existing.episodeId,
              animeId: existing.animeId,
              kitsuId: item.kitsuId,
              seasonNumber: existing.seasonNumber,
              episodeNumber: existing.number,
              previousPublishedAt: existing.publishedAt,
              nextAiringAt: item.airingAt,
              nextAiringAtIso: item.airingAtIso,
              targetDatabase: "hikari-episodes",
              projectionDatabase: "hikari-public-read",
              catalogMetadataTouched: false,
              entitiesTouched: false,
            });
            continue;
          }

          updated += 1;
          stats.rescheduledCount += 1;
          records.push({
            kind: "rescheduled",
            canonicalEpisodeId: existing.episodeId,
            animeId: existing.animeId,
            kitsuId: item.kitsuId,
            seasonNumber: existing.seasonNumber,
            episodeNumber: existing.number,
            previousPublishedAt: existing.publishedAt,
            nextAiringAt: item.airingAt,
            nextAiringAtIso: item.airingAtIso,
            targetDatabase: "hikari-episodes",
            projectionDatabase: "hikari-public-read",
            catalogMetadataTouched: false,
            entitiesTouched: false,
          });
        }

        // Defesa em profundidade: NUNCA classificar remoção se a janela não estiver
        // comprovadamente completa OU se os episódios existentes não tiverem sido carregados!
        if (!bundle.complete) {
          stats.anomalies.push({
            code: "window_incomplete",
            message: `Remoções bloqueadas no prepare() para janela [${bundle.window.fromSec}, ${bundle.window.toSec}] por falta de completude comprovada.`,
          });
          continue;
        }
        if (!existingVerified) {
          continue;
        }

        for (const existing of currentExistingState.episodes) {
          const prevSec = parseTimestampSec(existing.publishedAt);
          if (prevSec === null) continue;
          if (prevSec < bundle.window.fromSec || prevSec > bundle.window.toSec) continue;

          const compositeKey = `${existing.animeId}::s${existing.seasonNumber}::ep${existing.number}`;
          if (seenEpisodeIds.has(existing.episodeId) || seenCompositeKeys.has(compositeKey)) {
            continue;
          }
          if (recordedRemovedIds.has(existing.episodeId)) {
            continue;
          }

          recordedRemovedIds.add(existing.episodeId);
          const removal: TaizenRemovedEpisodeEntry = {
            canonicalEpisodeId: existing.episodeId,
            animeId: existing.animeId,
            seasonNumber: existing.seasonNumber,
            episodeNumber: existing.number,
            previousAiringAtIso: existing.publishedAt,
            reason: "missing_from_complete_taizen_window",
          };
          removedEpisodes.push(removal);
          stats.removedCount += 1;
          updated += 1;
          records.push({
            kind: "removed_from_schedule",
            canonicalEpisodeId: existing.episodeId,
            animeId: existing.animeId,
            kitsuId: parseKitsuIdFromAnimeId(existing.animeId),
            seasonNumber: existing.seasonNumber,
            episodeNumber: existing.number,
            previousPublishedAt: existing.publishedAt,
            nextAiringAt: null,
            nextAiringAtIso: null,
            targetDatabase: "hikari-episodes",
            projectionDatabase: "hikari-public-read",
            catalogMetadataTouched: false,
            entitiesTouched: false,
          });
        }
      }

      return {
        records,
        inserted,
        updated,
        skipped,
      };
    },
  };

  return {
    adapter,
    getStats: () => ({
      ...stats,
      lastWindowCompleteness: stats.lastWindowCompleteness
        ? {
            ...stats.lastWindowCompleteness,
            missingPages: [...stats.lastWindowCompleteness.missingPages],
            duplicatePages: [...stats.lastWindowCompleteness.duplicatePages],
            anomalies: [...stats.lastWindowCompleteness.anomalies],
          }
        : null,
      anomalies: [...stats.anomalies],
    }),
    getRemovedEpisodes: () => [...removedEpisodes],
    resetSession,
  };
}
