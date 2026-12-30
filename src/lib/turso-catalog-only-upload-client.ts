import {
  CATALOG_ONLY_CONFIRMATION_TOKEN,
  FOUR_DB_SLOT_BY_NAME,
  computeBatchPayloadSha256,
  classifyBatchError,
  type BatchUploadResponse,
  type GenerationStatusResponse,
  type LocalDbSnapshot,
  type PrepareGenerationResponse,
  type PublishGenerationResponse,
  type ReconcileBatchResponse,
  type RollbackGenerationResponse,
  type SchemaCheckResponse,
  type VerifyResponse,
  type VerifyStagingResponse,
} from "./turso-four-db-upload";
import type {
  BatchReaderAdapter,
  UploadPhaseProgress,
} from "./turso-four-db-upload-client";

const CATALOG_DB = "hikari-catalog-principal" as const;
const CATALOG_CHECKPOINT_KEY = "hikari.catalog-principal-2.upload.checkpoint.v1";
const CATALOG_ACTION_URL = "/api/admin/turso-import/catalog-only";
const MAX_TRANSIENT_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 1200;
const CATALOG_ANIME_BATCH_CONCURRENCY = 1;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Operação cancelada pelo administrador.", "AbortError"));
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface CatalogOnlyCheckpoint {
  version: 1;
  runId: string;
  sourceFingerprintSha256: string;
  fileName: string;
  state: "staging" | "staged_verified" | "published" | "paused_error";
  prepared: boolean;
  completedTables: string[];
  lastConfirmedBatchByTable: Record<string, number>;
  confirmedBatchIndexesByTable?: Record<string, number[]>;
  confirmedRowsByTable: Record<string, number>;
  pendingBatches?: Array<{ table: string; batchIndex: number; payloadSha256: string }>;
  pendingBatch: { table: string; batchIndex: number; payloadSha256: string } | null;
  updatedAt: string;
  lastError: string | null;
}

export interface RunCatalogOnlyUploadOptions {
  snapshot: LocalDbSnapshot;
  reader: BatchReaderAdapter;
  resumeCheckpoint?: CatalogOnlyCheckpoint | null;
  signal?: AbortSignal;
  getAuthToken?: () => string | null;
  onProgress: (progress: UploadPhaseProgress) => void;
  onCheckpointUpdate: (checkpoint: CatalogOnlyCheckpoint) => void;
  onSchemaCheck?: (response: SchemaCheckResponse) => void;
}

export interface RunCatalogOnlyUploadResult {
  ok: boolean;
  checkpoint: CatalogOnlyCheckpoint;
  verifyStagingResponse?: VerifyStagingResponse;
  error?: string;
}

interface ActionResponse<T> {
  status: number;
  data: T | null;
  error?: string;
}

