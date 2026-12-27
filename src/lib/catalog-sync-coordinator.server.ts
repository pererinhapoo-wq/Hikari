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
  /**
   * Deve aplicar operações idempotentes (por exemplo, UPSERT): se a escrita
   * concluir e a gravação do checkpoint falhar, a página poderá ser repetida.
   */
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
    throw new Error(name + " deve ser um inteiro entre 1 e " + maximum + ".");
  }
}

function isCursor(value: unknown): value is CatalogSyncCursor {
  if (!value || typeof value !== "object") return false;
  const cursor = value as Record<string, unknown>;
  const validUpdatedAt = cursor.updatedAt === null || typeof cursor.updatedAt === "string";
  const validId = cursor.id === null || typeof cursor.id === "string";
  const hasPosition =
    (typeof cursor.updatedAt === "string" && cursor.updatedAt.length > 0) ||
    (typeof cursor.id === "string" && cursor.id.length > 0);

  return validUpdatedAt && validId && hasPosition;
}

function sameCursor(
  left: CatalogSyncCursor | null,
  right: CatalogSyncCursor | null,
): boolean {
  return left?.updatedAt === right?.updatedAt && left?.id === right?.id;
}

function validatePage<TSource>(
  page: CatalogSyncPage<TSource>,
  pageSize: number,
): void {
  if (!page || typeof page !== "object" || !Array.isArray(page.items)) {
    throw new Error("Adaptador retornou uma página inválida: items deve ser um array.");
  }
  if (typeof page.hasMore !== "boolean") {
    throw new Error("Adaptador retornou uma página inválida: hasMore deve ser boolean.");
  }
  if (page.items.length > pageSize) {
    throw new Error("Adaptador excedeu o pageSize solicitado.");
  }
  if (page.nextCursor !== null && !isCursor(page.nextCursor)) {
    throw new Error("Adaptador retornou um nextCursor inválido.");
  }
}

function validatePrepared<TRecord>(
  prepared: {
    records: TRecord[];
    inserted: number;
    updated: number;
    skipped: number;
  },
): void {
  if (!prepared || !Array.isArray(prepared.records)) {
    throw new Error("Adaptador retornou um lote preparado inválido.");
  }

  for (const [name, value] of [
    ["inserted", prepared.inserted],
    ["updated", prepared.updated],
    ["skipped", prepared.skipped],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error("Contagem " + name + " inválida no lote preparado.");
    }
  }
}

/**
 * Executa um ciclo incremental limitado. DRY-RUN é o padrão e nunca chama
 * writer.applyBatch nem checkpoints.save. Em execução real, adquire o lock
 * antes de ler o checkpoint e só o avança depois de validar e gravar a página.
 *
 * O writer precisa ser idempotente porque uma falha ao salvar o checkpoint
 * após a gravação pode fazer a mesma página ser processada novamente.
 */
export async function runCatalogSyncCycle<TSource, TRecord>(
  options: CatalogSyncRunOptions<TSource, TRecord>,
): Promise<CatalogSyncRunReport> {
  const mode = options.mode ?? "dry-run";
  if (mode !== "dry-run" && mode !== "execute") {
    throw new Error("Modo de sincronização inválido.");
  }
  if (mode === "execute" && options.confirm !== true) {
    throw new Error("Sincronização real bloqueada: exige confirm=true.");
  }

  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  validatePositiveInteger(pageSize, "pageSize", MAX_PAGE_SIZE);
  validatePositiveInteger(maxPages, "maxPages", MAX_PAGES_PER_RUN);

  const { adapter } = options;
  if (!adapter.entity.trim()) {
    throw new Error("A entidade da sincronização não pode ser vazia.");
  }

  let release: (() => Promise<void>) | null = null;
  let checkpointBefore: CatalogSyncCursor | null = null;
  let cursor: CatalogSyncCursor | null = null;
  let pagesFetched = 0;
  let received = 0;
  let planned = 0;
  let inserted = 0;
  let updated = 0;
  let skipped = 0;
  let writesExecuted = 0;
  let checkpointAdvanced = false;
  let hasMore = false;

  const lockKey = "catalog-sync:" + adapter.source + ":" + adapter.entity;

  try {
    // A leitura do checkpoint precisa ocorrer sob o lock para impedir que
    // duas execuções concorrentes partam do mesmo cursor.
    if (mode === "execute") {
      release = await options.lock.acquire(lockKey);
      if (!release) {
        throw new Error(
          "Sincronização já está em execução: " + adapter.source + "/" + adapter.entity + ".",
        );
      }
    }

    checkpointBefore = await options.checkpoints.load(adapter.source, adapter.entity);
    if (checkpointBefore !== null && !isCursor(checkpointBefore)) {
      throw new Error("Checkpoint armazenado inválido; ciclo interrompido.");
    }
    cursor = checkpointBefore;

    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const page = await adapter.fetchPage(cursor, pageSize);
      validatePage(page, pageSize);

      const cursorDidAdvance = Boolean(
        page.nextCursor && !sameCursor(cursor, page.nextCursor),
      );

      // Validar progresso antes de preparar ou escrever evita aplicar uma
      // página que não poderá ser confirmada por um novo checkpoint.
      if ((page.hasMore || page.items.length > 0) && !cursorDidAdvance) {
        throw new Error(
          "Paginação incremental não avançou o cursor; ciclo interrompido antes da gravação.",
        );
      }

      pagesFetched += 1;
      received += page.items.length;

      const prepared = await adapter.prepare(page.items);
      validatePrepared(prepared);
      planned += prepared.records.length;
      inserted += prepared.inserted;
      updated += prepared.updated;
      skipped += prepared.skipped;

      if (mode === "execute" && prepared.records.length > 0) {
        await options.writer.applyBatch(prepared.records);
        writesExecuted += prepared.records.length;
      }

      if (page.nextCursor && cursorDidAdvance) {
        if (mode === "execute") {
          await options.checkpoints.save(adapter.source, adapter.entity, page.nextCursor);
          checkpointAdvanced = true;
        }
        cursor = page.nextCursor;
      }

      hasMore = page.hasMore;
      if (!page.hasMore) break;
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
