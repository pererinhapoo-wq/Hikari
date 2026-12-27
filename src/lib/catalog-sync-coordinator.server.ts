export type CatalogSyncMode = "dry-run" | "execute";

export interface CatalogSyncCursor {
  updatedAt: string | null;
  id: string | null;
}

export interface CatalogSyncPage<TSource> {
  items: TSource[];
  nextCursor: CatalogSyncCursor | null;
  hasMore: boolean;
}

export interface CatalogSyncAdapter<TSource, TRecord> {
  source: "kitsu" | "taizen";
  entity: string;
  fetchPage(
    cursor: CatalogSyncCursor | null,
    limit: number,
  ): Promise<CatalogSyncPage<TSource>>;
  prepare(items: TSource[]): Promise<{
    records: TRecord[];
    inserted: number;
    updated: number;
    skipped: number;
  }>;
}

export interface CatalogSyncCheckpointStore {
  load(source: string, entity: string): Promise<CatalogSyncCursor | null>;
  save(source: string, entity: string, cursor: CatalogSyncCursor): Promise<void>;
}

export interface CatalogSyncWriter<TRecord> {
  applyBatch(records: TRecord[]): Promise<void>;
}

export interface CatalogSyncLock {
  acquire(key: string): Promise<(() => Promise<void>) | null>;
}

export interface CatalogSyncRunOptions<TSource, TRecord> {
  adapter: CatalogSyncAdapter<TSource, TRecord>;
  checkpoints: CatalogSyncCheckpointStore;
  writer: CatalogSyncWriter<TRecord>;
  lock: CatalogSyncLock;
  mode?: CatalogSyncMode;
  confirm?: boolean;
  pageSize?: number;
  maxPages?: number;
}

export interface CatalogSyncRunReport {
  source: "kitsu" | "taizen";
  entity: string;
  mode: CatalogSyncMode;
  pagesFetched: number;
  received: number;
  planned: number;
  inserted: number;
  updated: number;
  skipped: number;
  checkpointBefore: CatalogSyncCursor | null;
  checkpointAfter: CatalogSyncCursor | null;
  checkpointAdvanced: boolean;
  hasMore: boolean;
  writesExecuted: number;
}

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const DEFAULT_MAX_PAGES = 1;
const MAX_PAGES_PER_RUN = 25;

function validatePositiveInteger(
  value: number,
  name: string,
  maximum: number,
): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${name} deve ser um inteiro entre 1 e ${maximum}.`);
  }
}

function sameCursor(
  left: CatalogSyncCursor | null,
  right: CatalogSyncCursor | null,
): boolean {
  return left?.updatedAt === right?.updatedAt && left?.id === right?.id;
}

/**
 * Executa um ciclo incremental limitado. DRY-RUN é o padrão e nunca chama
 * writer.applyBatch nem checkpoints.save. A execução real exige confirmação,
 * lock exclusivo e só avança o cursor depois que o lote foi gravado.
 */
export async function runCatalogSyncCycle<TSource, TRecord>(
  options: CatalogSyncRunOptions<TSource, TRecord>,
): Promise<CatalogSyncRunReport> {
  const mode = options.mode ?? "dry-run";
  if (mode === "execute" && options.confirm !== true) {
    throw new Error("Sincronização real bloqueada: exige confirm=true.");
  }

  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  validatePositiveInteger(pageSize, "pageSize", MAX_PAGE_SIZE);
  validatePositiveInteger(maxPages, "maxPages", MAX_PAGES_PER_RUN);

  const { adapter } = options;
  const checkpointBefore = await options.checkpoints.load(adapter.source, adapter.entity);
  let cursor = checkpointBefore;
  let pagesFetched = 0;
  let received = 0;
  let planned = 0;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  let writesExecuted = 0;
  let checkpointAdvanced = false;
  let hasMore = false;

  const lockKey = `catalog-sync:${adapter.source}:${adapter.entity}`;
  const release = mode === "execute" ? await options.lock.acquire(lockKey) : null;
  if (mode === "execute" && !release) {
    throw new Error(`Sincronização já está em execução: ${adapter.source}/${adapter.entity}.`);
  }

  try {
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const page = await adapter.fetchPage(cursor, pageSize);
      hasMore = page.hasMore;
      pagesFetched += 1;
      received += page.items.length;

      const prepared = await adapter.prepare(page.items);
      planned += prepared.records.length;
      inserted += prepared.inserted;
      updated += prepared.updated;
      skipped += prepared.skipped;

      if (mode === "execute" && prepared.records.length > 0) {
        await options.writer.applyBatch(prepared.records);
        writesExecuted += prepared.records.length;
      }

      const cursorDidAdvance = Boolean(page.nextCursor && !sameCursor(cursor, page.nextCursor));
      if (page.nextCursor && cursorDidAdvance) {
        if (mode === "execute") {
          await options.checkpoints.save(adapter.source, adapter.entity, page.nextCursor);
          checkpointAdvanced = true;
        }
        cursor = page.nextCursor;
      }

      if (!page.hasMore) break;
      if (!page.nextCursor || !cursorDidAdvance) {
        throw new Error("Paginação incremental não avançou o cursor; ciclo interrompido.");
      }
    }
  } finally {
    if (release) await release();
  }

  return {
    source: adapter.source,
    entity: adapter.entity,
    mode,
    pagesFetched,
    received,
    planned,
    inserted,
    updated,
    skipped,
    checkpointBefore,
    checkpointAfter: mode === "execute" ? cursor : checkpointBefore,
    checkpointAdvanced,
    hasMore,
    writesExecuted,
  };
}