function authHeaders(getAuthToken?: () => string | null): Record<string, string> {
  const token = typeof window !== "undefined" ? getAuthToken?.() : null;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function postCatalogAction<T>(
  body: Record<string, unknown>,
  getAuthToken?: () => string | null,
  signal?: AbortSignal,
  timeoutMs = 60_000,
): Promise<ActionResponse<T>> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal?.aborted) {
    clearTimeout(timeout);
    throw new DOMException("Operação cancelada pelo administrador.", "AbortError");
  }
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(CATALOG_ACTION_URL, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders(getAuthToken),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let data: T | null = null;
    try {
      data = (await response.json()) as T;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const message =
        data && typeof data === "object" && "error" in data &&
        typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : `HTTP ${response.status}`;
      return { status: response.status, data, error: message };
    }
    return { status: response.status, data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError" && signal?.aborted) {
      throw err;
    }
    return {
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : "Falha de conexão com o servidor.",
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

function requireData<T>(response: ActionResponse<T>, fallback: string): T {
  if (response.data) return response.data;
  throw new Error(response.error ?? fallback);
}

function newCatalogRunId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `catalog2_${crypto.randomUUID().replace(/-/g, "")}`;
  }
  return `catalog2_${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;
}

export function loadCatalogOnlyCheckpoint(): CatalogOnlyCheckpoint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(CATALOG_CHECKPOINT_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as CatalogOnlyCheckpoint;
    if (
      value?.version !== 1 ||
      typeof value.runId !== "string" ||
      typeof value.sourceFingerprintSha256 !== "string" ||
      !["staging", "staged_verified", "published", "paused_error"].includes(value.state)
    ) return null;
    return value;
  } catch {
    return null;
  }
}

export function saveCatalogOnlyCheckpoint(checkpoint: CatalogOnlyCheckpoint): void {
  if (typeof window === "undefined") return;
  try {
    checkpoint.updatedAt = new Date().toISOString();
    // Remote batch receipts are authoritative on resume. Keep the potentially
    // large per-batch index arrays in memory only, not in localStorage; this
    // avoids repeatedly serializing a growing array during long catalog uploads.
    const durableCheckpoint = { ...checkpoint };
    delete durableCheckpoint.confirmedBatchIndexesByTable;
    window.localStorage.setItem(CATALOG_CHECKPOINT_KEY, JSON.stringify(durableCheckpoint));
  } catch {
    // A local checkpoint must never interrupt a confirmed remote batch.
  }
}

function catalogProgress(
  checkpoint: CatalogOnlyCheckpoint,
  phase: UploadPhaseProgress["phase"],
  activeTable: string | null,
  activeBatchIndex: number,
  message: string,
  totalRows: number,
): UploadPhaseProgress {
  const done = Object.values(checkpoint.confirmedRowsByTable).reduce((sum, rows) => sum + rows, 0);
  return {
    phase,
    activeDb: CATALOG_DB,
    activeTable,
    activeBatchIndex,
    totalRowsAllDbs: totalRows,
    uploadedRowsAllDbs: Math.min(done, totalRows),
    rowsByDb: {
      "hikari-catalog-principal": {
        done: Math.min(done, totalRows),
        total: totalRows,
      },
      "hikari-entities": { done: 0, total: 0 },
      "hikari-episodes": { done: 0, total: 0 },
      "hikari-public-read": { done: 0, total: 0 },
    },
    preparedDbs: checkpoint.prepared ? [CATALOG_DB] : [],
    completedTables: [...checkpoint.completedTables],
    publishedDbs: checkpoint.state === "published" ? [CATALOG_DB] : [],
    message,
  };
}

/** Uploads only catalog SQLite batches into staging on hikari-catalog-principal-2. */
export async function runCatalogOnlyUploadWorkflow(
  options: RunCatalogOnlyUploadOptions,
): Promise<RunCatalogOnlyUploadResult> {
  const { snapshot, reader, signal, getAuthToken, onProgress, onCheckpointUpdate } = options;
  if (snapshot.db !== CATALOG_DB) {
    throw new Error("O snapshot selecionado não pertence ao catálogo.");
  }
  const slot = FOUR_DB_SLOT_BY_NAME[CATALOG_DB];
  const totalRows = slot.insertOrder.reduce((sum, table) => sum + (snapshot.rowCounts[table] ?? 0), 0);
  const canResume = Boolean(
    options.resumeCheckpoint &&
    options.resumeCheckpoint.version === 1 &&
    options.resumeCheckpoint.sourceFingerprintSha256 === snapshot.sha256.toLowerCase() &&
    options.resumeCheckpoint.state !== "published" &&
    options.resumeCheckpoint.state !== "staged_verified",
  );

  const checkpoint: CatalogOnlyCheckpoint = canResume
    ? {
        ...options.resumeCheckpoint!,
        completedTables: [...options.resumeCheckpoint!.completedTables],
        lastConfirmedBatchByTable: { ...options.resumeCheckpoint!.lastConfirmedBatchByTable },
        confirmedBatchIndexesByTable: { ...(options.resumeCheckpoint!.confirmedBatchIndexesByTable ?? {}) },
        confirmedRowsByTable: { ...options.resumeCheckpoint!.confirmedRowsByTable },
        pendingBatches: [...(options.resumeCheckpoint!.pendingBatches ?? [])],
        state: "staging",
        lastError: null,
      }
    : {
        version: 1,
        runId: newCatalogRunId(),
        sourceFingerprintSha256: snapshot.sha256.toLowerCase(),
        fileName: snapshot.fileName,
        state: "staging",
        prepared: false,
        completedTables: [],
        lastConfirmedBatchByTable: {},
        confirmedBatchIndexesByTable: {},
        confirmedRowsByTable: {},
        pendingBatch: null,
        pendingBatches: [],
        updatedAt: new Date().toISOString(),
        lastError: null,
      };

  const persist = () => {
    saveCatalogOnlyCheckpoint(checkpoint);
    onCheckpointUpdate({ ...checkpoint });
  };
  const emit = (
    phase: UploadPhaseProgress["phase"],
    table: string | null,
    batchIndex: number,
    message: string,
  ) => onProgress(catalogProgress(checkpoint, phase, table, batchIndex, message, totalRows));

  try {
    emit("schema-check", null, 0, "Conferindo o SQLite contra o schema de hikari-catalog-principal-2 (somente leitura)...");
    const schema = requireData(
      await postCatalogAction<SchemaCheckResponse>(
        { action: "schema-check", snapshot },
        getAuthToken,
        signal,
      ),
      "Falha ao conferir o schema do novo catálogo.",
    );
    options.onSchemaCheck?.(schema);
    if (!schema.ok) throw new Error(schema.blockers.join(" | ") || "Schema do novo catálogo incompatível.");

    if (canResume) {
      emit("reconciling-remote", null, 0, "Conferindo somente o recibo do catálogo no novo banco...");
      const status = requireData(
        await postCatalogAction<GenerationStatusResponse>(
          { action: "status", runId: checkpoint.runId },
          getAuthToken,
          signal,
        ),
        "Não foi possível consultar o checkpoint do catálogo.",
      );
      const remote = status.databases.find((item) => item.db === CATALOG_DB);
      if (remote?.exists) {
        if (remote.sourceFingerprintSha256?.toLowerCase() !== checkpoint.sourceFingerprintSha256) {
          throw new Error("O checkpoint remoto do catálogo pertence a outro arquivo SQLite.");
        }
        for (const table of slot.insertOrder) {
          const receipt = remote.committedBatchesByTable[table];
          if (receipt) {
            checkpoint.lastConfirmedBatchByTable[table] = receipt.lastConfirmedBatch;
            checkpoint.confirmedBatchIndexesByTable ??= {};
            checkpoint.confirmedBatchIndexesByTable[table] = [...(receipt.committedBatchIndexes ?? Array.from({ length: receipt.lastConfirmedBatch + 1 }, (_, index) => index))];
            checkpoint.confirmedRowsByTable[table] = receipt.confirmedRows;
            if (receipt.confirmedRows >= (snapshot.rowCounts[table] ?? 0)) {
              checkpoint.completedTables = [...new Set([...checkpoint.completedTables, table])];
            } else {
              checkpoint.completedTables = checkpoint.completedTables.filter((item) => item !== table);
            }
          } else {
            delete checkpoint.lastConfirmedBatchByTable[table];
            if (checkpoint.confirmedBatchIndexesByTable) delete checkpoint.confirmedBatchIndexesByTable[table];
            delete checkpoint.confirmedRowsByTable[table];
            checkpoint.completedTables = checkpoint.completedTables.filter((item) => item !== table);
          }
        }
        // Remote receipts are authoritative after resume; clear stale local in-flight markers.
        checkpoint.pendingBatches = [];
        checkpoint.pendingBatch = null;
        checkpoint.prepared = true;
        persist();
      } else {
        checkpoint.prepared = false;
        checkpoint.completedTables = [];
        checkpoint.lastConfirmedBatchByTable = {};
        checkpoint.confirmedBatchIndexesByTable = {};
        checkpoint.confirmedRowsByTable = {};
        checkpoint.pendingBatch = null;
        checkpoint.pendingBatches = [];
        persist();
      }
    }

    if (!checkpoint.prepared) {
      emit("preparing-staging", null, 0, "Preparando staging isolado somente em hikari-catalog-principal-2...");
      const prepared = requireData(
        await postCatalogAction<PrepareGenerationResponse>(
          {
            action: "prepare",
            runId: checkpoint.runId,
            sourceFingerprintSha256: checkpoint.sourceFingerprintSha256,
            snapshot,
          },
          getAuthToken,
          signal,
        ),
        "Falha ao preparar staging do catálogo.",
      );
      if (!prepared.ok) throw new Error(prepared.blockers.join(" | ") || "Staging do catálogo não preparado.");
      checkpoint.prepared = true;
      persist();
    }

    for (const table of slot.insertOrder) {
      if (checkpoint.completedTables.includes(table)) continue;
      if (signal?.aborted) throw new DOMException("Envio pausado pelo administrador.", "AbortError");

      const meta = await reader.prepareTable(CATALOG_DB, table);
      const expectedRows = snapshot.rowCounts[table] ?? 0;
      if (meta.totalRows !== expectedRows) {
        throw new Error(`${table}: SQLite mudou depois da validação (worker=${meta.totalRows}, snapshot=${expectedRows}).`);
      }

      let batchIndex = 0;
      let done = false;
      const confirmedIndexes = new Set(
        checkpoint.confirmedBatchIndexesByTable?.[table] ??
        Array.from({ length: (checkpoint.lastConfirmedBatchByTable[table] ?? -1) + 1 }, (_, index) => index),
      );
      const concurrency = table === "catalog_anime" ? CATALOG_ANIME_BATCH_CONCURRENCY : 1;

      const uploadOneBatch = async (
        batch: Awaited<ReturnType<BatchReaderAdapter["readNextBatch"]>>,
        currentBatchIndex: number,
        payloadSha256: string,
      ): Promise<void> => {
        const batchPayload = {
          runId: checkpoint.runId,
          db: CATALOG_DB,
          table,
          batchIndex: currentBatchIndex,
          payloadSha256,
          columns: batch.columns,
          rows: batch.rows,
        };

        emit("staging-upload", table, currentBatchIndex, `Enviando ${table}, lote #${currentBatchIndex + 1}, somente para o catálogo novo...`);

        let committed = false;
        let attempt = 0;
        while (!committed) {
          const upload = await postCatalogAction<BatchUploadResponse>(
            { action: "batch", batch: batchPayload },
            getAuthToken,
            signal,
            60_000,
          );

          if (upload.status >= 200 && upload.status < 300 && upload.data?.ok) {
            committed = true;
            break;
          }

          const errorMessage = upload.data?.error ?? upload.error ?? `Falha HTTP ${upload.status || "desconhecida"} no lote.`;
          const classification = upload.data?.classification ?? classifyBatchError(errorMessage, upload.status);

          if (classification === "transient") {
            if (attempt >= MAX_TRANSIENT_RETRIES) {
              throw new Error(`Lote ${table} #${currentBatchIndex + 1} pausado após ${MAX_TRANSIENT_RETRIES} tentativas temporárias: ${errorMessage}`);
            }
            attempt += 1;
            emit("staging-upload", table, currentBatchIndex, `Falha temporária no lote #${currentBatchIndex + 1}; tentativa ${attempt}/${MAX_TRANSIENT_RETRIES}...`);
            await sleep(RETRY_BASE_DELAY_MS * Math.pow(2, attempt - 1), signal);
            continue;
          }

          if (classification === "permanent") {
            throw new Error(`Lote ${table} #${currentBatchIndex + 1} interrompido: ${errorMessage}`);
          }

          emit("reconciling", table, currentBatchIndex, `Resultado incerto no lote #${currentBatchIndex + 1}; conferindo recibo antes de reenviar...`);
          const reconcile = await postCatalogAction<ReconcileBatchResponse>(
            { action: "reconcile", batch: batchPayload },
            getAuthToken,
            signal,
          );

          if (reconcile.data?.status === "committed") {
            committed = true;
            break;
          }

          if (reconcile.data?.status === "not_committed") {
            // A 5xx/524 is an ambiguous transport outcome. Even when the receipt
            // currently says not_committed, do not immediately replay the write:
            // pause and let an explicit resume re-read the authoritative generation
            // status before any further batch is sent.
            const reason = reconcile.data.reason ?? "O recibo remoto ainda não confirma a gravação.";
            throw new Error(`Lote ${table} #${currentBatchIndex + 1} não confirmado após resposta incerta; envio pausado sem reenvio automático: ${reason}`);
          }

          const reason = reconcile.data?.reason ?? reconcile.error ?? errorMessage ?? "Estado do lote desconhecido.";
          throw new Error(`Lote ${table} #${currentBatchIndex + 1} pausado com segurança: ${reason}`);
        }

        checkpoint.confirmedBatchIndexesByTable ??= {};
        const indexes = new Set(checkpoint.confirmedBatchIndexesByTable[table] ?? []);
        indexes.add(currentBatchIndex);
        checkpoint.confirmedBatchIndexesByTable[table] = [...indexes].sort((left, right) => left - right);
        checkpoint.lastConfirmedBatchByTable[table] = Math.max(
          checkpoint.lastConfirmedBatchByTable[table] ?? -1,
          currentBatchIndex,
        );
        checkpoint.confirmedRowsByTable[table] = Math.max(
          checkpoint.confirmedRowsByTable[table] ?? 0,
          batch.processedRows,
        );
        checkpoint.pendingBatches = (checkpoint.pendingBatches ?? []).filter(
          (item) => !(item.table === table && item.batchIndex === currentBatchIndex),
        );
        checkpoint.pendingBatch = checkpoint.pendingBatches[checkpoint.pendingBatches.length - 1] ?? null;
      };

      while (!done) {
        if (signal?.aborted) throw new DOMException("Envio pausado pelo administrador.", "AbortError");
        const pending: Array<{ batch: Awaited<ReturnType<BatchReaderAdapter["readNextBatch"]>>; index: number; payloadSha256: string }> = [];

        while (pending.length < concurrency && !done) {
          const currentIndex = batchIndex;
          const batch = await reader.readNextBatch(CATALOG_DB, table, currentIndex);
          done = batch.done;
          batchIndex += 1;
          if (batch.rows.length === 0) { done = true; break; }
          if (confirmedIndexes.has(currentIndex)) continue;
          const payloadSha256 = await computeBatchPayloadSha256({
            db: CATALOG_DB,
            table,
            batchIndex: currentIndex,
            columns: batch.columns,
            rows: batch.rows,
          });
          pending.push({ batch, index: currentIndex, payloadSha256 });
        }

        if (pending.length > 0) {
          // Persist both in-flight receipts together before network I/O. This keeps
          // crash recovery durable without serializing an ever-growing checkpoint
          // once per batch.
          checkpoint.pendingBatches ??= [];
          for (const { batch, index, payloadSha256 } of pending) {
            checkpoint.pendingBatches = [
              ...checkpoint.pendingBatches.filter((item) => !(item.table === table && item.batchIndex === index)),
              { table, batchIndex: index, payloadSha256 },
            ];
          }
          checkpoint.pendingBatch = checkpoint.pendingBatches[checkpoint.pendingBatches.length - 1] ?? null;
          persist();

          const results = await Promise.allSettled(
            pending.map(({ batch, index, payloadSha256 }) => uploadOneBatch(batch, index, payloadSha256)),
          );
          const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
          // Persist all confirmations from this window in one local checkpoint write.
          persist();
          if (failed) throw failed.reason;
        }
      }

      checkpoint.completedTables = [...new Set([...checkpoint.completedTables, table])];
      checkpoint.confirmedRowsByTable[table] = expectedRows;
      checkpoint.pendingBatch = null;
      persist();
    }

    emit("verifying-staging", null, 0, "Validando contagens e relações internas do catálogo em staging...");
    const verification = requireData(
      await postCatalogAction<VerifyStagingResponse>(
        {
          action: "verify-staging",
          runId: checkpoint.runId,
          sourceFingerprintSha256: checkpoint.sourceFingerprintSha256,
          expectedCounts: snapshot.rowCounts,
        },
        getAuthToken,
        signal,
        90_000,
      ),
      "Falha na verificação do staging do catálogo.",
    );
    if (!verification.ok) {
      throw new Error(verification.blockers.join(" | ") || "Staging do catálogo reprovado.");
    }

    checkpoint.state = "staged_verified";
    checkpoint.lastError = null;
    persist();
    emit("verified", null, 0, "Staging validado em hikari-catalog-principal-2. Nenhum dado de produção foi publicado.");
    return { ok: true, checkpoint, verifyStagingResponse: verification };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Falha no envio isolado do catálogo.";
    checkpoint.state = "paused_error";
    checkpoint.lastError = message;
    persist();
    emit(err instanceof DOMException && err.name === "AbortError" ? "paused" : "error", null, 0, message);
    return { ok: false, checkpoint, error: message };
  }
}

