import type {
  CatalogSyncAdapter,
  CatalogSyncCursor,
  CatalogSyncPage,
} from "@/lib/catalog-sync-coordinator.server";
import {
  fetchWeeklyScheduleFromTaizen,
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

export interface TaizenScheduleAnomaly {
  code:
    | "invalid_kitsu_id"
    | "invalid_episode_number"
    | "invalid_airing_at"
    | "duplicate_episode_exact"
    | "duplicate_episode_time_conflict"
    | "window_exceeds_limit"
    | "kitsu_cursor_rejected";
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
  rawItemsSeen: number;
  deduplicatedItems: number;
  duplicatesRemoved: number;
  rescheduledCount: number;
  insertedCount: number;
  unchangedCount: number;
  removedCount: number;
  lastWindow: TaizenScheduleWindow | null;
  anomalies: TaizenScheduleAnomaly[];
}

export interface TaizenScheduleAdapterOptions {
  /** Função injetável para testes isolados; padrão reutiliza `fetchWeeklyScheduleFromTaizen`. */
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
}

export interface TaizenScheduleAdapterBundle {
  adapter: CatalogSyncAdapter<TaizenScheduleSourceBundle, TaizenPreparedScheduleRecord>;
  getStats(): TaizenScheduleAdapterStats;
  getRemovedEpisodes(): TaizenRemovedEpisodeEntry[];
  resetSession(): void;
}

/**
 * Adaptador Taizen independente do Kitsu, compatível com `runCatalogSyncCycle`.
 *
 * - Reaproveita `fetchWeeklyScheduleFromTaizen(..., { enrichImages: false })`.
 *   (Sem requisições Kitsu por item!)
 * - Utiliza janelas de datas controladas (máx. 31 dias) com sobreposição temporal.
 * - Deduplica por `(animeId, temporada 1, episódio)` e detecta conflitos de horário.
 * - Compara contra `existingEpisodes` (somente leitura) para detectar alterações de horário
 *   e episódios removidos da programação na janela completa.
 * - Prepara exclusivamente mudanças previstas para `hikari-episodes` e `hikari-public-read`.
 */
export function createTaizenScheduleAdapter(
  options: TaizenScheduleAdapterOptions = {},
): TaizenScheduleAdapterBundle {
  const fetchScheduleFn = options.fetchScheduleFn ?? fetchWeeklyScheduleFromTaizen;
  const windowSeconds = options.windowSeconds ?? TAIZEN_DEFAULT_WINDOW_SECONDS;
  const overlapSeconds = options.overlapSeconds ?? TAIZEN_DEFAULT_OVERLAP_SECONDS;
  const initialStartSec =
    options.initialStartSec ??
    Math.floor(Date.now() / 1000) - TAIZEN_DEFAULT_WINDOW_SECONDS;
  const maxEndSec = options.maxEndSec;
  const existingEpisodes = options.existingEpisodes ?? [];

  let removedEpisodes: TaizenRemovedEpisodeEntry[] = [];
  let stats: TaizenScheduleAdapterStats = {
    windowsFetched: 0,
    rawItemsSeen: 0,
    deduplicatedItems: 0,
    duplicatesRemoved: 0,
    rescheduledCount: 0,
    insertedCount: 0,
    unchangedCount: 0,
    removedCount: 0,
    lastWindow: null,
    anomalies: [],
  };

  function resetSession(): void {
    removedEpisodes = [];
    stats = {
      windowsFetched: 0,
      rawItemsSeen: 0,
      deduplicatedItems: 0,
      duplicatesRemoved: 0,
      rescheduledCount: 0,
      insertedCount: 0,
      unchangedCount: 0,
      removedCount: 0,
      lastWindow: null,
      anomalies: [],
    };
  }

  const existingByEpisodeId = new Map<string, ExistingEpisodeScheduleRow>();
  const existingByAnimeSeasonEp = new Map<string, ExistingEpisodeScheduleRow>();
  for (const row of existingEpisodes) {
    existingByEpisodeId.set(row.episodeId, row);
    existingByAnimeSeasonEp.set(
      `${row.animeId}::s${row.seasonNumber}::ep${row.number}`,
      row,
    );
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
      const rawItems = await fetchScheduleFn(window.fromSec, window.toSec, {
        enrichImages: false,
      });
      stats.windowsFetched += 1;
      stats.rawItemsSeen += rawItems.length;
      stats.lastWindow = window;

      const deduped = normalizeAndDeduplicateTaizenItems(rawItems);
      stats.deduplicatedItems += deduped.items.length;
      stats.duplicatesRemoved += deduped.duplicatesRemoved;
      stats.anomalies.push(...deduped.anomalies);

      const nextCursor = buildTaizenWindowCursor(window);
      const hasMore = maxEndSec !== undefined ? window.toSec < maxEndSec : false;

      return {
        items: [{ window, items: deduped.items }],
        nextCursor,
        hasMore,
      };
    },

    async prepare(bundles: TaizenScheduleSourceBundle[]) {
      const records: TaizenPreparedScheduleRecord[] = [];
      let inserted = 0;
      let updated = 0;
      let skipped = 0;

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

        // Detecta episódios que estavam agendados dentro de [window.fromSec, window.toSec]
        // mas desapareceram da programação completa retornada pelo Taizen.
        for (const existing of existingEpisodes) {
          const prevSec = parseTimestampSec(existing.publishedAt);
          if (prevSec === null) continue;
          if (prevSec < bundle.window.fromSec || prevSec > bundle.window.toSec) continue;

          const compositeKey = `${existing.animeId}::s${existing.seasonNumber}::ep${existing.number}`;
          if (seenEpisodeIds.has(existing.episodeId) || seenCompositeKeys.has(compositeKey)) {
            continue;
          }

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
      anomalies: [...stats.anomalies],
    }),
    getRemovedEpisodes: () => [...removedEpisodes],
    resetSession,
  };
}