export async function requestCatalogOnlyStatus(
  runId: string,
  getAuthToken?: () => string | null,
): Promise<import("./turso-four-db-upload").GenerationStatusResponse> {
  const response = await postCatalogAction<import("./turso-four-db-upload").GenerationStatusResponse>({
    action: "status",
    runId,
  }, getAuthToken, undefined, 30_000);
  return requireData(response, "Falha ao consultar o estado remoto do catálogo.");
}

export async function requestCatalogOnlyPublish(
  runId: string,
  sourceFingerprintSha256: string,
  expectedCounts: Record<string, number>,
  getAuthToken?: () => string | null,
): Promise<PublishGenerationResponse> {
  const response = await postCatalogAction<PublishGenerationResponse>({
    action: "publish",
    confirmationToken: CATALOG_ONLY_CONFIRMATION_TOKEN,
    runId,
    sourceFingerprintSha256,
    expectedCounts,
  }, getAuthToken, undefined, 300_000);
  return requireData(response, "Falha ao publicar o catálogo no banco novo.");
}

export async function requestCatalogOnlyVerify(
  runId: string,
  expectedCounts: Record<string, number>,
  expectedFts5Count: number,
  getAuthToken?: () => string | null,
): Promise<VerifyResponse> {
  const response = await postCatalogAction<VerifyResponse>({
    action: "verify",
    runId,
    expectedCounts,
    expectedFts5Count,
  }, getAuthToken, undefined, 90_000);
  return requireData(response, "Falha ao verificar a publicação do catálogo.");
}

export async function requestCatalogOnlyRollback(
  runId: string,
  reason: string,
  getAuthToken?: () => string | null,
): Promise<RollbackGenerationResponse> {
  const response = await postCatalogAction<RollbackGenerationResponse>({
    action: "rollback",
    confirmationToken: CATALOG_ONLY_CONFIRMATION_TOKEN,
    runId,
    reason,
  }, getAuthToken, undefined, 120_000);
  return requireData(response, "Falha ao reverter a publicação do catálogo.");
}
